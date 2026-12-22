/**
 * Watches the temporary test stack (lib/relay-test-stack.ts) from outside while something is
 * done to it: a switch between the backends, a deploy, a stopped task. Test stack only.
 *
 *   RELAY_DOMAIN=dxxxx.cloudfront.net RELAY_TABLE=<TableName> RELAY_STOP=<file> npx tsx scripts/relay-probe.ts
 *
 * Every second: a new socket that must get an answer from the relay, and the page. All the time:
 * one paired Mac and phone, reconnecting with the real clients' backoff, one command every five
 * seconds. Stops when the RELAY_STOP file appears and prints the outages it saw. Exit code 1 when
 * a pair did not come back. Prints no tokens or headers.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DeleteCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { WebSocket } from 'ws';
import { dynamo } from '../api/src/aws-clients.js';

const domain = process.env.RELAY_DOMAIN!, table = process.env.RELAY_TABLE!, stop = process.env.RELAY_STOP!;
if (!domain || !table || !stop) throw new Error('RELAY_DOMAIN, RELAY_TABLE and RELAY_STOP are required');
const url = `wss://${domain}/relay/ws`;
const b64 = (n: number) => randomBytes(n).toString('base64url');
const digest = (s: string) => createHash('sha256').update(s).digest('base64url');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const log = (event: string, detail: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...detail }));

/** Groups failures into outages: from the first failure to the first success after it. */
function outages(name: string) {
  const list: { from: string; seconds: number; reasons: string[] }[] = [];
  let since = 0, reasons = new Set<string>(), good = 0, bad = 0;
  return {
    record(started: number, error?: string) {
      if (error) {
        bad++;
        since ||= started;
        if (!reasons.has(error)) log('down', { name, error });
        reasons.add(error);
      } else {
        good++;
        if (since) {
          list.push({ from: new Date(since).toISOString(), seconds: Math.round((started - since) / 100) / 10, reasons: [...reasons] });
          log('up', { name, ...list.at(-1) });
        }
        since = 0;
        reasons = new Set();
      }
    },
    summary: () => ({ good, bad, outages: list, stillDown: since > 0 }),
  };
}

/** Opens a socket and expects the relay's own answer to a ping without a login. */
function trySocket() {
  return new Promise<string | undefined>(resolve => {
    const ws = new WebSocket(url, { handshakeTimeout: 8000 });
    const done = (error?: string) => { clearTimeout(timer); resolve(error); ws.terminate(); };
    const timer = setTimeout(() => done('timeout'), 10_000);
    ws.on('open', () => ws.send('{"op":"ping"}'));
    ws.on('message', () => done());
    ws.on('unexpected-response', (_q, r) => done('HTTP ' + r.statusCode));
    ws.on('error', e => done((e as NodeJS.ErrnoException).code ?? 'error'));
  });
}

async function tryPage() {
  try {
    const r = await fetch(`https://${domain}/relay/`, { signal: AbortSignal.timeout(8000) });
    return r.status === 200 && (await r.text()).includes('<html') ? undefined : 'HTTP ' + r.status;
  } catch {
    return 'error';
  }
}

const running = () => !existsSync(stop);
const sid = b64(16), hostToken = b64(32), device = b64(16), invite = b64(32), phoneToken = b64(32);

