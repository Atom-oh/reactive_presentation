import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomBytes } from 'node:crypto';
import { ApiGatewayManagementApiClient, DeleteConnectionCommand, PostToConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { canPublishAtAll } from './auth.js';
import { forbidden } from './deck-access.js';
import { dynamo } from './aws-clients.js';
import { HttpError } from './http-error.js';
import { metric } from './relay-metrics.js';
import type { RouteContext } from './route.js';

type Device = {
  invite?: string;
  until: number;
  resume?: string;
  connection?: string;
  p2m: number;
  m2p: number;
  recent: number[];
};
type Session = {
  id: string;
  owner: string;
  hostHash: string;
  host?: string;
  devices: Record<string, Device>;
  expiresAt: number;
  version: number;
  second: number;
  count: number;
  /** The backend of the newest login: where CloudFront sends new sockets now. */
  via?: Backend;
};
type Backend = 'container' | 'gateway';
type Frame = Record<string, unknown>;
type Delivery = [string | undefined, Frame];
const id = (s: unknown): s is string => typeof s === 'string' && /^[\w-]{22}$/.test(s);
const secret = (s: unknown): s is string => typeof s === 'string' && /^[\w-]{43}$/.test(s);
const digest = (s: string) => createHash('sha256').update(s).digest('base64url');
const now = () => Math.floor(Date.now() / 1000);
const table = () => process.env.REMOTE_TABLE!;
const key = (id: string) => ({ TableName: table(), Key: { id } });
const read = async (id: string) => (await dynamo().send(new GetCommand({ ...key(id), ConsistentRead: true }))).Item;

/**
 * Sockets held by the relay container carry this prefix, so the Lambda side recognises them
 * during a switch. API Gateway IDs are opaque; the ones seen are base64 text without '-'.
 */
export const CONTAINER_CONNECTION_PREFIX = 'ct-';

let gateway: ApiGatewayManagementApiClient;
export async function deliver(to: string | undefined, message: Frame): Promise<boolean | 'service'> {
  // A container socket (or no gateway at all) is unreachable from here: report it gone, like
  // a closed connection, so the sender sees `offline` rather than a service failure.
  if (!to || !process.env.REMOTE_CALLBACK || to.startsWith(CONTAINER_CONNECTION_PREFIX)) return false;
  // The API's own callback endpoint, never the public CloudFront socket URL.
  gateway ??= new ApiGatewayManagementApiClient({ endpoint: process.env.REMOTE_CALLBACK! });
  try {
    await gateway.send(new PostToConnectionCommand({ ConnectionId: to, Data: Buffer.from(JSON.stringify(message)) }));
    return true;
  } catch (error) {
    return error instanceof Error && error.name === 'GoneException' ? false : 'service';
  }
}

const backendOf = (connection: string): Backend =>
  connection.startsWith(CONTAINER_CONNECTION_PREFIX) ? 'container' : 'gateway';

/** Closes a gateway socket. A failure is harmless: the client gets no pong and reconnects itself. */
async function dropGateway(connection: string) {
  if (!process.env.REMOTE_CALLBACK) return;
  gateway ??= new ApiGatewayManagementApiClient({ endpoint: process.env.REMOTE_CALLBACK });
  await gateway.send(new DeleteConnectionCommand({ ConnectionId: connection })).catch(() => undefined);
}

export type RelayHooks = {
  /** Asked before a login commits. False refuses it with `capacity`. */
  admit?: (owner: string) => boolean;
  /** Closes the sender's socket so that it reconnects. */
  drop?: (connection: string) => unknown;
};

export async function createSession({ caller }: RouteContext) {
  if (!table()) throw new HttpError(503, 'relay_disabled');
  if (!canPublishAtAll(caller, process.env.PUBLISHER_GROUP)) throw forbidden();
  const sid = randomBytes(16).toString('base64url');
  const hostToken = randomBytes(32).toString('base64url');
  const second = now();
  const expiresAt = second + 14400;
  const room: Session = {
    id: sid, owner: caller.sub, hostHash: digest(hostToken), expiresAt,
    devices: {}, version: 0, second, count: 0,
  };
  try {
    await dynamo().send(new TransactWriteCommand({ TransactItems: [
      { Put: { TableName: table(), Item: room, ConditionExpression: 'attribute_not_exists(id)' } },
      { Update: {
        ...key('quota:' + caller.sub + ':' + Math.floor(second / 3600)),
        UpdateExpression: 'SET expiresAt = :expiry ADD created :one',
        ConditionExpression: 'attribute_not_exists(created) OR created < :max',
        ExpressionAttributeValues: { ':one': 1, ':max': 20, ':expiry': expiresAt },
      } },
    ] }));
  } catch (e) {
    if (e instanceof Error && e.name === 'TransactionCanceledException') throw new HttpError(429, 'limit');
    throw new HttpError(503, 'relay_unavailable');
  }
  return { status: 201, body: { sid, hostToken, expiresAt, wsUrl: process.env.REMOTE_WS, phoneUrl: process.env.REMOTE_PHONE } };
}

function broadcast(room: Session, op: string): Delivery[] {
  return Object.values(room.devices).map(d => [d.connection, { op }]);
}

export async function deleteSession({ caller, params }: RouteContext) {
  if (!table() || !id(params.sid)) throw new HttpError(404, 'not_found');
  try {
    const result = await dynamo().send(new DeleteCommand({
      ...key(params.sid), ConditionExpression: '#owner = :sub OR attribute_not_exists(id)',
      ExpressionAttributeNames: { '#owner': 'owner' }, ExpressionAttributeValues: { ':sub': caller.sub },
      ReturnValues: 'ALL_OLD',
    }));
    if (result.Attributes) {
      const room = result.Attributes as Session;
      await Promise.all([...broadcast(room, 'ended'), [room.host, { op: 'ended' }] as Delivery].map(([to, m]) => deliver(to, m)));
    }
    return { status: 204 };
  } catch (e) {
    if (e instanceof Error && e.name === 'ConditionalCheckFailedException') throw new HttpError(404, 'not_found');
    throw new HttpError(503, 'relay_unavailable');
  }
}

const codes = {
  auth: 'denied', collision: 'denied', capacity: 'limit', rate: 'limit',
  contention: 'limit', service: 'limit', offline: 'offline', invalid: 'invalid',
} as const;
type Failure = keyof typeof codes;

// Correlate errors without reflecting arbitrary input, credentials or room state.
export function relayError(frame: Frame, reason: Failure): Frame {
  const { op, device, seq } = frame;
  const error: Frame = { op: 'error', code: codes[reason], reason };
  if (typeof op === 'string' && ['host', 'phone', 'invite', 'revoke', 'data', 'ping', 'end'].includes(op)) {
    error.request = op;
  }
  if ((op === 'invite' || op === 'revoke' || op === 'data') && id(device)) error.device = device;
  if (op === 'data' && typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0) error.seq = seq;
  return error;
}

function transition(room: Session, connection: string, m: Frame, second: number): Delivery[] | Failure {
  const { op, device, token, box, seq } = m;
  const host = room.host === connection;
  const phones = Object.entries(room.devices);
  const active = phones.find(([, d]) => d.connection === connection);
  if (op === 'host') {
    if (!secret(token) || digest(token) !== room.hostHash) return 'auth';
    const previous = room.host;
    room.host = connection;
    return [[connection, { op: 'ready', devices: phones.filter(([, d]) => d.resume).map(([name]) => name) }],
      [previous, { op: 'replaced' }], ...broadcast(room, 'online')];
  }
  if (op === 'phone') {
    if (!id(device) || !secret(token)) return 'auth';
    const d = room.devices[device];
    if (!d) return 'auth';
    if (!d.resume) {
      if (d.until <= second || !secret(m.invite) || digest(m.invite) !== d.invite) return 'auth';
      d.resume = digest(token);
      delete d.invite;
    } else if (digest(token) !== d.resume) return 'auth';
    const previous = d.connection;
    d.connection = connection;
    return [[connection, { op: 'ready', expiresAt: room.expiresAt }], [previous, { op: 'replaced' }], [room.host, { op: 'joined', device }]];
  }
  if (!host && !active) return 'auth';
  if (op === 'disconnect') {
    if (host) {
      delete room.host;
      return broadcast(room, 'offline');
    }
    delete active![1].connection;
    return [[room.host, { op: 'left', device: active![0] }]];
  }
  if (host && op === 'end') return [[connection, { op: 'ended' }], ...broadcast(room, 'ended')];
  if (!id(device)) return 'invalid';
  const d = room.devices[device];
  if (host && op === 'revoke') {
    delete room.devices[device];
    return [[connection, { op: 'revoked', device }], [d?.connection, { op: 'revoked', device }]];
  }
  if (host && op === 'invite' && secret(m.hash)) {
    if (d?.invite === m.hash && d.until > second) return [[connection, { op: 'invited', device }]];
    if (d) return 'collision';
    for (const [name, old] of phones) if (!old.resume && old.until <= second) delete room.devices[name];
    if (Object.keys(room.devices).length >= 4) return 'capacity';
    room.devices[device] = { invite: m.hash, until: second + 120, p2m: 0, m2p: 0, recent: [] };
    return [[connection, { op: 'invited', device }]];
  }
  if (op !== 'data') return 'auth';
  // A late host frame may race a revoke. Only the target is gone.
  if (!d?.resume) return host ? 'offline' : 'auth';
  if (!host && d.connection !== connection) return 'auth';
  const direction = host ? 'm2p' : 'p2m';
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1 ||
      (host ? seq <= d.m2p - 64 || d.recent.includes(seq) : seq <= d.p2m) ||
      typeof box !== 'string' || !/^[\w-]{39,29372}$/.test(box) || (!host && box.length > 1024)) return 'invalid';
  const target = host ? d.connection : room.host;
  if (!target) return 'offline';
  // Lambda invocations for separate thumbnail parts may finish out of order.
  d[direction] = Math.max(seq, d[direction]);
  if (host) d.recent = [...d.recent.filter(n => n > d.m2p - 64), seq];
  return [[target, { op, device, seq, box }]];
}

