import { ApiGatewayManagementApiClient, DeleteConnectionCommand, PostToConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { BatchGetCommand, DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createHandler } from '../api/src/handler.js';
import { handler as page } from '../api/src/remote-page.js';
import { resetEdgeCache } from '../api/src/remote-edge.js';
import { deliver } from '../api/src/remote.js';
import { handler as lambdaSocket } from '../api/src/remote-socket.js';
import { checkDependencies } from '../api/src/relay-check.js';
import { createRelayServer, viewerNetwork, type RelayServerOptions } from '../api/src/relay-server.js';

const db = mockClient(DynamoDBDocumentClient);
const secrets = mockClient(SecretsManagerClient);
const rows = new Map<string, Record<string, any>>();
const SECRET = 'E'.repeat(64);
const OLD = 'O'.repeat(64);
const random = (size: number) => randomBytes(size).toString('base64url');
const hash = (text: string) => createHash('sha256').update(text).digest('base64url');
const api = createHandler({ verifier: { verify: async sub => ({ sub }) } });
const session = (sub: string, sid?: string) => api({
  rawPath: '/api/v1/remote/sessions' + (sid ? '/' + sid : ''),
  headers: { 'x-remarp-token': sub },
  requestContext: { http: { method: sid ? 'DELETE' : 'POST' } },
});

type Relay = ReturnType<typeof createRelayServer>;
let relay: Relay | undefined;
let base = '';

async function start(options: RelayServerOptions = {}) {
  relay = createRelayServer({ sweepMs: 60_000, releaseMs: 50, ...options });
  await new Promise<void>(resolve => relay!.server.listen(0, '127.0.0.1', resolve));
  base = `127.0.0.1:${(relay.server.address() as AddressInfo).port}`;
  return relay;
}

type Client = { ws: WebSocket; frames: Record<string, any>[]; next: (op: string) => Promise<Record<string, any>>; send: (f: object) => void; closed: Promise<number> };

function client(headers: Record<string, string> = { 'x-remarp-edge': SECRET }, path = '/relay/ws'): Promise<Client> {
  const ws = new WebSocket(`ws://${base}${path}`, { headers });
  const frames: Record<string, any>[] = [];
  const waiters: { op: string; resolve: (f: Record<string, any>) => void }[] = [];
  let seen = 0;
  ws.on('message', data => {
    const frame = JSON.parse(String(data));
    frames.push(frame);
    const i = waiters.findIndex(w => w.op === (frame.op === 'error' ? 'error' : frame.op));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(frame);
  });
  const next = (op: string) => {
    const hit = frames.slice(seen).find(f => f.op === op);
    if (hit) {
      seen = frames.indexOf(hit) + 1;
      return Promise.resolve(hit);
    }
    return new Promise<Record<string, any>>(resolve => waiters.push({ op, resolve: f => { seen = frames.indexOf(f) + 1; resolve(f); } }));
  };
  const closed = new Promise<number>(resolve => ws.on('close', code => resolve(code)));
  return new Promise((resolve, reject) => {
    ws.on('open', () => resolve({ ws, frames, next, send: f => ws.send(JSON.stringify(f)), closed }));
    ws.on('unexpected-response', (_req, res) => reject(new Error(String(res.statusCode))));
    ws.on('error', reject);
  });
}

async function pair() {
  const { sid, hostToken } = JSON.parse((await session('owner')).body!);
  const mac = await client();
  mac.send({ op: 'host', sid, token: hostToken });
  expect(await mac.next('ready')).toEqual({ op: 'ready', devices: [] });
  const device = random(16), invite = random(32), token = random(32);
  mac.send({ op: 'invite', device, hash: hash(invite) });
  expect(await mac.next('invited')).toEqual({ op: 'invited', device });
  const phone = await client({ 'x-remarp-edge': SECRET, origin: 'https://deck.example' });
  phone.send({ op: 'phone', sid, device, token, invite });
  expect((await phone.next('ready')).expiresAt).toBe(rows.get(sid)!.expiresAt);
  expect(await mac.next('joined')).toEqual({ op: 'joined', device });
  return { sid, hostToken, device, token, mac, phone };
}

beforeEach(() => {
  vi.stubEnv('REMOTE_TABLE', 'relay');
  vi.stubEnv('REMOTE_WS', 'wss://deck.example/relay/ws');
  vi.stubEnv('REMOTE_PHONE', 'https://deck.example/relay/');
  vi.stubEnv('REMOTE_CALLBACK', '');
  vi.stubEnv('REMOTE_ORIGINS', 'https://deck.example');
  vi.stubEnv('REMOTE_EDGE_SECRET', 'arn:aws:secretsmanager:ap-northeast-2:111111111111:secret:edge');
  vi.stubEnv('REMOTE_EDGE_ENFORCE', 'true');
  resetEdgeCache();
  rows.clear();
  db.reset();
  secrets.reset();
  secrets.on(GetSecretValueCommand, { VersionStage: 'AWSCURRENT' }).resolves({ SecretString: SECRET });
  secrets.on(GetSecretValueCommand, { VersionStage: 'AWSPREVIOUS' }).resolves({ SecretString: OLD });
  db.on(GetCommand).callsFake(({ Key }) => ({ Item: structuredClone(rows.get(Key.id)) }));
  db.on(TransactWriteCommand).callsFake(({ TransactItems }) => {
    for (const { Put, Update } of TransactItems) {
      if (Put) rows.set(Put.Item.id, structuredClone(Put.Item));
      if (Update) rows.set(Update.Key.id, { id: Update.Key.id, created: 1 });
    }
    return {};
  });
  db.on(PutCommand).callsFake(({ Item }) => {
    rows.set(Item.id, structuredClone(Item));
    return {};
  });
  db.on(DeleteCommand).callsFake(({ Key }) => {
    const item = rows.get(Key.id);
    rows.delete(Key.id);
    return { Attributes: item };
  });
  db.on(BatchGetCommand).callsFake(({ RequestItems }) => ({
    Responses: { relay: RequestItems.relay.Keys.filter((k: { id: string }) => rows.has(k.id)).map((k: { id: string }) => ({ id: k.id, expiresAt: rows.get(k.id)!.expiresAt })) },
  }));
});

afterEach(async () => {
  await relay?.shutdown(500);
  relay = undefined;
  vi.unstubAllEnvs();
});

describe('HTTP', () => {
  it('answers the ALB health check without the edge header and nothing outside the two relay paths', async () => {
    await start();
    const health = await fetch(`http://${base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe('ok');
    for (const path of ['/', '/relay', '/relay/index.html', '/relay/ws', '/relay//', '/healthz/x']) {
      expect((await fetch(`http://${base}${path}`, { headers: { 'x-remarp-edge': SECRET } })).status).toBe(404);
    }
    expect((await fetch(`http://${base}/relay/`, { method: 'POST', headers: { 'x-remarp-edge': SECRET } })).status).toBe(404);
  });

  it('serves the phone page only with the current or previous edge header, byte-identical to the Lambda page', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await start();
    expect((await fetch(`http://${base}/relay/`)).status).toBe(403);
    expect((await fetch(`http://${base}/relay/`, { headers: { 'x-remarp-edge': 'X'.repeat(64) } })).status).toBe(403);
    const expected = await page();
    for (const value of [SECRET, OLD]) {
      const response = await fetch(`http://${base}/relay/?x=1`, { headers: { 'x-remarp-edge': value } });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(expected.body);
      for (const [name, header] of Object.entries(expected.headers)) expect(response.headers.get(name)).toBe(header);
    }
    const head = await fetch(`http://${base}/relay/`, { method: 'HEAD', headers: { 'x-remarp-edge': SECRET } });
    expect(head.status).toBe(200);
    // Page loads are not socket connects: the Connect metric counts only upgrades.
    expect(log.mock.calls.filter(([line]) => String(line).includes('"Connect"'))).toHaveLength(0);
    (await client()).ws.close();
    expect(log.mock.calls.filter(([line]) => String(line).includes('"Connect"'))).toHaveLength(1);
  });

  it('answers 503 when the secret cannot be read, and never admits without it', async () => {
    await start();
    secrets.on(GetSecretValueCommand).rejects(new Error('throttled'));
    expect((await fetch(`http://${base}/relay/`, { headers: { 'x-remarp-edge': SECRET } })).status).toBe(503);
  });
});

