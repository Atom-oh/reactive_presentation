/**
 * End-to-end check of the container relay through the temporary test stack's CloudFront
 * distribution (lib/relay-test-stack.ts). Test stack only: it writes a room straight into the
 * stack's own table, so never point it at RemarpPlatform.
 *
 *   RELAY_DOMAIN=dxxxx.cloudfront.net RELAY_TABLE=<TableName> RELAY_ALB=<LoadBalancerDnsName> \
 *     npx tsx scripts/relay-e2e.ts [node|browser]
 *
 * node: plays the Mac and the phone. Pairs, checks the waiting state (zero commands), sends a
 *   next command, then waits for the task to be stopped (aws ecs stop-task, by hand) and checks
 *   both sockets reconnect and commands flow again. Then deletes the room and expects `ended`.
 * browser: plays only the Mac and prints the phone URL for a real browser. Sends the waiting
 *   state, then the live state 20 s later, and logs the decrypted commands. After `next` it ends
 *   the room, then writes the URL of a second room: open that one in the SAME tab. The page must
 *   load again and pair, and its `next` must arrive.
 * Prints no tokens, keys or headers; the phone URL is written only to RELAY_URL_FILE.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { writeFileSync } from 'node:fs';
import { connect as tcp } from 'node:net';
import { DeleteCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { WebSocket } from 'ws';
import { dynamo } from '../api/src/aws-clients.js';

const domain = process.env.RELAY_DOMAIN!;
const table = process.env.RELAY_TABLE!;
const albHost = process.env.RELAY_ALB;
const mode = process.argv[2] ?? 'node';
if (!domain || !table) throw new Error('RELAY_DOMAIN and RELAY_TABLE are required');
const socketUrl = `wss://${domain}/relay/ws`;
const b64 = (b: Buffer) => b.toString('base64url');
const digest = (s: string) => createHash('sha256').update(s).digest('base64url');
const log = (event: string, detail: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...detail }));
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const results: Record<string, unknown> = {};
const check = (name: string, ok: boolean, detail: Record<string, unknown> = {}) => {
  results[name] = ok;
  log(ok ? 'PASS' : 'FAIL', { check: name, ...detail });
  if (!ok) process.exitCode = 1;
};

const secrets = () => ({
  sid: b64(randomBytes(16)), hostToken: b64(randomBytes(32)),
  device: b64(randomBytes(16)), invite: b64(randomBytes(32)), key: randomBytes(32),
});
let { sid, hostToken, device, invite, key } = secrets();
const phoneToken = b64(randomBytes(32));
const aad = (direction: 'p2m' | 'm2p', seq: number) => Buffer.from(['remarp1', sid, device, direction, seq].join('|'));
function seal(direction: 'p2m' | 'm2p', seq: number, message: object) {
  const iv = randomBytes(12);
  const aes = createCipheriv('aes-256-gcm', key, iv);
  aes.setAAD(aad(direction, seq));
  const body = Buffer.concat([aes.update(JSON.stringify(message)), aes.final()]);
  return b64(Buffer.concat([iv, body, aes.getAuthTag()]));
}
function open(direction: 'p2m' | 'm2p', seq: number, box: string) {
  const raw = Buffer.from(box, 'base64url');
  const aes = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  aes.setAAD(aad(direction, seq));
  aes.setAuthTag(raw.subarray(-16));
  return JSON.parse(Buffer.concat([aes.update(raw.subarray(12, -16)), aes.final()]).toString());
}

type Peer = { ws: WebSocket; frames: any[]; next: (op: string, ms?: number) => Promise<any>; send: (f: object) => void; closed: Promise<number> };
function peer(origin?: string): Promise<Peer> {
  const ws = new WebSocket(socketUrl, origin ? { headers: { origin } } : {});
  const frames: any[] = [];
  let seen = 0;
  const waiters: { op: string; resolve: (f: any) => void }[] = [];
  ws.on('message', data => {
    const f = JSON.parse(String(data));
    frames.push(f);
    const i = waiters.findIndex(w => w.op === f.op);
    if (i >= 0) { seen = frames.length; waiters.splice(i, 1)[0].resolve(f); }
  });
  const next = (op: string, ms = 15000) => {
    const at = frames.slice(seen).findIndex(f => f.op === op);
    if (at >= 0) { seen += at + 1; return Promise.resolve(frames[seen - 1]); }
    return Promise.race([
      new Promise(resolve => waiters.push({ op, resolve })),
      sleep(ms).then(() => { throw new Error(`timeout waiting for ${op}`); }),
    ]);
  };
  const closed = new Promise<number>(resolve => ws.on('close', code => resolve(code)));
  return new Promise((resolve, reject) => {
    ws.on('open', () => resolve({ ws, frames, next, send: f => ws.send(JSON.stringify(f)), closed }));
    ws.on('unexpected-response', (_q, r) => reject(new Error('HTTP ' + r.statusCode)));
    ws.on('error', reject);
  });
}

async function retryOpen(origin?: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await peer(origin);
    } catch (e) {
      if (attempt > 120) throw e;
      await sleep(Math.min(5000, 500 * 2 ** attempt));
    }
  }
}

async function host() {
  const mac = await retryOpen();
  mac.send({ op: 'host', sid, token: hostToken });
  return { mac, ready: await mac.next('ready') };
}

async function phone(withInvite: boolean) {
  const p = await retryOpen(`https://${domain}`);
  p.send({ op: 'phone', sid, device, token: phoneToken, ...(withInvite ? { invite } : {}) });
  return { p, ready: await p.next('ready') };
}

async function edgeChecks() {
  const page = await fetch(`https://${domain}/relay/`);
  const csp = page.headers.get('content-security-policy') ?? '';
  check('page 200 through CloudFront with pinned CSP', page.status === 200 && csp.includes(`connect-src ${socketUrl}`), { status: page.status });
  for (const path of ['/relay/index.html', '/healthz', '/relay/healthz', '/']) {
    const r = await fetch(`https://${domain}${path}`);
    check(`edge 404 ${path}`, r.status === 404, { status: r.status });
  }
  const wrong = await new Promise<number>(resolve => {
    const ws = new WebSocket(`wss://${domain}/relay/ws/x`);
    ws.on('unexpected-response', (_q, r) => resolve(r.statusCode ?? 0));
    ws.on('open', () => { ws.close(); resolve(101); });
    ws.on('error', () => resolve(-1));
  });
  check('socket on /relay/ws/x refused', wrong === 404, { status: wrong });
  const foreign = await new Promise<number>(resolve => {
    const ws = new WebSocket(socketUrl, { headers: { origin: 'https://evil.example' } });
    ws.on('unexpected-response', (_q, r) => resolve(r.statusCode ?? 0));
    ws.on('open', () => { ws.close(); resolve(101); });
    ws.on('error', () => resolve(-1));
  });
  check('socket from a foreign page refused', foreign === 403, { status: foreign });
}

// CloudFront must send the viewer address for this to hold: 50 sockets without a login, then 503.
async function viewerLimit() {
  const opened: Peer[] = [], refused: string[] = [];
  await Promise.all(Array.from({ length: 55 }, () => peer().then(p => { opened.push(p); }, e => { refused.push(String(e.message)); })));
  check('one viewer holds at most 50 sockets without a login', opened.length === 50 && refused.every(m => m === 'HTTP 503'),
    { opened: opened.length, refused });
  const started = Date.now();
  const codes = await Promise.all(opened.map(p => p.closed));
  check('sockets without a login are closed at the deadline', codes.every(c => c === 1008), { seconds: Math.round((Date.now() - started) / 1000) });
}

async function directAlb() {
  if (!albHost) return;
  const answers = await lookup(albHost, { all: true });
  const privateOnly = answers.every(a => /^10\.|^172\.(1[6-9]|2\d|3[01])\.|^192\.168\./.test(a.address));
  check('ALB DNS resolves to private addresses only', privateOnly, { addresses: answers.map(a => a.address) });
  for (const { address } of answers) {
    const outcome = await new Promise<string>(resolve => {
      const s = tcp({ host: address, port: 80, timeout: 5000 });
      s.on('connect', () => { s.destroy(); resolve('connected'); });
      s.on('timeout', () => { s.destroy(); resolve('timeout'); });
      s.on('error', e => resolve((e as NodeJS.ErrnoException).code ?? 'error'));
    });
    check(`direct TCP ${address}:80 from this workstation fails`, outcome !== 'connected', { outcome });
  }
}

async function seedRoom() {
  const second = Math.floor(Date.now() / 1000);
  await dynamo().send(new PutCommand({ TableName: table, Item: {
    id: sid, owner: 'relay-e2e', hostHash: digest(hostToken), devices: {}, expiresAt: second + 3600,
    version: 0, second, count: 0,
  } }));
  log('room seeded');
}

async function main() {
  await seedRoom();
  await edgeChecks();
  await directAlb();
  if (mode === 'node') await viewerLimit();

  let { mac } = await host();
  check('host ready', true);
  mac.send({ op: 'invite', device, hash: digest(invite) });
  check('invite accepted', (await mac.next('invited')).device === device);
  const live = { type: 'state', total: 3, index: 0, nextIndex: 1, nextTitle: '둘째', title: 'E2E', notes: '도입', paused: false, elapsed: 0 };
  const waiting = { type: 'state', total: 0, index: 0, paused: true, elapsed: 0, nextIndex: -1, title: '연결됨 · Mac에서 발표 시작을 기다리는 중' };
  let m2p = 0;
  const commands: string[] = [];
  const onHostData = (frame: any) => {
    if (frame.op !== 'data') return;
    const message = open('p2m', frame.seq, frame.box);
    log('host received', { type: message.type, command: message.command, seq: frame.seq });
    if (message.type === 'command') commands.push(message.command);
    if (message.type === 'hello') mac.send({ op: 'data', device, seq: ++m2p, box: seal('m2p', m2p, mode === 'browser' && phase === 'waiting' ? waiting : live) });
  };
  let phase = 'waiting';

  if (mode === 'browser') {
    const writeUrl = () => writeFileSync(process.env.RELAY_URL_FILE ?? `${process.env.HOME}/.tmp/relay-alb/phone-url.txt`,
      `https://${domain}/relay/#sid=${sid}&device=${device}&invite=${invite}&key=${b64(key)}`, { mode: 0o600 });
    writeUrl();
    log('phone URL written; open it in a browser');
    mac.ws.on('message', d => onHostData(JSON.parse(String(d))));
    await mac.next('joined', 300_000);
    check('browser phone joined', true);
    await sleep(20_000);
    phase = 'live';
    mac.send({ op: 'data', device, seq: ++m2p, box: seal('m2p', m2p, live) });
    log('live state sent');
    for (let i = 0; i < 120 && !commands.includes('next'); i++) await sleep(1000);
    check('browser next command delivered', commands.includes('next'), { commands });

    // The talk ends, then the next QR code opens in the same tab: only the fragment differs.
    await dynamo().send(new DeleteCommand({ TableName: table, Key: { id: sid } }));
    await mac.next('ended', 30_000);
    ({ sid, hostToken, device, invite, key } = secrets());
    m2p = 0;
    commands.length = 0;
    await seedRoom();
    ({ mac } = await host());
    mac.send({ op: 'invite', device, hash: digest(invite) });
    await mac.next('invited');
    mac.ws.on('message', d => onHostData(JSON.parse(String(d))));
    writeUrl();
    log('second phone URL written; open it in the same tab');
    await mac.next('joined', 60_000);
    for (let i = 0; i < 60 && !commands.includes('next'); i++) await sleep(1000);
    check('new QR code in the same tab pairs again after ended', commands.includes('next'), { commands });
  } else {
    let { p } = await phone(true);
    check('phone ready, host joined', (await mac.next('joined')).device === device);
    // Waiting: paired, the Mac has not pressed Play. The relay delivers the state, no command.
    let p2m = 0;
    mac.send({ op: 'data', device, seq: ++m2p, box: seal('m2p', m2p, waiting) });
    const w = await p.next('data');
    check('waiting state delivered, zero commands', open('m2p', w.seq, w.box).total === 0 && commands.length === 0);
    mac.ws.on('message', d => onHostData(JSON.parse(String(d))));
    const command = async (label: string) => {
      p.send({ op: 'data', device, seq: ++p2m, box: seal('p2m', p2m, { type: 'command', command: 'next', id: b64(randomBytes(16)), seq: p2m }) });
      const ack = await p.next('ack');
      await sleep(300);
      check(label, ack.seq === p2m && commands.at(-1) === 'next', { commands: commands.length });
    };
    mac.send({ op: 'data', device, seq: ++m2p, box: seal('m2p', m2p, live) });
    await p.next('data');
    await command('next command delivered and acknowledged');

    log('READY_FOR_RESTART: stop the running task now (aws ecs stop-task)');
    const codes = await Promise.all([mac.closed, p.closed]);
    const down = Date.now();
    log('sockets closed by the task', { codes });
    ({ mac } = await host());
    mac.ws.on('message', d => onHostData(JSON.parse(String(d))));
    ({ p } = await phone(false));
    const back = Date.now() - down;
    check('host and phone reconnect after the task restart', true, { secondsUntilBoth: Math.round(back / 1000) });
    mac.send({ op: 'data', device, seq: ++m2p, box: seal('m2p', m2p, live) });
    await p.next('data');
    await command('commands flow again after the restart');

    await dynamo().send(new DeleteCommand({ TableName: table, Key: { id: sid } }));
    const started = Date.now();
    await Promise.all([mac.next('ended', 30_000), p.next('ended', 30_000)]);
    check('ended delivered after the room is deleted', true, { seconds: Math.round((Date.now() - started) / 1000) });
    mac.ws.close();
    p.ws.close();
  }
  await dynamo().send(new DeleteCommand({ TableName: table, Key: { id: sid } }));
  log('summary', results);
  setTimeout(() => process.exit(), 500);
}

main().catch(e => {
  log('error', { message: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});
