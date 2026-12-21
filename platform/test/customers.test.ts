import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient, GetCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdTokenVerifier } from '../api/src/auth.js';
import type { EdgeMap } from '../api/src/edge-map.js';
import { createHandler, type FunctionUrlRequest } from '../api/src/handler.js';
import type { DeckItem } from '../api/src/store.js';
import { conditionHolds } from './fake-condition.js';

const ddb = mockClient(DynamoDBDocumentClient);
const s3 = mockClient(S3Client);

const PASSWORD = 'correct-horse-9';
const ACME = 'c:32bfded024c81120d4569ec5f00b530a8b958e303680832d0309607c3d820b25';

const USERS: Record<string, Record<string, unknown>> = {
  user: { sub: 'sub-user', name: 'User', email: 'user@x.io' },
  admin: { sub: 'sub-admin', name: 'Admin', email: 'admin@x.io', 'cognito:groups': ['admins'] },
};
const verifier: IdTokenVerifier = {
  verify: async (t) => {
    const claims = USERS[t];
    if (!claims) throw new Error('bad token');
    return claims;
  },
};

let decks: Map<string, DeckItem>;
let kvs: Map<string, string>;
let edgeMap: {
  get: ReturnType<typeof vi.fn>;
  list: ReturnType<typeof vi.fn>;
  put: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
};

function seedDeck(d: Partial<DeckItem> & { slug: string }): DeckItem {
  const item: DeckItem = {
    ownerSub: 'sub-owner',
    editors: [],
    title: d.slug,
    tags: [],
    entry: 'index.html',
    headRev: 1,
    headVid: 'v1-aaaaaaaa',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...d,
  };
  decks.set(item.slug, item);
  return item;
}

function req(method: string, path: string, token?: string, body?: unknown): FunctionUrlRequest {
  return {
    rawPath: path,
    headers: token ? { 'x-remarp-token': token } : {},
    body: body === undefined ? undefined : JSON.stringify(body),
    isBase64Encoded: false,
    requestContext: { http: { method } },
  };
}

let handle: ReturnType<typeof createHandler>;
async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await handle(req(method, path, token, body));
  return { ...res, json: res.body ? JSON.parse(res.body) : undefined };
}

const s3Put = (key: string) =>
  s3
    .commandCalls(PutObjectCommand)
    .map((c) => c.args[0].input)
    .filter((i) => i.Key === key);

beforeAll(() => {
  vi.stubEnv('AWS_REGION', 'ap-northeast-2');
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIDEXAMPLE');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret');
  vi.stubEnv('TABLE_DECKS', 'Decks');
  vi.stubEnv('TABLE_VERSIONS', 'Versions');
  vi.stubEnv('BUCKET', 'remarp-bucket');
  vi.stubEnv('BASE_URL', 'https://example.test');
});
afterAll(() => {
  vi.unstubAllEnvs();
  ddb.restore();
  s3.restore();
});
beforeEach(() => {
  vi.stubEnv('PUBLISHER_GROUP', '');
  ddb.reset();
  s3.reset();
  decks = new Map();
  kvs = new Map();
  edgeMap = {
    get: vi.fn(async (k: string) => kvs.get(k)),
    list: vi.fn(async () => [...kvs].map(([key, value]) => ({ key, value }))),
    put: vi.fn(async (k: string, v: string) => {
      kvs.set(k, v);
    }),
    remove: vi.fn(async (k: string) => {
      kvs.delete(k);
    }),
  };
  ddb.on(GetCommand).callsFake(async (input) => ({ Item: structuredClone(decks.get(input.Key.slug)) }));
  ddb.on(ScanCommand).callsFake(async (input) => ({
    Items: structuredClone(
      [...decks.values()].filter((d) => conditionHolds(d, { ...input, ConditionExpression: input.FilterExpression })),
    ),
  }));
  s3.on(PutObjectCommand).resolves({});
  handle = createHandler({ verifier, edgeMap: edgeMap satisfies EdgeMap });
});

it('restricts password-free customer discovery to publishers and admins when configured', async () => {
  vi.stubEnv('PUBLISHER_GROUP', 'publishers');
  kvs.set('acme', ACME);
  for (const path of ['/api/v1/customers', '/api/v1/customers/acme/catalog']) {
    expect((await call('GET', path, 'user')).statusCode).toBe(403);
    expect((await call('GET', path, 'admin')).statusCode).toBe(200);
  }
});

