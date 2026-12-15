import { createCipheriv, randomBytes, webcrypto } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import script from '../api/src/remote.js.txt?raw';

const random = (size: number) => randomBytes(size).toString('base64url');

// Run the shipped script with a controllable socket. Keep callbacks deliverable
// after close to exercise frames already queued in the browser.
async function phone() {
  const sid = random(16), device = random(16), key = randomBytes(32);
  const hash = new URLSearchParams({ sid, device, invite: random(32), key: key.toString('base64url') });
  const sent: number[] = [];
  class Socket {
    readyState = 1;
    onmessage!: (event: { data: string }) => void;
    send(raw: string) { sent.push(JSON.parse(raw).seq); }
    close() { this.readyState = 3; }
  }
  const socket = new Socket();
  class Element extends EventTarget {
    textContent = '';
    disabled = false;
    appendChild = vi.fn();
    replaceChildren = vi.fn();
    setAttribute = vi.fn();
    removeAttribute = vi.fn();
  }
  const elements = new Map<string, Element>();
  function element(id: string) {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  }
  const buttons = ['go', 'prev', 'first', 'black', 'timer'].map(element);
  const document = {
    getElementById: element, addEventListener: vi.fn(),
    querySelectorAll: (selector: string) => selector === 'button' ? buttons : buttons.slice(0, 4),
    createTextNode: vi.fn(), createElement: () => ({}),
  };
  runInNewContext(script, {
    location: { hash: '#' + hash }, history: { replaceState: vi.fn() }, document,
    navigator: { userAgent: 'Android' }, URLSearchParams, TextEncoder, TextDecoder,
    atob, btoa, crypto: webcrypto, setInterval: vi.fn(), setTimeout: vi.fn(), clearTimeout: vi.fn(),
    WebSocket: class { constructor() { return socket; } },
  });
  const receive = (frame: object) => socket.onmessage({ data: JSON.stringify(frame) });
  function state(seq: number) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from(`remarp1|${sid}|${device}|m2p|${seq}`));
    const body = cipher.update(JSON.stringify({ type: 'state', title: 'Slide ' + seq }));
    const box = Buffer.concat([nonce, body, cipher.final(), cipher.getAuthTag()]).toString('base64url');
    receive({ op: 'data', device, seq, box });
  }
  await vi.waitFor(() => expect(socket.onmessage).toBeTypeOf('function'));
  receive({ op: 'ready', expiresAt: Math.floor(Date.now() / 1000) + 60 });
  await vi.waitFor(() => expect(sent).toEqual([1]));
  receive({ op: 'ack', seq: 1 });
  state(1);
  await vi.waitFor(() => expect(element('title').textContent).toBe('Slide 1'));
  const tap = () => element('timer').dispatchEvent(new Event('click'));
  return { device, element, buttons, receive, sent, state, tap };
}

it('ignores ping and mismatched errors before changing the UI or releasing a queued command', async () => {
  const { device, element, buttons, receive, sent, tap } = await phone();
  tap();
  tap();
  await vi.waitFor(() => expect(sent).toEqual([1, 2]));
  const error = { op: 'error', code: 'offline', request: 'data', device, seq: 2 };
  receive({ op: 'error', code: 'limit', request: 'ping', reason: 'service' });
  receive({ ...error, seq: 1, code: 'limit' });
  receive({ ...error, device: random(16) });
  await new Promise(resolve => setImmediate(resolve));
  expect(sent).toEqual([1, 2]);
  expect(element('request').textContent).toBe('');
  expect(element('banner').textContent).toBe('');
  receive({ op: 'ack', seq: 2 });
  await vi.waitFor(() => expect(sent).toEqual([1, 2, 3]));
  receive(error);
  await new Promise(resolve => setImmediate(resolve));
  expect(buttons.every(button => !button.disabled)).toBe(true);
  receive({ ...error, seq: 3 });
  await vi.waitFor(() => expect(buttons.every(button => button.disabled)).toBe(true));
});

it.each(['ended', 'revoked'])('ignores data and ACKs queued after %s', async op => {
  const { device, element, buttons, receive, sent, state, tap } = await phone();
  tap();
  tap();
  await vi.waitFor(() => expect(sent).toEqual([1, 2]));
  receive({ op, device });
  state(2);
  receive({ op: 'ack', seq: 2 });
  await vi.waitFor(() => expect(element('card').replaceChildren).toHaveBeenCalledOnce());
  expect(element('title').textContent).toBe('Slide 1');
  expect(buttons.every(button => button.disabled)).toBe(true);
  expect(sent).toEqual([1, 2]);
});

it.each(['error', 'offline'])('drops queued taps on %s before accepting fresh taps after recovery', async op => {
  const { device, buttons, receive, sent, state, tap } = await phone();
  tap();
  tap();
  tap();
  await vi.waitFor(() => expect(sent).toEqual([1, 2]));
  receive(op === 'error' ? { op, code: 'offline', request: 'data', device, seq: 2 } : { op });
  await vi.waitFor(() => expect(buttons.every(button => button.disabled)).toBe(true));
  receive({ op: 'ack', seq: 2 });
  state(2);
  await vi.waitFor(() => expect(buttons.every(button => !button.disabled)).toBe(true));
  expect(sent).toEqual([1, 2]);
  tap();
  tap();
  await vi.waitFor(() => expect(sent).toEqual([1, 2, 3]));
  receive({ op: 'ack', seq: 2 });
  receive({ op: 'error', code: 'offline', request: 'data', device, seq: 2 });
  await new Promise(resolve => setImmediate(resolve));
  expect(sent).toEqual([1, 2, 3]);
  receive({ op: 'ack', seq: 3 });
  await vi.waitFor(() => expect(sent).toEqual([1, 2, 3, 4]));
});
