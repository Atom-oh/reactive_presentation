import { ApiGatewayManagementApiClient, PostToConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi';
import { createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { DynamoDBDocumentClient, GetCommand, PutCommand, TransactWriteCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHandler } from '../api/src/handler.js';
import { relay } from '../api/src/remote.js';
import { handler as page } from '../api/src/remote-page.js';
import { handler as socket } from '../api/src/remote-socket.js';
import { resetEdgeCache } from '../api/src/remote-edge.js';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

const db = mockClient(DynamoDBDocumentClient);
const rows = new Map<string, Record<string, any>>();
const random = (size: number) => randomBytes(size).toString('base64url');
const hash = (text: string) => createHash('sha256').update(text).digest('base64url');
const api = createHandler({ verifier: { verify: async sub => ({ sub }) } });
const session = (sub?: string, sid?: string) => api({
  rawPath: '/api/v1/remote/sessions' + (sid ? '/' + sid : ''),
  headers: { 'x-remarp-token': sub },
  requestContext: { http: { method: sid ? 'DELETE' : 'POST' } },
});

beforeEach(() => {
  vi.stubEnv('REMOTE_TABLE', 'relay');
  vi.stubEnv('REMOTE_WS', 'wss://deck.example/relay/ws');
  vi.stubEnv('REMOTE_CALLBACK', 'https://socket.example/live');
  vi.stubEnv('REMOTE_PHONE', 'https://deck.example/relay/');
  vi.stubEnv('REMOTE_ORIGINS', 'https://deck.example https://phone.example');
  rows.clear();
  db.reset();
  db.on(GetCommand).callsFake(({ Key }) => ({ Item: structuredClone(rows.get(Key.id)) }));
  db.on(TransactWriteCommand).callsFake(({ TransactItems }) => {
    for (const { Put } of TransactItems) if (Put) rows.set(Put.Item.id, structuredClone(Put.Item));
    return {};
  });
  db.on(PutCommand).callsFake(({ Item }) => {
    rows.set(Item.id, structuredClone(Item));
    return {};
  });
  db.on(DeleteCommand).callsFake(({ Key, ExpressionAttributeValues }) => {
    const item = rows.get(Key.id);
    const sub = ExpressionAttributeValues[':sub'];
    if (sub && item && sub !== item.owner) throw Object.assign(new Error(), { name: 'ConditionalCheckFailedException' });
    rows.delete(Key.id);
    return { Attributes: item };
  });
});
afterEach(() => vi.unstubAllEnvs());

async function send(from: string, frame: Record<string, unknown>) {
  const out = new Map<string, Record<string, unknown>>();
  await relay(from, frame, async (to, message) => {
    if (to) out.set(to, message);
    return true;
  });
  return out;
}

it('uses platform identity, restricts teardown to the owner and stores only token digests', async () => {
  expect((await session()).statusCode).toBe(401);
  vi.stubEnv('PUBLISHER_GROUP', 'publishers');
  expect((await session('viewer')).statusCode).toBe(403);
  vi.stubEnv('PUBLISHER_GROUP', '');
  const created = await session('alice');
  expect(created.statusCode).toBe(201);
  const { sid, hostToken } = JSON.parse(created.body!);
  expect(rows.get(sid)?.hostHash).toEqual(hash(hostToken));
  expect(JSON.stringify([...rows])).not.toContain(hostToken);
  expect((await session('bob', sid)).statusCode).toBe(404);
  expect((await session('alice', sid)).statusCode).toBe(204);
  expect((await session('alice', sid)).statusCode).toBe(204);
  expect(rows.has(sid)).toBe(false);
});

it('binds the first scanner, fences stale sockets and rejects replay, oversized frames and revoked credentials', async () => {
  const { sid, hostToken } = JSON.parse((await session('owner')).body!);
  const host = { op: 'host', sid, token: hostToken };
  const device = random(16), invite = random(32), token = random(32);
  const phone = { op: 'phone', sid, device, token, invite };
  const data = { op: 'data', device, seq: 1, box: random(80) };
  expect((await send('fake', { ...host, token })).get('fake')?.code).toBe('denied');
  await send('mac', host);
  expect((await send('mac', host)).get('mac')?.code).toBe('denied');
  await send('mac', { op: 'invite', device, hash: hash(invite) });
  expect((await send('phone', phone)).get('mac')).toEqual({ op: 'joined', device });
  expect(JSON.stringify([...rows])).not.toContain(invite);
  expect(JSON.stringify([...rows])).not.toContain(token);
  expect((await send('fake', { ...phone, token: random(32) })).get('fake')?.code).toBe('denied');
  const delivered = await send('phone', { ...data, notes: 'discard' });
  expect(delivered.get('mac')).toEqual(data);
  expect(delivered.get('phone')).toEqual({ op: 'ack', seq: 1 });
  expect((await send('new', { ...phone, invite: null })).get('phone')?.op).toBe('replaced');
  const writes = db.commandCalls(PutCommand).length;
  expect((await send('new', { op: 'ping' })).get('new')?.op).toBe('pong');
  expect((await send('phone', { op: 'ping' })).get('phone')?.code).toBe('denied');
  expect(db.commandCalls(PutCommand)).toHaveLength(writes);
  expect((await send('phone', { ...data, seq: 2 })).get('phone')?.code).toBe('denied');
  expect((await send('new', data)).get('new')?.code).toBe('invalid');
  expect((await send('mac', { ...data, box: random(23000) })).get('mac')?.code).toBe('invalid');
  await send('mac', { ...data, seq: 2 });
  expect((await send('mac', data)).get('new')).toEqual(data);
  expect((await send('mac', data)).get('mac')?.code).toBe('invalid');
  expect((await send('new', { op: 'end' })).get('new')?.code).toBe('invalid');
  expect((await send('mac', { op: 'revoke', device })).get('new')?.op).toBe('revoked');
  expect((await send('again', phone)).get('again')?.code).toBe('denied');
  await send('mac', { op: 'end' });
  expect(rows.has(sid)).toBe(false);
});

it('enforces invite and session deadlines before asynchronous TTL cleanup', async () => {
  const { sid, hostToken } = JSON.parse((await session('owner')).body!);
  await send('mac', { op: 'host', sid, token: hostToken });
  const device = random(16), invite = random(32);
  await send('mac', { op: 'invite', device, hash: hash(invite) });
  rows.get(sid)!.devices[device].until = 0;
  const phone = { op: 'phone', sid, device, token: random(32), invite };
  expect((await send('phone', phone)).get('phone')?.code).toBe('denied');
  rows.get(sid)!.expiresAt = 0;
  expect((await send('mac', { op: 'ping' })).get('mac')?.code).toBe('denied');
});

it('admits only the platform and legacy phone page origins and pins the inline script', async () => {
  const connect = (headers: Record<string, string>) => socket({ isBase64Encoded: false, requestContext: { routeKey: '$connect', connectionId: 'test' }, headers });
  // Phase 1: the CloudFront page and the legacy execute-api page share one socket.
  expect((await connect({ origin: 'https://evil.example' })).statusCode).toBe(403);
  expect((await connect({ origin: 'https://deck.example/' })).statusCode).toBe(403);
  expect((await connect({ Origin: 'https://deck.example' })).statusCode).toBe(200);
  expect((await connect({ origin: 'https://phone.example' })).statusCode).toBe(200);
  // The Mac's URLSession sends no Origin.
  expect((await connect({})).statusCode).toBe(200);
  const response = await page();
  const source = response.body.split('<script>')[1].split('</script>')[0];
  const digest = createHash('sha256').update(source).digest('base64');
  expect(response.headers['Content-Security-Policy']).toContain("script-src 'sha256-" + digest + "'");
  expect(response.headers['Content-Security-Policy']).toContain('connect-src wss://deck.example/relay/ws');
  expect(source).toContain('wss://deck.example/relay/ws');
});

it('hands out the public URLs but posts to the API callback endpoint', async () => {
  const created = JSON.parse((await session('owner')).body!);
  expect(created).toMatchObject({ wsUrl: 'wss://deck.example/relay/ws', phoneUrl: 'https://deck.example/relay/' });
  const gateway = mockClient(ApiGatewayManagementApiClient);
  try {
    gateway.on(PostToConnectionCommand).resolves({});
    await socket({ requestContext: { routeKey: '$default', connectionId: 'bad' }, body: '{', isBase64Encoded: false });
    const client = gateway.send.getCall(0).thisValue as ApiGatewayManagementApiClient;
    const endpoint = await client.config.endpoint!();
    expect(`${endpoint.protocol}//${endpoint.hostname}${endpoint.path}`).toBe('https://socket.example/live');
  } finally {
    gateway.restore();
  }
});

describe('CloudFront origin header', () => {
  const secrets = mockClient(SecretsManagerClient);
  const SECRET = 'S'.repeat(64);
  const connect = (headers: Record<string, string>) => socket({ isBase64Encoded: false, requestContext: { routeKey: '$connect', connectionId: 'test' }, headers });
  const log = vi.spyOn(console, 'log');
  const notFound = () => Object.assign(new Error('no version'), { name: 'ResourceNotFoundException' });
  // Secrets Manager staging labels: AWSPREVIOUS exists only after a rotation.
  function versions(current: string, previous?: string) {
    secrets.reset();
    secrets.on(GetSecretValueCommand, { VersionStage: 'AWSCURRENT' }).resolves({ SecretString: current });
    if (previous) secrets.on(GetSecretValueCommand, { VersionStage: 'AWSPREVIOUS' }).resolves({ SecretString: previous });
    else secrets.on(GetSecretValueCommand, { VersionStage: 'AWSPREVIOUS' }).rejects(notFound());
  }
  const reads = (stage: string) => secrets.commandCalls(GetSecretValueCommand).filter(c => c.args[0].input.VersionStage === stage).length;
  beforeEach(() => {
    resetEdgeCache();
    versions(SECRET);
    vi.stubEnv('REMOTE_EDGE_SECRET', 'arn:aws:secretsmanager:ap-northeast-2:123456789012:secret:edge');
    log.mockClear();
  });
  afterEach(() => { vi.useRealTimers(); });
  afterAll(() => { secrets.restore(); log.mockRestore(); });

  it('admits the right header, refuses a wrong one and never logs either', async () => {
    expect((await connect({ 'x-remarp-edge': SECRET, origin: 'https://deck.example' })).statusCode).toBe(200);
    expect((await connect({ 'X-Remarp-Edge': SECRET })).statusCode).toBe(200);
    // A match never reads the previous value.
    expect(reads('AWSPREVIOUS')).toBe(0);
    expect((await connect({ 'x-remarp-edge': SECRET.slice(1) + 'T' })).statusCode).toBe(403);
    expect((await connect({ 'x-remarp-edge': SECRET + 'S' })).statusCode).toBe(403);
    expect((await connect({ 'x-remarp-edge': '' })).statusCode).toBe(403);
    // A valid header does not excuse a foreign page.
    expect((await connect({ 'x-remarp-edge': SECRET, origin: 'https://evil.example' })).statusCode).toBe(403);
    // Both labels are cached, including a missing AWSPREVIOUS.
    expect([reads('AWSCURRENT'), reads('AWSPREVIOUS')]).toEqual([1, 1]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET.slice(0, 16));
  });

  it('keeps sockets admitted through a rotation and refuses the old value once it is retired', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const OLD = SECRET, NEW = 'N'.repeat(64), later = () => vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
    expect((await connect({ 'x-remarp-edge': OLD })).statusCode).toBe(200);
    // 1. put-secret-value: AWSCURRENT=NEW, AWSPREVIOUS=OLD. CloudFront still sends OLD.
    versions(NEW, OLD);
    expect((await connect({ 'x-remarp-edge': OLD })).statusCode).toBe(200);
    later();
    expect((await connect({ 'x-remarp-edge': OLD })).statusCode).toBe(200);
    // 2. The deploy with the new pinned version reaches the edge locations one by one.
    expect((await connect({ 'x-remarp-edge': NEW })).statusCode).toBe(200);
    expect((await connect({ 'x-remarp-edge': 'X'.repeat(64) })).statusCode).toBe(403);
    // 3. Retire OLD (remove the AWSPREVIOUS label). Refused once the cache expires.
    versions(NEW);
    later();
    expect((await connect({ 'x-remarp-edge': OLD })).statusCode).toBe(403);
    expect((await connect({ 'x-remarp-edge': NEW })).statusCode).toBe(200);
  });

  it('answers 503 when the previous value is unreadable, without blocking the current one', async () => {
    secrets.reset();
    secrets.on(GetSecretValueCommand, { VersionStage: 'AWSCURRENT' }).resolves({ SecretString: SECRET });
    secrets.on(GetSecretValueCommand, { VersionStage: 'AWSPREVIOUS' }).rejectsOnce(new Error('throttled')).rejects(notFound());
    expect((await connect({ 'x-remarp-edge': 'X'.repeat(64) })).statusCode).toBe(503);
    expect((await connect({ 'x-remarp-edge': SECRET })).statusCode).toBe(200);
    // The failure was not cached: the next mismatch reads again and gets a plain 403.
    expect((await connect({ 'x-remarp-edge': 'X'.repeat(64) })).statusCode).toBe(403);
  });

  it('counts direct execute-api sockets in phase 1 and refuses them once enforced', async () => {
    expect((await connect({})).statusCode).toBe(200);
    expect(log.mock.calls.map(([line]) => JSON.parse(line).Path)).toEqual(['Direct']);
    vi.stubEnv('REMOTE_EDGE_ENFORCE', 'true');
    expect((await connect({})).statusCode).toBe(403);
    expect((await connect({ 'x-remarp-edge': SECRET })).statusCode).toBe(200);
  });

  it('serves the page to CloudFront, counts the legacy route and refuses it once enforced', async () => {
    const load = (headers: Record<string, string>) => page({ headers });
    expect((await load({ 'x-remarp-edge': SECRET })).statusCode).toBe(200);
    // The legacy execute-api route: CloudFront never sends the header there.
    expect((await load({})).statusCode).toBe(200);
    expect(log.mock.calls.map(([line]) => JSON.parse(line)).map(m => [m.Path, m.Page])).toEqual([['Edge', 1], ['Direct', 1]]);
    vi.stubEnv('REMOTE_EDGE_ENFORCE', 'true');
    const refused = await load({});
    expect(refused).toMatchObject({ statusCode: 403, body: 'Forbidden' });
    expect(refused.headers['Cache-Control']).toBe('no-store');
    expect((await load({ 'x-remarp-edge': 'X'.repeat(64) })).statusCode).toBe(403);
    const served = await load({ 'X-Remarp-Edge': SECRET });
    expect(served.statusCode).toBe(200);
    expect(served.body).toContain('<script>');
    secrets.reset();
    secrets.on(GetSecretValueCommand).rejects(new Error('throttled'));
    resetEdgeCache();
    expect((await load({ 'x-remarp-edge': SECRET })).statusCode).toBe(503);
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET.slice(0, 16));
  });

  it('refuses with 503 while the secret is unreadable and retries on the next socket', async () => {
    secrets.reset();
    secrets.on(GetSecretValueCommand, { VersionStage: 'AWSCURRENT' }).rejectsOnce(new Error('throttled')).resolves({ SecretString: SECRET });
    expect((await connect({ 'x-remarp-edge': SECRET })).statusCode).toBe(503);
    expect((await connect({ 'x-remarp-edge': SECRET })).statusCode).toBe(200);
  });
});

