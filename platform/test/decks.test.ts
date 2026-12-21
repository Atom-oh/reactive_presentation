import { CognitoIdentityProviderClient, ListUsersCommand } from '@aws-sdk/client-cognito-identity-provider';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdTokenVerifier } from '../api/src/auth.js';
import type { EdgeMap } from '../api/src/edge-map.js';
import { createHandler, type FunctionUrlRequest } from '../api/src/handler.js';
import type { DeckItem, VersionItem } from '../api/src/store.js';
import { conditionHolds } from './fake-condition.js';

const ddb = mockClient(DynamoDBDocumentClient);
const s3 = mockClient(S3Client);
const cognito = mockClient(CognitoIdentityProviderClient);

const USERS: Record<string, Record<string, unknown>> = {
  owner: { sub: 'sub-owner', name: 'Owner', email: 'owner@x.io' },
  editor: { sub: 'sub-editor', name: 'Editor', email: 'editor@x.io' },
  stranger: { sub: 'sub-stranger', name: 'Stranger', email: 'stranger@x.io' },
  admin: { sub: 'sub-admin', name: 'Admin', email: 'admin@x.io', 'cognito:groups': ['admins'] },
};
const verifier: IdTokenVerifier = {
  verify: async (t) => {
    const claims = USERS[t];
    if (!claims) throw new Error('bad token');
    return claims;
  },
};

// In-memory Decks/Versions tables behind the mocked DocumentClient.
let decks: Map<string, DeckItem>;
let versions: VersionItem[];
let manifests: Map<string, string>;
let edgeMap: {
  get: ReturnType<typeof vi.fn>;
  list: ReturnType<typeof vi.fn>;
  put: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
};
// Runs inside the next UpdateCommand, before its condition: simulates a write that raced the route's read.
let raceBeforeUpdate: (() => void) | undefined;
// Runs after the next UpdateCommand is applied: simulates a whole request landing between a write and its KVS step.
let raceAfterUpdate: (() => Promise<void>) | undefined;
// Edge KVS state, plus the deck as each KVS call saw it.
let kvs: Map<string, string>;
let kvsCalls: { op: string; deck: DeckItem | undefined }[];

const ccf = (item?: unknown) =>
  new ConditionalCheckFailedException({ message: 'condition failed', $metadata: {}, Item: item as never });