describe('WebSocket', () => {
  it('refuses an upgrade without the header, with a wrong header, from a foreign page or on another path', async () => {
    await start();
    await expect(client({})).rejects.toThrow('403');
    await expect(client({ 'x-remarp-edge': 'X'.repeat(64) })).rejects.toThrow('403');
    await expect(client({ 'x-remarp-edge': SECRET, origin: 'https://evil.example' })).rejects.toThrow('403');
    await expect(client({ 'x-remarp-edge': SECRET }, '/relay/ws/')).rejects.toThrow('404');
    await expect(client({ 'x-remarp-edge': SECRET }, '/live')).rejects.toThrow('404');
    // During a rotation CloudFront may still send the previous value.
    (await client({ 'x-remarp-edge': OLD })).ws.close();
  });

  it('pairs, waits with zero commands, then relays encrypted commands with an ACK after delivery', async () => {
    await start();
    const { device, mac, phone } = await pair();
    // Paired before Play: nothing but the handshake has crossed the relay.
    expect(mac.frames.map(f => f.op)).toEqual(['ready', 'invited', 'joined']);
    expect(phone.frames.map(f => f.op)).toEqual(['ready']);
    const state = { op: 'data', device, seq: 1, box: random(80) };
    mac.send(state);
    expect(await phone.next('data')).toEqual(state);
    const command = { op: 'data', device, seq: 1, box: random(60) };
    phone.send(command);
    expect(await mac.next('data')).toEqual(command);
    expect(await phone.next('ack')).toEqual({ op: 'ack', seq: 1 });
    phone.send({ op: 'ping' });
    expect(await phone.next('pong')).toEqual({ op: 'pong' });
    // Replay and oversized frames are refused as before.
    phone.send(command);
    expect(await phone.next('error')).toMatchObject({ code: 'invalid', request: 'data', seq: 1 });
    mac.ws.close();
    phone.ws.close();
  });

  it('runs $disconnect on close so the phone sees offline, and the Mac resumes on a new socket', async () => {
    await start();
    const { sid, hostToken, device, mac, phone } = await pair();
    mac.ws.close();
    expect(await phone.next('offline')).toEqual({ op: 'offline' });
    await vi.waitFor(() => expect(rows.get(sid)!.host).toBeUndefined());
    const again = await client();
    again.send({ op: 'host', sid, token: hostToken });
    expect(await again.next('ready')).toEqual({ op: 'ready', devices: [device] });
    expect(await phone.next('online')).toEqual({ op: 'online' });
    const command = { op: 'data', device, seq: 1, box: random(60) };
    phone.send(command);
    expect(await again.next('data')).toEqual(command);
    expect(await phone.next('ack')).toEqual({ op: 'ack', seq: 1 });
    again.ws.close();
    phone.ws.close();
  });

  it('resumes the room on a new task: the state lives in the table, not in the process', async () => {
    const first = await start();
    const { sid, hostToken, device, token, phone, mac } = await pair();
    const closes = [mac.closed, phone.closed];
    await first.shutdown(2000);
    expect(await Promise.all(closes)).toEqual([1012, 1012]);
    expect(rows.get(sid)!.host).toBeUndefined();
    relay = undefined;
    await start();
    const mac2 = await client();
    mac2.send({ op: 'host', sid, token: hostToken });
    expect(await mac2.next('ready')).toEqual({ op: 'ready', devices: [device] });
    const phone2 = await client({ 'x-remarp-edge': SECRET, origin: 'https://deck.example' });
    phone2.send({ op: 'phone', sid, device, token });
    expect((await phone2.next('ready')).op).toBe('ready');
    expect(await mac2.next('joined')).toEqual({ op: 'joined', device });
    const command = { op: 'data', device, seq: 2, box: random(60) };
    phone2.send(command);
    expect(await mac2.next('data')).toEqual(command);
    expect(await phone2.next('ack')).toEqual({ op: 'ack', seq: 2 });
    mac2.ws.close();
    phone2.ws.close();
  });

  it('sends ended once after the API deletes the room, without calling API Gateway', async () => {
    const gateway = mockClient(ApiGatewayManagementApiClient);
    try {
      gateway.on(PostToConnectionCommand).resolves({});
      await start();
      const { sid, mac, phone } = await pair();
      expect((await session('owner', sid)).statusCode).toBe(204);
      expect(gateway.commandCalls(PostToConnectionCommand)).toHaveLength(0);
      await relay!.sweep();
      expect(await mac.next('ended')).toEqual({ op: 'ended' });
      expect(await phone.next('ended')).toEqual({ op: 'ended' });
      await relay!.sweep();
      expect(mac.frames.filter(f => f.op === 'ended')).toHaveLength(1);
      // The host's own `end` already broadcast ended: the sweep does not repeat it.
      mac.ws.close();
      phone.ws.close();
    } finally {
      gateway.restore();
    }
  });

  it('does not repeat ended after the host ends the room itself', async () => {
    await start();
    const { mac, phone } = await pair();
    mac.send({ op: 'end' });
    expect(await mac.next('ended')).toEqual({ op: 'ended' });
    expect(await phone.next('ended')).toEqual({ op: 'ended' });
    await relay!.sweep();
    expect(phone.frames.filter(f => f.op === 'ended')).toHaveLength(1);
    mac.ws.close();
    phone.ws.close();
  });

  it('applies the limits API Gateway and Lambda used to: text only, size, rate, login deadline, socket count', async () => {
    await start({ authDeadlineMs: 300, frameRate: 1, frameBurst: 3, maxConnections: 2 });
    const a = await client();
    a.ws.send(Buffer.from('{"op":"ping"}'), { binary: true });
    expect(await a.next('error')).toEqual({ op: 'error', code: 'invalid' });
    a.send({ op: 'host', pad: 'x'.repeat(30001) });
    await vi.waitFor(() => expect(a.frames.filter(f => f.code === 'invalid')).toHaveLength(2));
    // The burst of three is spent: the unauthenticated ping is denied, the next one is over the rate.
    a.send({ op: 'ping' });
    a.send({ op: 'ping' });
    await vi.waitFor(() => expect(a.frames).toContainEqual({ op: 'error', code: 'limit', reason: 'rate', request: 'ping' }));
    await vi.waitFor(() => expect(a.frames).toContainEqual({ op: 'error', code: 'denied', reason: 'auth', request: 'ping' }));
    const b = await client();
    await expect(client()).rejects.toThrow('503');
    expect(await a.closed).toBe(1008);
    expect(await b.closed).toBe(1008);
    expect(db.calls().filter(c => !(c.args[0] instanceof GetCommand))).toHaveLength(0);
  });

  it('runs $disconnect when a socket closes while its login is still committing', async () => {
    await start();
    const { sid, hostToken } = JSON.parse((await session('owner')).body!);
    let commit!: () => void;
    const gate = new Promise<void>(resolve => { commit = resolve; });
    db.on(TransactWriteCommand).callsFake(async ({ TransactItems }) => {
      await gate;
      for (const { Put } of TransactItems) rows.set(Put.Item.id, structuredClone(Put.Item));
      return {};
    });
    const mac = await client();
    mac.send({ op: 'host', sid, token: hostToken });
    await vi.waitFor(() => expect(db.commandCalls(TransactWriteCommand)).toHaveLength(2));
    mac.ws.close();
    await vi.waitFor(() => expect(relay!.connections.size).toBe(0));
    commit();
    // The login commits (version 1), then the disconnect releases the host (version 2).
    await vi.waitFor(() => expect(rows.get(sid)!.version).toBe(2));
    expect(rows.get(sid)!.host).toBeUndefined();
  });

  it('never commits a login that was still queued when the socket closed', async () => {
    await start();
    const { sid, hostToken } = JSON.parse((await session('owner')).body!);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    db.on(GetCommand).callsFake(async ({ Key }) => {
      await gate;
      return { Item: structuredClone(rows.get(Key.id)) };
    });
    const mac = await client();
    mac.send({ op: 'ping' });
    mac.send({ op: 'host', sid, token: hostToken });
    await vi.waitFor(() => expect(db.commandCalls(GetCommand)).toHaveLength(1));
    mac.ws.close();
    await vi.waitFor(() => expect(relay!.connections.size).toBe(0));
    release();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(rows.get(sid)!.host).toBeUndefined();
    expect(rows.get(sid)!.version).toBe(0);
  });

  it('bounds the frames waiting on a slow table, per socket and across the task', async () => {
    await start({ maxPending: 2, maxPendingBytes: 1000 });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    db.on(GetCommand).callsFake(async () => { await gate; return {}; });
    const a = await client(), b = await client();
    for (let i = 0; i < 3; i++) a.send({ op: 'ping' });
    expect(await a.next('error')).toEqual({ op: 'error', code: 'limit', reason: 'rate', request: 'ping' });
    b.send({ op: 'ping', pad: 'x'.repeat(1000) });
    expect(await b.next('error')).toEqual({ op: 'error', code: 'limit', reason: 'service', request: 'ping' });
    release();
    // The two admitted pings are answered and their room is given back.
    await vi.waitFor(() => expect(a.frames.filter(f => f.reason === 'auth')).toHaveLength(2));
    a.send({ op: 'ping' });
    await vi.waitFor(() => expect(a.frames.filter(f => f.reason === 'auth')).toHaveLength(3));
  });

  it('limits sockets that have not logged in per viewer network, so one viewer cannot hold every slot', async () => {
    await start({ maxUnboundPerViewer: 2 });
    const from = (address: string) => client({ 'x-remarp-edge': SECRET, 'cloudfront-viewer-address': address });
    const first = await from('198.51.100.10:1001');
    await from('198.51.100.10:1002');
    await expect(from('198.51.100.10:1003')).rejects.toThrow('503');
    await from('198.51.100.11:1001');
    // A logged-in socket no longer counts.
    const { sid, hostToken } = JSON.parse((await session('owner')).body!);
    first.send({ op: 'host', sid, token: hostToken });
    await first.next('ready');
    await from('198.51.100.10:1004');
  });

  it('drops a peer that stops reading instead of buffering for it, and reports it offline', async () => {
    await start({ maxBufferedBytes: 1000 });
    const { device, mac, phone } = await pair();
    const stalled = [...relay!.connections.values()].find(c => c.role === 'phone')!;
    Object.defineProperty(stalled.ws, 'bufferedAmount', { value: 1001 });
    mac.send({ op: 'data', device, seq: 1, box: random(80) });
    expect(await mac.next('error')).toMatchObject({ code: 'offline', seq: 1 });
    expect(await phone.closed).toBe(1006);
    expect(await mac.next('left')).toEqual({ op: 'left', device });
  });

  it('closes replaced, revoked and ended sockets itself, and keeps the ones still in the room', async () => {
    await start();
    const { sid, hostToken, device, mac, phone } = await pair();
    const again = await client();
    again.send({ op: 'host', sid, token: hostToken });
    await again.next('ready');
    await mac.next('replaced');
    expect(await mac.closed).toBe(1000);
    // The late disconnect of the replaced socket must not take the new host out of the room.
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(rows.get(sid)!.host).toBeDefined();
    again.send({ op: 'revoke', device });
    await phone.next('revoked');
    expect(await phone.closed).toBe(1000);
    // The Mac gets `revoked` as the answer to its own request and stays.
    await again.next('revoked');
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(again.ws.readyState).toBe(WebSocket.OPEN);
    again.send({ op: 'end' });
    await again.next('ended');
    expect(await again.closed).toBe(1000);
  });

  it('closes the sockets of an expired room without a frame, as rooms expired before', async () => {
    await start();
    const { sid, mac, phone } = await pair();
    rows.get(sid)!.expiresAt = Math.floor(Date.now() / 1000) - 1;
    await relay!.sweep();
    expect(await Promise.all([mac.closed, phone.closed])).toEqual([1000, 1000]);
    expect(phone.frames.map(f => f.op)).toEqual(['ready']);
  });

  it('caps the sockets of one account across its rooms, not the ones of another', async () => {
    await start({ maxPerAccount: 2 });
    await pair();
    const { sid, hostToken } = JSON.parse((await session('owner')).body!);
    const extra = await client();
    extra.send({ op: 'host', sid, token: hostToken });
    expect(await extra.next('error')).toEqual({ op: 'error', code: 'limit', reason: 'capacity', request: 'host' });
    expect(rows.get(sid)!.host).toBeUndefined();
    const other = JSON.parse((await session('someone-else')).body!);
    const mac = await client();
    mac.send({ op: 'host', sid: other.sid, token: other.hostToken });
    expect((await mac.next('ready')).op).toBe('ready');
  });

  it('drops a slow peer earlier when all peers together leave too much unread', async () => {
    await start({ maxBufferedTotal: 100_000 });
    const { device, mac, phone } = await pair();
    for (const c of relay!.connections.values()) Object.defineProperty(c.ws, 'bufferedAmount', { value: c.role === 'phone' ? 90_000 : 20_000 });
    mac.send({ op: 'data', device, seq: 1, box: random(80) });
    expect(await phone.closed).toBe(1006);
  });

  it('moves a peer left on the other backend at its next ping, in both directions', async () => {
    const gateway = mockClient(ApiGatewayManagementApiClient);
    try {
      gateway.on(PostToConnectionCommand).resolves({});
      gateway.on(DeleteConnectionCommand).resolves({});
      vi.stubEnv('REMOTE_CALLBACK', 'https://socket.example/live');
      const lambda = (connectionId: string, frame: object) => lambdaSocket({ body: JSON.stringify(frame), isBase64Encoded: false,
        requestContext: { routeKey: '$default', connectionId } } as never);
      await start();
      const { sid, hostToken, device, token, mac } = await pair();
      // Same backend: pings are answered.
      mac.send({ op: 'ping' });
      await mac.next('pong');
      // Rollback: the phone comes back through API Gateway, the Mac is still on the container.
      await lambda('GwPhone=', { op: 'phone', sid, device, token });
      await lambda('GwPhone=', { op: 'ping' });
      expect(gateway.commandCalls(DeleteConnectionCommand)).toHaveLength(0);
      mac.send({ op: 'ping' });
      expect(await mac.closed).toBe(1012);
      // Switch: the Mac comes back through the container, the phone is still on API Gateway.
      const again = await client();
      again.send({ op: 'host', sid, token: hostToken });
      await again.next('ready');
      await lambda('GwPhone=', { op: 'ping' });
      expect(gateway.commandCalls(DeleteConnectionCommand).map(c => c.args[0].input.ConnectionId)).toEqual(['GwPhone=']);
    } finally {
      gateway.restore();
    }
  });

  it('records dependency failures and refused sockets as metrics, by error name only', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await start({ maxConnections: 1 });
    const a = await client();
    db.on(GetCommand).rejects(Object.assign(new Error('private-detail'), { name: 'AccessDeniedException' }));
    a.send({ op: 'ping' });
    expect(await a.next('error')).toMatchObject({ reason: 'service' });
    await expect(client()).rejects.toThrow('503');
    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines.find(l => l.includes('"Fault"'))).toContain('AccessDeniedException');
    expect(lines.find(l => l.includes('"ConnectFailed"'))).toContain('"Reason":"capacity"');
    expect(lines.join()).not.toContain('private-detail');
  });

  it('closes a socket over the API Gateway frame limit', async () => {
    await start();
    const a = await client();
    a.ws.send('x'.repeat(33 * 1024));
    expect(await a.closed).toBe(1009);
  });
});

