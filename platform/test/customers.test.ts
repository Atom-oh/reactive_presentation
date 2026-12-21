import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DecryptCommand, EncryptCommand, InvalidCiphertextException, KMSClient } from '@aws-sdk/client-kms';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdTokenVerifier } from '../api/src/auth.js';
import { KeyExistsError, type EdgeMap } from '../api/src/edge-map.js';
import { customerHash } from '../api/src/customer.js';
import { createHandler, type FunctionUrlRequest } from '../api/src/handler.js';
import type { DeckItem } from '../api/src/store.js';
import { passwordProblem } from '../lib/dashboard/password-rule.js';
import { conditionHolds } from './fake-condition.js';

const ddb = mockClient(DynamoDBDocumentClient);
const s3 = mockClient(S3Client);
const kms = mockClient(KMSClient);
const SECRETS = 'CustomerSecrets';
const KEY_ID = 'arn:aws:kms:ap-northeast-2:123456789012:key/test';

// Not encryption: the bytes are reversed so a plaintext never appears verbatim, and the
// context is checked as KMS would, so a ciphertext only opens for the customer it was sealed for.
const sealFake = (ctx: Record<string, string> | undefined, text: Uint8Array) =>
  Uint8Array.from(Buffer.from(JSON.stringify({ ctx, p: Buffer.from(text).toString('base64') })).reverse());
function openFake(ctx: Record<string, string> | undefined, blob: Uint8Array): Uint8Array {
  const parsed = JSON.parse(Buffer.from(blob).reverse().toString());
  if (JSON.stringify(parsed.ctx) !== JSON.stringify(ctx)) throw new InvalidCiphertextException({ message: 'context', $metadata: {} });
  return Uint8Array.from(Buffer.from(parsed.p, 'base64'));
}

const PASSWORD = 'correct-horse-9';
const ACME = 'c:32bfded024c81120d4569ec5f00b530a8b958e303680832d0309607c3d820b25';

const USERS: Record<string, Record<string, unknown>> = {
  user: { sub: 'sub-user', name: 'User', email: 'user@x.io' },
  admin: { sub: 'sub-admin', name: 'Admin', email: 'admin@x.io', 'cognito:groups': ['admins'] },
  demo: { sub: 'sub-demo', name: 'Demo', email: 'Demo@AtomAI.click' },
};
const verifier: IdTokenVerifier = {
  verify: async (t) => {
    const claims = USERS[t];
    if (!claims) throw new Error('bad token');
    return claims;
  },
};