describe('authentication', () => {
  it.each([
    ['PUT', '/api/v1/admin/customers/acme'],
    ['DELETE', '/api/v1/admin/customers/acme'],
    ['GET', '/api/v1/customers'],
    ['GET', '/api/v1/customers/acme/catalog'],
  ])('%s %s without a token is 401', async (method, path) => {
    const r = await call(method, path, undefined, { password: PASSWORD });
    expect(r.statusCode).toBe(401);
    expect(r.json.code).toBe('missing_token');
  });
});

describe('PUT /api/v1/admin/customers/{customer}', () => {
  it('creates a customer from the password hash and publishes its empty catalog', async () => {
    const spies = (['log', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m));
    const r = await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: PASSWORD });
    const logged = JSON.stringify(spies.map((s) => s.mock.calls));
    spies.forEach((s) => s.mockRestore());

    expect(r.statusCode).toBe(200);
    expect(r.json).toEqual({ customer: 'acme', created: true });
    expect(edgeMap.put).toHaveBeenCalledExactlyOnceWith('acme', ACME);
    const catalog = s3Put('meta/customers/acme/catalog.json');
    expect(catalog).toHaveLength(1);
    expect(JSON.parse(String(catalog[0].Body))).toEqual([]);
    expect(catalog[0].CacheControl).toBe('private, no-store');

    expect(r.body).not.toContain(PASSWORD);
    expect(logged).not.toContain(PASSWORD);
    expect(JSON.stringify(edgeMap.put.mock.calls)).not.toContain(PASSWORD);
  });

  it('re-passwords an existing customer with created false', async () => {
    kvs.set('acme', 'c:0000');
    const r = await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: PASSWORD });
    expect(r.statusCode).toBe(200);
    expect(r.json).toEqual({ customer: 'acme', created: false });
    expect(kvs.get('acme')).toBe(ACME);
  });

  it('is 403 for a non-admin', async () => {
    const r = await call('PUT', '/api/v1/admin/customers/acme', 'user', { password: PASSWORD });
    expect(r.statusCode).toBe(403);
    expect(r.json.code).toBe('forbidden');
    expect(edgeMap.put).not.toHaveBeenCalled();
  });

  it.each([
    ['Bad_Name', 'invalid_slug'],
    ['api', 'reserved'],
    ['mac', 'reserved'],
  ])('rejects the name %s with 400 %s', async (name, code) => {
    const r = await call('PUT', `/api/v1/admin/customers/${name}`, 'admin', { password: PASSWORD });
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe(code);
    expect(edgeMap.put).not.toHaveBeenCalled();
  });

  it.each([['short'], [12345678], [undefined]])('rejects the password %s with 400 weak_password', async (password) => {
    const r = await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password });
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe('weak_password');
    expect(edgeMap.put).not.toHaveBeenCalled();
  });

  it('is 409 deck_route when a deck item, even a deleted one, has the name', async () => {
    seedDeck({ slug: 'acme', deleted: true });
    const r = await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: PASSWORD });
    expect(r.statusCode).toBe(409);
    expect(r.json.code).toBe('deck_route');
    expect(edgeMap.put).not.toHaveBeenCalled();
  });

  it('is 409 route_taken when the KVS key holds something else', async () => {
    kvs.set('acme', 's');
    const r = await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: PASSWORD });
    expect(r.statusCode).toBe(409);
    expect(r.json.code).toBe('route_taken');
    expect(r.json.error).toBe('acme is already a site path');
    expect(kvs.get('acme')).toBe('s');
  });
});

describe('DELETE /api/v1/admin/customers/{customer}', () => {
  beforeEach(() => kvs.set('acme', ACME));

  it('is 403 for a non-admin', async () => {
    const r = await call('DELETE', '/api/v1/admin/customers/acme', 'user');
    expect(r.statusCode).toBe(403);
    expect(edgeMap.remove).not.toHaveBeenCalled();
  });

  it.each([['beta'], ['Bad_Name']])('is 404 for %s, which is not a customer', async (name) => {
    kvs.set('beta', 'd:v1-aa');
    const r = await call('DELETE', `/api/v1/admin/customers/${name}`, 'admin');
    expect(r.statusCode).toBe(404);
    expect(edgeMap.remove).not.toHaveBeenCalled();
  });

  it('is 409 customer_has_decks while a taken-down deck of the customer remains', async () => {
    seedDeck({ slug: 'deck-x', customer: 'acme', takenDown: true });
    const r = await call('DELETE', '/api/v1/admin/customers/acme', 'admin');
    expect(r.statusCode).toBe(409);
    expect(r.json.code).toBe('customer_has_decks');
    expect(r.json.error).toBe('acme still has decks (taken-down ones included)');
    expect(kvs.get('acme')).toBe(ACME);
  });

  it('removes the key when only deleted decks or other customers remain', async () => {
    seedDeck({ slug: 'deck-x', customer: 'acme', deleted: true });
    seedDeck({ slug: 'deck-y', customer: 'beta' });
    const r = await call('DELETE', '/api/v1/admin/customers/acme', 'admin');
    expect(r.statusCode).toBe(204);
    expect(r.body).toBeUndefined();
    expect(edgeMap.remove).toHaveBeenCalledExactlyOnceWith('acme');
    expect(s3Put('meta/customers/acme/logo.json')[0].Body).toBe('null');
    expect(kvs.has('acme')).toBe(false);
  });
});