it('decrypts the CryptoKit interoperability vector with direction and sequence bound', () => {
  const vector = {"key":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8","aad":"remarp1|AAAAAAAAAAAAAAAAAAAAAA|AQEBAQEBAQEBAQEBAQEBAQ|p2m|1","plaintext":"{\"type\":\"command\",\"command\":\"next\"}","box":"AAECAwQFBgcICQoLPCCiYrWA4CGvIvjm3IgWCaH6pVefFjIdVgPHvz8HZcp1MtM_v-SH16-06B4pIYhOkwTI"};
  const box = Buffer.from(vector.box, 'base64url');
  const open = (aad: string) => {
    const aes = createDecipheriv('aes-256-gcm', Buffer.from(vector.key, 'base64url'), box.subarray(0, 12));
    aes.setAAD(Buffer.from(aad));
    aes.setAuthTag(box.subarray(-16));
    return Buffer.concat([aes.update(box.subarray(12, -16)), aes.final()]).toString();
  };
  expect(open(vector.aad)).toBe(vector.plaintext);
  expect(() => open(vector.aad.replace('p2m', 'm2p'))).toThrow();
  expect(() => open(vector.aad + '0')).toThrow();
});

it('reports malformed frames as invalid before reading the table', async () => {
  const gateway = mockClient(ApiGatewayManagementApiClient);
  try {
    gateway.on(PostToConnectionCommand).resolves({});
    await socket({ requestContext: { routeKey: '$default', connectionId: 'bad' }, body: '{', isBase64Encoded: false });
    const response = gateway.commandCalls(PostToConnectionCommand)[0].args[0].input;
    expect(JSON.parse(Buffer.from(response.Data as Uint8Array).toString())).toEqual({ op: 'error', code: 'invalid' });
    expect(db.calls()).toHaveLength(0);
  } finally {
    gateway.restore();
  }
});

it('keeps a pending QR and another phone usable when revocation races data at the room limit', async () => {
  const { sid, hostToken } = JSON.parse((await session('owner')).body!);
  const host = { op: 'host', sid, token: hostToken };
  await send('mac', host);
  const devices = Array.from({ length: 4 }, () => ({
    op: 'phone', sid, device: random(16), invite: random(32), token: random(32),
  }));
  const [removed, other, pending, old] = devices;
  const invite = (p: typeof pending) => ({ op: 'invite', device: p.device, hash: hash(p.invite) });
  for (const phone of devices) await send('mac', invite(phone));
  await send('a', removed);
  await send('b', other);
  const replacement = { ...old, device: random(16), invite: random(32) };
  expect((await send('mac', invite(replacement))).get('mac')).toMatchObject({ code: 'limit', reason: 'capacity' });
  await send('mac', { op: 'revoke', device: old.device });
  expect((await send('mac', invite(replacement))).get('mac')?.op).toBe('invited');
  expect((await send('mac', invite(replacement))).get('mac')?.op).toBe('invited');
  expect((await send('mac', { ...invite(other), hash: hash(old.invite) })).get('mac')).toEqual({
    op: 'error', code: 'denied', reason: 'collision', request: 'invite', device: other.device,
  });

  const room = rows.get(sid)!;
  const original = structuredClone(room.devices[pending.device]);
  room.count = 40;
  room.second = Math.floor(Date.now() / 1000);
  const time = vi.spyOn(Date, 'now').mockReturnValue(room.second * 1000);
  try {
    const denied = { op: 'error', code: 'denied', reason: 'auth', request: 'host' };
    expect((await send('fake', { ...host, token: random(32) })).get('fake')).toEqual(denied);
    expect((await send('fake', { ...host, sid: random(16) })).get('fake')).toEqual(denied);
    expect((await send('retry', host)).get('retry')).toMatchObject({ code: 'limit', reason: 'rate' });
    await send('mac', { op: 'revoke', device: removed.device });
    const data = { op: 'data', seq: 1, device: removed.device, box: random(80) };
    expect((await send('mac', data)).get('mac')).toEqual({
      op: 'error', request: 'data', device: removed.device, seq: 1, code: 'offline', reason: 'offline',
    });
    expect((await send('b', { op: 'ping' })).get('b')?.op).toBe('pong');
    expect((await send('c', pending)).get('c')).toEqual({ op: 'error', request: 'phone', code: 'limit', reason: 'rate' });
    expect(rows.get(sid)!.devices[pending.device]).toEqual(original);
    time.mockReturnValue((room.second + 1) * 1000);
    expect((await send('b', { ...data, device: other.device })).get('b')).toEqual({ op: 'ack', seq: 1 });
    expect((await send('c', pending)).get('c')?.op).toBe('ready');
  } finally {
    time.mockRestore();
  }
});

it('reports backend failures as transient without copying credentials into errors', async () => {
  const gateway = mockClient(ApiGatewayManagementApiClient);
  try {
    gateway.on(PostToConnectionCommand).resolves({});
    db.on(GetCommand).rejects(new Error('private details'));
    await socket({
      requestContext: { routeKey: '$default', connectionId: 'mac' }, isBase64Encoded: false,
      body: JSON.stringify({ op: 'host', sid: random(16), token: random(32) }),
    });
    const response = gateway.commandCalls(PostToConnectionCommand)[0].args[0].input;
    expect(JSON.parse(Buffer.from(response.Data as Uint8Array).toString())).toEqual({
      op: 'error', code: 'limit', reason: 'service', request: 'host',
    });
  } finally {
    gateway.restore();
  }
});