let decks: Map<string, DeckItem>;
let secrets: Map<string, Record<string, unknown>>;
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
  vi.stubEnv('TABLE_CUSTOMER_SECRETS', SECRETS);
  vi.stubEnv('CUSTOMER_KEY_ID', KEY_ID);
  vi.stubEnv('BASE_URL', 'https://example.test');
});
afterAll(() => {
  vi.unstubAllEnvs();
  ddb.restore();
  s3.restore();
  kms.restore();
});
beforeEach(() => {
  vi.stubEnv('PUBLISHER_GROUP', '');
  vi.stubEnv('PASSWORD_VIEW_DENY', 'demo@atomai.click');
  ddb.reset();
  s3.reset();
  kms.reset();
  decks = new Map();
  secrets = new Map();
  kvs = new Map();
  edgeMap = {
    get: vi.fn(async (k: string) => kvs.get(k)),
    list: vi.fn(async () => [...kvs].map(([key, value]) => ({ key, value }))),
    put: vi.fn(async (k: string, v: string, opts?: { ifAbsent?: boolean }) => {
      const current = kvs.get(k);
      if (opts?.ifAbsent && current !== undefined) throw new KeyExistsError(k, current);
      kvs.set(k, v);
    }),
    remove: vi.fn(async (k: string) => {
      kvs.delete(k);
    }),
  };
  ddb.on(GetCommand).callsFake(async (input) => ({
    Item: structuredClone(input.TableName === SECRETS ? secrets.get(input.Key.customer) : decks.get(input.Key.slug)),
  }));
  ddb.on(PutCommand, { TableName: SECRETS }).callsFake(async (input) => {
    secrets.set(input.Item.customer, structuredClone(input.Item));
    return {};
  });
  ddb.on(DeleteCommand, { TableName: SECRETS }).callsFake(async (input) => {
    secrets.delete(input.Key.customer);
    return {};
  });
  ddb.on(ScanCommand, { TableName: SECRETS }).callsFake(async (input) => {
    expect(input.ProjectionExpression).toBe('customer, routeDigest');
    return { Items: [...secrets.values()].map(({ customer, routeDigest }) => ({ customer, routeDigest })) };
  });
  kms.on(EncryptCommand).callsFake(async (input) => {
    expect(input.KeyId).toBe(KEY_ID);
    return { CiphertextBlob: sealFake(input.EncryptionContext, input.Plaintext) };
  });
  kms.on(DecryptCommand).callsFake(async (input) => ({ Plaintext: openFake(input.EncryptionContext, input.CiphertextBlob) }));
  ddb.on(ScanCommand, { TableName: 'Decks' }).callsFake(async (input) => ({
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
    ['relay', 'reserved'],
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

describe('PUT /api/v1/admin/customers/{customer} create and generate', () => {
  const quietCall = async (body: unknown, name = 'acme') => {
    const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const r = await call('PUT', `/api/v1/admin/customers/${name}`, 'admin', body);
    const logged = JSON.stringify(spies.map((s) => s.mock.calls));
    spies.forEach((s) => s.mockRestore());
    return { r, logged };
  };

  it('generates a password, stores only its hash and returns it once with no-store', async () => {
    const { r, logged } = await quietCall({ generate: true, create: true });
    expect(r.statusCode).toBe(200);
    expect(r.headers['Cache-Control']).toBe('private, no-store');
    const { password } = r.json;
    expect(r.json).toEqual({ customer: 'acme', created: true, password, generated: true });
    expect(password).toMatch(/^[a-km-zA-HJ-NP-Z2-9]{4}(-[a-km-zA-HJ-NP-Z2-9]{4}){3}$/);
    expect(kvs.get('acme')).toBe('c:' + customerHash('acme', password));
    expect(edgeMap.put).toHaveBeenCalledExactlyOnceWith('acme', 'c:' + customerHash('acme', password), { ifAbsent: true });
    expect(logged).not.toContain(password);
    expect(JSON.stringify(s3.calls().map((c) => c.args[0].input))).not.toContain(password);
  });

  it('generates a different password each time', async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 20; i++) seen.add((await quietCall({ generate: true })).r.json.password);
    expect(seen.size).toBe(20);
  });

  it('resets an existing customer with a generated password when create is not set', async () => {
    kvs.set('acme', ACME);
    const { r } = await quietCall({ generate: true });
    expect(r.statusCode).toBe(200);
    expect(r.json.created).toBe(false);
    expect(kvs.get('acme')).toBe('c:' + customerHash('acme', r.json.password));
  });

  it('is 409 customer_exists with create and keeps the old password and logo', async () => {
    kvs.set('acme', ACME);
    for (const body of [{ generate: true, create: true }, { password: PASSWORD, create: true }]) {
      const { r } = await quietCall(body);
      expect(r.statusCode).toBe(409);
      expect(r.json.code).toBe('customer_exists');
      expect(r.json.password).toBeUndefined();
    }
    expect(kvs.get('acme')).toBe(ACME);
    expect(edgeMap.put).not.toHaveBeenCalled();
    expect(s3Put('meta/customers/acme/logo.json')).toHaveLength(0);
  });

  it('maps a key that appears between the check and the write to customer_exists or route_taken', async () => {
    for (const [value, code] of [[ACME, 'customer_exists'], ['d:v1-aa', 'route_taken']]) {
      kvs.clear();
      edgeMap.get.mockResolvedValueOnce(undefined); // the pre-check misses the concurrent write
      kvs.set('acme', value);
      const { r } = await quietCall({ generate: true, create: true });
      expect(r.statusCode).toBe(409);
      expect(r.json.code).toBe(code);
      expect(r.json.password).toBeUndefined();
      expect(kvs.get('acme')).toBe(value);
      expect(s3Put('meta/customers/acme/logo.json')).toHaveLength(0);
    }
  });

  it('clears the logo of a customer it creates with create', async () => {
    await call('PUT', '/api/v1/admin/customers/acme', 'admin', { generate: true, create: true });
    expect(s3Put('meta/customers/acme/logo.json').map((i) => i.Body)).toEqual(['null']);
  });

  it('keeps the secret, the audit line, the catalog and the generated password when clearing the logo fails', async () => {
    s3.on(PutObjectCommand, { Key: 'meta/customers/acme/logo.json' }).rejects(new Error('s3 down'));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await call('PUT', '/api/v1/admin/customers/acme', 'admin', { generate: true, create: true });
    const audit = info.mock.calls.map((c) => JSON.parse(String(c[0])));
    const logged = JSON.stringify([info.mock.calls, errors.mock.calls]);
    info.mockRestore();
    errors.mockRestore();
    expect(r.statusCode).toBe(200);
    expect(r.json).toEqual({ customer: 'acme', created: true, password: expect.any(String), generated: true, warnings: ['logo_not_cleared'] });
    expect(kvs.get('acme')).toBe('c:' + customerHash('acme', r.json.password));
    expect(secrets.has('acme')).toBe(true);
    expect(audit.map((a) => [a.event, a.stored])).toEqual([['customer_password_set', true]]);
    expect(s3Put('meta/customers/acme/catalog.json')).toHaveLength(1);
    expect(logged).not.toContain(r.json.password);
  });

  it('still returns the password with a warning when publishing the catalog fails', async () => {
    s3.on(PutObjectCommand, { Key: 'meta/customers/acme/catalog.json' }).rejects(new Error('s3 down'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { r } = await quietCall({ generate: true, create: true });
    errors.mockRestore();
    expect(r.statusCode).toBe(200);
    expect(r.json.warnings).toEqual(['catalog_not_published']);
    expect(kvs.get('acme')).toBe('c:' + customerHash('acme', r.json.password));
    expect(secrets.has('acme')).toBe(true);
  });

  it('creates with a typed password under create and returns no password', async () => {
    const { r } = await quietCall({ password: PASSWORD, create: true });
    expect(r.statusCode).toBe(200);
    expect(r.json).toEqual({ customer: 'acme', created: true });
    expect(kvs.get('acme')).toBe(ACME);
  });

  it.each([
    [{ generate: true, password: PASSWORD }],
    [{ generate: false }],
    [{ generate: 'yes' }],
    [{ password: PASSWORD, create: 'true' }],
  ])('rejects %o with 400 bad_request', async (body) => {
    const { r } = await quietCall(body);
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe('bad_request');
    expect(edgeMap.put).not.toHaveBeenCalled();
  });

  it.each([
    ['Acme', 'invalid_slug'],
    [encodeURIComponent('고객사'), 'invalid_slug'],
    ['acme_corp', 'invalid_slug'],
    ['-acme', 'invalid_slug'],
    ['a', 'invalid_slug'],
    ['admin', 'reserved'],
    ['common', 'reserved'],
  ])('rejects the generated-password path %s with 400 %s', async (name, code) => {
    const { r } = await quietCall({ generate: true, create: true }, name);
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe(code);
    expect(edgeMap.put).not.toHaveBeenCalled();
  });

  it('is 403 for a non-admin and generates nothing', async () => {
    const r = await call('PUT', '/api/v1/admin/customers/acme', 'user', { generate: true, create: true });
    expect(r.statusCode).toBe(403);
    expect(r.json.password).toBeUndefined();
    expect(edgeMap.put).not.toHaveBeenCalled();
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
  for (const name of ['acme', 'beta', 'empty', 'gamma']) kvs.set(name, ACME);
  seedDeck({ slug: 'one', customer: 'acme' });
  seedDeck({ slug: 'two', customer: 'beta' });
  seedDeck({ slug: 'hidden', customer: 'empty', takenDown: true });
  seedDeck({ slug: 'three', customer: 'gamma' });
  seedDeck({ slug: 'public' });
  s3.on(HeadObjectCommand).callsFake(async input => {
    if (input.Key === 'meta/customers/gamma/logo.json') {
      return { Metadata: { 'display-name': Buffer.from('고객 C').toString('base64') } };
    }
    if (input.Key === 'meta/customers/acme/logo.json') return { ETag: 'legacy' };
    throw Object.assign(new Error(), { name: 'NotFound' });
  });
  s3.on(GetObjectCommand).callsFake(async input => {
    if (input.Key === 'meta/customers/acme/logo.json') {
      return { ETag: 'legacy', Body: { transformToString: async () => JSON.stringify({ displayName: '고객 A', poster: 'art' }) } };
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
    { name: 'gamma', displayName: '고객 C', entries: [expect.objectContaining({ slug: 'three' })] },
  ]);
  expect(result.body).not.toContain('ownerSub');
  expect((await call('GET', path, 'admin')).json).toEqual(result.json);
  expect(s3.commandCalls(GetObjectCommand)).toHaveLength(1);
});

it.each([
  ['HEAD', 'AccessDenied'],
  ['HEAD', 'SlowDown'],
  ['GET', 'InternalError'],
])('falls back only for the affected customer on logo %s %s and retries on the next visit', async (step, code) => {
  kvs.set('alpha', ACME);
  kvs.set('beta', ACME);
  seedDeck({ slug: 'first', customer: 'alpha' });
  seedDeck({ slug: 'second', customer: 'beta' });
  const target = { Key: 'meta/customers/alpha/logo.json' };
  const failure = Object.assign(new Error('S3 unavailable'), { name: code });
  s3.on(HeadObjectCommand).resolves({ Metadata: { 'display-name': Buffer.from('두 번째').toString('base64') } });
  const head = s3.on(HeadObjectCommand, target);
  if (step === 'HEAD') {
    head.rejectsOnce(failure);
  } else {
    head.resolvesOnce({ ETag: 'old' });
    s3.on(GetObjectCommand, target).rejects(failure);
  }
  head.resolves({ Metadata: { 'display-name': Buffer.from('첫 번째').toString('base64') } });

  const path = '/api/v1/customer-library';
  const result = await call('GET', path, 'user');
  expect(result.statusCode).toBe(200);
  expect(result.json.groups).toEqual([
    { name: 'alpha', displayName: 'alpha', entries: [expect.objectContaining({ slug: 'first' })] },
    { name: 'beta', displayName: '두 번째', entries: [expect.objectContaining({ slug: 'second' })] },
  ]);
  expect((await call('GET', path, 'user')).json.groups[0].displayName).toBe('첫 번째');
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
        { name: 'acme', decks: 2, password: 'reset_required' },
        { name: 'beta', decks: 0, password: 'reset_required' },
      ],
      canViewPasswords: true,
    });
    expect(r.body).not.toContain('c:');
    expect(r.body).not.toContain('32bfded0');
  });

  it('marks a customer stored only while its secret matches the live KVS value', async () => {
    await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: PASSWORD });
    await call('PUT', '/api/v1/admin/customers/beta', 'admin', { password: PASSWORD });
    kvs.set('beta', ACME); // changed behind the API's back
    kvs.set('gamma', ACME); // created before passwords were stored
    const r = await call('GET', '/api/v1/customers', 'user');
    expect(r.json.customers.map((c: { name: string; password: string }) => [c.name, c.password])).toEqual([
      ['acme', 'stored'], ['beta', 'reset_required'], ['gamma', 'reset_required'],
    ]);
    expect(kms.commandCalls(DecryptCommand)).toHaveLength(0);
    expect(r.body).not.toContain(PASSWORD);
  });
  it('still lists customers, without the password field, when the secrets table fails', async () => {
    kvs.set('acme', ACME);
    ddb.on(ScanCommand, { TableName: SECRETS }).rejects(new Error('ddb down'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await call('GET', '/api/v1/customers', 'user');
    errors.mockRestore();
    expect(r.statusCode).toBe(200);
    expect(r.json).toEqual({ customers: [{ name: 'acme', decks: 0 }], canViewPasswords: true });
  });
});

describe('GET /api/v1/customers/{customer}/password', () => {
  const view = async (token: string | undefined, name = 'acme') => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const spies = (['log', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const r = await call('GET', `/api/v1/customers/${name}/password`, token);
    const audit = info.mock.calls.map((c) => JSON.parse(String(c[0])));
    const logged = JSON.stringify([info.mock.calls, ...spies.map((x) => x.mock.calls)]);
    info.mockRestore();
    spies.forEach((x) => x.mockRestore());
    return { r, audit, logged };
  };

  it('shows the stored password to any signed-in user and audits who saw which customer without the password', async () => {
    const created = await call('PUT', '/api/v1/admin/customers/acme', 'admin', { generate: true, create: true });
    const { password } = created.json;
    const { r, audit, logged } = await view('user');
    expect(r.statusCode).toBe(200);
    expect(r.headers['Cache-Control']).toBe('private, no-store');
    expect(r.json).toEqual({ customer: 'acme', status: 'available', password, updatedAt: expect.any(String) });
    expect(audit).toEqual([{
      event: 'customer_password_view', customer: 'acme', sub: 'sub-user', email: 'user@x.io', outcome: 'shown', at: expect.any(String),
    }]);
    expect(logged).not.toContain(password);
    const sealed = kms.commandCalls(EncryptCommand)[0].args[0].input;
    expect(sealed.EncryptionContext).toEqual({ purpose: 'remarp-customer-password', customer: 'acme' });
    expect(kms.commandCalls(DecryptCommand)[0].args[0].input.EncryptionContext).toEqual(sealed.EncryptionContext);
  });

  it('stores a typed password too, with who changed it, and never the plaintext in DynamoDB', async () => {
    await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: PASSWORD });
    const item = secrets.get('acme')!;
    expect(item).toEqual({
      customer: 'acme', ciphertext: expect.any(Uint8Array), routeDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      updatedAt: expect.any(String), updatedBy: 'sub-admin',
    });
    expect(JSON.stringify(ddb.calls().map((c) => c.args[0].input))).not.toContain(PASSWORD);
    expect(JSON.stringify(ddb.calls().map((c) => c.args[0].input))).not.toContain(ACME.slice(2));
    expect((await view('user')).r.json.password).toBe(PASSWORD);
  });

  it('is reset_required not_stored for a customer created before passwords were kept', async () => {
    kvs.set('acme', ACME);
    const { r, audit } = await view('user');
    expect(r.json).toEqual({ customer: 'acme', status: 'reset_required', reason: 'not_stored' });
    expect(audit[0].outcome).toBe('not_stored');
  });

  it('is reset_required out_of_sync once the KVS hash no longer matches the stored password', async () => {
    await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: PASSWORD });
    kvs.set('acme', 'c:' + customerHash('acme', 'another-password'));
    const { r, logged } = await view('user');
    expect(r.json).toEqual({ customer: 'acme', status: 'reset_required', reason: 'out_of_sync' });
    expect(logged).not.toContain(PASSWORD);
  });

  it('will not open a secret copied to another customer, and audits the failure', async () => {
    await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: PASSWORD });
    await call('PUT', '/api/v1/admin/customers/beta', 'admin', { password: PASSWORD });
    secrets.set('beta', { ...secrets.get('acme')!, customer: 'beta' });
    const { r, audit, logged } = await view('user', 'beta');
    expect(r.statusCode).toBe(500);
    expect(r.body).not.toContain(PASSWORD);
    expect(audit.map((a) => [a.customer, a.outcome])).toEqual([['beta', 'error']]);
    expect(logged).not.toContain(PASSWORD);
  });

  it('is 401 without a token, 404 for a non-customer, and 403 outside the publisher group, auditing each signed-in refusal', async () => {
    kvs.set('deck-p', 'd:v1-aa');
    const anonymous = await view(undefined);
    expect(anonymous.r.statusCode).toBe(401);
    // No verified caller to name, so a 401 has no audit line.
    expect(anonymous.audit).toEqual([]);
    const missing = await view('user', 'deck-p');
    expect(missing.r.statusCode).toBe(404);
    expect(missing.audit).toEqual([{
      event: 'customer_password_view', customer: 'deck-p', sub: 'sub-user', email: 'user@x.io', outcome: 'not_found', at: expect.any(String),
    }]);
    vi.stubEnv('PUBLISHER_GROUP', 'publishers');
    kvs.set('acme', ACME);
    const { r, audit } = await view('user');
    expect(r.statusCode).toBe(403);
    expect(audit.map((a) => [a.customer, a.sub, a.outcome])).toEqual([['acme', 'sub-user', 'forbidden']]);
    expect(kms.commandCalls(DecryptCommand)).toHaveLength(0);
  });

  it('audits an encoded slash, but not a path segment that is not valid percent-encoding, which never reaches the route', async () => {
    const slash = await view('user', 'a%2Fb');
    expect(slash.r.statusCode).toBe(404);
    expect(slash.audit.map((a) => [a.customer, a.outcome])).toEqual([['a/b', 'not_found']]);
    const broken = await view('user', '%zz');
    expect(broken.r.statusCode).toBe(404);
    expect(broken.audit).toEqual([]);
  });

  it('caps the audited name of an invalid path', async () => {
    const { r, audit } = await view('user', 'x'.repeat(300));
    expect(r.statusCode).toBe(404);
    expect(audit).toHaveLength(1);
    expect(audit[0].customer).toBe('x'.repeat(128));
  });

  it.each([
    ['the secrets table', () => { ddb.on(GetCommand, { TableName: SECRETS }).rejects(new Error('ddb down')); }],
    ['the KVS customer check', () => { edgeMap.get.mockRejectedValueOnce(new Error('kvs down')); }],
    ['the KVS check after decrypting', () => { edgeMap.get.mockImplementationOnce(async (k: string) => kvs.get(k)).mockRejectedValueOnce(new Error('kvs down')); }],
  ])('audits one error line, without the password, when %s fails', async (_, fail) => {
    await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: PASSWORD });
    fail();
    const { r, audit, logged } = await view('user');
    expect(r.statusCode).toBe(500);
    expect(r.body).not.toContain(PASSWORD);
    expect(audit.map((a) => [a.customer, a.outcome])).toEqual([['acme', 'error']]);
    expect(logged).not.toContain(PASSWORD);
  });

  it('keeps the secret after a reset and removes it with the customer', async () => {
    await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: PASSWORD });
    const reset = await call('PUT', '/api/v1/admin/customers/acme', 'admin', { generate: true });
    expect((await view('user')).r.json.password).toBe(reset.json.password);
    expect((await call('DELETE', '/api/v1/admin/customers/acme', 'admin')).statusCode).toBe(204);
    expect(secrets.has('acme')).toBe(false);
  });
});