describe('startup check', () => {
  it('reads the secret and writes, reads and deletes a probe that is not a room', async () => {
    await checkDependencies({ attempts: 1 });
    expect(secrets.commandCalls(GetSecretValueCommand)).toHaveLength(1);
    const [put] = db.commandCalls(PutCommand);
    expect(put.args[0].input.Item).toMatchObject({ id: expect.stringMatching(/^probe:/), expiresAt: expect.any(Number) });
    expect(put.args[0].input.Item).not.toHaveProperty('hostHash');
    expect(rows.size).toBe(0);
  });

  it('retries, then fails with the dependency and the error name only', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const denied = Object.assign(new Error('private-detail'), { name: 'AccessDeniedException' });
    secrets.on(GetSecretValueCommand, { VersionStage: 'AWSCURRENT' }).rejects(denied);
    await expect(checkDependencies({ attempts: 2, delayMs: 1 })).rejects.toThrow('startup check failed: secret AccessDeniedException');
    expect(secrets.commandCalls(GetSecretValueCommand)).toHaveLength(2);
    secrets.on(GetSecretValueCommand, { VersionStage: 'AWSCURRENT' }).resolves({ SecretString: SECRET });
    db.on(PutCommand).rejects(denied);
    await expect(checkDependencies({ attempts: 1 })).rejects.toThrow('startup check failed: table AccessDeniedException');
    expect(log.mock.calls.join()).not.toContain('private-detail');
  });
});

