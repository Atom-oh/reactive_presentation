import { createHash } from 'node:crypto';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import {
  CopyObjectCommand, DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdTokenVerifier } from '../api/src/auth.js';
import { createPptxHandler } from '../api/src/pptx/handler.js';
import { handler as cleanup } from '../api/src/pptx/cleanup.js';
import lock from '../pptx/converter.lock.json' with { type: 'json' };

// Creating the deck and its version is the existing code with tests of its own.
const deck = vi.hoisted(() => ({ created: [] as unknown[], committed: [] as Record<string, any>[], rev: 0 }));
vi.mock('../api/src/decks.js', async original => ({
  ...await original<typeof import('../api/src/decks.js')>(),
  createDeck: vi.fn(async ({ body, caller }: any) => {
    deck.created.push(body);
    rows.set(`Decks|${body.slug}`, { ...body, ownerSub: caller.sub, headRev: 0, createdAt: new Date().toISOString() });
    return { status: 201 };
  }),
}));
vi.mock('../api/src/versions.js', async original => ({
  ...await original<typeof import('../api/src/versions.js')>(),
  commitVersion: vi.fn(async ({ body, params }: any) => {
    deck.committed.push(body);
    const item = rows.get(`Decks|${params.slug}`)!;
    item.headRev = body.baseRev + 1;
    return { status: 201, body: { rev: item.headRev, vid: `v${item.headRev}-x` } };
  }),
}));

const ddb = mockClient(DynamoDBDocumentClient);
const s3 = mockClient(S3Client);
const lambda = mockClient(LambdaClient);
const sts = mockClient(STSClient);

const DEMO = 'd4a80dfc-5071-7081-26ba-fa037d655bdd';
const USERS: Record<string, Record<string, unknown>> = {
  ana: { sub: 'sub-ana', email: 'ana@x.io', name: 'Ana' },
  bo: { sub: 'sub-bo', email: 'bo@x.io', name: 'Bo' },
  admin: { sub: 'sub-admin', email: 'admin@x.io', name: 'Admin', 'cognito:groups': ['admins'] },
  demo: { sub: 'sub-demo', email: 'Demo@atomai.click', name: 'Demo' },
  renamed: { sub: DEMO, email: 'other@x.io', name: 'Demo' },
};
const verifier: IdTokenVerifier = {
  verify: async token => {
    if (!USERS[token]) throw new Error('bad token');
    return USERS[token];
  },
};

