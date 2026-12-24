import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import {
  CloudFrontKeyValueStoreClient,
  ConflictException,
  DescribeKeyValueStoreCommand,
  ListKeysCommand,
  PutKeyCommand,
} from '@aws-sdk/client-cloudfront-keyvaluestore';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { CopyObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { EncryptCommand, KMSClient } from '@aws-sdk/client-kms';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { IdTokenVerifier } from '../api/src/auth.js';
import { createEdgeMap, type EdgeMap } from '../api/src/edge-map.js';
import { createHandler, type FunctionUrlRequest } from '../api/src/handler.js';
import type { DeckItem, VersionItem } from '../api/src/store.js';
import { cliLoopback } from './cli-loopback.js';
import { conditionHolds } from './fake-condition.js';

const ddb = mockClient(DynamoDBDocumentClient);
const s3 = mockClient(S3Client);
const kvsClient = mockClient(CloudFrontKeyValueStoreClient);

const USERS: Record<string, Record<string, unknown>> = {
  owner: { sub: 'sub-owner', name: 'Owner', email: 'owner@x.io' },
  editor: { sub: 'sub-editor', name: 'Editor', email: 'editor@x.io' },
  stranger: { sub: 'sub-stranger', name: 'Stranger', email: 'stranger@x.io' },
  publisher: { sub: 'sub-owner', name: 'Owner', email: 'owner@x.io', 'cognito:groups': ['publishers'] },
  admin: { sub: 'sub-admin', name: 'Admin', email: 'admin@x.io', 'cognito:groups': ['admins'] },
};
const verifier: IdTokenVerifier = {
  verify: async (t) => {
    const claims = USERS[t];
    if (!claims) throw new Error('bad token');
    return claims;
  },
};

const BUCKET = 'remarp-bucket';
const MB = 1024 * 1024;
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

// In-memory tables and bucket behind the mocked clients.
let decks: Map<string, DeckItem>;
let versions: VersionItem[];
let objects: Map<string, { body: string; size: number }>;
let edgeMap: EdgeMap & { put: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> };
let kvs: Map<string, string>;
// Runs at the start of the next TransactWriteCommand: simulates a request that raced the commit.
let beforeTransact: (() => Promise<void>) | undefined;

const putBlob = (body: string, size = Buffer.byteLength(body)) => {
  const h = sha(body);
  objects.set(`blobs/${h}`, { body, size });
  return h;
};

const canceled = (codes: string[]) =>
  new TransactionCanceledException({
    message: 'Transaction cancelled',
    $metadata: {},
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

function installFakes() {
  const drafts = new Map();
  const draftId = (d: Record<string, string>) => d.ownerSub + '/' + d.slug;
  ddb.on(PutCommand).callsFake(async input => {
    if (input.TableName === 'Decks') {
      decks.set(input.Item.slug, input.Item);
      return {};
    }
    const id = draftId(input.Item);
    const previous = drafts.get(id);
    if (previous?.revision !== input.ExpressionAttributeValues?.[':prior'] ||
        (previous && Boolean(previous.publicPath) !== Boolean(input.Item.publicPath))) {
      throw Object.assign(new Error('conflict'), { name: 'ConditionalCheckFailedException' });
    }
    drafts.set(id, input.Item);
    return {};
  });
  ddb.on(GetCommand).callsFake(async (input) => {
    if (input.TableName === 'Drafts') return { Item: drafts.get(draftId(input.Key)) };
    if (input.TableName === 'Decks') return { Item: structuredClone(decks.get(input.Key.slug)) };
    return { Item: structuredClone(versions.find((v) => v.slug === input.Key.slug && v.rev === input.Key.rev)) };
  });
  ddb.on(QueryCommand).callsFake(async (input) => {
    const vals = input.ExpressionAttributeValues;
    if (input.TableName === 'Drafts') {
      return { Items: [...drafts.values()].filter(d => d.ownerSub === vals[':owner'])
        .map(({ slug, title, revision, updatedAt }) => ({ slug, title, revision, updatedAt })) };
    }
    let items = versions.filter((v) => v.slug === vals[':slug']);
    if (vals[':requestId'] !== undefined) items = items.filter((v) => v.requestId === vals[':requestId']);
    return { Items: structuredClone(items) };
  });
  ddb.on(ScanCommand).callsFake(async (input) => ({
    Items: structuredClone(
      [...decks.values()].filter((d) => conditionHolds(d, { ...input, ConditionExpression: input.FilterExpression })),
    ),
  }));
  ddb.on(UpdateCommand).callsFake(async (input) => {
    const cur = decks.get(input.Key.slug);
    if (!cur) throw Object.assign(new Error('ccf'), { name: 'ConditionalCheckFailedException' });
    if (!conditionHolds(cur, input)) {
      throw Object.assign(new Error('ccf'), { name: 'ConditionalCheckFailedException', Item: structuredClone(cur) });
    }
    const next = applySet(cur, input);
    decks.set(cur.slug, next);
    return { Attributes: structuredClone(next) };
  });
  let folderCount = 0;
  ddb.on(TransactWriteCommand).callsFake(async (input) => {
    const [{ Put: put }, { Update: update }] = input.TransactItems;
    if (put.TableName === 'Drafts') {
      const id = draftId(put.Item);
      const full = folderCount >= update.ExpressionAttributeValues[':limit'];
      if (drafts.has(id) || full) {
        throw canceled([drafts.has(id) ? 'ConditionalCheckFailed' : 'None', full ? 'ConditionalCheckFailed' : 'None']);
      }
      drafts.set(id, put.Item);
      folderCount++;
      return {};
    }
    const race = beforeTransact;
    beforeTransact = undefined;
    await race?.();
    const putOk = !versions.some((v) => v.slug === put.Item.slug && v.rev === put.Item.rev);
    const deckPut = input.TransactItems[1].Put;
    if (deckPut) {
      const draftUpdate = input.TransactItems[2].Update;
      const draft = drafts.get(draftId(draftUpdate.Key));
      const folder = input.TransactItems[3]?.Put.Item;
      const checks = [
        putOk, !decks.has(deckPut.Item.slug),
        draft?.publicPath && draft.revision === draftUpdate.ExpressionAttributeValues[':revision'] &&
          draft.pathRequestId === draftUpdate.ExpressionAttributeValues[':request'],
        !folder || !drafts.has(draftId(folder)),
        !folder || folderCount < input.TransactItems[4].Update.ExpressionAttributeValues[':limit'],
      ];
      if (!checks.every(Boolean)) throw canceled(checks.map(ok => ok ? 'None' : 'ConditionalCheckFailed'));
      versions.push(structuredClone(put.Item));
      decks.set(deckPut.Item.slug, structuredClone(deckPut.Item));
      delete draft.publicPath;
      if (folder) {
        drafts.set(draftId(folder), folder);
        folderCount++;
      }
      return {};
    }
    const cur = decks.get(update.Key.slug);
    const updateOk = cur !== undefined && conditionHolds(cur, update);
    if (!putOk || !updateOk) {
      throw canceled([putOk ? 'None' : 'ConditionalCheckFailed', updateOk ? 'None' : 'ConditionalCheckFailed']);
    }
    versions.push(structuredClone(put.Item));
    decks.set(cur.slug, applySet(cur, update));
    return {};
  });
  s3.on(HeadObjectCommand).callsFake(async (input) => {
    const o = objects.get(input.Key);
    if (!o) throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
    return { ContentLength: o.size, ETag: sha(o.body) };
  });
  s3.on(CopyObjectCommand).callsFake(async (input) => {
    const src = decodeURIComponent(String(input.CopySource).slice(BUCKET.length + 1));
    const o = objects.get(src);
    if (!o) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
    objects.set(input.Key, o);
    return {};
  });
  s3.on(PutObjectCommand).callsFake(async (input) => {
    if (input.IfNoneMatch === '*' && objects.has(input.Key)) {
      throw Object.assign(new Error('PreconditionFailed'), { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } });
    }
    objects.set(input.Key, { body: String(input.Body), size: Buffer.byteLength(String(input.Body)) });
    return {};
  });
  s3.on(GetObjectCommand).callsFake(async (input) => {
    const o = objects.get(input.Key);
    if (!o) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
    return { ETag: '"fixture-etag"', Body: { transformToString: async () => o.body, transformToByteArray: async () => Buffer.from(o.body) } };
  });
}

function applySet(cur: DeckItem, input: Record<string, any>): DeckItem {
  const next: Record<string, unknown> = { ...cur };
  const [set, remove = ''] = String(input.UpdateExpression).replace(/^SET /, '').split(' REMOVE ');
  for (const [, n, v] of set.matchAll(/(#\w+) = (:\w+)/g)) {
    next[input.ExpressionAttributeNames[n]] = input.ExpressionAttributeValues[v];
  }
  for (const [n] of remove.matchAll(/#\w+/g)) delete next[input.ExpressionAttributeNames[n]];
  // SAFETY: the fake only applies SETs and REMOVEs that store.ts builds from DeckItem fields.
  return next as DeckItem;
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

function req(method: string, path: string, token: string | undefined, body: unknown): FunctionUrlRequest {
  return {
    rawPath: path,
    headers: token ? { 'x-remarp-token': token } : {},
    body: JSON.stringify(body),
    isBase64Encoded: false,
    requestContext: { http: { method } },
  };
}

let handle: ReturnType<typeof createHandler>;
async function call(path: string, token: string | undefined, body: unknown) {
  const res = await handle(req('POST', path, token, body));
  return { ...res, json: res.body ? JSON.parse(res.body) : undefined };
}
const uploads = (body: unknown, token = 'owner', slug = 'deck-a') => call(`/api/v1/decks/${slug}/uploads`, token, body);
const commit = (body: unknown, token = 'owner', slug = 'deck-a') => call(`/api/v1/decks/${slug}/versions`, token, body);

const RID_A = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const RID_B = 'ffeeddcc-bbaa-4999-8888-777766665555';

const copies = () => s3.commandCalls(CopyObjectCommand).map((c) => c.args[0].input);
const puts = (key: string) => s3.commandCalls(PutObjectCommand).filter((c) => c.args[0].input.Key === key);

/** Seeds blobs for a small deck and returns the commit file list. */
function deckFiles() {
  return [
    { path: 'index.html', sha256: putBlob('<html>index</html>') },
    { path: 'common/theme.css', sha256: putBlob('body{}') },
    { path: '01-intro.html', sha256: putBlob('<html>intro</html>') },
  ];
}

beforeAll(() => {
  vi.stubEnv('AWS_REGION', 'ap-northeast-2');
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIDEXAMPLE');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret');
  vi.stubEnv('TABLE_DECKS', 'Decks');
  vi.stubEnv('TABLE_DRAFTS', 'Drafts');
  vi.stubEnv('TABLE_VERSIONS', 'Versions');
  vi.stubEnv('BUCKET', BUCKET);
});
afterAll(() => {
  vi.unstubAllEnvs();
  ddb.restore();
  s3.restore();
  kvsClient.restore();
});
beforeEach(() => {
  ddb.reset();
  s3.reset();
  kvsClient.reset();
  for (const k of ['PUBLISHER_GROUP', 'MAX_FILES', 'MAX_FILE_BYTES', 'MAX_VERSION_BYTES', 'BASE_URL']) vi.stubEnv(k, '');
  decks = new Map();
  versions = [];
  objects = new Map();
  kvs = new Map();
  beforeTransact = undefined;
  edgeMap = {
    get: vi.fn(async () => undefined),
    list: vi.fn(async () => []),
    put: vi.fn(async (k: string, v: string) => void kvs.set(k, v)),
    remove: vi.fn(async (k: string) => void kvs.delete(k)),
  };
  installFakes();
  handle = createHandler({ verifier, edgeMap });
});

describe('POST /api/v1/decks/{slug}/uploads', () => {
  it('returns presigned PUTs only for missing blobs, one per hash', async () => {
    seedDeck({ slug: 'deck-a' });
    const have = putBlob('present');
    const missing = sha('missing');
    const r = await uploads({
      files: [
        { path: 'a.html', sha256: have, size: 7 },
        { path: 'b.html', sha256: missing, size: 7 },
        { path: 'c/b-copy.html', sha256: missing, size: 7 },
      ],
    });
    expect(r.statusCode).toBe(200);
    expect(r.json.uploads).toHaveLength(1);
    const [u] = r.json.uploads;
    expect(u.sha256).toBe(missing);
    const checksum = Buffer.from(missing, 'hex').toString('base64');
    expect(u.headers).toEqual({ 'x-amz-checksum-sha256': checksum });
    const url = new URL(u.url);
    expect(`${url.host}${url.pathname}`).toBe(`${BUCKET}.s3.ap-northeast-2.amazonaws.com/blobs/${missing}`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
    // Signed headers, not query params: S3 rejects a body whose hash or length differ.
    expect(url.searchParams.get('X-Amz-SignedHeaders')?.split(';')).toEqual(
      expect.arrayContaining(['content-length', 'x-amz-checksum-sha256']),
    );
  });

  it('answers 413 for 2,001 files without touching S3', async () => {
    seedDeck({ slug: 'deck-a' });
    const files = Array.from({ length: 2001 }, (_, i) => ({ path: `f${i}.txt`, sha256: sha(String(i)), size: 1 }));
    const r = await uploads({ files });
    expect(r.statusCode).toBe(413);
    expect(r.json.code).toBe('too_large');
    expect(s3.commandCalls(HeadObjectCommand)).toHaveLength(0);
  });

  it('answers 413 for a file over 100 MB or a version over 1 GB', async () => {
    seedDeck({ slug: 'deck-a' });
    const big = await uploads({ files: [{ path: 'a.mp4', sha256: sha('a'), size: 100 * MB + 1 }] });
    expect(big.statusCode).toBe(413);
    const many = Array.from({ length: 11 }, (_, i) => ({ path: `m${i}.mp4`, sha256: sha(String(i)), size: 100 * MB }));
    expect((await uploads({ files: many })).statusCode).toBe(413);
  });

  it('reads the limits from env', async () => {
    seedDeck({ slug: 'deck-a' });
    vi.stubEnv('MAX_FILES', '2');
    const files = ['a', 'b', 'c'].map((x) => ({ path: `${x}.txt`, sha256: sha(x), size: 1 }));
    expect((await uploads({ files })).statusCode).toBe(413);
  });

  it('rejects bad paths and hashes', async () => {
    seedDeck({ slug: 'deck-a' });
    const r = await uploads({ files: [{ path: '../x', sha256: sha('x'), size: 1 }] });
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe('bad_path');
    const h = await uploads({ files: [{ path: 'x', sha256: 'ABC', size: 1 }] });
    expect(h.json.code).toBe('bad_request');
    const s = await uploads({ files: [{ path: 'x', sha256: sha('x'), size: -1 }] });
    expect(s.json.code).toBe('bad_request');
  });

  it('is limited to owners and editors of a live deck', async () => {
    seedDeck({ slug: 'deck-a' });
    const body = { files: [{ path: 'a.html', sha256: sha('a'), size: 1 }] };
    expect((await uploads(body, 'editor')).statusCode).toBe(200);
    expect((await uploads(body, 'stranger')).statusCode).toBe(403);
    seedDeck({ slug: 'deck-t', takenDown: true });
    expect((await uploads(body, 'owner', 'deck-t')).json.code).toBe('taken_down');
    seedDeck({ slug: 'deck-d', deleted: true });
    expect((await uploads(body, 'owner', 'deck-d')).statusCode).toBe(404);
  });
});

describe('POST /api/v1/decks/{slug}/versions', () => {
  it.each(['common/slide-framework.js', '_fw/4.0/remarp.js'])(
    'adds the viewer only to the serving copy of %s on direct publication and restore',
    async (path) => {
      seedDeck({ slug: 'deck-a', customer: 'acme' });
      vi.mocked(edgeMap.list).mockResolvedValue([{ key: 'acme', value: 'c:hash-a' }]);
      const source = 'class SlideFramework {}';
      const file = { path, sha256: sha(source) };
      const pending = await uploads({ files: [{ ...file, size: source.length }] });
      expect(pending.json.uploads[0].sha256).toBe(file.sha256);
      putBlob(source);
      const request = { baseRev: 0, requestId: RID_A, files: [file] };
      const first = await commit(request);
      expect(first.statusCode).toBe(201);
      const key = `decks/deck-a/${first.json.vid}/${path}`;
      const viewer = readFileSync(new URL('../api/src/mobile-viewer.js.txt', import.meta.url), 'utf8');
      const served = source + '\n/* remarp mobile viewer sha256: ' + sha(viewer) + ' */\n' + viewer;
      expect(objects.get(key)?.body).toBe(served);
      expect(puts(key)[0].args[0].input).toMatchObject({
        CacheControl: 'private, no-store', ContentType: 'application/javascript; charset=utf-8',
      });
      const manifest = objects.get(`manifests/deck-a/${first.json.vid}.json`)!.body;
      expect(JSON.parse(manifest)).toEqual([{ ...file, size: source.length }]);
      expect(versions[0]).toMatchObject({ bytes: source.length, contentHash: sha(manifest) });
      const download = await handle(req('GET', '/api/v1/decks/deck-a/files', 'owner', undefined));
      const [pulled] = JSON.parse(download.body!).files;
      expect(new URL(pulled.url).pathname).toBe('/blobs/' + file.sha256);
      expect(objects.get('blobs/' + pulled.sha256)?.body).toBe(source);
      expect((await commit(request)).statusCode).toBe(200);
      expect(puts(key)).toHaveLength(1);
      const restored = await commit({ baseRev: 1, requestId: RID_B, files: JSON.parse(manifest) });
      expect(restored.json.rev).toBe(2);
      expect(objects.get(`decks/deck-a/${restored.json.vid}/${path}`)?.body).toBe(served);
      expect(kvs.get('deck-a')).toBe('p:acme:' + restored.json.vid);
    },
  );

  it('avoids duplicate viewers and passes the dashboard HTML through byte for byte', async () => {
    seedDeck({ slug: 'deck-a' });
    const html = '<html data-rp-web-slides="1"><section>Text</section></html>';
    const page = { path: 'index.html', sha256: putBlob(html) };
    const path = 'common/slide-framework.js';
    const first = await commit({ baseRev: 0, requestId: RID_A, files: [page] });
    expect(objects.get(`decks/deck-a/${first.json.vid}/index.html`)?.body).toBe(html);
    const previous = 'class SlideFramework {}\n/* remarp mobile viewer sha256: ' + sha('old') + ' */\nold';
    const result = await commit({ baseRev: 1, requestId: RID_B, files: [{ path, sha256: putBlob(previous) }] });
    const runtime = objects.get(`decks/deck-a/${result.json.vid}/${path}`)!.body;
    expect(runtime.match(/remarp mobile viewer sha256:/g)).toHaveLength(1);
    expect(runtime).toContain('--mobile-scale');
    expect(objects.get('blobs/' + sha(previous))?.body).toBe(previous);
  });

  it('commits a version: copies, manifest, records, route, sitemap and catalog', async () => {
    seedDeck({ slug: 'deck-a' });
    seedDeck({ slug: 'other', headRev: 1, headVid: 'v1-00000000' });
    objects.set('manifests/other/v1-00000000.json', {
      body: JSON.stringify([{ path: 'index.html', sha256: sha('o'), size: 1 }]),
      size: 1,
    });
    const files = deckFiles();
    const r = await commit({ baseRev: 0, requestId: RID_A, files });
    expect(r.statusCode).toBe(201);
    const vid = 'v1-0a1b2c3d';
    expect(r.json).toEqual({ rev: 1, vid });

    const byPath = Object.fromEntries(copies().map((c) => [c.Key, c]));
    expect(byPath[`decks/deck-a/${vid}/common/theme.css`]).toMatchObject({
      Bucket: BUCKET,
      CopySource: `${BUCKET}/blobs/${files[1].sha256}`,
      MetadataDirective: 'REPLACE',
      ContentType: 'text/css; charset=utf-8',
      CacheControl: 'public, max-age=0, must-revalidate, s-maxage=31536000',
    });
    expect(byPath[`decks/deck-a/${vid}/index.html`].ContentType).toBe('text/html; charset=utf-8');
    expect(copies()).toHaveLength(3);
    expect(copies().every((c) => c.CacheControl === 'public, max-age=0, must-revalidate, s-maxage=31536000')).toBe(true);

    const [manifestPut] = puts(`manifests/deck-a/${vid}.json`);
    expect(manifestPut.args[0].input.ContentType).toBe('application/json');
    const manifestBody = String(manifestPut.args[0].input.Body);
    expect(JSON.parse(manifestBody).map((e: { path: string }) => e.path)).toEqual([
      '01-intro.html',
      'common/theme.css',
      'index.html',
    ]);
    expect(JSON.parse(manifestBody)[1]).toEqual({ path: 'common/theme.css', sha256: files[1].sha256, size: 6 });

    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({
      slug: 'deck-a',
      rev: 1,
      vid,
      requestId: RID_A,
      createdBy: 'sub-owner',
      fileCount: 3,
      bytes: Buffer.byteLength('<html>index</html>body{}<html>intro</html>'),
      contentHash: sha(manifestBody),
    });
    expect(decks.get('deck-a')).toMatchObject({ headRev: 1, headVid: vid });
    expect(kvs.get('deck-a')).toBe(`d:${vid}`);

    const [sitemap] = puts('meta/sitemap.xml');
    expect(sitemap.args[0].input).toMatchObject({ ContentType: 'application/xml', CacheControl: 'public, max-age=300' });
    const xml = String(sitemap.args[0].input.Body);
    expect([...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1])).toEqual([
      'https://presentation.atomai.click/',
      'https://presentation.atomai.click/deck-a/',
      'https://presentation.atomai.click/other/',
    ]);
    const catalog = JSON.parse(String(puts('meta/catalog.json').at(-1)!.args[0].input.Body));
    expect(catalog.map((e: { slug: string }) => e.slug)).toEqual(['deck-a', 'other']);
  });

  it('routes a customer deck as p:<customer>:<vid> and lists it only in its customer catalog', async () => {
    vi.mocked(edgeMap.list).mockResolvedValue([{ key: 'acme', value: 'c:hash-a' }]);
    seedDeck({ slug: 'deck-a', customer: 'acme' });
    const r = await commit({ baseRev: 0, requestId: RID_A, files: deckFiles() });
    expect(r.statusCode).toBe(201);
    expect(kvs.get('deck-a')).toBe(`p:acme:${r.json.vid}`);
    expect(copies()).toHaveLength(3);
    expect(copies().every((c) => c.CacheControl === 'private, no-store')).toBe(true);
    expect(JSON.parse(String(puts('meta/catalog.json')[0].args[0].input.Body))).toEqual([]);
    expect(String(puts('meta/sitemap.xml')[0].args[0].input.Body)).not.toContain('deck-a');
    const [acme] = puts('meta/customers/acme/catalog.json');
    expect(acme.args[0].input.CacheControl).toBe('private, no-store');
    expect(JSON.parse(String(acme.args[0].input.Body)).map((e: { slug: string }) => e.slug)).toEqual(['deck-a']);
  });

  it('uses BASE_URL for the sitemap', async () => {
    vi.stubEnv('BASE_URL', 'https://example.test/');
    seedDeck({ slug: 'deck-a' });
    await commit({ baseRev: 0, requestId: RID_A, files: deckFiles() });
    expect(String(puts('meta/sitemap.xml')[0].args[0].input.Body)).toContain('<loc>https://example.test/deck-a/</loc>');
  });

  it('URL-encodes the copy source key', async () => {
    seedDeck({ slug: 'deck-a' });
    const h = putBlob('x');
    await commit({ baseRev: 0, requestId: RID_A, files: [{ path: '소개.html', sha256: h }] });
    expect(copies()[0]).toMatchObject({ CopySource: `${BUCKET}/blobs/${h}`, Key: 'decks/deck-a/v1-0a1b2c3d/소개.html' });
  });

  it('applies metadata from _presentation.md', async () => {
    seedDeck({ slug: 'deck-a' });
    const files = [...deckFiles(), { path: '_presentation.md', sha256: putBlob(fixture('claude-code-fsi._presentation.md')) }];
    expect((await commit({ baseRev: 0, requestId: RID_A, files })).statusCode).toBe(201);
    expect(decks.get('deck-a')).toMatchObject({
      title: 'Claude Code for FSI: 5호망 단말에서 AI 코딩 에이전트를 안전하게',
      duration: 90,
      level: 300,
      lang: 'ko',
      date: '2026-10-19',
      headRev: 1,
    });
    expect(decks.get('deck-a')!.tags.length).toBeGreaterThan(1);
  });

  it('removes metadata fields that a newer _presentation.md no longer sets', async () => {
    seedDeck({ slug: 'deck-a' });
    const md = (extra: string) => putBlob(`---\nremarp: true\ntitle: Deck\n${extra}---\n`);
    const full = md('description: Old\nevent: Summit\ndate: 2026-10-19\nduration: 90\n');
    await commit({ baseRev: 0, requestId: RID_A, files: [{ path: '_presentation.md', sha256: full }] });
    expect(decks.get('deck-a')).toMatchObject({ description: 'Old', event: 'Summit', date: '2026-10-19', duration: 90 });
    await commit({ baseRev: 1, requestId: RID_B, files: [{ path: '_presentation.md', sha256: md('duration: 60\n') }] });
    const deck = decks.get('deck-a')!;
    expect(deck).toMatchObject({ title: 'Deck', duration: 60, headRev: 2 });
    for (const k of ['description', 'event', 'date', 'level', 'lang']) expect(deck).not.toHaveProperty(k);
  });

  it('keeps the stored title when _presentation.md has none', async () => {
    seedDeck({ slug: 'deck-a', title: 'Kept' });
    const files = [{ path: '_presentation.md', sha256: putBlob('---\nremarp: true\n---\n') }];
    expect((await commit({ baseRev: 0, requestId: RID_A, files })).statusCode).toBe(201);
    expect(decks.get('deck-a')!.title).toBe('Kept');
  });

  it('leaves metadata alone when _presentation.md has no remarp front matter', async () => {
    seedDeck({ slug: 'deck-a', title: 'Kept' });
    const files = [{ path: '_presentation.md', sha256: putBlob('# plain notes') }];
    expect((await commit({ baseRev: 0, requestId: RID_A, files })).statusCode).toBe(201);
    expect(decks.get('deck-a')!.title).toBe('Kept');
  });

  it('answers 200 with the same version for a repeated requestId and copies nothing new', async () => {
    seedDeck({ slug: 'deck-a' });
    const body = { baseRev: 0, requestId: RID_A, files: deckFiles() };
    const first = await commit(body);
    const copied = copies().length;
    const again = await commit(body);
    expect(again.statusCode).toBe(200);
    expect(again.json).toEqual(first.json);
    expect(copies()).toHaveLength(copied);
    expect(versions).toHaveLength(1);
    // The repeat still reconciles the route.
    expect(edgeMap.put).toHaveBeenCalledTimes(2);
  });

  it('matches requestIds case-insensitively and keeps the vid lowercase', async () => {
    seedDeck({ slug: 'deck-a' });
    const files = deckFiles();
    const r = await commit({ baseRev: 0, requestId: RID_A.toUpperCase(), files });
    expect(r.json.vid).toBe('v1-0a1b2c3d');
    expect((await commit({ baseRev: 0, requestId: RID_A, files })).statusCode).toBe(200);
  });

  it('finishes the post-commit steps on a retry after the route step failed', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    seedDeck({ slug: 'deck-a' });
    edgeMap.put.mockRejectedValueOnce(new Error('kvs down'));
    const body = { baseRev: 0, requestId: RID_A, files: deckFiles() };
    expect((await commit(body)).statusCode).toBe(500);
    expect(puts('meta/sitemap.xml')).toHaveLength(0);
    const copied = copies().length;
    const retry = await commit(body);
    expect(retry.statusCode).toBe(200);
    expect(kvs.get('deck-a')).toBe('d:v1-0a1b2c3d');
    expect(puts('meta/sitemap.xml')).toHaveLength(1);
    expect(copies()).toHaveLength(copied);
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });

  it('does not re-apply metadata when repeating a version that is no longer head', async () => {
    seedDeck({ slug: 'deck-a' });
    const md = (title: string) => putBlob(`---\nremarp: true\ntitle: ${title}\n---\n`);
    const a = { baseRev: 0, requestId: RID_A, files: [{ path: '_presentation.md', sha256: md('First') }] };
    await commit(a);
    await commit({ baseRev: 1, requestId: RID_B, files: [{ path: '_presentation.md', sha256: md('Second') }] });
    expect((await commit(a)).statusCode).toBe(200);
    expect(decks.get('deck-a')).toMatchObject({ title: 'Second', headRev: 2 });
    expect(kvs.get('deck-a')).toBe('d:v2-ffeeddcc');
  });

  it('answers 409 stale_base with the head rev when baseRev is behind', async () => {
    seedDeck({ slug: 'deck-a', headRev: 1, headVid: 'v1-00000000' });
    const r = await commit({ baseRev: 0, requestId: RID_A, files: deckFiles() });
    expect(r.statusCode).toBe(409);
    expect(r.json).toMatchObject({ code: 'stale_base', headRev: 1 });
    expect(copies()).toHaveLength(0);
  });

  it('lets only one of two commits on the same base win; the loser never routes', async () => {
    seedDeck({ slug: 'deck-a' });
    const files = deckFiles();
    let winner: Awaited<ReturnType<typeof commit>> | undefined;
    beforeTransact = async () => {
      winner = await commit({ baseRev: 0, requestId: RID_B, files });
    };
    const loser = await commit({ baseRev: 0, requestId: RID_A, files });
    expect(winner!.statusCode).toBe(201);
    expect(winner!.json.vid).toBe('v1-ffeeddcc');
    expect(loser.statusCode).toBe(409);
    expect(loser.json).toMatchObject({ code: 'stale_base', headRev: 1 });
    expect(edgeMap.put.mock.calls).toEqual([['deck-a', 'd:v1-ffeeddcc']]);
    expect(kvs.get('deck-a')).toBe('d:v1-ffeeddcc');
    const prefixCount = (vid: string) => copies().filter((c) => c.Key!.startsWith(`decks/deck-a/${vid}/`)).length;
    expect(prefixCount('v1-ffeeddcc')).toBe(files.length);
    expect(prefixCount('v1-0a1b2c3d')).toBe(files.length);
    expect(versions.map((v) => v.requestId)).toEqual([RID_B]);
  });

  // Shares the first 8 hex with RID_A, so both commit to vid v1-0a1b2c3d.
  const RID_C = '0a1b2c3d-aaaa-4bbb-9ccc-dddddddddddd';
  const prefixCopies = (vid: string) => copies().filter((c) => c.Key!.startsWith(`decks/deck-a/${vid}/`));

  it('refuses a colliding vid with different files before copying anything (409 vid_collision)', async () => {
    seedDeck({ slug: 'deck-a' });
    const files = deckFiles();
    const other = [{ path: 'index.html', sha256: putBlob('<html>other</html>') }];
    let collided: Awaited<ReturnType<typeof commit>> | undefined;
    let copiesBefore = 0;
    beforeTransact = async () => {
      copiesBefore = copies().length;
      collided = await commit({ baseRev: 0, requestId: RID_C, files: other });
    };
    const winner = await commit({ baseRev: 0, requestId: RID_A, files });
    expect(collided!.statusCode).toBe(409);
    expect(collided!.json.code).toBe('vid_collision');
    expect(copies()).toHaveLength(copiesBefore);
    expect(winner.statusCode).toBe(201);
    expect(winner.json.vid).toBe('v1-0a1b2c3d');
    expect(prefixCopies('v1-0a1b2c3d')).toHaveLength(files.length);
    const stored = JSON.parse(objects.get('manifests/deck-a/v1-0a1b2c3d.json')!.body);
    expect(stored.map((e: { sha256: string }) => e.sha256).sort()).toEqual(files.map((f) => f.sha256).sort());
    expect(sha(objects.get('manifests/deck-a/v1-0a1b2c3d.json')!.body)).toBe(versions[0].contentHash);
  });

  it('lets identical content under a colliding vid proceed', async () => {
    seedDeck({ slug: 'deck-a' });
    const files = deckFiles();
    let same: Awaited<ReturnType<typeof commit>> | undefined;
    beforeTransact = async () => {
      same = await commit({ baseRev: 0, requestId: RID_C, files });
    };
    const first = await commit({ baseRev: 0, requestId: RID_A, files });
    expect(same!.statusCode).toBe(201);
    expect(same!.json.vid).toBe('v1-0a1b2c3d');
    expect(first.statusCode).toBe(409);
    expect(first.json.code).toBe('stale_base');
    expect(kvs.get('deck-a')).toBe('d:v1-0a1b2c3d');
  });

  it('lets a same-requestId retry proceed after its manifest claim succeeded', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    seedDeck({ slug: 'deck-a' });
    s3.on(CopyObjectCommand).rejectsOnce(new Error('copy failed'));
    const body = { baseRev: 0, requestId: RID_A, files: deckFiles() };
    expect((await commit(body)).statusCode).toBe(500);
    expect(objects.has('manifests/deck-a/v1-0a1b2c3d.json')).toBe(true);
    installFakes();
    const retry = await commit(body);
    expect(retry.statusCode).toBe(201);
    expect(retry.json).toEqual({ rev: 1, vid: 'v1-0a1b2c3d' });
    log.mockRestore();
  });

  it('answers 200 when a duplicate in-flight request with the same requestId wins the transaction', async () => {
    seedDeck({ slug: 'deck-a' });
    const body = { baseRev: 0, requestId: RID_A, files: deckFiles() };
    let inner: Awaited<ReturnType<typeof commit>> | undefined;
    beforeTransact = async () => {
      inner = await commit(body);
    };
    const outer = await commit(body);
    expect(inner!.statusCode).toBe(201);
    expect(outer.statusCode).toBe(200);
    expect(outer.json).toEqual(inner!.json);
  });

  it('retries a KVS ConflictException through the real edge map and answers 201', async () => {
    let etag = 0;
    kvsClient.on(DescribeKeyValueStoreCommand).callsFake(async () => ({ ETag: `e${++etag}` }));
    const conflict = () => new ConflictException({ message: 'etag mismatch', $metadata: {} });
    kvsClient.on(PutKeyCommand).rejectsOnce(conflict()).rejectsOnce(conflict()).resolves({ ETag: 'next' });
    kvsClient.on(ListKeysCommand).resolves({ Items: [] });
    handle = createHandler({
      verifier,
      edgeMap: createEdgeMap({
        client: new CloudFrontKeyValueStoreClient({ region: 'us-east-1' }),
        kvsArn: 'arn:aws:cloudfront::123456789012:key-value-store/test',
      }),
    });
    seedDeck({ slug: 'deck-a' });
    const r = await commit({ baseRev: 0, requestId: RID_A, files: deckFiles() });
    expect(r.statusCode).toBe(201);
    const putCalls = kvsClient.commandCalls(PutKeyCommand).map((c) => c.args[0].input);
    expect(putCalls).toHaveLength(3);
    expect(putCalls.at(-1)).toMatchObject({ Key: 'deck-a', Value: `d:${r.json.vid}`, IfMatch: 'e3' });
  });

  it('answers 400 missing_blob listing the missing hashes', async () => {
    seedDeck({ slug: 'deck-a' });
    const gone = sha('never uploaded');
    const r = await commit({
      baseRev: 0,
      requestId: RID_A,
      files: [...deckFiles(), { path: 'a.png', sha256: gone }, { path: 'b.png', sha256: gone }],
    });
    expect(r.statusCode).toBe(400);
    expect(r.json).toMatchObject({ code: 'missing_blob', missing: [gone] });
    expect(copies()).toHaveLength(0);
  });

  it('answers 413 when the stored blobs exceed the version limit', async () => {
    vi.stubEnv('MAX_VERSION_BYTES', '10');
    seedDeck({ slug: 'deck-a' });
    const r = await commit({ baseRev: 0, requestId: RID_A, files: deckFiles() });
    expect(r.statusCode).toBe(413);
    expect(copies()).toHaveLength(0);
  });

  it.each([
    ['../x'],
    ['a/../x'],
    ['/abs.html'],
    ['a\\b.html'],
    ['a//b.html'],
    ['./a.html'],
    [''],
    ['a\u0001.html'],
  ])('rejects path %j with 400 bad_path', async (path) => {
    seedDeck({ slug: 'deck-a' });
    const r = await commit({ baseRev: 0, requestId: RID_A, files: [{ path, sha256: putBlob('x') }] });
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe('bad_path');
  });

  it.each([
    ['NFC and NFD forms', 'caf\u00e9.html', 'cafe\u0301.html'],
    ['letter case', 'Logo.png', 'logo.png'],
    ['full case folding', 'stra\u00dfe.html', 'STRASSE.html'],
    ['folder case', 'Assets/a.png', 'assets/b.png'],
    ['file and folder', 'notes', 'NOTES/a.html'],
  ])('rejects paths that collide by %s with 400 bad_path', async (_, a, b) => {
    seedDeck({ slug: 'deck-a' });
    const files = [{ path: a, sha256: putBlob('1') }, { path: b, sha256: putBlob('2') }];
    const r = await commit({ baseRev: 0, requestId: RID_A, files });
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe('bad_path');
    expect(copies()).toHaveLength(0);
  });

  it('rejects duplicate paths with 400 bad_path', async () => {
    seedDeck({ slug: 'deck-a' });
    const h = putBlob('x');
    const r = await commit({ baseRev: 0, requestId: RID_A, files: [{ path: 'a', sha256: h }, { path: 'a', sha256: h }] });
    expect(r.json.code).toBe('bad_path');
  });

  it.each([
    ['a non-UUID requestId', { baseRev: 0, requestId: 'abc', files: [{ path: 'a', sha256: sha('a') }] }],
    ['a v7 requestId', { baseRev: 0, requestId: '01890a5d-ac96-7b3c-9d2e-1a2b3c4d5e6f', files: [{ path: 'a', sha256: sha('a') }] }],
    ['a v1 requestId', { baseRev: 0, requestId: '0a1b2c3d-4e5f-11ef-8c7d-9e0f1a2b3c4d', files: [{ path: 'a', sha256: sha('a') }] }],
    ['a negative baseRev', { baseRev: -1, requestId: RID_A, files: [{ path: 'a', sha256: sha('a') }] }],
    ['a fractional baseRev', { baseRev: 0.5, requestId: RID_A, files: [{ path: 'a', sha256: sha('a') }] }],
    ['no files', { baseRev: 0, requestId: RID_A, files: [] }],
    ['a bad sha256', { baseRev: 0, requestId: RID_A, files: [{ path: 'a', sha256: 'z'.repeat(64) }] }],
  ])('answers 400 bad_request for %s', async (_, body) => {
    seedDeck({ slug: 'deck-a' });
    const r = await commit(body);
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe('bad_request');
  });

  it('lets an editor commit and refuses a stranger', async () => {
    seedDeck({ slug: 'deck-a' });
    const files = deckFiles();
    expect((await commit({ baseRev: 0, requestId: RID_A, files }, 'stranger')).statusCode).toBe(403);
    const r = await commit({ baseRev: 0, requestId: RID_A, files }, 'editor');
    expect(r.statusCode).toBe(201);
    expect(versions[0].createdBy).toBe('sub-editor');
  });

  it('honours PUBLISHER_GROUP', async () => {
    vi.stubEnv('PUBLISHER_GROUP', 'publishers');
    seedDeck({ slug: 'deck-a' });
    const files = deckFiles();
    expect((await commit({ baseRev: 0, requestId: RID_A, files }, 'owner')).statusCode).toBe(403);
    expect((await commit({ baseRev: 0, requestId: RID_A, files }, 'publisher')).statusCode).toBe(201);
  });

  it('refuses a taken-down deck with 403 taken_down and a deleted one with 404', async () => {
    seedDeck({ slug: 'deck-t', takenDown: true });
    seedDeck({ slug: 'deck-d', deleted: true });
    const files = deckFiles();
    const t = await commit({ baseRev: 0, requestId: RID_A, files }, 'owner', 'deck-t');
    expect(t.statusCode).toBe(403);
    expect(t.json.code).toBe('taken_down');
    expect((await commit({ baseRev: 0, requestId: RID_A, files }, 'owner', 'deck-d')).statusCode).toBe(404);
    expect((await commit({ baseRev: 0, requestId: RID_A, files }, 'stranger', 'deck-t')).statusCode).toBe(404);
  });

  it.each(['takenDown', 'deleted'] as const)('answers 409 and never routes when %s lands before the transaction', async (flag) => {
    seedDeck({ slug: 'deck-a' });
    beforeTransact = async () => {
      decks.get('deck-a')![flag] = true;
    };
    const r = await commit({ baseRev: 0, requestId: RID_A, files: deckFiles() });
    expect(r.statusCode).toBe(409);
    expect(r.json).toMatchObject({ code: 'stale_base', headRev: 0 });
    expect(edgeMap.put).not.toHaveBeenCalled();
    expect(versions).toHaveLength(0);
  });

  it('rethrows a transaction failure that is not a condition or conflict', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    seedDeck({ slug: 'deck-a' });
    ddb.on(TransactWriteCommand).rejects(canceled(['ThrottlingError', 'None']));
    expect((await commit({ baseRev: 0, requestId: RID_A, files: deckFiles() })).statusCode).toBe(500);
    log.mockRestore();
  });
});

describe('POST /api/v1/admin/uploads', () => {
  const body = () => ({ files: [{ path: 'common/theme.css', sha256: sha('css'), size: 3 }] });

  it('is admin only', async () => {
    const r = await call('/api/v1/admin/uploads', 'owner', body());
    expect(r.statusCode).toBe(403);
    expect(s3.commandCalls(HeadObjectCommand)).toHaveLength(0);
  });

  it('presigns the missing blobs like deck uploads', async () => {
    const have = putBlob('present');
    const r = await call('/api/v1/admin/uploads', 'admin', {
      files: [...body().files, { path: 'favicon.png', sha256: have, size: 7 }],
    });
    expect(r.statusCode).toBe(200);
    expect(r.json.uploads.map((u: { sha256: string }) => u.sha256)).toEqual([sha('css')]);
    expect(r.json.uploads[0].headers).toEqual({
      'x-amz-checksum-sha256': Buffer.from(sha('css'), 'hex').toString('base64'),
    });
  });

  it('applies the same limits', async () => {
    const r = await call('/api/v1/admin/uploads', 'admin', { files: [{ path: 'a.mp4', sha256: sha('a'), size: 100 * MB + 1 }] });
    expect(r.statusCode).toBe(413);
  });
});

describe('POST /api/v1/admin/static', () => {
  const staticCall = (body: unknown, token = 'admin') => call('/api/v1/admin/static', token, body);

  it('is admin only', async () => {
    const files = [{ path: 'common/theme.css', sha256: putBlob('body{}') }];
    const r = await staticCall({ files, target: 'static' }, 'owner');
    expect(r.statusCode).toBe(403);
    expect(copies()).toHaveLength(0);
    expect(edgeMap.put).not.toHaveBeenCalled();
  });

  it('copies static files with type and short cache, then routes each top-level segment as s', async () => {
    const files = [
      { path: 'common/theme.css', sha256: putBlob('body{}') },
      { path: 'common/pptx-theme/images/logo_1.png', sha256: putBlob('png') },
      { path: 'favicon.png', sha256: putBlob('ico') },
    ];
    // The route must appear only once the objects exist.
    const copiedAtPut: boolean[] = [];
    edgeMap.put.mockImplementation(async (k: string, v: string) => {
      copiedAtPut.push(files.every((f) => objects.has(`static/${f.path}`)));
      kvs.set(k, v);
    });
    const r = await staticCall({ files, target: 'static' });
    expect(r.statusCode).toBe(200);
    expect(copiedAtPut).toEqual([true, true]);
    const byKey = Object.fromEntries(copies().map((c) => [c.Key, c]));
    expect(Object.keys(byKey).sort()).toEqual([
      'static/common/pptx-theme/images/logo_1.png',
      'static/common/theme.css',
      'static/favicon.png',
    ]);
    expect(byKey['static/common/theme.css']).toMatchObject({
      Bucket: BUCKET,
      CopySource: `${BUCKET}/blobs/${sha('body{}')}`,
      MetadataDirective: 'REPLACE',
      ContentType: 'text/css; charset=utf-8',
      CacheControl: 'public, max-age=300',
    });
    expect(byKey['static/favicon.png'].ContentType).toBe('image/png');
    expect(kvs.get('common')).toBe('s');
    expect(kvs.get('favicon.png')).toBe('s');
    expect(edgeMap.put).toHaveBeenCalledTimes(2);
  });

  it('writes hub files under hub/ without touching the edge map', async () => {
    const files = [
      { path: 'index.html', sha256: putBlob('<html>hub</html>') },
      { path: '404.html', sha256: putBlob('<html>404</html>') },
    ];
    const r = await staticCall({ files, target: 'hub' });
    expect(r.statusCode).toBe(200);
    expect(copies().map((c) => [c.Key, c.ContentType, c.CacheControl]).sort()).toEqual([
      ['hub/404.html', 'text/html; charset=utf-8', 'public, max-age=300'],
      ['hub/index.html', 'text/html; charset=utf-8', 'public, max-age=300'],
    ]);
    expect(edgeMap.put).not.toHaveBeenCalled();
  });

  it('accepts only robots.txt under meta', async () => {
    const ok = await staticCall({ files: [{ path: 'robots.txt', sha256: putBlob('User-agent: *') }], target: 'meta' });
    expect(ok.statusCode).toBe(200);
    expect(copies().map((c) => [c.Key, c.ContentType])).toEqual([['meta/robots.txt', 'text/plain; charset=utf-8']]);
    expect(edgeMap.put).not.toHaveBeenCalled();
    const bad = await staticCall({ files: [{ path: 'sitemap.xml', sha256: putBlob('<x/>') }], target: 'meta' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json.code).toBe('bad_path');
  });

  it.each(['config.json', 'my-deck', 'hub'])('refuses static segment %s, which is not a static prefix', async (seg) => {
    const r = await staticCall({ files: [{ path: `${seg}/a.css`, sha256: putBlob('a') }], target: 'static' });
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe('bad_path');
    expect(copies()).toHaveLength(0);
  });

  it('refuses a segment that is a deck slug', async () => {
    seedDeck({ slug: 'common', headRev: 1, headVid: 'v1-00000000' });
    const r = await staticCall({ files: [{ path: 'common/a.css', sha256: putBlob('a') }], target: 'static' });
    expect(r.statusCode).toBe(409);
    expect(r.json.code).toBe('deck_route');
    expect(copies()).toHaveLength(0);
    expect(edgeMap.put).not.toHaveBeenCalled();
  });

  it('refuses paths that collide after NFC and case folding', async () => {
    const files = [
      { path: 'common/Theme.css', sha256: putBlob('a') },
      { path: 'common/theme.css', sha256: putBlob('b') },
    ];
    const r = await staticCall({ files, target: 'static' });
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe('bad_path');
    expect(copies()).toHaveLength(0);
  });

  it('answers 400 missing_blob before copying', async () => {
    const r = await staticCall({ files: [{ path: 'common/a.css', sha256: sha('never uploaded') }], target: 'static' });
    expect(r.statusCode).toBe(400);
    expect(r.json).toMatchObject({ code: 'missing_blob', missing: [sha('never uploaded')] });
    expect(copies()).toHaveLength(0);
  });

  it.each([undefined, 'decks', 'Static'])('rejects target %s', async (target) => {
    const r = await staticCall({ files: [{ path: 'robots.txt', sha256: putBlob('x') }], target });
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe('bad_request');
  });
});

it('publishes, replaces and removes decks through the CLI, API and viewer router', async () => {
  vi.stubEnv('PUBLISHER_GROUP', 'publishers');
  vi.stubEnv('TABLE_CUSTOMER_SECRETS', 'CustomerSecrets');
  vi.stubEnv('CUSTOMER_KEY_ID', 'key');
  const kms = mockClient(KMSClient);
  onTestFinished(() => kms.restore());
  kms.on(EncryptCommand).resolves({ CiphertextBlob: new Uint8Array([1]) });
  ddb.on(PutCommand).callsFake(async ({ TableName, Item }) => {
    if (TableName !== 'CustomerSecrets') decks.set(Item.slug, structuredClone(Item));
    return {};
  });
  vi.mocked(edgeMap.get).mockImplementation(async (key) => kvs.get(key));
  vi.mocked(edgeMap.list).mockImplementation(async () => Array.from(kvs, ([key, value]) => ({ key, value })));
  for (const customer of ['acme', 'beta']) {
    const response = await handle(req('PUT', '/api/v1/admin/customers/' + customer, 'admin', { password: customer + '-sample' }));
    expect(response.statusCode).toBe(200);
  }
  const source = readFileSync(new URL('../lib/edge/router.js', import.meta.url), 'utf8');
  const router = new Function('cf', source.replace("import cf from 'cloudfront';", '') + '\nreturn handler;')({
    kvs: () => edgeMap,
  });
  async function read(uri: string, customer?: string, password = customer + '-sample') {
    const cookies = customer ? { ['rp_c_' + customer]: { value: sha('remarp-customer:' + customer + ':' + password) } } : {};
    const route = await router({ request: { uri, querystring: {}, cookies } });
    if (route.uri === '/hub/customer-gate.html') return 'gate';
    return objects.get(route.uri?.slice(1))?.body;
  }

  const cli = await cliLoopback(handle, putBlob);
  try {
    const framework = cli.root + '/framework';
    mkdirSync(framework + '/4.0', { recursive: true });
    const runtime = 'class SlideFramework {}';
    writeFileSync(framework + '/4.0/remarp.js', runtime);
    writeFileSync(framework + '/4.0/theme.css', 'body{}');
    for (const customer of [undefined, 'acme', 'beta']) {
      for (const format of ['legacy', 'v1']) {
        const slug = (customer ?? 'public') + '-' + format;
        const folder = cli.root + '/' + slug;
        const url = (customer ? '/' + customer : '') + '/' + slug + '/';
        const args = [folder, ...(customer ? ['--customer', customer] : [])];
        const script = format === 'v1' ? '_fw/4.0/remarp.js' : 'common/slide-framework.js';
        const html = format === 'v1'
          ? '<html data-rp-format="1" data-rp-fw="4.0"><head><link rel="stylesheet" href="_fw/4.0/theme.css">' +
            '<meta name="rp:logo" content="images/logo.svg"><script src="_fw/4.0/remarp.js" defer></script></head></html>'
          : '<html><img src="./images/logo.svg"><script src="./common/slide-framework.js"></script></html>';
        mkdirSync(folder + '/images', { recursive: true });
        writeFileSync(folder + '/index.html', html);
        if (format === 'v1') args.push('--framework-root', framework);
        else {
          mkdirSync(folder + '/common');
          writeFileSync(folder + '/' + script, runtime);
        }
        expect(await read(url, customer)).toBeUndefined();
        for (const rev of [1, 2]) {
          const logo = '<svg xmlns="http://www.w3.org/2000/svg"><title>' + slug + rev + '</title></svg>';
          writeFileSync(folder + '/images/logo.svg', logo);
          const result = await cli.publish(...args);
          expect(result.stdout).toContain('URL: ' + cli.base + url);
          expect(decks.get(slug)?.headRev).toBe(rev);
          expect(await read(url, customer)).toBe(html);
          expect((await read(url + script, customer))?.match(/remarp mobile viewer sha256:/g)).toHaveLength(1);
          expect(objects.get('blobs/' + sha(runtime))?.body).toBe(runtime);
          expect(await read(url + 'images/logo.svg', customer)).toBe(logo);
          if (customer) {
            const other = customer === 'acme' ? 'beta' : 'acme';
            for (const path of ['', script, 'images/logo.svg']) {
              expect(await read(url + path)).toBe('gate');
              expect(await read(url + path, customer, 'wrong')).toBe('gate');
              expect(await read(url + path, other)).toBe('gate');
              expect(await read('/' + other + '/' + slug + '/' + path, other)).toBeUndefined();
              expect(await read('/' + slug + '/' + path)).toBeUndefined();
            }
            expect(objects.get('meta/catalog.json')?.body).not.toContain(slug);
            expect(objects.get('meta/sitemap.xml')?.body).not.toContain(slug);
            expect(await read('/' + customer + '/catalog.json', customer)).toContain(slug);
          }
        }
        const previous = await read(url + 'images/logo.svg', customer);
        const failure = await commit({ baseRev: 2, requestId: RID_A, files: [
          { path: 'index.html', sha256: sha(html) }, { path: 'images/logo.svg', sha256: sha('missing') },
        ] }, 'publisher', slug);
        expect(failure.json.code).toBe('missing_blob');
        expect(await read(url + 'images/logo.svg', customer)).toBe(previous);
        expect(decks.get(slug)?.headRev).toBe(2);
      }
      const prefix = customer ? '/' + customer : '';
      const slug = (customer ?? 'public') + '-legacy';
      const url = prefix + '/' + slug + '/';
      const keep = prefix + '/' + (customer ?? 'public') + '-v1/';
      const before = await read(keep, customer);
      expect(before).toBeDefined();
      const remove = req('DELETE', '/api/v1/decks/' + slug, 'publisher', undefined);
      expect((await handle({ ...remove, queryStringParameters: { baseRev: '1' } })).statusCode).toBe(409);
      expect(await read(url, customer)).toContain('slide-framework.js');
      expect((await handle({ ...remove, queryStringParameters: { baseRev: '2' } })).statusCode).toBe(204);
      for (const path of ['', 'index.html', 'images/logo.svg']) {
        expect(await read(url + path, customer)).toBeUndefined();
      }
      expect(await read(keep, customer)).toBe(before);
      const catalog = customer ? await read(prefix + '/catalog.json', customer) : objects.get('meta/catalog.json')?.body;
      expect(catalog).not.toContain(slug);
      expect(catalog).toContain((customer ?? 'public') + '-v1');
    }
  } finally {
    cli.close();
  }
}, 30000);

describe('private web drafts through the authenticated handler', () => {
  const path = '/api/v1/drafts/web-deck';
  const draft = { revision: 0, title: 'Web', text: '<script>bad()</script>\n---\nTwo', notes: 'secret notes' };
  const publish = { revision: 1, requestId: RID_A, baseRev: 0, customer: null };

  it('scopes reads to the caller, refuses stale saves and keeps notes out of all published objects', async () => {
    expect((await handle(req('PUT', path, 'owner', draft))).statusCode).toBe(200);
    const duplicate = await handle(req('PUT', path, 'owner', draft));
    expect(duplicate.statusCode).toBe(409);
    expect(JSON.parse(duplicate.body!).code).toBe('draft_exists');
    const stale = await handle(req('PUT', path, 'owner', { ...draft, revision: 9 }));
    expect(JSON.parse(stale.body!).code).toBe('draft_changed');
    for (const actor of ['stranger', 'admin']) {
      expect((await handle(req('GET', path, actor, undefined))).statusCode).toBe(404);
      expect((await call(path + '/publish', actor, publish)).statusCode).toBe(404);
    }
    expect((await handle(req('GET', path, 'owner', undefined))).body).toContain('secret notes');
    expect(objects.size).toBe(0);
    expect((await call(path + '/publish', 'owner', { ...publish, customer: undefined })).statusCode).toBe(400);
    expect((await call(path + '/publish', 'owner', { ...publish, revision: 2 })).statusCode).toBe(409);
    const result = await call(path + '/publish', 'owner', publish);
    expect(result.statusCode).toBe(201);
    const html = objects.get('decks/web-deck/' + result.json.vid + '/index.html')!.body;
    expect(html).toContain('data-rp-web-slides="1"');
    expect(html).toContain('scroll-snap-type:x mandatory');
    expect(html).toContain("default-src 'none';style-src 'unsafe-inline'");
    expect(html).not.toContain('user-scalable');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
    expect(JSON.stringify([...objects])).not.toContain('secret notes');
    expect(objects.get('meta/catalog.json')!.body).toContain('web-deck');
    const restore = { ...publish, baseRev: 1, requestId: RID_B, rev: 1 };
    expect((await call('/api/v1/decks/web-deck/restore', 'stranger', restore)).statusCode).toBe(403);
    expect((await call('/api/v1/decks/web-deck/restore', 'owner', restore)).json.rev).toBe(2);
  });

  it('restores the title recorded with a CLI version after a web publication', async () => {
    seedDeck({ slug: 'web-deck', title: 'CLI title' });
    const cli = await commit({ files: deckFiles(), baseRev: 0, requestId: RID_A }, 'owner', 'web-deck');
    expect(cli.statusCode).toBe(201);
    await handle(req('PUT', path, 'owner', draft));
    await call(path + '/publish', 'owner', { ...publish, baseRev: 1, requestId: RID_B });
    expect(decks.get('web-deck')?.title).toBe('Web');
    const restore = { customer: null, baseRev: 2, rev: 1, requestId: 'ffeeddcc-bbaa-4999-8888-777766665556' };
    await call('/api/v1/decks/web-deck/restore', 'owner', restore);
    expect(decks.get('web-deck')?.title).toBe('CLI title');
  });

  it('requires publisher rights, edit rights and a matching audience', async () => {
    // The deck can be registered by another user after the private draft was saved.
    for (const actor of ['owner', 'stranger']) await handle(req('PUT', path, actor, draft));
    seedDeck({ slug: 'web-deck', customer: 'acme' });
    const taken = await handle(req('PUT', path, 'admin', draft));
    expect(JSON.parse(taken.body!).code).toBe('wrong_target');
    expect((await call(path + '/publish', 'owner', publish)).statusCode).toBe(409);
    expect((await call(path + '/publish', 'stranger', publish)).statusCode).toBe(403);
    vi.stubEnv('PUBLISHER_GROUP', 'publishers');
    const customerPublish = { ...publish, customer: 'acme' };
    expect((await call(path + '/publish', 'owner', customerPublish)).statusCode).toBe(403);
    expect((await call(path + '/publish', 'publisher', customerPublish)).statusCode).toBe(201);
    expect(objects.get('meta/catalog.json')!.body).toBe('[]');
    expect(kvs.get('web-deck')).toMatch(/^p:acme:/);
  });

  it('accepts logos only from admins for existing customers and rejects active documents', async () => {
    edgeMap.get = async () => 'c:example';
    const route = '/api/v1/admin/customers/acme/logo';
    const put = (actor: string, logo: unknown) => handle(req('PUT', route, actor, { logo }));
    expect((await put('owner', null)).statusCode).toBe(403);
    expect((await put('admin', 'data:image/svg+xml,<svg/>')).statusCode).toBe(400);
    const poster = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const fixture = readFileSync(new URL('./fixtures/shapes.mp4', import.meta.url));
    const mp4 = (bytes: Buffer) => 'data:video/mp4;base64,' + bytes.toString('base64');
    const logo = { video: mp4(fixture), poster };
    expect((await put('owner', logo)).statusCode).toBe(403);
    expect((await put('admin', { video: logo.video })).statusCode).toBe(400);
    const wrongTrack = Buffer.from(fixture);
    wrongTrack.write('soun', fixture.indexOf('hdlr') + 12);
    for (const bytes of [wrongTrack, fixture.subarray(0, -1), Buffer.alloc(2_000_001)]) {
      expect((await put('admin', { video: mp4(bytes), poster })).statusCode).toBe(400);
    }
    for (const displayName of ['', '  ', 123, 'a'.repeat(61), 'a\nb']) {
      expect((await put('admin', { poster, displayName })).statusCode).toBe(400);
    }
    expect(puts('meta/customers/acme/logo.json')).toHaveLength(0);
    expect((await put('admin', logo)).statusCode).toBe(204);
    expect(puts('meta/customers/acme/logo.json')[0].args[0].input.Body).toBe(JSON.stringify({ poster, video: logo.video }));
    for (const data of [{ poster }, logo]) {
      expect((await put('admin', { ...data, displayName: ' 예시기업 ' })).statusCode).toBe(204);
      const stored = puts('meta/customers/acme/logo.json').at(-1)!.args[0].input.Body;
      expect(JSON.parse(String(stored))).toEqual({ ...data, displayName: '예시기업' });
    }
    const latestLogo = () => puts('meta/customers/acme/logo.json').at(-1)!.args[0].input;
    for (const replacement of [poster, logo]) {
      expect((await put('admin', replacement)).statusCode).toBe(204);
      expect(latestLogo().IfMatch).toBe('"fixture-etag"');
      expect(latestLogo().Metadata?.['display-name']).toBe(Buffer.from('예시기업').toString('base64'));
      const artwork = typeof replacement === 'string' ? { poster } : replacement;
      expect(JSON.parse(String(latestLogo().Body))).toEqual({ ...artwork, displayName: '예시기업' });
    }
    expect((await put('admin', null)).statusCode).toBe(204);
    expect(latestLogo().Body).toBe('null');
    expect((await put('admin', poster)).statusCode).toBe(204);
    expect(latestLogo().Body).toBe(JSON.stringify(poster));
    s3.on(PutObjectCommand, { IfMatch: '"fixture-etag"' }).rejects(Object.assign(new Error('stale'), { name: 'PreconditionFailed' }));
    expect((await put('admin', logo)).statusCode).toBe(409);
    expect(puts('meta/customers/acme/logo.json')[0].args[0].input.CacheControl).toBe('private, no-store');
  });
});

describe('public topic folders', () => {
  const create = (name = 'Claude', actor = 'owner') => call('/api/v1/folders', actor, { name });
  const target = { folderId: 'claude', folderRevision: 0 };
  const move = (body: object, actor = 'owner') =>
    handle(req('PUT', '/api/v1/decks/deck-a/folder', actor, { baseRev: 1, ...body }));

  it('normalizes unique names, keeps folder records out of drafts, and separates customer paths', async () => {
    expect((await create(' Claude ')).json).toEqual({ id: 'claude', name: 'Claude' });
    expect((await create()).statusCode).toBe(200);
    expect((await create('CLAUDE')).statusCode).toBe(409);
    expect((await create('A/B')).statusCode).toBe(400);
    expect((await create('topic-' + 'a'.repeat(24))).statusCode).toBe(409);
    const korean = await create('교육');
    expect(korean.json.id).toMatch(/^topic-[a-f0-9]{24}$/);
    expect((await create('교육'.normalize('NFD'))).json).toEqual(korean.json);
    vi.mocked(edgeMap.get).mockResolvedValue('c:hash');
    expect((await create('Acme')).statusCode).toBe(409);
    const workspace = await handle(req('GET', '/api/v1/workspace', 'owner', undefined));
    expect(JSON.parse(workspace.body!).drafts).toEqual([]);
    expect(JSON.parse(workspace.body!).folders).toHaveLength(2);
    expect(edgeMap.put).not.toHaveBeenCalled();
    vi.stubEnv('PUBLISHER_GROUP', 'publishers');
    expect((await create('Restricted')).statusCode).toBe(403);
    expect((await handle(req('GET', '/api/v1/folders', 'owner', undefined))).statusCode).toBe(403);
  });

  it('bounds folder growth and accepts retries at capacity', async () => {
    expect((await create('claude')).statusCode).toBe(409);
    for (let i = 0; i < 256; i++) expect((await create('topic-' + i)).statusCode).toBe(201);
    expect((await create('extra')).json.code).toBe('folder_limit');
    expect((await create('topic-0')).statusCode).toBe(200);
  });

  it('moves only editable live public decks without creating a version or changing their route', async () => {
    await create();
    const live = { slug: 'deck-a', headRev: 1, headVid: 'v1' };
    for (const props of [{ customer: 'acme' }, { takenDown: true }, { headVid: undefined }]) {
      seedDeck({ ...live, ...props });
      expect((await move(target)).statusCode).toBe(403);
    }
    const original = seedDeck(live);
    expect((await move(target, 'stranger')).statusCode).toBe(403);
    expect((await move(target, 'admin')).statusCode).toBe(403);
    vi.stubEnv('PUBLISHER_GROUP', 'publishers');
    expect((await move(target)).statusCode).toBe(403);
    vi.stubEnv('PUBLISHER_GROUP', '');
    expect((await move({ ...target, baseRev: 0 })).statusCode).toBe(409);
    expect((await move({ ...target, folderId: 'unknown' })).statusCode).toBe(400);
    expect((await move(target, 'editor')).statusCode).toBe(200);
    expect((await move(target, 'editor')).statusCode).toBe(200);
    expect(decks.get(live.slug)).toEqual({ ...original, folderId: 'claude', folderName: 'Claude', folderRevision: 1 });
    expect(JSON.parse(objects.get('meta/catalog.json')!.body)[0]).toMatchObject({ folderId: 'claude', folderName: 'Claude' });
    expect((await move({ folderId: null, folderRevision: 0 })).statusCode).toBe(409);
    expect((await move({ folderId: null, folderRevision: 1 })).statusCode).toBe(200);
    expect(decks.get(live.slug)).toEqual({ ...original, folderRevision: 2 });
    expect(objects.get('meta/catalog.json')!.body).not.toContain('claude');
    expect(versions).toHaveLength(0);
    expect(edgeMap.put).not.toHaveBeenCalled();
  });

  it('classifies atomically, replays request IDs and preserves the topic on legacy updates', async () => {
    await create();
    seedDeck({ slug: 'deck-a' });
    const body = { ...target, files: deckFiles(), baseRev: 0, requestId: RID_A };
    expect((await commit(body)).statusCode).toBe(201);
    expect((await commit(body)).json.rev).toBe(1);
    expect((await commit({ files: deckFiles(), baseRev: 1, requestId: RID_B })).statusCode).toBe(201);
    expect(decks.get('deck-a')).toMatchObject({ headRev: 2, folderId: 'claude', folderRevision: 1 });
  });

  it('rejects a stale classification in the head transaction and forbids customer assignments', async () => {
    await create();
    const body = { ...target, files: deckFiles(), baseRev: 0, requestId: RID_A };
    seedDeck({ slug: 'deck-a', customer: 'acme' });
    expect((await commit(body)).statusCode).toBe(400);
    const deck = seedDeck({ slug: 'deck-a' });
    beforeTransact = async () => { deck.editors = []; };
    expect((await commit(body)).json.code).toBe('conflict');
    beforeTransact = async () => { deck.takenDown = true; };
    expect((await commit(body)).json.code).toBe('taken_down');
    deck.takenDown = false;
    beforeTransact = async () => { deck.deleted = true; };
    expect((await commit(body)).json.code).toBe('not_found');
    deck.deleted = false;
    beforeTransact = async () => { deck.folderRevision = 2; };
    expect((await commit(body)).json.code).toBe('folder_changed');
    expect(versions).toHaveLength(0);
  });

  it('keeps a web draft private until an explicit public publish selects the topic', async () => {
    await create();
    const path = '/api/v1/drafts/web-deck';
    await handle(req('PUT', path, 'owner', { title: 'Web', text: 'Demo', notes: '', revision: 0 }));
    expect(objects.size).toBe(0);
    const body = { ...target, customer: null, baseRev: 0, revision: 1, requestId: RID_A };
    expect((await call(path + '/publish', 'owner', body)).statusCode).toBe(201);
    expect(decks.get('web-deck')).toMatchObject({ headRev: 1, folderId: 'claude', folderRevision: 1 });
  });
});

describe('new public folder/deck paths', () => {
  const path = '/api/v1/drafts/sample-deck';
  const draft = { revision: 0, title: 'Sample', text: 'Demo slides', notes: 'Private', publicPath: 'demo-series/sample_deck' };
  const save = (publicPath = draft.publicPath, actor = 'owner') =>
    handle(req('PUT', path + '/path', actor, { ...draft, publicPath }));
  const preview = () => call(path + '/path-preview', 'owner', { revision: 1 });
  const folders = async () => JSON.parse((await handle(req('GET', '/api/v1/folders', 'owner', undefined))).body!).folders;
  const create = (name: string) => call('/api/v1/folders', 'owner', { name });
  const publish = (plan: { requestId: string; create: boolean; folder: { id: string }; publicPath: string }) =>
    call(path + '/publish-path', 'owner', {
      baseRev: 0, customer: null, revision: 1, requestId: plan.requestId, expectedId: plan.folder.id,
      create: plan.create, publicPath: plan.publicPath,
    });

  it('checks the typed name against the URL and retains it after public path publication', async () => {
    const deckName = '한글 ABC #1!';
    const slug = 'abc-1-6c582d49f14a7d29c4f953b6';
    const route = '/api/v1/drafts/' + slug;
    const plain = { revision: 0, title: '한글', text: 'Demo', notes: '', deckName };
    expect((await handle(req('PUT', path, 'owner', plain))).statusCode).toBe(400);
    expect((await handle(req('PUT', route, 'stranger', plain))).statusCode).toBe(200);
    const read = async (actor: string) => JSON.parse((await handle(req('GET', route, actor, undefined))).body!);
    expect(await read('stranger')).toMatchObject({ deckName, slug });
    const publicPath = '교육/' + deckName;
    expect((await handle(req('PUT', route + '/path', 'owner', { ...draft, publicPath }))).statusCode).toBe(200);
    const plan = (await call(route + '/path-preview', 'owner', { revision: 1 })).json;
    expect(plan).toMatchObject({ slug, publicPath, folder: { name: '교육' } });
    expect((await call(route + '/publish-path', 'owner', {
      baseRev: 0, customer: null, revision: 1, requestId: plan.requestId,
      expectedId: plan.folder.id, create: plan.create, publicPath,
    })).statusCode).toBe(201);
    const published = await read('owner');
    expect(published).toMatchObject({ deckName, slug });
    expect(published.publicPath).toBeUndefined();
  });

  it('retains a private path on reload, creates only at confirmation, and safely replays a lost response', async () => {
    await create('Demo');
    expect((await save()).statusCode).toBe(200);
    const saved = JSON.parse((await handle(req('GET', path, 'owner', undefined))).body!);
    expect(saved.publicPath).toBe(draft.publicPath);
    expect((await handle(req('PUT', path, 'owner', { ...draft, revision: 1 }))).statusCode).toBe(400);
    expect((await handle(req('PUT', path, 'owner', {
      title: 'Old client', text: 'Demo', notes: '', revision: 1,
    }))).statusCode).toBe(409);
    const plan = (await preview()).json;
    expect(plan).toMatchObject({ folder: { name: 'demo-series', id: 'demo-series' }, create: true, slug: 'sample-deck' });
    expect((await preview()).json).toEqual(plan);
    expect((await call(path + '/publish', 'owner', {
      revision: 1, customer: null, requestId: plan.requestId, baseRev: 0,
    })).statusCode).toBe(409);
    expect(await folders()).toEqual([{ id: 'demo', name: 'Demo' }]);
    expect(decks.size).toBe(0);
    expect(objects.size).toBe(0);
    expect((await publish(plan)).statusCode).toBe(201);
    expect((await preview()).json).toEqual({ slug: 'sample-deck', alreadyPublished: true });
    expect((await publish(plan)).statusCode).toBe(200);
    expect(await folders()).toHaveLength(2);
    expect(versions).toHaveLength(1);
    expect(decks.get('sample-deck')).toMatchObject({ folderId: 'demo-series', headRev: 1 });
    expect(kvs.get('sample-deck')).toMatch(/^d:v1-/);
    expect(JSON.stringify([...objects])).not.toContain('Private');
    expect(JSON.parse((await handle(req('GET', path, 'owner', undefined))).body!).publicPath).toBeUndefined();
  });

  it.each(['name', 'id'])('reuses a normalized existing folder by %s', async mode => {
    const folder = (await create('교육 Lab')).json;
    const input = mode === 'name' ? '교육  LAB'.normalize('NFD') : folder.id;
    expect((await save(input + '/sample-deck')).statusCode).toBe(200);
    const plan = (await preview()).json;
    expect(plan).toMatchObject({ create: false, folder });
    expect((await publish(plan)).statusCode).toBe(201);
    expect(await folders()).toEqual([folder]);
  });

  it('rejects invalid segments, customer names, existing editable decks and non-publishers before writing', async () => {
    for (const invalidName of ['.', '..', 'a\\b']) {
      const response = await save('demo/' + invalidName);
      expect(JSON.parse(response.body!).code).toBe('invalid_public_path');
    }
    for (const input of ['/sample_deck', 'ab/', 'ab//sample_deck', 'a/b/sample_deck', 'a/other', '../sample_deck']) {
      expect((await save(input)).statusCode).toBe(400);
    }
    vi.mocked(edgeMap.get).mockImplementation(async key => key === 'acme' ? 'c:hash' : undefined);
    expect((await save('Acme/sample_deck')).statusCode).toBe(409);
    vi.stubEnv('PUBLISHER_GROUP', 'publishers');
    expect((await save()).statusCode).toBe(403);
    vi.stubEnv('PUBLISHER_GROUP', '');
    seedDeck({ slug: 'sample-deck', headRev: 2, headVid: 'original' });
    expect((await save()).statusCode).toBe(409);
    expect(await folders()).toEqual([]);
    expect(versions).toHaveLength(0);
  });

  it('requires reconfirmation after a folder or customer collision and does not fall back to root', async () => {
    await save();
    const plan = (await preview()).json;
    vi.mocked(edgeMap.get).mockResolvedValue('c:hash');
    expect((await publish(plan)).statusCode).toBe(409);
    vi.mocked(edgeMap.get).mockResolvedValue(undefined);
    await create('Demo-Series');
    expect((await publish(plan)).json.code).toBe('folder_changed');
    expect(decks.size).toBe(0);
    expect((await publish((await preview()).json)).statusCode).toBe(201);
    expect(decks.get('sample-deck')?.folderName).toBe('Demo-Series');
  });

  it('keeps a colliding draft editable and rejects stale plans without exposing the replay marker', async () => {
    await save();
    const plan = (await preview()).json;
    seedDeck({ slug: 'sample-deck', headRev: 2, headVid: 'original' });
    const edited = await handle(req('PUT', path + '/path', 'owner', {
      ...draft, revision: 1, publicPath: 'other/sample-deck', text: 'New private text',
    }));
    expect(edited.statusCode).toBe(200);
    const result = JSON.parse((await handle(req('GET', path, 'owner', undefined))).body!);
    expect(result).toMatchObject({ revision: 2, text: 'New private text' });
    expect(result).not.toHaveProperty('pathRequestId');
    expect((await publish(plan)).statusCode).toBe(409);
    expect((await call(path + '/path-preview', 'owner', { revision: 2 })).json.code).toBe('slug_taken');
    expect(await folders()).toEqual([]);
  });

  it('commits no folder if another writer claims the deck before the transaction', async () => {
    await save();
    const plan = (await preview()).json;
    beforeTransact = async () => { seedDeck({ slug: 'sample-deck', headRev: 2, headVid: 'original' }); };
    expect((await publish(plan)).statusCode).toBe(409);
    expect(decks.get('sample-deck')?.headVid).toBe('original');
    expect(await folders()).toEqual([]);
    expect(versions).toHaveLength(0);
    expect(edgeMap.put).not.toHaveBeenCalled();
  });
});

describe('unreleased decks', () => {
  const api = async (method: string, path: string, token: string, body?: unknown, query?: Record<string, string>) => {
    const res = await handle({ ...req(method, `/api/v1/${path}`, token, body), queryStringParameters: query });
    return { ...res, json: res.body ? JSON.parse(res.body) : undefined };
  };
  const version = (baseRev: number, requestId: string, more = {}) => ({ baseRev, requestId, files: deckFiles(), ...more });
  const routed = () => edgeMap.put.mock.calls.filter(([key]) => key === 'secret-deck');
  /** Every listing the platform wrote or serves, as one text. */
  async function listings() {
    const written = [...objects].filter(([key]) => key.startsWith('meta/')).map(([, o]) => o.body);
    const served = await Promise.all(['customer-library', 'customers/acme/catalog'].map(path => api('GET', path, 'stranger')));
    expect(served.map(r => r.statusCode)).toEqual([200, 200]);
    expect(written.length).toBeGreaterThan(2);
    return [...written, ...served.map(r => r.body)].join('\n');
  }

  beforeEach(() => {
    vi.mocked(edgeMap.get).mockImplementation(async key => key === 'acme' ? 'c:hash' : undefined);
    vi.mocked(edgeMap.list).mockResolvedValue([{ key: 'acme', value: 'c:hash' }]);
  });

  it.each([
    ['public', undefined, 'd:'],
    ['customer', 'acme', 'p:acme:'],
  ])('keeps a %s deck private through every read path until its owner releases it', async (_kind, customer, prefix) => {
    const created = await api('POST', 'decks', 'owner', { slug: 'secret-deck', title: 'Secret title', customer, unreleased: true });
    expect(created.statusCode).toBe(201);
    expect(created.json.unreleased).toBe(true);
    expect((await commit(version(0, RID_A, { unreleased: true }), 'owner', 'secret-deck')).statusCode).toBe(201);
    // Later writes that know nothing about the flag: an older client's update, a repeat, a rename and another deck's publish.
    expect((await commit(version(1, RID_B), 'owner', 'secret-deck')).statusCode).toBe(201);
    expect((await commit(version(1, RID_B), 'owner', 'secret-deck')).statusCode).toBe(200);
    expect((await api('PATCH', 'decks/secret-deck', 'owner', { title: 'Secret title 2' })).statusCode).toBe(200);
    seedDeck({ slug: 'deck-a' });
    expect((await commit(version(0, RID_A))).statusCode).toBe(201);

    expect(routed()).toEqual([]);
    const hidden = await listings();
    expect(hidden).toContain('deck-a');
    expect(hidden).not.toMatch(/secret/i);
    expect((await api('GET', 'customers', 'stranger')).json.customers).toMatchObject([{ name: 'acme', decks: 0 }]);
    for (const [method, path, body, query] of [
      ['GET', 'decks/secret-deck'], ['GET', 'decks/secret-deck/files'], ['GET', 'decks/secret-deck/files', undefined, { rev: '1' }],
      ['POST', 'decks/secret-deck/release', { baseRev: 2 }],
      ['POST', 'decks/secret-deck/uploads', { files: [{ path: 'index.html', sha256: sha('x'), size: 1 }] }],
      ['POST', 'decks/secret-deck/versions', version(2, RID_A)],
    ] as [string, string, unknown?, Record<string, string>?][]) {
      expect((await api(method, path, 'stranger', body, query)).statusCode, path).toBe(404);
    }
    expect((await api('GET', 'workspace', 'stranger')).body).not.toMatch(/secret/i);
    for (const reader of ['owner', 'admin']) {
      expect((await api('GET', 'decks/secret-deck/files', reader)).json.rev).toBe(2);
      const { decks: rows, unreleasedDecks } = (await api('GET', 'workspace', reader)).json;
      expect(unreleasedDecks).toBe(true);
      expect(rows.find((d: DeckItem) => d.slug === 'secret-deck')).toMatchObject({ unreleased: true, headRev: 2 });
    }

    const released = await api('POST', 'decks/secret-deck/release', 'owner', { baseRev: 2 });
    expect(released.statusCode).toBe(200);
    expect(released.json).toMatchObject({ slug: 'secret-deck', unreleased: false, headRev: 2 });
    expect(kvs.get('secret-deck')).toBe(prefix + decks.get('secret-deck')!.headVid);
    const shown = (key: string) => JSON.parse(objects.get(key)!.body).map((d: DeckItem) => d.slug);
    expect(shown('meta/catalog.json').includes('secret-deck')).toBe(!customer);
    expect(shown('meta/customers/acme/catalog.json').includes('secret-deck')).toBe(!!customer);
    expect((await api('GET', 'decks/secret-deck/files', 'stranger')).statusCode).toBe(200);

    // Version 1 was never public, so the release of version 2 does not show it.
    const revs = async (token: string) => (await api('GET', 'decks/secret-deck', token)).json.versions.map((v: { rev: number }) => v.rev).sort();
    expect(await revs('stranger')).toEqual([2]);
    expect(await revs('owner')).toEqual([1, 2]);
    expect((await api('GET', 'decks/secret-deck/files', 'stranger', undefined, { rev: '1' })).statusCode).toBe(404);
    expect((await api('GET', 'decks/secret-deck/files', 'owner', undefined, { rev: '1' })).statusCode).toBe(200);
    expect((await commit(version(2, '0a1b2c3d-aaaa-4bbb-9ccc-dddddddddddd'), 'owner', 'secret-deck')).statusCode).toBe(201);
    expect(await revs('stranger')).toEqual([2, 3]);
  });

  it('is released only by its owner with publish permission, at the version the owner saw', async () => {
    const deck = seedDeck({ slug: 'secret-deck', headRev: 2, headVid: 'v2-aaaaaaaa', unreleased: true });
    const release = (token: string, body: unknown = { baseRev: 2 }) => api('POST', 'decks/secret-deck/release', token, body);
    for (const token of ['editor', 'admin']) expect((await release(token)).statusCode).toBe(403);
    for (const body of [{}, { baseRev: 0 }, { baseRev: '2' }]) expect((await release('owner', body)).statusCode).toBe(400);
    expect(await release('owner', { baseRev: 1 })).toMatchObject({ statusCode: 409, json: { code: 'stale_base', headRev: 2 } });
    vi.stubEnv('PUBLISHER_GROUP', 'publishers');
    expect((await release('owner')).statusCode).toBe(403);
    decks.set('secret-deck', { ...deck, takenDown: true });
    expect(await release('publisher')).toMatchObject({ statusCode: 403, json: { code: 'taken_down' } });
    expect(edgeMap.put).not.toHaveBeenCalled();
    decks.set('secret-deck', deck);
    expect((await release('publisher')).statusCode).toBe(200);
  });

  it('stays unreleased when an admin takes it down and restores it', async () => {
    seedDeck({ slug: 'secret-deck', headRev: 1, headVid: 'v1-aaaaaaaa', unreleased: true });
    for (const hidden of [true, false]) {
      expect((await api('POST', 'decks/secret-deck/takedown', 'admin', { hidden })).statusCode).toBe(200);
    }
    expect(routed()).toEqual([]);
    expect(await listings()).not.toMatch(/secret/);
  });

  it('finishes a release whose edge write failed when it is repeated', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    seedDeck({ slug: 'secret-deck', headRev: 1, headVid: 'v1-aaaaaaaa', unreleased: true });
    edgeMap.put.mockRejectedValueOnce(new Error('kvs down'));
    expect((await api('POST', 'decks/secret-deck/release', 'owner', { baseRev: 1 })).statusCode).toBe(500);
    expect((await api('POST', 'decks/secret-deck/release', 'owner', { baseRev: 1 })).statusCode).toBe(200);
    expect(kvs.get('secret-deck')).toBe('d:v1-aaaaaaaa');
  });

  it('refuses a version meant to stay private once the deck is released, also when the release wins the race', async () => {
    const deck = seedDeck({ slug: 'secret-deck', headRev: 1, headVid: 'v1-aaaaaaaa' });
    const early = await commit(version(1, RID_A, { unreleased: true }), 'owner', 'secret-deck');
    expect(early).toMatchObject({ statusCode: 409, json: { code: 'released' } });
    decks.set('secret-deck', { ...deck, unreleased: true });
    beforeTransact = async () => { decks.set('secret-deck', { ...deck, unreleased: false }); };
    const raced = await commit(version(1, RID_A, { unreleased: true }), 'owner', 'secret-deck');
    expect(raced).toMatchObject({ statusCode: 409, json: { code: 'released' } });
    expect(decks.get('secret-deck')!.headRev).toBe(1);
    expect(versions).toEqual([]);
  });

  it('refuses a web publish and a restore the page showed as private once the deck is released', async () => {
    const draft = { revision: 0, title: 'Web', text: 'Hello', notes: '' };
    const sent = { revision: 1, requestId: RID_B, customer: null, unreleased: true };
    const publish = (more: object) => api('POST', 'drafts/secret-deck/publish', 'owner', { ...sent, ...more });
    const restore = (more: object) => api('POST', 'decks/secret-deck/restore', 'owner', { ...sent, rev: 1, ...more });
    expect((await api('PUT', 'drafts/secret-deck', 'owner', draft)).statusCode).toBe(200);
    expect((await publish({ baseRev: 0 })).statusCode).toBe(409);
    expect(decks.has('secret-deck')).toBe(false);

    expect((await api('POST', 'decks', 'owner', { slug: 'secret-deck', unreleased: true })).statusCode).toBe(201);
    expect((await publish({ baseRev: 0 })).statusCode).toBe(201);
    expect((await restore({ baseRev: 1, requestId: 'ffeeddcc-bbaa-4999-8888-777766665556' })).statusCode).toBe(201);
    expect(routed()).toEqual([]);

    decks.set('secret-deck', { ...decks.get('secret-deck')!, unreleased: false });
    for (const late of [await publish({ baseRev: 2, requestId: RID_A }), await restore({ baseRev: 2, requestId: RID_A })]) {
      expect(late).toMatchObject({ statusCode: 409, json: { code: 'released' } });
    }
    expect(decks.get('secret-deck')!.headRev).toBe(2);
  });

  it('never takes the flag from a commit and accepts only a boolean at creation', async () => {
    seedDeck({ slug: 'secret-deck' });
    expect((await commit(version(0, RID_A, { unreleased: false }), 'owner', 'secret-deck')).statusCode).toBe(400);
    expect((await commit(version(0, RID_A, { unreleased: true }), 'owner', 'secret-deck')).statusCode).toBe(409);
    for (const unreleased of ['true', 1, null]) {
      expect((await api('POST', 'decks', 'owner', { slug: 'other-deck', unreleased })).statusCode).toBe(400);
    }
    expect(decks.has('other-deck')).toBe(false);
  });
});