it('groups viewers by IPv4 address or IPv6 /64', () => {
  expect(viewerNetwork('198.51.100.10:46532')).toBe('198.51.100.10');
  const v6 = viewerNetwork('2001:db8:1:2:a:b:c:d:46532');
  expect(v6).toBe('2001:db8:1:2');
  expect(viewerNetwork('2001:0db8:0001:0002::9:443')).toBe(v6);
  expect(viewerNetwork('[2001:db8:1:2::1]:443')).toBe(v6);
  expect(viewerNetwork('2001:db8::1:443')).toBe('2001:db8:0:0');
  for (const value of [undefined, '', 'nonsense', '198.51.100.10']) expect(viewerNetwork(value)).toBeUndefined();
});

it('reports container sockets as gone from the Lambda side, without a PostToConnection', async () => {
  const gateway = mockClient(ApiGatewayManagementApiClient);
  try {
    gateway.on(PostToConnectionCommand).resolves({});
    vi.stubEnv('REMOTE_CALLBACK', 'https://socket.example/live');
    expect(await deliver('ct-' + random(16), { op: 'ended' })).toBe(false);
    expect(gateway.commandCalls(PostToConnectionCommand)).toHaveLength(0);
    expect(await deliver('AbCdEfGhIjKlMnO=', { op: 'ended' })).toBe(true);
    vi.stubEnv('REMOTE_CALLBACK', '');
    expect(await deliver('AbCdEfGhIjKlMnO=', { op: 'ended' })).toBe(false);
    expect(gateway.commandCalls(PostToConnectionCommand)).toHaveLength(1);
  } finally {
    gateway.restore();
  }
});