describe('password view deny list', () => {
  const quiet = async <T>(fn: () => Promise<T>) => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const result = await fn();
    const audit = info.mock.calls.map((c) => JSON.parse(String(c[0])));
    info.mockRestore();
    return { result, audit };
  };

  it('refuses the shared demo account by its verified email claim, case-insensitively, and audits it', async () => {
    await quiet(() => call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: PASSWORD }));
    ddb.resetHistory();
    kms.resetHistory();
    const { result: r, audit } = await quiet(() => call('GET', '/api/v1/customers/acme/password', 'demo'));
    expect(r.statusCode).toBe(403);
    expect(r.json.code).toBe('password_view_denied');
    expect(r.body).not.toContain(PASSWORD);
    expect(audit).toEqual([{
      event: 'customer_password_view', customer: 'acme', sub: 'sub-demo', email: 'Demo@AtomAI.click', outcome: 'denied', at: expect.any(String),
    }]);
    expect(kms.commandCalls(DecryptCommand)).toHaveLength(0);
    expect(ddb.commandCalls(GetCommand).filter((c) => c.args[0].input.TableName === SECRETS)).toHaveLength(0);
  });

  it('ignores identity the client sends itself', async () => {
    await quiet(() => call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: PASSWORD }));
    const res = await quiet(() => handle({
      ...req('GET', '/api/v1/customers/acme/password', 'demo'),
      headers: { 'x-remarp-token': 'demo', 'x-remarp-email': 'user@x.io', email: 'user@x.io' },
      queryStringParameters: { email: 'user@x.io', sub: 'sub-user' },
    }));
    expect(res.result.statusCode).toBe(403);
  });

  it('tells the list who may view, so clients can hide the button', async () => {
    kvs.set('acme', ACME);
    expect((await call('GET', '/api/v1/customers', 'demo')).json).toMatchObject({ canViewPasswords: false, customers: [{ name: 'acme' }] });
    expect((await call('GET', '/api/v1/customers', 'user')).json.canViewPasswords).toBe(true);
    expect((await call('GET', '/api/v1/customers', 'admin')).json.canViewPasswords).toBe(true);
  });

  it('follows PASSWORD_VIEW_DENY, by sub as well as email', async () => {
    await quiet(() => call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: PASSWORD }));
    vi.stubEnv('PASSWORD_VIEW_DENY', 'none');
    expect((await quiet(() => call('GET', '/api/v1/customers/acme/password', 'demo'))).result.statusCode).toBe(200);
    vi.stubEnv('PASSWORD_VIEW_DENY', 'other@x.io,0a1b2c3d-1111-4222-8333-444455556666');
    USERS.user.sub = '0a1b2c3d-1111-4222-8333-444455556666';
    try {
      expect((await quiet(() => call('GET', '/api/v1/customers/acme/password', 'user'))).result.json.code).toBe('password_view_denied');
    } finally {
      USERS.user.sub = 'sub-user';
    }
  });
});