function installFakes() {
  ddb.on(GetCommand).callsFake(async (input) => {
    if (input.TableName === 'Decks') return { Item: structuredClone(decks.get(input.Key.slug)) };
    const v = versions.find((x) => x.slug === input.Key.slug && x.rev === input.Key.rev);
    return { Item: structuredClone(v) };
  });
  ddb.on(PutCommand).callsFake(async (input) => {
    if (decks.has(input.Item.slug)) throw ccf();
    decks.set(input.Item.slug, structuredClone(input.Item));
    return {};
  });
  ddb.on(UpdateCommand).callsFake(async (input) => {
    const race = raceBeforeUpdate;
    raceBeforeUpdate = undefined;
    race?.();
    const cur = decks.get(input.Key.slug);
    if (!cur) throw ccf();
    if (!conditionHolds(cur, input)) throw ccf(structuredClone(cur));
    const next: Record<string, unknown> = { ...cur };
    for (const [, n, v] of String(input.UpdateExpression).matchAll(/(#\w+) = (:\w+)/g)) {
      next[input.ExpressionAttributeNames[n]] = input.ExpressionAttributeValues[v];
    }
    decks.set(cur.slug, next as DeckItem);
    const after = raceAfterUpdate;
    raceAfterUpdate = undefined;
    await after?.();
    return { Attributes: structuredClone(next) };
  });
  ddb.on(ScanCommand).callsFake(async (input) => {
    const items = [...decks.values()].filter((d) => conditionHolds(d, { ...input, ConditionExpression: input.FilterExpression }));
    return { Items: structuredClone(items) };
  });
  ddb.on(QueryCommand).callsFake(async (input) => ({
    Items: structuredClone(versions.filter((v) => v.slug === input.ExpressionAttributeValues[':slug'])),
  }));
  s3.on(GetObjectCommand).callsFake(async (input) => {
    const text = manifests.get(input.Key);
    if (text === undefined) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
    return { Body: { transformToString: async () => text } };
  });
  s3.on(PutObjectCommand).resolves({});
}

function seedDeck(d: Partial<DeckItem> & { slug: string }): DeckItem {
  const item: DeckItem = {
    ownerSub: 'sub-owner',
    editors: ['sub-editor'],
    title: d.slug,
    tags: [],
    entry: 'index.html',
    headRev: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...d,
  };
  decks.set(item.slug, item);
  return item;
}

function seedVersion(slug: string, rev: number, vid: string, files: { path: string; sha256: string; size: number }[]) {
  versions.push({
    slug,
    rev,
    vid,
    requestId: `req-${rev}`,
    createdBy: 'sub-owner',
    createdAt: `2026-12-0${rev}T00:00:00.000Z`,
    contentHash: 'h',
    fileCount: files.length,
    bytes: 1,
  });
  manifests.set(`manifests/${slug}/${vid}.json`, JSON.stringify(files));
}

type Opts = { token?: string; body?: unknown; rawBody?: string; query?: Record<string, string>; base64?: boolean };
function req(method: string, path: string, o: Opts = {}): FunctionUrlRequest {
  const headers: Record<string, string> = {};
  if (o.token) headers['x-remarp-token'] = o.token;
  let body = o.rawBody ?? (o.body === undefined ? undefined : JSON.stringify(o.body));
  if (body !== undefined && o.base64) body = Buffer.from(body).toString('base64');
  return {
    rawPath: path,
    headers,
    queryStringParameters: o.query,
    body,
    isBase64Encoded: o.base64 ?? false,
    requestContext: { http: { method } },
  };
}

let handle: ReturnType<typeof createHandler>;
async function call(method: string, path: string, o: Opts = {}) {
  const res = await handle(req(method, path, o));
  return { ...res, json: res.body ? JSON.parse(res.body) : undefined };
}

function lastCatalog(): Record<string, unknown>[] {
  const puts = s3.commandCalls(PutObjectCommand).filter((c) => c.args[0].input.Key === 'meta/catalog.json');
  expect(puts.length).toBeGreaterThan(0);
  return JSON.parse(String(puts.at(-1)!.args[0].input.Body));
}

function lastSitemapLocs(): string[] {
  const puts = s3.commandCalls(PutObjectCommand).filter((c) => c.args[0].input.Key === 'meta/sitemap.xml');
  expect(puts.length).toBeGreaterThan(0);
  return [...String(puts.at(-1)!.args[0].input.Body).matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);
}

beforeAll(() => {
  vi.stubEnv('AWS_REGION', 'ap-northeast-2');
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIDEXAMPLE');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret');
  vi.stubEnv('TABLE_DECKS', 'Decks');
  vi.stubEnv('TABLE_VERSIONS', 'Versions');
  vi.stubEnv('BUCKET', 'remarp-bucket');
  vi.stubEnv('BASE_URL', 'https://presentation.atomai.click');
  vi.stubEnv('USER_POOL_ID', 'pool-test');
});
afterAll(() => {
  vi.unstubAllEnvs();
  ddb.restore();
  s3.restore();
  cognito.restore();
});
beforeEach(() => {
  ddb.reset();
  s3.reset();
  cognito.reset();
  vi.stubEnv('PUBLISHER_GROUP', '');
  decks = new Map();
  versions = [];
  manifests = new Map();
  kvs = new Map();
  kvsCalls = [];
  edgeMap = {
    get: vi.fn(async () => undefined),
    list: vi.fn(async () => []),
    put: vi.fn(async (k: string, v: string) => {
      kvsCalls.push({ op: `put ${v}`, deck: structuredClone(decks.get(k)) });
      kvs.set(k, v);
    }),
    remove: vi.fn(async (k: string) => {
      kvsCalls.push({ op: 'remove', deck: structuredClone(decks.get(k)) });
      kvs.delete(k);
    }),
  };
  raceBeforeUpdate = undefined;
  raceAfterUpdate = undefined;
  installFakes();
  handle = createHandler({ verifier, edgeMap: edgeMap satisfies EdgeMap });
});

describe('authentication and dispatch', () => {
  const routes: [string, string][] = [
    ['GET', '/api/v1/me'],
    ['GET', '/api/v1/decks/deck-a'],
    ['GET', '/api/v1/decks/deck-a/files'],
    ['POST', '/api/v1/decks'],
    ['PATCH', '/api/v1/decks/deck-a'],
    ['PUT', '/api/v1/decks/deck-a/editors'],
    ['DELETE', '/api/v1/decks/deck-a'],
    ['DELETE', '/api/v1/decks/deck-a/cleanup'],
    ['POST', '/api/v1/decks/deck-a/takedown'],
    ['POST', '/api/v1/decks/deck-a/uploads'],
    ['POST', '/api/v1/decks/deck-a/versions'],
    ['GET', '/api/v1/nope'],
  ];

  it.each(routes)('%s %s without a token is 401', async (method, path) => {
    seedDeck({ slug: 'deck-a' });
    const r = await call(method, path, { body: {} });
    expect(r.statusCode).toBe(401);
    expect(r.json).toEqual({ error: 'missing_token', code: 'missing_token' });
    expect(r.headers).toEqual({ 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' });
  });

  it('rejects an invalid token with 401 invalid_token', async () => {
    const r = await call('GET', '/api/v1/me', { token: 'forged' });
    expect(r.statusCode).toBe(401);
    expect(r.json.code).toBe('invalid_token');
  });

  it('answers 404 for an unknown route or method', async () => {
    expect((await call('GET', '/api/v1/nope', { token: 'owner' })).json).toEqual({
      error: 'not_found',
      code: 'not_found',
    });
    expect((await call('DELETE', '/api/v1/me', { token: 'owner' })).statusCode).toBe(404);
    expect((await call('GET', '/api/v1/decks/', { token: 'owner' })).statusCode).toBe(404);
  });

  it('answers 400 bad_request for a body that is not JSON', async () => {
    const r = await call('POST', '/api/v1/decks', { token: 'owner', rawBody: '{nope' });
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe('bad_request');
  });

  it('decodes a base64 body', async () => {
    const r = await call('POST', '/api/v1/decks', { token: 'owner', body: { slug: 'deck-b', title: 'B' }, base64: true });
    expect(r.statusCode).toBe(201);
  });

  it('maps unexpected errors to 500 internal and logs them', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    ddb.on(ScanCommand).rejects(new Error('boom'));
    const r = await call('GET', '/api/v1/me', { token: 'owner' });
    expect(r.statusCode).toBe(500);
    expect(r.json).toEqual({ error: 'internal error', code: 'internal' });
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });
});

describe('POST /api/v1/decks', () => {
  it('creates a deck owned by the caller', async () => {
    const r = await call('POST', '/api/v1/decks', { token: 'stranger', body: { slug: 'new-deck', title: 'New' } });
    expect(r.statusCode).toBe(201);
    expect(r.json).toMatchObject({ slug: 'new-deck', title: 'New', ownerSub: 'sub-stranger', headRev: 0 });
    const put = ddb.commandCalls(PutCommand)[0].args[0].input;
    expect(put.ConditionExpression).toBe('attribute_not_exists(slug)');
    expect(put.Item).toMatchObject({
      slug: 'new-deck',
      ownerSub: 'sub-stranger',
      editors: [],
      tags: [],
      entry: 'index.html',
      headRev: 0,
    });
    expect(put.Item).not.toHaveProperty('headVid');
  });

  it.each(['common', 'mac', 'relay'])('rejects reserved slug %s with 400 reserved', async (slug) => {
    const r = await call('POST', '/api/v1/decks', { token: 'owner', body: { slug, title: 'x' } });
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe('reserved');
  });

  it('rejects a malformed slug with 400 invalid_slug', async () => {
    const r = await call('POST', '/api/v1/decks', { token: 'owner', body: { slug: 'Bad_Slug', title: 'x' } });
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe('invalid_slug');
  });

  it('rejects an existing slug with 409 slug_taken', async () => {
    seedDeck({ slug: 'deck-a', deleted: true });
    const r = await call('POST', '/api/v1/decks', { token: 'stranger', body: { slug: 'deck-a', title: 'x' } });
    expect(r.statusCode).toBe(409);
    expect(r.json.code).toBe('slug_taken');
  });

  it('enforces PUBLISHER_GROUP when set', async () => {
    vi.stubEnv('PUBLISHER_GROUP', 'publishers');
    const r = await call('POST', '/api/v1/decks', { token: 'owner', body: { slug: 'deck-z', title: 'x' } });
    expect(r.statusCode).toBe(403);
    expect(r.json.code).toBe('forbidden');
  });

  it('rejects a non-object body', async () => {
    expect((await call('POST', '/api/v1/decks', { token: 'owner', body: [1] })).json.code).toBe('bad_request');
    expect((await call('POST', '/api/v1/decks', { token: 'owner' })).json.code).toBe('bad_request');
  });

  describe('customer decks', () => {
    const ACME = 'c:32bfded024c81120d4569ec5f00b530a8b958e303680832d0309607c3d820b25';
    beforeEach(() => {
      kvs.set('acme', ACME);
      edgeMap.get.mockImplementation(async (k: string) => kvs.get(k));
    });

    it('stores the customer of a new deck and shows it to any signed-in user', async () => {
      const r = await call('POST', '/api/v1/decks', { token: 'owner', body: { slug: 'deck-x', customer: 'acme' } });
      expect(r.statusCode).toBe(201);
      expect(r.json.customer).toBe('acme');
      expect(decks.get('deck-x')?.customer).toBe('acme');
      const g = await call('GET', '/api/v1/decks/deck-x', { token: 'stranger' });
      expect(g.statusCode).toBe(200);
      expect(g.json.customer).toBe('acme');
    });

    it('stores no customer key on a public deck', async () => {
      await call('POST', '/api/v1/decks', { token: 'owner', body: { slug: 'deck-x' } });
      expect(decks.get('deck-x')).not.toHaveProperty('customer');
    });

    it.each([['nobody'], [''], [null], [7], ['Bad_Name'], ['api']])(
      'rejects the customer %j with 400 unknown_customer',
      async (customer) => {
        kvs.set('api', ACME);
        const r = await call('POST', '/api/v1/decks', { token: 'owner', body: { slug: 'deck-x', customer } });
        expect(r.statusCode).toBe(400);
        expect(r.json.code).toBe('unknown_customer');
        expect(decks.has('deck-x')).toBe(false);
      },
    );

    it('rejects a customer whose KVS key is not a customer value', async () => {
      kvs.set('beta', 'd:v1-aa');
      const r = await call('POST', '/api/v1/decks', { token: 'owner', body: { slug: 'deck-x', customer: 'beta' } });
      expect(r.json.code).toBe('unknown_customer');
    });

    it('rejects a slug that names a customer with 400 reserved', async () => {
      const r = await call('POST', '/api/v1/decks', { token: 'owner', body: { slug: 'acme' } });
      expect(r.statusCode).toBe(400);
      expect(r.json.code).toBe('reserved');
      expect(decks.has('acme')).toBe(false);
    });
  });
});

describe('GET /api/v1/decks/{slug}', () => {
  beforeEach(() => {
    seedDeck({ slug: 'deck-a', headRev: 2, headVid: 'v2-bbbbbbbb', event: 'Summit' });
    seedVersion('deck-a', 1, 'v1-aaaaaaaa', []);
    seedVersion('deck-a', 2, 'v2-bbbbbbbb', []);
  });

  it('returns metadata and versions, hiding owner and editors from strangers', async () => {
    const r = await call('GET', '/api/v1/decks/deck-a', { token: 'stranger' });
    expect(r.statusCode).toBe(200);
    expect(r.json).toMatchObject({ slug: 'deck-a', headRev: 2, entry: 'index.html', event: 'Summit' });
    expect(r.json.versions).toEqual([
      { rev: 1, createdAt: '2026-12-01T00:00:00.000Z' },
      { rev: 2, createdAt: '2026-12-02T00:00:00.000Z' },
    ]);
    expect(r.json).not.toHaveProperty('ownerSub');
    expect(r.json).not.toHaveProperty('editors');
  });

  it.each(['owner', 'editor', 'admin'])('shows owner and editors to %s', async (who) => {
    const r = await call('GET', '/api/v1/decks/deck-a', { token: who });
    expect(r.json).toMatchObject({ ownerSub: 'sub-owner', editors: ['sub-editor'] });
  });

  it('is 404 for a missing, malformed or deleted deck', async () => {
    seedDeck({ slug: 'gone', deleted: true });
    for (const path of ['/api/v1/decks/missing', '/api/v1/decks/Bad%20Slug', '/api/v1/decks/gone']) {
      const r = await call('GET', path, { token: 'admin' });
      expect(r.statusCode).toBe(404);
      expect(r.json.code).toBe('not_found');
    }
  });
});

describe('GET /api/v1/decks/{slug}/files', () => {
  const files = [
    { path: 'index.html', sha256: 'a'.repeat(64), size: 10 },
    { path: '_presentation.md', sha256: 'b'.repeat(64), size: 20 },
    { path: 'common/theme.css', sha256: 'c'.repeat(64), size: 30 },
  ];
  beforeEach(() => {
    seedDeck({ slug: 'deck-a', headRev: 2, headVid: 'v2-bbbbbbbb' });
    seedVersion('deck-a', 1, 'v1-aaaaaaaa', files.slice(0, 1));
    seedVersion('deck-a', 2, 'v2-bbbbbbbb', files);
  });

  it('checks the publisher group before revealing customer metadata or signing downloads', async () => {
    vi.stubEnv('PUBLISHER_GROUP', 'publishers');
    decks.get('deck-a')!.customer = 'acme';
    for (const suffix of ['', '/files']) {
      const path = '/api/v1/decks/deck-a' + suffix;
      expect((await call('GET', path, { token: 'stranger' })).statusCode).toBe(403);
      expect((await call('GET', path, { token: 'admin' })).statusCode).toBe(200);
    }
  });

  it('returns one presigned GET per manifest entry of the head version, .md included', async () => {
    const r = await call('GET', '/api/v1/decks/deck-a/files', { token: 'stranger' });
    expect(r.statusCode).toBe(200);
    expect(r.json.rev).toBe(2);
    expect(r.json.vid).toBe('v2-bbbbbbbb');
    expect(r.json.files.map((f: { path: string }) => f.path)).toEqual(files.map((f) => f.path));
    for (const [i, f] of r.json.files.entries()) {
      expect(f).toMatchObject(files[i]);
      const url = new URL(f.url);
      expect(url.hostname).toBe('remarp-bucket.s3.ap-northeast-2.amazonaws.com');
      expect(decodeURIComponent(url.pathname)).toBe(`/decks/deck-a/v2-bbbbbbbb/${files[i].path}`);
      expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
    }
    expect(s3.commandCalls(GetObjectCommand)[0].args[0].input).toEqual({
      Bucket: 'remarp-bucket',
      Key: 'manifests/deck-a/v2-bbbbbbbb.json',
    });
  });

  it('serves an older rev on request', async () => {
    const r = await call('GET', '/api/v1/decks/deck-a/files', { token: 'owner', query: { rev: '1' } });
    expect(r.json).toMatchObject({ rev: 1, vid: 'v1-aaaaaaaa' });
    expect(r.json.files).toHaveLength(1);
  });

  it('is 404 not_found for an unknown rev and 400 for a malformed one', async () => {
    const r = await call('GET', '/api/v1/decks/deck-a/files', { token: 'owner', query: { rev: '9' } });
    expect(r.statusCode).toBe(404);
    expect(r.json.code).toBe('not_found');
    const bad = await call('GET', '/api/v1/decks/deck-a/files', { token: 'owner', query: { rev: '1.5' } });
    expect(bad.statusCode).toBe(400);
  });

  it('is 404 no_versions before the first commit', async () => {
    seedDeck({ slug: 'empty' });
    const r = await call('GET', '/api/v1/decks/empty/files', { token: 'owner' });
    expect(r.statusCode).toBe(404);
    expect(r.json.code).toBe('no_versions');
  });
});

describe('PATCH /api/v1/decks/{slug}', () => {
  beforeEach(() => {
    seedDeck({ slug: 'deck-a', headRev: 1, headVid: 'v1-aaaaaaaa' });
  });

  it('is 403 for a stranger, even an admin', async () => {
    for (const who of ['stranger', 'admin']) {
      const r = await call('PATCH', '/api/v1/decks/deck-a', { token: who, body: { title: 'x' } });
      expect(r.statusCode).toBe(403);
      expect(r.json.code).toBe('forbidden');
    }
    expect(decks.get('deck-a')!.title).toBe('deck-a');
  });

  it('lets an editor update metadata and rewrites the catalog', async () => {
    const body = { title: 'T', description: 'D', tags: ['a'], icon: 'ic', duration: 30, entry: 'toc.html' };
    const r = await call('PATCH', '/api/v1/decks/deck-a', { token: 'editor', body });
    expect(r.statusCode).toBe(200);
    expect(r.json).toMatchObject(body);
    expect(decks.get('deck-a')).toMatchObject(body);
    expect(lastCatalog()[0]).toMatchObject({ slug: 'deck-a', title: 'T', entry: 'toc.html' });
    expect(lastSitemapLocs()).toEqual(['https://presentation.atomai.click/', 'https://presentation.atomai.click/deck-a/']);
  });

  it('lists a changed entry directory in the sitemap', async () => {
    await call('PATCH', '/api/v1/decks/deck-a', { token: 'owner', body: { entry: 'docs/index.html' } });
    expect(lastSitemapLocs()).toContain('https://presentation.atomai.click/deck-a/docs/');
  });

  it.each([
    [{ entry: '../x.html' }],
    [{ entry: '/x.html' }],
    [{ entry: 'a\\b.html' }],
    [{ entry: '' }],
    [{ title: 3 }],
    [{ tags: 'a' }],
    [{ duration: '30' }],
    [{ ownerSub: 'sub-stranger' }],
    [{}],
  ])('rejects %j with 400 bad_request', async (body) => {
    const r = await call('PATCH', '/api/v1/decks/deck-a', { token: 'owner', body });
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe('bad_request');
  });

  it('is 409 for a PATCH on a deck deleted since the read', async () => {
    raceBeforeUpdate = () => decks.set('deck-a', { ...decks.get('deck-a')!, deleted: true });
    const r = await call('PATCH', '/api/v1/decks/deck-a', { token: 'owner', body: { title: 'x' } });
    expect(r.statusCode).toBe(409);
    expect(decks.get('deck-a')!.title).toBe('deck-a');
  });

  it.each(['{"constructor":"x"}', '{"__proto__":{}}', '{"valueOf":1}', '{"hasOwnProperty":true}'])(
    'rejects inherited key %s with 400 bad_request',
    async (rawBody) => {
      const r = await call('PATCH', '/api/v1/decks/deck-a', { token: 'owner', rawBody });
      expect(r.statusCode).toBe(400);
      expect(r.json.code).toBe('bad_request');
      expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
    },
  );
});

describe('PUT /api/v1/decks/{slug}/editors', () => {
  beforeEach(() => {
    seedDeck({ slug: 'deck-a' });
    const user = (email: string, sub: string, verified: string) => ({
      Username: sub,
      Attributes: [
        { Name: 'email', Value: email },
        { Name: 'email_verified', Value: verified },
        { Name: 'sub', Value: sub },
      ],
    });
    // Pages of matches per e-mail; each inner array is one ListUsers page.
    const pool: Record<string, ReturnType<typeof user>[][]> = {
      'new@x.io': [[user('new@x.io', 'sub-new', 'true')]],
      'unverified@x.io': [[user('unverified@x.io', 'sub-unverified', 'false')]],
      'mixed@x.io': [[user('mixed@x.io', 'sub-squatter', 'false'), user('mixed@x.io', 'sub-real', 'true')]],
      'twice@x.io': [[user('twice@x.io', 'sub-1', 'true'), user('twice@x.io', 'sub-2', 'true')]],
      'paged@x.io': [[user('paged@x.io', 'sub-squatter', 'false')], [user('paged@x.io', 'sub-paged', 'true')]],
    };
    cognito.on(ListUsersCommand).callsFake(async (input) => {
      const email = /^email = "(.*)"$/.exec(input.Filter)?.[1] ?? '';
      const pages = pool[email] ?? [[]];
      const i = input.PaginationToken ? Number(input.PaginationToken) : 0;
      return { Users: pages[i], PaginationToken: i + 1 < pages.length ? String(i + 1) : undefined };
    });
  });

  it('is 403 for an editor who is not the owner', async () => {
    const r = await call('PUT', '/api/v1/decks/deck-a/editors', { token: 'editor', body: { add: ['new@x.io'] } });
    expect(r.statusCode).toBe(403);
    expect(r.json.code).toBe('forbidden');
  });

  it('resolves e-mails through Cognito and removes subs', async () => {
    const r = await call('PUT', '/api/v1/decks/deck-a/editors', {
      token: 'owner',
      body: { add: ['new@x.io'], remove: ['sub-editor'] },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json).toEqual({ editors: ['sub-new'] });
    expect(decks.get('deck-a')!.editors).toEqual(['sub-new']);
    expect(cognito.commandCalls(ListUsersCommand)[0].args[0].input).toMatchObject({
      UserPoolId: 'pool-test',
      Filter: 'email = "new@x.io"',
    });
  });

  it('is 400 unknown_user for an e-mail not in the pool', async () => {
    const r = await call('PUT', '/api/v1/decks/deck-a/editors', { token: 'owner', body: { add: ['who@x.io'] } });
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe('unknown_user');
    expect(decks.get('deck-a')!.editors).toEqual(['sub-editor']);
  });

  it.each(['unverified@x.io', 'twice@x.io'])('is 400 unknown_user unless exactly one verified user has %s', async (email) => {
    const r = await call('PUT', '/api/v1/decks/deck-a/editors', { token: 'owner', body: { add: [email] } });
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe('unknown_user');
    expect(decks.get('deck-a')!.editors).toEqual(['sub-editor']);
  });

  it.each([
    ['mixed@x.io', 'sub-real'],
    ['paged@x.io', 'sub-paged'],
  ])('resolves %s to its one verified user, ignoring unverified duplicates', async (email, sub) => {
    const r = await call('PUT', '/api/v1/decks/deck-a/editors', { token: 'owner', body: { add: [email] } });
    expect(r.statusCode).toBe(200);
    expect(r.json).toEqual({ editors: ['sub-editor', sub] });
  });

  it.each(['a"b@x.io', 'a\\b@x.io'])('rejects %s before calling Cognito', async (email) => {
    const r = await call('PUT', '/api/v1/decks/deck-a/editors', { token: 'owner', body: { add: [email] } });
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe('bad_request');
    expect(cognito.commandCalls(ListUsersCommand)).toHaveLength(0);
  });

  it('is 409 conflict with no write when the editors list changed since the read', async () => {
    raceBeforeUpdate = () => decks.set('deck-a', { ...decks.get('deck-a')!, editors: [] });
    const r = await call('PUT', '/api/v1/decks/deck-a/editors', { token: 'owner', body: { add: ['new@x.io'] } });
    expect(r.statusCode).toBe(409);
    expect(r.json.code).toBe('conflict');
    expect(decks.get('deck-a')!.editors).toEqual([]);
    const cond = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(cond.ExpressionAttributeValues).toMatchObject({ ':cPrevEditors': ['sub-editor'] });
  });

  it('is 409 for an editors change on a deck deleted since the read', async () => {
    raceBeforeUpdate = () => decks.set('deck-a', { ...decks.get('deck-a')!, deleted: true });
    const r = await call('PUT', '/api/v1/decks/deck-a/editors', { token: 'owner', body: { remove: ['sub-editor'] } });
    expect(r.statusCode).toBe(409);
  });

  it('rejects a body whose lists are not string arrays', async () => {
    const r = await call('PUT', '/api/v1/decks/deck-a/editors', { token: 'owner', body: { add: 'new@x.io' } });
    expect(r.statusCode).toBe(400);
  });
});

describe('DELETE /api/v1/decks/{slug}', () => {
  beforeEach(() => {
    seedDeck({ slug: 'deck-a', headRev: 1, headVid: 'v1-aaaaaaaa', date: '2026-01-01' });
    seedDeck({ slug: 'deck-b', ownerSub: 'sub-stranger', editors: [], headRev: 1, headVid: 'v1-bbbbbbbb' });
    seedDeck({ slug: 'draft-c' });
  });

  it.each(['', '-1', '+1', ' 1', '1.0', '1e0', '1,1', '9007199254740992'])('rejects invalid baseRev %j', async baseRev => {
    const r = await call('DELETE', '/api/v1/decks/deck-a', { token: 'owner', query: { baseRev } });
    expect(r.statusCode).toBe(400);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it('rejects a revision in the body instead of deleting unconditionally', async () => {
    const r = await call('DELETE', '/api/v1/decks/deck-a', { token: 'owner', body: { baseRev: 0 } });
    expect(r.statusCode).toBe(400);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it.each(['editor', 'stranger'])('checks %s permissions before revealing the head', async token => {
    const r = await call('DELETE', '/api/v1/decks/deck-a', { token, query: { baseRev: '0' } });
    expect(r.statusCode).toBe(403);
    expect(r.json.headRev).toBeUndefined();
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it('accepts zero for an unpublished deck and the confirmed revision for an admin', async () => {
    expect((await call('DELETE', '/api/v1/decks/draft-c', { token: 'owner', query: { baseRev: '0' } })).statusCode).toBe(204);
    expect((await call('DELETE', '/api/v1/decks/deck-b', { token: 'admin', query: { baseRev: '1' } })).statusCode).toBe(204);
    expect(decks.get('draft-c')?.deleted).toBe(true);
    expect(decks.get('deck-b')?.deleted).toBe(true);
  });

  it.each(['0', '2', '9007199254740991'])('rejects mismatched baseRev %s before writing', async baseRev => {
    const r = await call('DELETE', '/api/v1/decks/deck-a', { token: 'owner', query: { baseRev } });
    expect(r).toMatchObject({ statusCode: 409, json: { code: 'stale_base', headRev: 1 } });
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it('protects a publish between the read and delete, including the first publish', async () => {
    for (const slug of ['draft-c', 'deck-a']) {
      const deck = decks.get(slug)!;
      const next = { ...deck, headRev: deck.headRev + 1, headVid: 'v2-cccccccc' };
      raceBeforeUpdate = () => decks.set(slug, next);
      const r = await call('DELETE', '/api/v1/decks/' + slug, { token: 'owner', query: { baseRev: String(deck.headRev) } });
      expect(r).toMatchObject({ statusCode: 409, json: { code: 'stale_base', headRev: next.headRev } });
      expect(decks.get(slug)).toEqual(next);
    }
    expect(edgeMap.remove).not.toHaveBeenCalled();
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  it('reconciles a concurrent deletion and a subsequent retry without rewriting the tombstone', async () => {
    raceBeforeUpdate = () => decks.set('deck-a', { ...decks.get('deck-a')!, deleted: true });
    const request = { token: 'owner', query: { baseRev: '1' } };
    expect((await call('DELETE', '/api/v1/decks/deck-a', request)).statusCode).toBe(204);
    expect((await call('DELETE', '/api/v1/decks/deck-a', request)).statusCode).toBe(204);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(1);
    expect(edgeMap.remove).toHaveBeenCalledTimes(2);
    expect(lastCatalog().map(d => d.slug)).toEqual(['deck-b']);
  });

  it('keeps legacy deletion unconditional when baseRev is omitted', async () => {
    raceBeforeUpdate = () => decks.set('deck-a', { ...decks.get('deck-a')!, headRev: 2 });
    const r = await call('DELETE', '/api/v1/decks/deck-a', { token: 'owner' });
    expect(r.statusCode).toBe(204);
    expect(decks.get('deck-a')).toMatchObject({ headRev: 2, deleted: true });
  });

  it('lets an admin delete someone else’s deck', async () => {
    const r = await call('DELETE', '/api/v1/decks/deck-a', { token: 'admin' });
    expect(r.statusCode).toBe(204);
    expect(r.body).toBeUndefined();
    expect(edgeMap.remove).toHaveBeenCalledWith('deck-a');
    expect(decks.get('deck-a')!.deleted).toBe(true);
    expect(lastCatalog().map((d) => d.slug)).toEqual(['deck-b']);
    expect(lastSitemapLocs()).toEqual(['https://presentation.atomai.click/', 'https://presentation.atomai.click/deck-b/']);
    expect((await call('GET', '/api/v1/decks/deck-a', { token: 'owner' })).statusCode).toBe(404);
  });

  it('writes deleted before touching KVS', async () => {
    kvs.set('deck-a', 'd:v1-aaaaaaaa');
    await call('DELETE', '/api/v1/decks/deck-a', { token: 'owner' });
    expect(kvsCalls.length).toBeGreaterThan(0);
    expect(kvsCalls.every((c) => c.deck?.deleted === true)).toBe(true);
    expect(kvs.has('deck-a')).toBe(false);
  });

  it('is idempotent for the owner or an admin: 204 and reconcile again', async () => {
    decks.set('deck-a', { ...decks.get('deck-a')!, deleted: true });
    kvs.set('deck-a', 'd:v1-aaaaaaaa');
    for (const who of ['owner', 'admin']) {
      const r = await call('DELETE', '/api/v1/decks/deck-a', { token: who });
      expect(r.statusCode).toBe(204);
    }
    expect(edgeMap.remove).toHaveBeenCalledWith('deck-a');
    expect(kvs.has('deck-a')).toBe(false);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(lastCatalog().map((d) => d.slug)).toEqual(['deck-b']);
  });

  it.each(['stranger', 'editor'])('is 404 for %s on an already-deleted deck', async (who) => {
    decks.set('deck-a', { ...decks.get('deck-a')!, deleted: true });
    const r = await call('DELETE', '/api/v1/decks/deck-a', { token: who });
    expect(r.statusCode).toBe(404);
    expect(edgeMap.remove).not.toHaveBeenCalled();
  });

  it('never writes a live deck or changes its route during cleanup', async () => {
    const path = '/api/v1/decks/deck-a/cleanup';
    const query = { baseRev: '1' };
    for (const token of ['owner', 'admin']) {
      expect(await call('DELETE', path, { token, query })).toMatchObject({ statusCode: 409, json: { code: 'not_deleted' } });
    }
    expect((await call('DELETE', path, { token: 'editor', query })).statusCode).toBe(403);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(edgeMap.remove).not.toHaveBeenCalled();
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  it('requires a matching deleted revision and owner or admin for cleanup', async () => {
    decks.set('deck-a', { ...decks.get('deck-a')!, deleted: true });
    const path = '/api/v1/decks/deck-a/cleanup';
    const query = { baseRev: '1' };
    expect((await call('DELETE', path, { token: 'owner' })).statusCode).toBe(400);
    expect((await call('DELETE', path, { token: 'owner', query: { baseRev: '-1' } })).statusCode).toBe(400);
    expect(await call('DELETE', path, { token: 'owner', query: { baseRev: '0' } })).toMatchObject({
      statusCode: 409, json: { code: 'stale_base' },
    });
    expect((await call('DELETE', path, { token: 'editor', query })).statusCode).toBe(404);
    expect(edgeMap.remove).not.toHaveBeenCalled();
    expect((await call('DELETE', path, { token: 'admin', query })).statusCode).toBe(204);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it.each([[undefined, ''], ['1', ''], ['1', '/cleanup']])('reconciles after KVS failure and GET 404 with baseRev %s at %s', async (baseRev, suffix) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const request = { token: 'owner', query: baseRev === undefined ? undefined : { baseRev } };
    kvs.set('deck-a', 'd:v1-aaaaaaaa');
    edgeMap.remove.mockRejectedValueOnce(new Error('kvs down'));
    expect((await call('DELETE', '/api/v1/decks/deck-a', request)).statusCode).toBe(500);
    expect(decks.get('deck-a')!.deleted).toBe(true);
    expect(kvs.get('deck-a')).toBe('d:v1-aaaaaaaa');
    expect((await call('GET', '/api/v1/decks/deck-a', { token: 'owner' })).statusCode).toBe(404);
    expect((await call('DELETE', '/api/v1/decks/deck-a' + suffix, request)).statusCode).toBe(204);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(1);
    expect(lastCatalog().map(d => d.slug)).toEqual(['deck-b']);
    expect(kvs.has('deck-a')).toBe(false);
    log.mockRestore();
  });

  it('lets the owner delete and forbids an editor', async () => {
    expect((await call('DELETE', '/api/v1/decks/deck-a', { token: 'editor' })).statusCode).toBe(403);
    expect(edgeMap.remove).not.toHaveBeenCalled();
    expect((await call('DELETE', '/api/v1/decks/deck-a', { token: 'owner' })).statusCode).toBe(204);
  });
});

describe('POST /api/v1/decks/{slug}/takedown', () => {
  beforeEach(() => {
    seedDeck({ slug: 'deck-a', headRev: 3, headVid: 'v3-cccccccc' });
  });

  it('is 403 for anyone but an admin', async () => {
    for (const who of ['owner', 'stranger']) {
      const r = await call('POST', '/api/v1/decks/deck-a/takedown', { token: who, body: { hidden: true } });
      expect(r.statusCode).toBe(403);
    }
    expect(edgeMap.remove).not.toHaveBeenCalled();
  });

  it('hides and restores a deck at the edge and in the catalog', async () => {
    const hide = await call('POST', '/api/v1/decks/deck-a/takedown', { token: 'admin', body: { hidden: true } });
    expect(hide.statusCode).toBe(200);
    expect(hide.json).toEqual({ slug: 'deck-a', takenDown: true });
    expect(edgeMap.remove).toHaveBeenCalledWith('deck-a');
    expect(lastCatalog()).toEqual([]);
    expect(lastSitemapLocs()).toEqual(['https://presentation.atomai.click/']);
    expect((await call('GET', '/api/v1/decks/deck-a', { token: 'stranger' })).statusCode).toBe(404);
    expect((await call('GET', '/api/v1/decks/deck-a/files', { token: 'stranger' })).statusCode).toBe(404);
    expect((await call('GET', '/api/v1/decks/deck-a', { token: 'editor' })).json.takenDown).toBe(true);

    const show = await call('POST', '/api/v1/decks/deck-a/takedown', { token: 'admin', body: { hidden: false } });
    expect(show.statusCode).toBe(200);
    expect(edgeMap.put).toHaveBeenCalledWith('deck-a', 'd:v3-cccccccc');
    expect(lastCatalog().map((d) => d.slug)).toEqual(['deck-a']);
    expect(lastSitemapLocs()).toEqual(['https://presentation.atomai.click/', 'https://presentation.atomai.click/deck-a/']);
  });

  it('refuses to unhide a deck deleted since the read: 409 and no KVS put', async () => {
    decks.set('deck-a', { ...decks.get('deck-a')!, takenDown: true });
    raceBeforeUpdate = () => decks.set('deck-a', { ...decks.get('deck-a')!, deleted: true });
    const r = await call('POST', '/api/v1/decks/deck-a/takedown', { token: 'admin', body: { hidden: false } });
    expect(r.statusCode).toBe(409);
    expect(r.json.code).toBe('conflict');
    expect(edgeMap.put).not.toHaveBeenCalled();
    expect(decks.get('deck-a')).toMatchObject({ takenDown: true, deleted: true });
  });

  it('routes the headVid stored at unhide time, not the one read before', async () => {
    decks.set('deck-a', { ...decks.get('deck-a')!, takenDown: true });
    raceBeforeUpdate = () => decks.set('deck-a', { ...decks.get('deck-a')!, headRev: 4, headVid: 'v4-dddddddd' });
    const r = await call('POST', '/api/v1/decks/deck-a/takedown', { token: 'admin', body: { hidden: false } });
    expect(r.statusCode).toBe(200);
    expect(edgeMap.put).toHaveBeenCalledWith('deck-a', 'd:v4-dddddddd');
  });

  it('writes takenDown before touching KVS', async () => {
    kvs.set('deck-a', 'd:v3-cccccccc');
    await call('POST', '/api/v1/decks/deck-a/takedown', { token: 'admin', body: { hidden: true } });
    expect(kvsCalls.length).toBeGreaterThan(0);
    expect(kvsCalls.every((c) => c.deck?.takenDown === true)).toBe(true);
    expect(kvs.has('deck-a')).toBe(false);
  });

  it('ends unrouted when a DELETE completes between unhide’s write and its KVS step', async () => {
    decks.set('deck-a', { ...decks.get('deck-a')!, takenDown: true });
    raceAfterUpdate = async () => {
      expect((await call('DELETE', '/api/v1/decks/deck-a', { token: 'admin' })).statusCode).toBe(204);
    };
    const r = await call('POST', '/api/v1/decks/deck-a/takedown', { token: 'admin', body: { hidden: false } });
    expect(r.statusCode).toBe(200);
    expect(decks.get('deck-a')).toMatchObject({ takenDown: false, deleted: true });
    expect(kvs.has('deck-a')).toBe(false);
  });

  it('re-hiding a hidden deck is 200, writes nothing and reconciles the key away', async () => {
    decks.set('deck-a', { ...decks.get('deck-a')!, takenDown: true });
    kvs.set('deck-a', 'd:v3-cccccccc');
    const r = await call('POST', '/api/v1/decks/deck-a/takedown', { token: 'admin', body: { hidden: true } });
    expect(r.statusCode).toBe(200);
    expect(r.json).toEqual({ slug: 'deck-a', takenDown: true });
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(kvs.has('deck-a')).toBe(false);
    expect(lastCatalog()).toEqual([]);
  });

  it('a hide retry after a failed KVS step leaves the key absent', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    kvs.set('deck-a', 'd:v3-cccccccc');
    edgeMap.remove.mockRejectedValueOnce(new Error('kvs down'));
    const first = await call('POST', '/api/v1/decks/deck-a/takedown', { token: 'admin', body: { hidden: true } });
    expect(first.statusCode).toBe(500);
    expect(decks.get('deck-a')!.takenDown).toBe(true);
    expect(kvs.get('deck-a')).toBe('d:v3-cccccccc');
    const retry = await call('POST', '/api/v1/decks/deck-a/takedown', { token: 'admin', body: { hidden: true } });
    expect(retry.statusCode).toBe(200);
    expect(kvs.has('deck-a')).toBe(false);
    log.mockRestore();
  });

  it('requires a boolean hidden', async () => {
    const r = await call('POST', '/api/v1/decks/deck-a/takedown', { token: 'admin', body: { hidden: 'yes' } });
    expect(r.statusCode).toBe(400);
  });
});

describe('catalog', () => {
  it('lists live decks with a head version, without owner, event or audience, newest first', async () => {
    seedDeck({ slug: 'old', headRev: 1, headVid: 'v1-a', date: '2025-05-01', event: 'E' });
    seedDeck({ slug: 'new-b', headRev: 1, headVid: 'v1-b', date: '2026-02-01', duration: 30, level: 300 });
    seedDeck({ slug: 'new-a', headRev: 1, headVid: 'v1-c', date: '2026-02-01', icon: 'i' });
    seedDeck({ slug: 'undated', headRev: 1, headVid: 'v1-d' });
    seedDeck({ slug: 'draft' });
    seedDeck({ slug: 'hidden', headRev: 1, headVid: 'v1-e', takenDown: true });
    decks.set('old', { ...decks.get('old')!, ...{ audience: 'devs' } });
    await call('PATCH', '/api/v1/decks/old', { token: 'owner', body: { description: 'd' } });

    const put = s3.commandCalls(PutObjectCommand).at(-1)!.args[0].input;
    expect(put).toMatchObject({
      Bucket: 'remarp-bucket',
      Key: 'meta/catalog.json',
      ContentType: 'application/json',
      CacheControl: 'public, max-age=60',
    });
    const cat = lastCatalog();
    expect(cat.map((d) => d.slug)).toEqual(['new-a', 'new-b', 'old', 'undated']);
    for (const d of cat) {
      expect(Object.keys(d).every((k) =>
        ['slug', 'title', 'description', 'tags', 'icon', 'entry', 'duration', 'level', 'date', 'updatedAt'].includes(k),
      )).toBe(true);
    }
    expect(cat[1]).toMatchObject({ duration: 30, level: 300 });
    expect(JSON.stringify(cat)).not.toMatch(/ownerSub|event|audience|editors|headVid/);
  });
});

describe('customer listings', () => {
  const customerCatalog = (customer: string): Record<string, unknown>[] => {
    const key = `meta/customers/${customer}/catalog.json`;
    const puts = s3.commandCalls(PutObjectCommand).filter((c) => c.args[0].input.Key === key);
    expect(puts.length).toBeGreaterThan(0);
    expect(puts.at(-1)!.args[0].input.CacheControl).toBe('private, no-store');
    return JSON.parse(String(puts.at(-1)!.args[0].input.Body));
  };

  beforeEach(() => {
    edgeMap.list.mockResolvedValue([{ key: 'acme', value: 'c:hash-a' }]);
    seedDeck({ slug: 'pub-a', headRev: 1, headVid: 'v1-aaaaaaaa' });
    seedDeck({ slug: 'cust-a', headRev: 1, headVid: 'v1-bbbbbbbb', customer: 'acme' });
  });

  it('a metadata change rewrites the customer catalog and keeps the deck out of the public one', async () => {
    const r = await call('PATCH', '/api/v1/decks/cust-a', { token: 'owner', body: { title: 'Renamed' } });
    expect(r.statusCode).toBe(200);
    expect(customerCatalog('acme')).toMatchObject([{ slug: 'cust-a', title: 'Renamed' }]);
    expect(lastCatalog().map((d) => d.slug)).toEqual(['pub-a']);
    expect(lastSitemapLocs()).not.toContain('https://presentation.atomai.click/cust-a/');
  });

  it("deleting a customer's last deck clears its edge key and leaves its catalog []", async () => {
    expect((await call('DELETE', '/api/v1/decks/cust-a', { token: 'owner' })).statusCode).toBe(204);
    expect(edgeMap.remove).toHaveBeenCalledWith('cust-a');
    expect(customerCatalog('acme')).toEqual([]);
  });

  it('reflects deletion in the authenticated customer catalog and public listings independently', async () => {
    edgeMap.get.mockImplementation(async key => key === 'acme' ? 'c:hash-a' : undefined);
    seedDeck({ slug: 'cust-b', headRev: 1, headVid: 'v1-cccccccc', customer: 'acme' });
    seedDeck({ slug: 'pub-b', headRev: 1, headVid: 'v1-dddddddd' });
    const catalog = '/api/v1/customers/acme/catalog';
    const owner = { token: 'owner' };
    expect((await call('GET', catalog)).statusCode).toBe(401);
    expect((await call('GET', catalog, owner)).json).toMatchObject([{ slug: 'cust-a' }, { slug: 'cust-b' }]);
    expect((await call('DELETE', '/api/v1/decks/cust-a', owner)).statusCode).toBe(204);
    expect((await call('GET', catalog, owner)).json).toEqual(customerCatalog('acme'));
    expect(customerCatalog('acme')).toMatchObject([{ slug: 'cust-b' }]);
    expect(lastCatalog().map(d => d.slug)).toEqual(['pub-a', 'pub-b']);
    expect((await call('DELETE', '/api/v1/decks/pub-a', { token: 'admin' })).statusCode).toBe(204);
    expect(lastCatalog().map(d => d.slug)).toEqual(['pub-b']);
    expect(lastSitemapLocs()).not.toContain('https://presentation.atomai.click/pub-a/');
    expect((await call('GET', catalog, owner)).json).toMatchObject([{ slug: 'cust-b' }]);
  });

  it('restoring a taken-down customer deck puts p:<customer>:<vid> and lists it again', async () => {
    await call('POST', '/api/v1/decks/cust-a/takedown', { token: 'admin', body: { hidden: true } });
    expect(customerCatalog('acme')).toEqual([]);
    await call('POST', '/api/v1/decks/cust-a/takedown', { token: 'admin', body: { hidden: false } });
    expect(edgeMap.put).toHaveBeenCalledWith('cust-a', 'p:acme:v1-bbbbbbbb');
    expect(customerCatalog('acme').map((d) => d.slug)).toEqual(['cust-a']);
  });
});

describe('GET /api/v1/me', () => {
  it('lists owned and editing decks that are not deleted, taken-down ones included', async () => {
    seedDeck({ slug: 'mine-b' });
    seedDeck({ slug: 'mine-a', takenDown: true });
    seedDeck({ slug: 'mine-gone', deleted: true });
    seedDeck({ slug: 'theirs', ownerSub: 'sub-stranger', editors: ['sub-owner'] });
    seedDeck({ slug: 'other', ownerSub: 'sub-stranger', editors: [] });
    const r = await call('GET', '/api/v1/me', { token: 'owner' });
    expect(r.statusCode).toBe(200);
    expect(r.json).toEqual({ sub: 'sub-owner', name: 'Owner', isAdmin: false, owned: ['mine-a', 'mine-b'], editing: ['theirs'] });
  });

  it('reports admins', async () => {
    expect((await call('GET', '/api/v1/me', { token: 'admin' })).json).toMatchObject({ isAdmin: true, owned: [], editing: [] });
  });
});