it('authorizes the customer library before reading metadata and shows only live groups', async () => {
  vi.stubEnv('PUBLISHER_GROUP', 'publishers');
  for (const name of ['acme', 'beta', 'empty']) kvs.set(name, ACME);
  seedDeck({ slug: 'one', customer: 'acme' });
  seedDeck({ slug: 'two', customer: 'beta' });
  seedDeck({ slug: 'hidden', customer: 'empty', takenDown: true });
  seedDeck({ slug: 'public' });
  const { GetObjectCommand } = await import('@aws-sdk/client-s3');
  s3.on(GetObjectCommand).callsFake(async input => {
    if (input.Key === 'meta/customers/acme/logo.json') {
      return { Body: { transformToString: async () => JSON.stringify({ displayName: '고객 A', poster: 'art' }) } };
    }
    throw Object.assign(new Error(), { name: 'NoSuchKey' });
  });
  const path = '/api/v1/customer-library';
  expect((await call('GET', path, 'user')).statusCode).toBe(403);
  expect(edgeMap.list).not.toHaveBeenCalled();
  const result = await call('GET', path, 'admin');
  expect(result.json.groups).toEqual([
    { name: 'acme', displayName: '고객 A', entries: [expect.objectContaining({ slug: 'one' })] },
    { name: 'beta', displayName: 'beta', entries: [expect.objectContaining({ slug: 'two' })] },
  ]);
  expect(result.body).not.toContain('ownerSub');
});

describe('GET /api/v1/customers', () => {
  it('lists customers by name with their live catalog size and never a hash', async () => {
    kvs.set('beta', 'c:6b3aecc4658c9bcd22cb74d4836755b8444efbd07517d84675a0db8311aef8a0');
    kvs.set('acme', ACME);
    kvs.set('deck-p', 'd:v1-aa');
    seedDeck({ slug: 'a-one', customer: 'acme' });
    seedDeck({ slug: 'a-two', customer: 'acme' });
    seedDeck({ slug: 'a-down', customer: 'acme', takenDown: true });
    seedDeck({ slug: 'a-draft', customer: 'acme', headRev: 0, headVid: undefined });
    seedDeck({ slug: 'deck-p' });
    const r = await call('GET', '/api/v1/customers', 'user');
    expect(r.statusCode).toBe(200);
    expect(r.json).toEqual({
      customers: [
        { name: 'acme', decks: 2 },
        { name: 'beta', decks: 0 },
      ],
    });
    expect(r.body).not.toContain('c:');
    expect(r.body).not.toContain('32bfded0');
  });
});

describe('GET /api/v1/customers/{customer}/catalog', () => {
  it('returns the catalog entries of a customer as a bare array', async () => {
    kvs.set('acme', ACME);
    seedDeck({ slug: 'a-one', customer: 'acme', date: '2026-11-01' });
    seedDeck({ slug: 'a-two', customer: 'acme', date: '2026-12-01' });
    seedDeck({ slug: 'deck-p' });
    const r = await call('GET', '/api/v1/customers/acme/catalog', 'user');
    expect(r.statusCode).toBe(200);
    expect(Array.isArray(r.json)).toBe(true);
    expect(r.json.map((e: { slug: string }) => e.slug)).toEqual(['a-two', 'a-one']);
    expect(r.json[0]).not.toHaveProperty('customer');
    expect(r.json[0]).not.toHaveProperty('ownerSub');
  });

  it.each([['beta'], ['nobody'], ['Bad_Name']])('is 404 for %s, which is not a customer', async (name) => {
    kvs.set('beta', 'd:v1-aa');
    const r = await call('GET', `/api/v1/customers/${name}/catalog`, 'user');
    expect(r.statusCode).toBe(404);
    expect(r.json.code).toBe('not_found');
  });
});