/** A client that reconnects like the real one: macOS RelayHost.retry, or remote.js on the phone. */
function peer(kind: 'mac' | 'phone', login: () => object, onFrame: (f: any) => void) {
  const self = { ws: undefined as WebSocket | undefined, ready: false, attempts: 0, maxAttempts: 0, closes: [] as number[], down: 0, gaps: [] as number[] };
  const backoff = () => kind === 'mac'
    ? Math.min(30, 2 ** Math.max(0, self.attempts - 1)) * (0.5 + Math.random() / 2) * 1000
    : Math.min(15000, 500 * 2 ** (self.attempts - 1)) + Math.random() * 250;
  const connect = () => {
    const ws = self.ws = new WebSocket(url, { handshakeTimeout: 10_000, ...(kind === 'phone' ? { headers: { origin: `https://${domain}` } } : {}) });
    let gone = false;
    const lost = (code: number) => {
      if (gone) return;
      gone = true;
      if (self.ready) { self.down = Date.now(); self.closes.push(code); log('closed', { kind, code }); }
      self.ready = false;
      self.attempts++;
      self.maxAttempts = Math.max(self.maxAttempts, self.attempts);
      if (running()) setTimeout(connect, backoff());
    };
    ws.on('open', () => ws.send(JSON.stringify(login())));
    ws.on('message', d => {
      const f = JSON.parse(String(d));
      if (f.op === 'ready') {
        self.ready = true;
        if (self.down) { self.gaps.push(Math.round((Date.now() - self.down) / 100) / 10); log('back', { kind, seconds: self.gaps.at(-1), attempts: self.attempts }); }
        self.down = 0;
        self.attempts = 0;
      }
      onFrame(f);
    });
    ws.on('close', lost);
    ws.on('error', () => lost(-1));
  };
  connect();
  const keepalive = setInterval(() => { if (self.ready) self.ws!.send('{"op":"ping"}'); }, 45_000);
  return Object.assign(self, { end: () => { clearInterval(keepalive); self.ws?.terminate(); } });
}

async function main() {
  const second = Math.floor(Date.now() / 1000);
  await dynamo().send(new PutCommand({ TableName: table, Item: { id: sid, owner: 'relay-probe', hostHash: digest(hostToken),
    devices: {}, expiresAt: second + 7200, version: 0, second, count: 0 } }));
  let invited!: () => void;
  const paired = new Promise<void>(resolve => { invited = resolve; });
  let received = 0, first = true;
  const mac = peer('mac', () => ({ op: 'host', sid, token: hostToken }), f => {
    if (f.op === 'ready' && first) mac.ws!.send(JSON.stringify({ op: 'invite', device, hash: digest(invite) }));
    if (f.op === 'invited') { first = false; invited(); }
    if (f.op === 'data') received++;
  });
  await paired;
  const commands = outages('command');
  let answer: ((error?: string) => void) | undefined;
  const phone = peer('phone', () => ({ op: 'phone', sid, device, token: phoneToken, invite }), f => {
    if (f.op === 'ack') answer?.();
    if (f.op === 'error') answer?.(String(f.reason ?? f.code));
  });
  const sockets = outages('new socket'), pages = outages('page');
  log('watching');
  const every = async (ms: number, step: () => Promise<void>) => {
    while (running()) { const next = Date.now() + ms; await step(); await sleep(Math.max(0, next - Date.now())); }
  };
  let seq = 0, sent = 0;
  const opened = Date.now();
  await Promise.all([
    every(1000, async () => { const t = Date.now(); sockets.record(t, await trySocket()); }),
    every(1000, async () => { const t = Date.now(); pages.record(t, await tryPage()); }),
    every(5000, async () => {
      const t = Date.now();
      if (!phone.ready) { commands.record(t, 'phone offline'); return; }
      sent++;
      commands.record(t, await new Promise<string | undefined>(resolve => {
        answer = resolve;
        phone.ws!.send(JSON.stringify({ op: 'data', device, seq: ++seq, box: b64(60) }));
        setTimeout(() => resolve('no ack'), 4000);
      }));
    }),
  ]);
  const ok = mac.ready && phone.ready;
  log('summary', { minutes: Math.round((Date.now() - opened) / 6000) / 10, newSocket: sockets.summary(), page: pages.summary(), command: commands.summary(),
    sent, received, mac: { closes: mac.closes, gaps: mac.gaps, maxAttempts: mac.maxAttempts }, phone: { closes: phone.closes, gaps: phone.gaps, maxAttempts: phone.maxAttempts } });
  mac.end();
  phone.end();
  await dynamo().send(new DeleteCommand({ TableName: table, Key: { id: sid } }));
  process.exit(ok ? 0 : 1);
}

main().catch(e => { log('error', { message: e instanceof Error ? e.message : String(e) }); process.exit(1); });
