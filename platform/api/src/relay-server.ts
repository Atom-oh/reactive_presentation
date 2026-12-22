import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import type { Duplex } from 'node:stream';
import { BatchGetCommand } from '@aws-sdk/lib-dynamodb';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { dynamo } from './aws-clients.js';
import { admitConnect } from './remote-edge.js';
import { errorName, metric } from './relay-metrics.js';
import { handler as page } from './remote-page.js';
import { CONTAINER_CONNECTION_PREFIX, relay, relayError } from './remote.js';

/**
 * The relay as one long-running process behind an internal ALB (CloudFront VPC origin).
 * It does what API Gateway and the RemoteRelay/RemotePage Lambdas did together:
 * $connect (admitConnect), $default (relay), $disconnect and PostToConnection, the page,
 * and the limits API Gateway applied implicitly. Room state stays in DynamoDB exactly as
 * before, so a restarted task loses only its open sockets, which the clients reopen.
 */
export const PAGE_PATH = '/relay/';
export const SOCKET_PATH = '/relay/ws';
export const HEALTH_PATH = '/healthz';
/** The application limit the Lambda relay enforced (remote-socket.ts). */
export const MAX_FRAME_BYTES = 30000;
/** API Gateway's WebSocket frame limit. Larger frames close the socket (1009). */
export const MAX_PAYLOAD_BYTES = 32 * 1024;

/** Added by CloudFront (never the viewer's own value): `address:port`. */
export const VIEWER_HEADER = 'cloudfront-viewer-address';

export type RelayServerOptions = {
  /** Open sockets per task. Further upgrades get 503. */
  maxConnections?: number;
  /** A socket that has not logged in (host/phone ready) by then is closed. */
  authDeadlineMs?: number;
  /** WebSocket ping interval. A socket that misses one pong is terminated. */
  heartbeatMs?: number;
  /** How often rooms with local sockets are checked for deletion by the API (DELETE session). */
  sweepMs?: number;
  /** Per-socket token bucket: frames per second and burst. */
  frameRate?: number;
  frameBurst?: number;
  /**
   * Relay operations in flight across the task. Not the Lambda relay's reserved concurrency (12,
   * beyond which it throttled): here it only stays below the table's 500 request units a second.
   */
  maxInFlight?: number;
  /** Frames one socket may have waiting on the table. Further frames are refused. */
  maxPending?: number;
  /** Bytes of waiting frames across the task, so a slow table cannot exhaust its memory. */
  maxPendingBytes?: number;
  /** Open sockets without a login per viewer network (IPv4 address or IPv6 /64). */
  maxUnboundPerViewer?: number;
  /** Unsent bytes a peer may leave behind before it is dropped as stalled. */
  maxBufferedBytes?: number;
  /** Unsent bytes across the task before peers with a backlog are dropped. */
  maxBufferedTotal?: number;
  /** Logged-in sockets of one account (the owner of the rooms), phones included. */
  maxPerAccount?: number;
  /** How long a client has to close a socket the relay is done with (replaced, revoked, ended). */
  releaseMs?: number;
};

type Frame = Record<string, unknown>;
type Connection = {
  id: string;
  ws: WebSocket;
  /** Set once a host/phone login committed. Only such sockets need a disconnect. */
  bound: boolean;
  /** The room to watch for deletion; cleared after `ended` or `replaced`. */
  sid?: string;
  alive: boolean;
  tokens: number;
  refilled: number;
  queue: Promise<unknown>;
  pending: number;
  closed: boolean;
  role?: 'host' | 'phone';
  viewer?: string;
  /** The account whose room it logged in to. */
  owner?: string;
  releaseTimer?: NodeJS.Timeout;
  authTimer?: NodeJS.Timeout;
};

function single(headers: IncomingHttpHeaders): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(headers)) out[key] = Array.isArray(value) ? value[0] : value;
  return out;
}

// The raw path only: CloudFront forwards the URI it matched, and nothing else is served.
function pathOf(req: IncomingMessage) {
  const url = req.url ?? '';
  const q = url.indexOf('?');
  return q === -1 ? url : url.slice(0, q);
}