// Commit membership and replay counters before delivery. A stale socket cannot
// act after replacement, even if API Gateway misses its disconnect callback.
export async function relay(connection: string, frame: Frame, send = deliver, { admit, drop = dropGateway }: RelayHooks = {}) {
  const fail = (reason: Failure) => send(connection, relayError(frame, reason));
  const login = frame.op === 'host' || frame.op === 'phone';
  const binding = 'socket:' + connection;
  const existing = await read(binding);
  if (login && existing) return fail('auth');
  const sid = login ? frame.sid : existing?.sid;
  if (!id(sid)) return fail('auth');
  for (let attempt = 0; attempt < 16; attempt++) {
    const room = await read(sid) as Session | undefined;
    const second = now();
    if (!room || room.expiresAt <= second) return fail('auth');
    // Heartbeats only need a consistent membership check. Avoid competing
    // with thumbnail chunks for the room's conditional write.
    if (frame.op === 'ping') {
      const current = room.host === connection || Object.values(room.devices).some(d => d.connection === connection);
      if (!current) return fail('auth');
      // A switch between the backends can leave one peer behind, and neither backend can reach
      // the other's sockets. The newest login shows where new sockets go: close a socket on the
      // other backend, and its client reopens it there with the same credentials.
      if (room.via && room.via !== backendOf(connection)) {
        metric('SplitMoved', { From: backendOf(connection) });
        await drop(connection);
        return true;
      }
      return send(connection, { op: 'pong' });
    }
    // Validate against the read snapshot first. The conditional write below
    // commits changes only for admitted requests, and retries use a fresh copy.
    const deliveries = transition(room, connection, frame, second);
    if (typeof deliveries === 'string') return fail(deliveries);
    if (login) {
      if (admit && !admit(room.owner)) return fail('capacity');
      room.via = backendOf(connection);
    }
    if (room.second !== second) {
      room.second = second;
      room.count = 0;
    }
    if (++room.count > 40 && !['end', 'disconnect', 'revoke'].includes(String(frame.op))) return fail('rate');
    const guard = {
      ConditionExpression: '#v = :old AND expiresAt > :time',
      ExpressionAttributeNames: { '#v': 'version' },
      ExpressionAttributeValues: { ':old': room.version++, ':time': second },
    };
    try {
      const put = { TableName: table(), Item: room, ...guard };
      if (login) {
        await dynamo().send(new TransactWriteCommand({ TransactItems: [
          { Put: put },
          { Put: { TableName: table(), Item: { id: binding, sid, expiresAt: room.expiresAt },
            ConditionExpression: 'attribute_not_exists(id)' } },
        ] }));
      } else if (frame.op === 'end') {
        await dynamo().send(new DeleteCommand({ ...key(sid), ...guard }));
      } else {
        await dynamo().send(new PutCommand(put));
      }
    } catch (e) {
      if (login && e instanceof TransactionCanceledException) {
        if (await read(binding)) return fail('auth');
        const conflicts = ['None', 'ConditionalCheckFailed', 'TransactionConflict'];
        if (e.CancellationReasons?.some(r => r.Code && !conflicts.includes(r.Code))) return fail('service');
      }
      if (e instanceof Error && ['ConditionalCheckFailedException', 'TransactionCanceledException', 'TransactionConflictException'].includes(e.name)) {
        await delay(Math.random() * Math.min(180, 10 * 2 ** attempt));
        continue;
      }
      throw e;
    }
    const sent = await Promise.all(deliveries.map(([to, message]) => send(to, message)));
    if (frame.op === 'data') {
      if (sent[0] === 'service') return fail('service');
      if (!sent[0]) return fail('offline');
      // Only phone commands need ordering. Acknowledge after gateway delivery
      // so the browser can release the next command without retransmitting.
      if (room.host !== connection) await send(connection, { op: 'ack', seq: frame.seq });
    }
    return true;
  }
  return fail('contention');
}