let rows: Map<string, Record<string, any>>;
let files: Map<string, Buffer>;
const rowKey = (table: string, key: Record<string, string>) => (table === 'Jobs' ? `Jobs|${key.ownerSub}|${key.jobId}` : `${table}|${key.slug}`);
const jobs = () => [...rows].filter(([key]) => key.startsWith('Jobs|')).map(([, row]) => row);
const missing = () => Object.assign(new Error('no such key'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
const refused = () => new ConditionalCheckFailedException({ message: 'condition', $metadata: {} });

/** The four condition shapes jobs.ts uses. */
function holds(row: Record<string, any> | undefined, input: Record<string, any>): boolean {
  const value = (token: string) => input.ExpressionAttributeValues?.[token];
  const field = (token: string) => row?.[input.ExpressionAttributeNames?.[token] ?? token];
  return String(input.ConditionExpression).split(' OR ').some(either => either.split(' AND ').every(term => {
    const call = /^(\w+)\((#?\w+)\)$/.exec(term);
    if (call) return (field(call[2]) !== undefined) === (call[1] === 'attribute_exists');
    const [left, operator, right] = term.split(' ');
    if (operator === '<') return field(left) < value(right);
    if (operator === '=') return JSON.stringify(field(left)) === JSON.stringify(value(right));
    throw new Error(`unknown condition ${term}`);
  }));
}

beforeEach(() => {
  for (const [name, value] of Object.entries({
    TABLE_PPTX: 'Jobs', TABLE_DECKS: 'Decks', TABLE_VERSIONS: 'Versions', TABLE_DRAFTS: 'Drafts', PPTX_BUCKET: 'private', BUCKET: 'public',
    PPTX_CONVERTER: 'converter', PPTX_ACCESS_ROLE: 'arn:aws:iam::111111111111:role/job', USER_POOL_ID: 'pool', PUBLISHER_GROUP: '',
    PASSWORD_VIEW_DENY: '', AWS_REGION: 'ap-northeast-2', AWS_ACCESS_KEY_ID: 'x', AWS_SECRET_ACCESS_KEY: 'x',
  })) vi.stubEnv(name, value);
  vi.useRealTimers();
  rows = new Map();
  files = new Map();
  Object.assign(deck, { created: [], committed: [] });
  for (const mock of [ddb, s3, lambda, sts]) mock.reset();

  ddb.on(GetCommand).callsFake(input => ({ Item: structuredClone(rows.get(rowKey(input.TableName, input.Key))) }));
  ddb.on(PutCommand).callsFake(input => {
    rows.set(rowKey(input.TableName, input.Item), JSON.parse(JSON.stringify(input.Item)));
    return {};
  });
  ddb.on(DeleteCommand).callsFake(input => {
    rows.delete(rowKey(input.TableName, input.Key));
    return {};
  });
  ddb.on(UpdateCommand).callsFake(input => {
    const key = rowKey(input.TableName, input.Key);
    const row = rows.get(key);
    if (!holds(row, input)) throw refused();
    const next: Record<string, any> = { ...input.Key, ...row };
    for (const [, name, value] of input.UpdateExpression.matchAll(/(#?\w+) = (:\w+)/g)) {
      next[input.ExpressionAttributeNames?.[name] ?? name] = input.ExpressionAttributeValues[value];
    }
    if (input.UpdateExpression.includes('ADD used')) next.used = (row?.used ?? 0) + 1;
    rows.set(key, next);
    return {};
  });
  ddb.on(QueryCommand).callsFake(input => ({
    Items: structuredClone(jobs().filter(row => (input.IndexName
      ? row.publishedSlug === input.ExpressionAttributeValues[':slug'] : row.ownerSub === input.ExpressionAttributeValues[':owner']))),
  }));
  ddb.on(ScanCommand).callsFake(input => ({ Items: jobs().filter(row => row.expiresAt <= input.ExpressionAttributeValues[':now']) }));

  s3.on(PutObjectCommand).callsFake(input => {
    files.set(`${input.Bucket}/${input.Key}`, Buffer.from(input.Body));
    return {};
  });
  s3.on(GetObjectCommand).callsFake(input => {
    const body = files.get(`${input.Bucket}/${input.Key}`);
    if (!body) throw missing();
    return { ContentLength: body.length, Body: { transformToByteArray: async () => body } };
  });
  s3.on(HeadObjectCommand).callsFake(input => {
    const body = files.get(`${input.Bucket}/${input.Key}`);
    if (!body) throw missing();
    return { ContentLength: body.length, ETag: '"e"', ChecksumType: 'FULL_OBJECT', ChecksumSHA256: createHash('sha256').update(body).digest('base64') };
  });
  s3.on(CopyObjectCommand).callsFake(input => {
    files.set(`${input.Bucket}/${input.Key}`, files.get(input.CopySource)!);
    return {};
  });
  s3.on(DeleteObjectCommand).callsFake(input => {
    files.delete(`${input.Bucket}/${input.Key}`);
    return {};
  });
  s3.on(ListObjectsV2Command).callsFake(input => ({
    Contents: [...files].filter(([key]) => key.startsWith(`${input.Bucket}/${input.Prefix}`))
      .map(([key, body]) => ({ Key: key.slice(input.Bucket.length + 1), Size: body.length })),
  }));
  s3.on(DeleteObjectsCommand).callsFake(input => {
    for (const { Key } of input.Delete.Objects) files.delete(`${input.Bucket}/${Key}`);
    return {};
  });
  lambda.on(InvokeCommand).resolves({ StatusCode: 202 });
  sts.on(AssumeRoleCommand).resolves({ Credentials: { AccessKeyId: 'a', SecretAccessKey: 'b', SessionToken: 'c', Expiration: new Date() } });
});
afterAll(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  for (const mock of [ddb, s3, lambda, sts]) mock.restore();
});

const edgeMap = { get: async () => undefined, list: async () => [], put: async () => {}, remove: async () => {} };
const JOBS = '/api/v1/pptx/jobs';
async function call(token: string | undefined, method: string, path: string, body?: unknown) {
  const handle = createPptxHandler({ verifier, edgeMap } as never);
  const response = await handle({
    rawPath: path, headers: token ? { 'x-remarp-token': token } : {}, body: body === undefined ? undefined : JSON.stringify(body),
    requestContext: { http: { method } },
  });
  return { status: response.statusCode, json: response.body ? JSON.parse(response.body) : undefined };
}

const now = () => Math.floor(Date.now() / 1000);
const bytes = Buffer.from('PK pretend');
const put = (id: string, path: string, value: unknown) =>
  files.set(`private/jobs/${id}/${path}`, Buffer.isBuffer(value) ? value : Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)));
const create = (token = 'ana', name = '제안서 "2차" (Final)', extra = {}) =>
  call(token, 'POST', JOBS, { name, customer: null, folderId: null, pptxBytes: bytes.length, ...extra });
const upload = (id: string, token = 'ana') => call(token, 'PUT', `${JOBS}/${id}/parts/pptx/0`, { data: bytes.toString('base64') });

async function started(token = 'ana', name?: string) {
  const { json } = await create(token, name);
  await upload(json.id, token);
  expect((await call(token, 'POST', `${JOBS}/${json.id}/start`)).status).toBe(202);
  return json.id as string;
}
async function converted(token = 'ana', name?: string) {
  const id = await started(token, name);
  put(id, 'status.json', { state: 'ready', at: now() });
  put(id, 'work/result.json', {
    slides: [{ title: '하나', original: true, difference: 3 }, { title: '둘', hidden: true, original: true, difference: 41.5 }, { title: '셋', original: false, difference: null }],
    ratio: 16 / 9, notice: ['SmartArt'], source: 'libreoffice', notes: 1, links: 0, extra: 'private',
  });
  return id;
}

const PICTURE = Buffer.from('jpeg');
const image = `images/${createHash('sha256').update(PICTURE).digest('hex')}.jpg`;
const page = (body = '') => '<!DOCTYPE html>\n<html lang="ko" data-rp-format="1" data-rp-fw="4.0" data-rp-modules="nav pen">\n<head>\n<meta charset="utf-8">\n'
  + '<meta name="generator" content="remarp">\n<title>덱</title>\n<link rel="stylesheet" href="_fw/4.0/theme.css">\n<style>.a{padding:0}</style>\n'
  + `<script src="_fw/4.0/remarp.js"></script>\n</head>\n<body>\n<section><img src="${image}" alt=""></section>${body}\n</body>\n</html>\n`;
const runtime = Object.entries(lock.files).filter(([path]) => path.startsWith('_fw/4.0/'));

async function built(id: string, body = '', pictures: number[] = [2]) {
  const { status, json } = await call('ana', 'POST', `${JOBS}/${id}/build`, { pictures });
  expect(status).toBe(202);
  put(id, `build/${json.id}/status.json`, { state: 'ready', at: now() });
  put(id, `build/${json.id}/result.json`, {
    files: [{ path: 'index.html', sha256: 'a claim nobody reads' }, { path: image }], quality: { score: 88, label: '좋음', findings: [{ severity: 'warning', message: 'm', slides: [2] }] },
  });
  put(id, `build/${json.id}/files/index.html`, page(body));
  put(id, `build/${json.id}/files/${image}`, PICTURE);
  return json.id as string;
}
/** S3 reports the framework files with the checksums of the pinned copy. */
function framework(change?: string) {
  const real = new Map(runtime);
  s3.on(HeadObjectCommand).callsFake(input => {
    const path = input.Key.split('/files/')[1];
    const known = real.get(path);
    const body = files.get(`${input.Bucket}/${input.Key}`);
    const digest = known && path !== change ? Buffer.from(known, 'hex') : createHash('sha256').update(body ?? 'x').digest();
    return { ContentLength: 10, ETag: '"e"', ChecksumType: 'FULL_OBJECT', ChecksumSHA256: digest.toString('base64') };
  });
}

describe('access', () => {
  it('needs a signed-in user who may publish, and keeps the shared demo account out by email and by sub', async () => {
    expect((await call(undefined, 'GET', JOBS)).status).toBe(401);
    expect((await call('ana', 'GET', JOBS)).status).toBe(200);
    for (const token of ['demo', 'renamed']) {
      expect((await call(token, 'GET', JOBS)).status).toBe(403);
      expect((await create(token)).status).toBe(403);
    }
    vi.stubEnv('PUBLISHER_GROUP', 'publishers');
    expect((await create()).status).toBe(403);
  });

  it('hides a job from everyone but its owner, administrators included', async () => {
    const id = await converted();
    put(id, 'work/originals/1.jpg', Buffer.from([0xff, 0xd8, 1]));
    put(id, 'work/notes.txt', '비공개');
    for (const token of ['bo', 'admin']) {
      expect((await call(token, 'GET', JOBS)).json.jobs).toEqual([]);
      for (const [method, path, body] of [
        ['GET', ''], ['DELETE', ''], ['GET', '/slides/1'], ['GET', '/notes'], ['POST', '/start'], ['POST', '/build', { pictures: [] }],
        ['POST', '/publish', { buildId: 'x' }], ['PUT', '/parts/pptx/0', { data: 'AAAA' }],
      ] as const) expect((await call(token, method, `${JOBS}/${id}${path}`, body)).status, `${method} ${path}`).toBe(404);
    }
    expect((await call('ana', 'GET', `${JOBS}/${id}/notes`)).json.text).toBe('비공개');
  });

  it('answers only its own routes', async () => {
    expect((await call('ana', 'GET', '/api/v1/decks/x')).status).toBe(404);
  });
});

describe('upload', () => {
  it('takes names like every other deck, and refuses a used one and wrong sizes', async () => {
    const { status, json } = await create();
    expect(status).toBe(201);
    expect(json).toMatchObject({ title: '제안서 "2차" (Final)', pieceBytes: 4 * 1024 * 1024, progress: { state: 'uploading' } });
    rows.set(`Decks|${json.slug}`, { slug: json.slug });
    expect(await create()).toMatchObject({ status: 409, json: { code: 'slug_taken' } });
    for (const pptxBytes of [0, -1, 1.5, '9', null]) expect((await create('ana', 'x1', { pptxBytes })).status).toBe(400);
    expect((await create('ana', 'x1', { pptxBytes: 97 * 1024 * 1024 })).status).toBe(413);
    expect((await create('ana', 'x1', { pdfBytes: 97 * 1024 * 1024 })).status).toBe(413);
  });

  it('accepts only the declared pieces, and starts only when all are there', async () => {
    const { json: { id } } = await create();
    const part = (path: string, data: string) => call('ana', 'PUT', `${JOBS}/${id}/parts/${path}`, { data });
    expect((await part('pptx/0', Buffer.from('short').toString('base64'))).status).toBe(400);
    expect((await part('pptx/1', bytes.toString('base64'))).status).toBe(400);
    expect((await part('pdf/0', bytes.toString('base64'))).status).toBe(400);
    expect((await part('exe/0', 'AAAA')).status).toBe(404);
    expect((await part('pptx/0', 'not base64!')).status).toBe(400);
    expect(await call('ana', 'POST', `${JOBS}/${id}/start`)).toMatchObject({ status: 409, json: { code: 'not_uploaded' } });
    expect((await upload(id)).status).toBe(204);
    expect((await call('ana', 'POST', `${JOBS}/${id}/start`)).status).toBe(202);
    expect((await upload(id)).json.code).toBe('already_started');
    expect((await call('ana', 'POST', `${JOBS}/${id}/start`)).json.code).toBe('already_started');
  });

  it('limits conversions at once and uploads per day', async () => {
    await started('ana', 'a1');
    await started('ana', 'a2');
    const { json: { id } } = await create('ana', 'a3');
    await upload(id);
    expect(await call('ana', 'POST', `${JOBS}/${id}/start`)).toMatchObject({ status: 429, json: { code: 'too_many_running' } });
    await started('bo', 'b1');
    rows.set(`Jobs|#usage/sub-ana|${new Date().toISOString().slice(0, 10)}/uploads`, { ownerSub: '#usage/sub-ana', used: 40 });
    expect(await create('ana', 'a4')).toMatchObject({ status: 429, json: { code: 'daily_limit' } });
  });
});

describe('conversion', () => {
  it('gives the converter credentials for this job only, in an environment of its own', async () => {
    const id = await started();
    const { RoleArn, Policy } = sts.commandCalls(AssumeRoleCommand)[0].args[0].input;
    expect(RoleArn).toBe('arn:aws:iam::111111111111:role/job');
    const policy = JSON.parse(Policy!);
    const resources = policy.Statement.flatMap((s: { Resource: string[] }) => s.Resource);
    expect(resources.every((r: string) => r.startsWith(`arn:aws:s3:::private/jobs/${id}/`))).toBe(true);
    expect(policy.Statement.find((s: { Action: string }) => s.Action === 's3:PutObject').Resource.join()).not.toContain('/in/');
    const { TenantId, InvocationType, Payload } = lambda.commandCalls(InvokeCommand)[0].args[0].input;
    expect([TenantId, InvocationType]).toEqual([id, 'Event']);
    expect(JSON.parse(String(Payload))).toMatchObject({ action: 'convert', prefix: `jobs/${id}`, bucket: 'private', parts: { pptx: 1 } });
  });

  it('says so at once when the converter does not start, and lets the user try again', async () => {
    const { json: { id } } = await create();
    await upload(id);
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    lambda.on(InvokeCommand).rejectsOnce(new Error('down')).resolves({});
    expect(await call('ana', 'POST', `${JOBS}/${id}/start`)).toMatchObject({ status: 503, json: { code: 'not_started' } });
    expect((await call('ana', 'GET', `${JOBS}/${id}`)).json.progress).toMatchObject({ state: 'failed', code: 'not_started' });
    expect((await call('ana', 'POST', `${JOBS}/${id}/start`)).status).toBe(202);
  });

  it('reports progress, failure and silence', async () => {
    const id = await started();
    const progress = async () => (await call('ana', 'GET', `${JOBS}/${id}`)).json.progress;
    expect(await progress()).toEqual({ state: 'waiting' });
    put(id, 'status.json', { state: 'running', step: 'originals', done: 3, total: 9, at: now() });
    expect(await progress()).toEqual({ state: 'running', step: 'originals', done: 3, total: 9 });
    put(id, 'status.json', { state: 'failed', code: 'not_pptx', message: 'm', at: now() });
    expect(await progress()).toMatchObject({ state: 'failed', code: 'not_pptx' });
    put(id, 'status.json', { state: 'running', at: now() });
    put(id, 'status.json', { state: 'running', at: now() + 86_400 });
    expect(await progress()).toEqual({ state: 'failed', code: 'stopped' });
    put(id, 'status.json', { state: 'running', at: now() });
    vi.useFakeTimers({ now: Date.now() + 17 * 60_000, toFake: ['Date'] });
    expect(await progress()).toEqual({ state: 'failed', code: 'stopped' });
  });

  it('returns the comparison without fields it does not know, and both pictures of a slide', async () => {
    const id = await converted();
    const { json } = await call('ana', 'GET', `${JOBS}/${id}`);
    expect(json.result.slides.map((s: { n: number; difference: number; hidden: boolean }) => [s.n, s.difference, s.hidden])).toEqual([[1, 3, false], [2, 41.5, true], [3, null, false]]);
    expect(JSON.stringify(json)).not.toContain('private');
    put(id, 'work/originals/2.jpg', Buffer.from([0xff, 0xd8, 1]));
    put(id, 'work/results/2.jpg', '<svg onload=alert(1)>');
    expect((await call('ana', 'GET', `${JOBS}/${id}/slides/2`)).json).toEqual({ original: 'data:image/jpeg;base64,/9gB', result: null });
    expect((await call('ana', 'GET', `${JOBS}/${id}/slides/0`)).status).toBe(404);
  });
});

describe('build and publish', () => {
  it('counts builds and conversions of a user together', async () => {
    const [first, second] = [await converted('ana', 'p1'), await converted('ana', 'p2')];
    await started('ana', 'p3');
    expect((await call('ana', 'POST', `${JOBS}/${first}/build`, { pictures: [] })).status).toBe(202);
    expect(await call('ana', 'POST', `${JOBS}/${second}/build`, { pictures: [] })).toMatchObject({ status: 429, json: { code: 'too_many_running' } });
    const { json: { id } } = await create('ana', 'p4');
    await upload(id);
    expect((await call('ana', 'POST', `${JOBS}/${id}/start`)).json.code).toBe('too_many_running');
  });

  it('builds with the chosen pictures only from slides that have one', async () => {
    const id = await converted();
    for (const pictures of [[4], [0], ['1'], [1, 1], 'all']) expect((await call('ana', 'POST', `${JOBS}/${id}/build`, { pictures })).status).toBe(400);
    expect((await call('ana', 'POST', `${JOBS}/${id}/build`, { pictures: [3] })).json.code).toBe('no_original');
    expect((await call('ana', 'POST', `${JOBS}/${id}/build`, { pictures: [2] })).status).toBe(202);
    expect((await call('ana', 'POST', `${JOBS}/${id}/build`, { pictures: [] })).json.code).toBe('busy');
    expect((await call('ana', 'DELETE', `${JOBS}/${id}`)).json.code).toBe('busy');
  });

  it('publishes a checked build once, and again as the next version', async () => {
    framework();
    const id = await converted();
    const first = await built(id);
    expect((await call('ana', 'GET', `${JOBS}/${id}`)).json.build).toMatchObject({ id: first, pictures: [2], quality: { score: 88 } });
    expect((await call('ana', 'POST', `${JOBS}/${id}/publish`, { buildId: 'other' })).status).toBe(409);
    const done = await call('ana', 'POST', `${JOBS}/${id}/publish`, { buildId: first });
    expect(done).toMatchObject({ status: 200, json: { rev: 1 } });
    expect(deck.created).toHaveLength(1);
    expect(deck.committed[0]).toMatchObject({ baseRev: 0, requestId: first });
    const published = deck.committed[0].files as { path: string; sha256: string }[];
    expect(published.map(f => f.path).sort()).toEqual(['index.html', image, ...runtime.map(([path]) => path)].sort());
    expect(published.find(f => f.path === 'index.html')!.sha256).toBe(createHash('sha256').update(page()).digest('hex'));
    expect(files.has(`public/blobs/${published[0].sha256}`)).toBe(true);
    // A repeated request, then a new build.
    expect((await call('ana', 'POST', `${JOBS}/${id}/publish`, { buildId: first })).status).toBe(200);
    expect(deck.committed[1]).toMatchObject({ baseRev: 0, requestId: first });
    const second = await built(id, '', []);
    expect((await call('ana', 'POST', `${JOBS}/${id}/publish`, { buildId: second })).json.rev).toBe(2);
    expect(deck.created).toHaveLength(1);
  });

  it('remembers what it published although a new build started meanwhile', async () => {
    framework();
    const id = await converted();
    const first = await built(id);
    s3.on(CopyObjectCommand).callsFakeOnce(async () => {
      jobs().find(row => row.jobId === id)!.build = { id: 'newer', pictures: [], startedAt: now() };
      put(id, 'build/newer/status.json', { state: 'ready', at: now() });
      return {};
    });
    expect((await call('ana', 'POST', `${JOBS}/${id}/publish`, { buildId: first })).status).toBe(200);
    const next = await built(id, '', []);
    expect((await call('ana', 'POST', `${JOBS}/${id}/publish`, { buildId: next })).json.rev).toBe(2);
  });

  it('does not publish into an empty deck with another audience', async () => {
    framework();
    const id = await converted();
    const build = await built(id);
    const at = new Date(Date.now() + 1000).toISOString();
    const { slug } = jobs().find(row => row.jobId === id)!;
    rows.set(`Decks|${slug}`, { slug, ownerSub: 'sub-ana', customer: 'acme', headRev: 0, createdAt: at });
    expect(await call('ana', 'POST', `${JOBS}/${id}/publish`, { buildId: build })).toMatchObject({ status: 409, json: { code: 'slug_taken' } });
    expect(deck.committed).toEqual([]);
  });

  it('does not overwrite a deck that someone else made or changed meanwhile', async () => {
    framework();
    const id = await converted();
    const build = await built(id);
    const { slug } = jobs().find(row => row.jobId === id)!;
    rows.set(`Decks|${slug}`, { slug, ownerSub: 'sub-bo', headRev: 1, createdAt: new Date().toISOString() });
    expect(await call('ana', 'POST', `${JOBS}/${id}/publish`, { buildId: build })).toMatchObject({ status: 409, json: { code: 'slug_taken' } });
    rows.delete(`Decks|${slug}`);
    await call('ana', 'POST', `${JOBS}/${id}/publish`, { buildId: build });
    rows.get(`Decks|${slug}`)!.headRev = 5;
    const next = await built(id);
    expect((await call('ana', 'POST', `${JOBS}/${id}/publish`, { buildId: next })).status).toBe(409);
    expect(deck.committed).toHaveLength(1);
  });

  it.each([
    ['script in the page', '<script>alert(1)</script>', undefined],
    ['speaker notes', '<aside class="notes">x</aside>', undefined],
    ['a changed framework file', '', '_fw/4.0/remarp.js'],
    ['a picture the build does not list', `<img src="images/${'0'.repeat(64)}.png">`, undefined],
  ])('refuses %s, and creates no deck', async (_name, body, changed) => {
    framework(changed);
    const id = await converted();
    const build = await built(id, body);
    expect(await call('ana', 'POST', `${JOBS}/${id}/publish`, { buildId: build })).toMatchObject({ status: 422, json: { code: 'unsafe_output' } });
    s3.on(HeadObjectCommand).rejects(Object.assign(new Error('gone'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }));
    expect(await call('ana', 'POST', `${JOBS}/${id}/publish`, { buildId: build })).toMatchObject({ status: 422, json: { code: 'unsafe_output' } });
    expect([deck.created, deck.committed]).toEqual([[], []]);
  });
});

describe('deletion', () => {
  const filesOf = (id: string) => [...files.keys()].filter(key => key.includes(id));

  it('removes a job with all its files', async () => {
    const id = await converted();
    expect(filesOf(id).length).toBeGreaterThan(2);
    expect((await call('ana', 'DELETE', `${JOBS}/${id}`)).status).toBe(204);
    expect(filesOf(id)).toEqual([]);
    expect((await call('ana', 'GET', `${JOBS}/${id}`)).status).toBe(404);
  });

  it('hides and then removes a job after three days, and leaves younger ones', async () => {
    const id = await converted('ana', 'old');
    vi.useFakeTimers({ now: Date.now() + 3 * 86_400_000 + 1000, toFake: ['Date'] });
    const young = await converted('ana', 'young');
    expect((await call('ana', 'GET', JOBS)).json.jobs.map((job: { id: string }) => job.id)).toEqual([young]);
    expect((await call('ana', 'GET', `${JOBS}/${id}`)).status).toBe(404);
    vi.spyOn(console, 'log').mockImplementationOnce(() => {});
    await cleanup({});
    expect(filesOf(id)).toEqual([]);
    expect(filesOf(young).length).toBeGreaterThan(0);
    expect(jobs().filter(row => !row.ownerSub.startsWith('#')).map(row => row.jobId)).toEqual([young]);
  });

  it('removes the original when its deck is deleted', async () => {
    framework();
    const id = await converted();
    await call('ana', 'POST', `${JOBS}/${id}/publish`, { buildId: await built(id) });
    const { publishedSlug } = jobs().find(row => row.jobId === id)!;
    const event = (deleted: boolean) => ({ Records: [{ dynamodb: { NewImage: { slug: { S: publishedSlug }, deleted: { BOOL: deleted } } } }] }) as never;
    await cleanup(event(false));
    expect(filesOf(id).length).toBeGreaterThan(0);
    vi.spyOn(console, 'log').mockImplementationOnce(() => {});
    await cleanup(event(true));
    expect(filesOf(id)).toEqual([]);
  });
});