/** The unit one viewer controls: an IPv4 address, or the /64 of an IPv6 address. */
export function viewerNetwork(value: string | undefined): string | undefined {
  const at = value?.lastIndexOf(':') ?? -1;
  if (!value || at < 1) return;
  const ip = value.slice(0, at).replace(/^\[|\]$/g, '');
  if (isIPv4(ip)) return ip;
  if (!isIPv6(ip)) return;
  const [head, tail] = ip.split('::');
  const groups = head ? head.split(':') : [];
  if (tail !== undefined) {
    const rest = tail ? tail.split(':') : [];
    groups.push(...Array<string>(Math.max(0, 8 - groups.length - rest.length)).fill('0'), ...rest);
  }
  return groups.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(':');
}

function parseFrame(data: RawData, binary: boolean): Frame | undefined {
  if (binary) return;
  const raw = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
  if (raw.length > MAX_FRAME_BYTES) return;
  try {
    const frame: unknown = JSON.parse(raw.toString('utf8'));
    return frame && typeof frame === 'object' && !Array.isArray(frame) ? frame as Frame : undefined;
  } catch {
    return;
  }
}

function reject(socket: Duplex, status: number) {
  const text = { 403: 'Forbidden', 404: 'Not Found', 503: 'Service Unavailable' }[status] ?? 'Error';
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function createRelayServer(options: RelayServerOptions = {}) {
  const {
    maxConnections = 1000, authDeadlineMs = 10_000, heartbeatMs = 30_000, sweepMs = 10_000,
    frameRate = 40, frameBurst = 80, maxInFlight = 256,
    maxPending = 80, maxPendingBytes = 64 * 1024 * 1024,
    maxUnboundPerViewer = 50, maxBufferedBytes = 4 * 1024 * 1024, maxBufferedTotal = 128 * 1024 * 1024,
    maxPerAccount = 100, releaseMs = 5000,
  } = options;
  const connections = new Map<string, Connection>();
  const disconnects = new Set<Promise<unknown>>();
  let inFlight = 0;
  let pendingBytes = 0;
  let closing = false;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES, perMessageDeflate: false });

  function stalled(c: Connection) {
    const mine = c.ws.bufferedAmount;
    if (mine > maxBufferedBytes) return true;
    // Sum all peers only for one that has a backlog itself.
    if (mine <= 64 * 1024) return false;
    let total = 0;
    for (const other of connections.values()) total += other.ws.bufferedAmount;
    return total > maxBufferedTotal;
  }

  // The client closes these sockets itself. One that does not must not keep its slot.
  function release(c: Connection) {
    c.sid = undefined;
    c.releaseTimer ??= setTimeout(() => c.ws.close(1000), releaseMs);
  }

  // Counts the sockets of an account at login, the ones still closing included.
  function admit(c: Connection, owner: string) {
    let open = 0;
    for (const other of connections.values()) if (other !== c && other.owner === owner) open++;
    if (open >= maxPerAccount) return false;
    c.owner = owner;
    return true;
  }

  // PostToConnection for this task: true when queued on an open local socket, false when gone.
  // A socket on another backend (API Gateway ID) or a task that restarted is gone as well.
  function deliverLocal(to: string | undefined, message: Frame): boolean {
    const c = to ? connections.get(to) : undefined;
    if (!c || c.ws.readyState !== WebSocket.OPEN) return false;
    if (stalled(c)) {
      // The peer stopped reading. Its close handler runs the disconnect; it can reconnect.
      c.ws.terminate();
      return false;
    }
    c.ws.send(JSON.stringify(message));
    return true;
  }

  // Watches what relay() sends so the task knows which room each socket belongs to.
  function sender(from: Connection, frame: Frame) {
    return async (to: string | undefined, message: Frame) => {
      // The sender itself may have closed while its login was committing. It is bound all the
      // same, so its close handler still runs the disconnect.
      const target = to === from.id ? from : to ? connections.get(to) : undefined;
      if (target) {
        if (target === from && message.op === 'ready' && (frame.op === 'host' || frame.op === 'phone') && typeof frame.sid === 'string') {
          target.bound = true;
          target.role = frame.op;
          target.sid = frame.sid;
          clearTimeout(target.authTimer);
        }
      }
      const sent = deliverLocal(to, message);
      // `revoked` also answers the Mac that asked for it: that socket stays.
      if (target && (message.op === 'replaced' || message.op === 'ended' || (message.op === 'revoked' && target !== from))) release(target);
      return sent;
    };
  }

  function allow(c: Connection) {
    const now = Date.now();
    c.tokens = Math.min(frameBurst, c.tokens + (now - c.refilled) * frameRate / 1000);
    c.refilled = now;
    if (c.tokens < 1) return false;
    c.tokens -= 1;
    return true;
  }

  async function handle(c: Connection, data: RawData, binary: boolean) {
    const frame = parseFrame(data, binary);
    if (!frame || typeof frame.op !== 'string' || frame.op === 'disconnect') {
      deliverLocal(c.id, { op: 'error', code: 'invalid' });
      return;
    }
    // A login queued behind other frames must not bind a socket that has closed since.
    if (c.closed && (frame.op === 'host' || frame.op === 'phone')) return;
    if (inFlight >= maxInFlight) {
      deliverLocal(c.id, relayError(frame, 'service'));
      return;
    }
    inFlight++;
    try {
      await relay(c.id, frame, sender(c, frame), {
        admit: owner => admit(c, owner), drop: () => c.ws.close(1012, 'moved'),
      });
    } catch (error) {
      // Never log frames, credentials or SDK exception details.
      metric('Fault', { Where: 'relay', Name: errorName(error) });
      deliverLocal(c.id, relayError(frame, 'service'));
    } finally {
      inFlight--;
    }
  }

  // Without this one viewer could hold every slot by opening sockets and never logging in.
  function viewerFull(viewer: string | undefined) {
    if (!viewer) return false;
    let open = 0;
    for (const c of connections.values()) if (!c.bound && c.viewer === viewer) open++;
    return open >= maxUnboundPerViewer;
  }

  function onConnection(ws: WebSocket, viewer: string | undefined) {
    const c: Connection = {
      id: CONTAINER_CONNECTION_PREFIX + randomBytes(16).toString('base64url'),
      ws, bound: false, alive: true, tokens: frameBurst, refilled: Date.now(),
      queue: Promise.resolve(), pending: 0, closed: false, viewer,
    };
    connections.set(c.id, c);
    c.authTimer = setTimeout(() => { if (!c.bound) ws.close(1008, 'login'); }, authDeadlineMs);
    ws.on('pong', () => { c.alive = true; });
    ws.on('message', (data, binary) => {
      c.alive = true;
      if (!allow(c)) {
        deliverLocal(c.id, relayError(parseFrame(data, binary) ?? {}, 'rate'));
        return;
      }
      const size = Array.isArray(data) ? data.reduce((n, part) => n + part.length, 0) : data.byteLength;
      if (c.pending >= maxPending || pendingBytes + size > maxPendingBytes) {
        deliverLocal(c.id, relayError(parseFrame(data, binary) ?? {}, c.pending >= maxPending ? 'rate' : 'service'));
        return;
      }
      c.pending++;
      pendingBytes += size;
      // One frame at a time per socket, like the ordered Lambda invocations for a phone.
      c.queue = c.queue.then(() => handle(c, data, binary)).finally(() => {
        c.pending--;
        pendingBytes -= size;
      });
    });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearTimeout(c.authTimer);
      clearTimeout(c.releaseTimer);
      connections.delete(c.id);
      c.closed = true;
      // $disconnect: the same relay call the Lambda made, after this socket's pending frames.
      // Whether it is bound is known only then: a login may still be committing.
      const done = c.queue.then(() => c.bound ? relay(c.id, { op: 'disconnect' }, async (to, message) =>
        to === c.id ? true : deliverLocal(to, message)) : undefined)
        .catch(error => metric('Fault', { Where: 'disconnect', Name: errorName(error) }));
      disconnects.add(done);
      void done.finally(() => disconnects.delete(done));
    });
  }

  function full() {
    if (connections.size < maxConnections) return false;
    metric('ConnectFailed', { Reason: 'capacity' });
    return true;
  }

  async function onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on('error', () => socket.destroy());
    if (pathOf(req) !== SOCKET_PATH) return reject(socket, 404);
    if (closing || full()) return reject(socket, 503);
    let status: number;
    try {
      // Enforced: the ALB is reachable only from CloudFront, which always sends the header.
      status = await admitConnect(single(req.headers));
    } catch {
      status = 503;
    }
    if (status === 503) metric('ConnectFailed', { Reason: 'secret' });
    if (status !== 200) return reject(socket, status);
    // Checked again: other upgrades, or SIGTERM, may have passed while the secret was read.
    const viewer = viewerNetwork(single(req.headers)[VIEWER_HEADER]);
    if (closing || full() || viewerFull(viewer)) return reject(socket, 503);
    wss.handleUpgrade(req, socket, head, ws => onConnection(ws, viewer));
  }

  async function onRequest(req: IncomingMessage, res: ServerResponse) {
    const path = pathOf(req);
    const read = req.method === 'GET' || req.method === 'HEAD';
    if (path === HEALTH_PATH && read) {
      res.writeHead(closing ? 503 : 200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      return res.end(req.method === 'HEAD' ? undefined : closing ? 'closing' : 'ok');
    }
    if (path !== PAGE_PATH || !read) {
      res.writeHead(404, { 'Content-Length': '0' });
      return res.end();
    }
    let status: number;
    try {
      status = await admitConnect(single(req.headers), { metric: false });
    } catch {
      status = 503;
    }
    if (status !== 200) {
      res.writeHead(status, { 'Content-Length': '0', 'Cache-Control': 'no-store' });
      return res.end();
    }
    // The same response the RemotePage Lambda returned: CSP-pinned script, no-store.
    const response = await page();
    res.writeHead(response.statusCode, response.headers);
    res.end(req.method === 'HEAD' ? undefined : response.body);
  }

  // API DELETE /sessions/{sid} runs in Lambda and cannot reach this task. Send `ended` here
  // once the room record is gone. An expired but present room gets nothing, as before.
  async function sweep() {
    const rooms = new Set<string>();
    for (const c of connections.values()) if (c.sid) rooms.add(c.sid);
    const ids = [...rooms];
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      let found: Set<string>;
      let unprocessed = new Set<string>();
      try {
        const table = process.env.REMOTE_TABLE!;
        const result = await dynamo().send(new BatchGetCommand({ RequestItems: {
          [table]: { Keys: chunk.map(id => ({ id })), ConsistentRead: true, ProjectionExpression: 'id, expiresAt' },
        } }));
        const items = result.Responses?.[table] ?? [];
        found = new Set(items.map(item => String(item.id)));
        // Both clients stop at the expiry on their own clock. Free the sockets they leave.
        const second = Date.now() / 1000;
        for (const { id } of items.filter(item => Number(item.expiresAt) <= second)) {
          for (const c of connections.values()) if (c.sid === id) release(c);
        }
        unprocessed = new Set((result.UnprocessedKeys?.[table]?.Keys ?? []).map(key => String(key.id)));
      } catch (error) {
        metric('Fault', { Where: 'sweep', Name: errorName(error) });
        continue;
      }
      for (const sid of chunk) {
        if (found.has(sid) || unprocessed.has(sid)) continue;
        for (const c of connections.values()) {
          if (c.sid !== sid) continue;
          deliverLocal(c.id, { op: 'ended' });
          release(c);
        }
      }
    }
  }

  const server: Server = createServer((req, res) => {
    onRequest(req, res).catch(error => {
      metric('Fault', { Where: 'page', Name: errorName(error) });
      if (!res.headersSent) res.writeHead(503, { 'Content-Length': '0' });
      res.end();
    });
  });
  server.on('upgrade', (req, socket, head) => { void onUpgrade(req, socket, head); });
  // Above the ALB idle timeout, so the ALB never reuses a connection the task already closed.
  server.keepAliveTimeout = 310_000;
  server.headersTimeout = 15_000;
  server.requestTimeout = 15_000;

  const heartbeat = setInterval(() => {
    for (const c of connections.values()) {
      if (!c.alive) {
        c.ws.terminate();
        continue;
      }
      c.alive = false;
      c.ws.ping();
    }
  }, heartbeatMs);
  let sweeping = false;
  const sweeper = setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    void sweep().finally(() => { sweeping = false; });
  }, sweepMs);
  heartbeat.unref();
  sweeper.unref();

  /** SIGTERM: refuse new sockets, close the open ones (clients reconnect) and run their disconnects. */
  async function shutdown(graceMs = 10_000) {
    closing = true;
    clearInterval(heartbeat);
    clearInterval(sweeper);
    const deadline = Date.now() + graceMs;
    for (const c of connections.values()) c.ws.close(1012, 'restart');
    while (connections.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    for (const c of connections.values()) c.ws.terminate();
    const timeout = new Promise(resolve => setTimeout(resolve, Math.max(0, deadline - Date.now())).unref());
    await Promise.race([Promise.all([...disconnects]), timeout]);
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  }

  return { server, connections, sweep, shutdown, deliver: deliverLocal };
}