describe('PUT /api/v1/admin/customers/{customer} secret storage failures', () => {
  it('touches nothing when KMS cannot encrypt', async () => {
    kms.on(EncryptCommand).rejects(new Error('kms down'));
    const r = await call('PUT', '/api/v1/admin/customers/acme', 'admin', { generate: true, create: true });
    expect(r.statusCode).toBe(500);
    expect(edgeMap.put).not.toHaveBeenCalled();
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  it('is 503 password_not_stored when the secret write fails after the KVS write, and the list shows reset_required', async () => {
    ddb.on(PutCommand, { TableName: SECRETS }).rejects(new Error('ddb down'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await call('PUT', '/api/v1/admin/customers/acme', 'admin', { generate: true, create: true });
    const logged = JSON.stringify(errors.mock.calls);
    errors.mockRestore();
    expect(r.statusCode).toBe(503);
    expect(r.json.code).toBe('password_not_stored');
    expect(r.json).toMatchObject({ customer: 'acme', created: true, generated: true });
    // Still the password the gate checks, so viewers are not locked out.
    expect(kvs.get('acme')).toBe('c:' + customerHash('acme', r.json.password));
    expect(logged).not.toMatch(/[a-km-zA-HJ-NP-Z2-9]{4}-[a-km-zA-HJ-NP-Z2-9]{4}/);
    expect(s3Put('meta/customers/acme/catalog.json')).toHaveLength(1);
    ddb.on(PutCommand, { TableName: SECRETS }).callsFake(async (input) => {
      secrets.set(input.Item.customer, input.Item);
      return {};
    });
    expect((await call('GET', '/api/v1/customers', 'admin')).json.customers[0].password).toBe('reset_required');
    // As the error says: a retry with create is refused, one without it recovers.
    expect((await call('PUT', '/api/v1/admin/customers/acme', 'admin', { generate: true, create: true })).json.code).toBe('customer_exists');
    const retry = await call('PUT', '/api/v1/admin/customers/acme', 'admin', { generate: true });
    expect(retry.statusCode).toBe(200);
    expect(kvs.get('acme')).toBe('c:' + customerHash('acme', retry.json.password));
    expect((await call('GET', '/api/v1/customers', 'admin')).json.customers[0].password).toBe('stored');
  });

  it('audits every create and reset without the password', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const made = await call('PUT', '/api/v1/admin/customers/acme', 'admin', { generate: true, create: true });
    await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: PASSWORD });
    const lines = info.mock.calls.map((c) => String(c[0]));
    info.mockRestore();
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { event: 'customer_password_set', customer: 'acme', sub: 'sub-admin', email: 'admin@x.io', created: true, generated: true, stored: true, at: expect.any(String) },
      { event: 'customer_password_set', customer: 'acme', sub: 'sub-admin', email: 'admin@x.io', created: false, generated: false, stored: true, at: expect.any(String) },
    ]);
    expect(lines.join()).not.toContain(made.json.password);
    expect(lines.join()).not.toContain(PASSWORD);
  });

  it('is still 503 with the generated password when the catalog cannot be published either', async () => {
    ddb.on(PutCommand, { TableName: SECRETS }).rejects(new Error('ddb down'));
    s3.on(PutObjectCommand, { Key: 'meta/customers/acme/catalog.json' }).rejects(new Error('s3 down'));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await call('PUT', '/api/v1/admin/customers/acme', 'admin', { generate: true, create: true });
    const audit = info.mock.calls.map((c) => JSON.parse(String(c[0])));
    info.mockRestore();
    errors.mockRestore();
    expect(r.statusCode).toBe(503);
    expect(r.json).toMatchObject({ code: 'password_not_stored', generated: true, warnings: ['catalog_not_published'] });
    expect(kvs.get('acme')).toBe('c:' + customerHash('acme', r.json.password));
    expect(audit.map((a) => [a.event, a.stored])).toEqual([['customer_password_set', false]]);
  });

  it('does not echo a typed password in the 503', async () => {
    ddb.on(PutCommand, { TableName: SECRETS }).rejects(new Error('ddb down'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: PASSWORD });
    errors.mockRestore();
    expect(r.statusCode).toBe(503);
    expect(r.json).toMatchObject({ code: 'password_not_stored', customer: 'acme', created: true });
    expect(r.body).not.toContain(PASSWORD);
  });

  it('deletes the secret before the KVS key, so a failed delete can be retried', async () => {
    await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: PASSWORD });
    ddb.on(DeleteCommand, { TableName: SECRETS }).rejects(new Error('ddb down'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await call('DELETE', '/api/v1/admin/customers/acme', 'admin')).statusCode).toBe(500);
    errors.mockRestore();
    expect(kvs.has('acme')).toBe(true);
    expect(secrets.has('acme')).toBe(true);
    ddb.on(DeleteCommand, { TableName: SECRETS }).callsFake(async (input) => {
      secrets.delete(input.Key.customer);
      return {};
    });
    expect((await call('DELETE', '/api/v1/admin/customers/acme', 'admin')).statusCode).toBe(204);
    expect(kvs.has('acme')).toBe(false);
    expect(secrets.has('acme')).toBe(false);
  });

  it.each([['8 spaces', ' '.repeat(8)], ['4 emoji', '🔑🔑🔑🔑'], ['7 letters padded with spaces', '  abcdefg  ']])(
    'rejects %s as weak_password', async (_, password) => {
      const r = await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password });
      expect(r.statusCode).toBe(400);
      expect(r.json.code).toBe('weak_password');
      expect(kms.commandCalls(EncryptCommand)).toHaveLength(0);
    });

  it('keeps edge spaces of a typed password, because the gate hashes what the customer types', async () => {
    const quiet = vi.spyOn(console, 'info').mockImplementation(() => {});
    const r = await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: ' ' + PASSWORD + ' ' });
    quiet.mockRestore();
    expect(r.statusCode).toBe(200);
    expect(kvs.get('acme')).toBe('c:' + customerHash('acme', ' ' + PASSWORD + ' '));
  });

  it('removes a secret that a racing reset stored between the first secret delete and the KVS removal', async () => {
    await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: PASSWORD });
    const remove = edgeMap.remove.getMockImplementation()!;
    edgeMap.remove.mockImplementationOnce(async (k: string) => {
      secrets.set(k, { customer: k, ciphertext: new Uint8Array([1]), routeDigest: 'x', updatedAt: 'now', updatedBy: 'sub-admin' });
      await remove(k);
    });
    expect((await call('DELETE', '/api/v1/admin/customers/acme', 'admin')).statusCode).toBe(204);
    expect(kvs.has('acme')).toBe(false);
    expect(secrets.has('acme')).toBe(false);
  });

  it('still deletes the customer when only the second secret delete fails', async () => {
    await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: PASSWORD });
    ddb.on(DeleteCommand, { TableName: SECRETS })
      .callsFakeOnce(async (input) => { secrets.delete(input.Key.customer); return {}; })
      .rejects(new Error('ddb down'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await call('DELETE', '/api/v1/admin/customers/acme', 'admin');
    errors.mockRestore();
    expect(r.statusCode).toBe(204);
    expect(kvs.has('acme')).toBe(false);
  });

  it('rejects a typed password longer than 128 characters', async () => {
    const r = await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password: 'x'.repeat(129) });
    expect(r.statusCode).toBe(400);
    expect(r.json.code).toBe('password_too_long');
    expect(kms.commandCalls(EncryptCommand)).toHaveLength(0);
  });

  // The dashboard checks a typed password before its confirmation; it must not refuse what the API takes, or the reverse.
  it.each([
    ['1234567'], ['12345678'], [' '.repeat(8)], ['  abcdefg  '], [' abcdefgh '], ['\u3000abcdefg\u3000'],
    ['🔑🔑🔑🔑'], ['🔑'.repeat(8)], ['x'.repeat(128)], ['x'.repeat(129)], ['🔑'.repeat(64)], ['🔑'.repeat(65)],
  ])('the dashboard rule judges %j as the API does', async (password) => {
    const quiet = vi.spyOn(console, 'info').mockImplementation(() => {});
    const r = await call('PUT', '/api/v1/admin/customers/acme', 'admin', { password });
    quiet.mockRestore();
    expect([200, 400]).toContain(r.statusCode);
    expect(passwordProblem(password)).toBe(r.statusCode === 200 ? null : r.json.code);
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
