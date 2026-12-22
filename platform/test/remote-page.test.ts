import { createCipheriv, createDecipheriv, randomBytes, webcrypto } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import script from '../api/src/remote.js.txt?raw';
import html from '../api/src/remote.html.txt?raw';

const random = (size: number) => randomBytes(size).toString('base64url');

// Run the shipped script with a controllable socket. Keep callbacks deliverable
// after close to exercise frames already queued in the browser.
async function phone() {
  const sid = random(16), device = random(16), key = randomBytes(32);
  const pairing = (fields: object = {}) => '#' + new URLSearchParams({
    sid, device, invite: random(32), key: key.toString('base64url'), ...fields });
  const sent: number[] = [], frames: { seq: number; box: string }[] = [];
  class Socket {
    readyState = 1;
    onmessage!: (event: { data: string }) => void;
    send(raw: string) { const frame = JSON.parse(raw); sent.push(frame.seq); frames.push(frame); }
    close() { this.readyState = 3; }
  }
  const socket = new Socket();
  class Element extends EventTarget {
    textContent = '';
    nodeType = 1;
    parentElement: Element | null = null;
    scrollHeight = 0;
    clientHeight = 0;
    className = '';
    scrollTop = 0;
    disabled = false;
    hidden = false;
    attributes = new Map<string, string>();
    appendChild = vi.fn();
    replaceChildren = vi.fn();
    scrollIntoView = vi.fn();
    setAttribute = vi.fn((name: string, value: string) => { this.attributes.set(name, value); });
    getAttribute(name: string) { return this.attributes.get(name); }
    removeAttribute(name: string) { this.attributes.delete(name); }
  }
  const elements = new Map<string, Element>();
  function element(id: string) {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  }
  const buttons = ['go', 'prev', 'first', 'black', 'timer'].map(element);
  element('go').setAttribute('data-c', 'next');
  element('prev').setAttribute('data-c', 'prev');
  element('first').setAttribute('data-c', 'first');
  element('black').setAttribute('data-c', 'blackout');
  element('noteText').parentElement = element('notes');
  const document = {
    getElementById: element, addEventListener: vi.fn(),
    querySelectorAll: (selector: string) => selector === 'button' ? buttons : buttons.slice(0, 4),
    createTextNode: vi.fn(), createElement: () => new Element(),
    scrollingElement: element('page'),
  };
  const vibrate = vi.fn();
  const location = { hash: pairing(), pathname: '/relay/', reload: vi.fn() };
  const replaceState = vi.fn(() => { location.hash = ''; });
  const page = new EventTarget();
  // Open a link in this tab. Only the fragment differs, so the browser keeps the document.
  const open = (hash: string) => { location.hash = hash; page.dispatchEvent(new Event('hashchange')); };
  runInNewContext(script, {
    location, history: { replaceState }, document, addEventListener: page.addEventListener.bind(page),
    navigator: { userAgent: 'Android', vibrate }, URLSearchParams, TextEncoder, TextDecoder,
    atob, btoa, crypto: webcrypto, setInterval: vi.fn(), setTimeout: vi.fn(), clearTimeout: vi.fn(),
    WebSocket: class { constructor() { return socket; } },
    getComputedStyle: (node: Element) => ({ overflowY: node === element('notes') ? 'auto' : 'visible' }),
  });
  const receive = (frame: object) => socket.onmessage({ data: JSON.stringify(frame) });
  function state(seq: number, fields: object = {}) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from(`remarp1|${sid}|${device}|m2p|${seq}`));
    const body = cipher.update(JSON.stringify({ type: 'state', title: 'Slide ' + seq, ...fields }));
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
  // The commands the phone sealed for the Mac, in order.
  const commands = () => frames.map(frame => {
    const bytes = Buffer.from(frame.box, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(`remarp1|${sid}|${device}|p2m|${frame.seq}`));
    decipher.setAuthTag(bytes.subarray(bytes.length - 16));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]).toString());
  }).filter(message => message.type === 'command').map(message => message.command);
  // A one-finger swipe on the card; `scroll` moves the page while the finger is down.
  const swipe = (dx: number, dy: number, scroll = 0, target = element('card')) => {
    const card = element('card'), page = element('page');
    const start = Object.assign(new Event('touchstart'), { touches: [{ clientX: 200, clientY: 300 }] });
    // Node's EventTarget has no DOM bubbling. Preserve the original touch target on the card.
    Object.defineProperty(start, 'target', { value: target });
    card.dispatchEvent(start);
    page.scrollTop += scroll;
    card.dispatchEvent(Object.assign(new Event('touchend'), { changedTouches: [{ clientX: 200 + dx, clientY: 300 + dy }] }));
  };
  return { device, element, buttons, receive, sent, state, tap, commands, swipe, vibrate, replaceState, location, pairing, open };
}

it('clears the pairing fragment without leaving the relay page path', async () => {
  const { replaceState } = await phone();
  expect(replaceState).toHaveBeenCalledTimes(1);
  expect(replaceState).toHaveBeenCalledWith(null, '', '/relay/');
});

it('loads the next QR code opened in the same tab after the show ended', async () => {
  const { element, receive, location, pairing, open } = await phone();
  receive({ op: 'ended' });
  await vi.waitFor(() => expect(element('banner').textContent).toBe('발표가 끝났습니다.'));
  const next = pairing({ sid: random(16), device: random(16) });
  open(next);
  expect(location.reload).toHaveBeenCalledTimes(1);
  // The reload reads the new pairing from the address.
  expect(location.hash).toBe(next);
});

it('moves a live phone to another QR code but keeps it for its own or an unusable one', async () => {
  const { element, state, location, pairing, open } = await phone();
  for (const hash of [pairing(), '#', '#notes', pairing({ sid: 'short' }), pairing({ device: random(16), key: 'short' })]) {
    open(hash);
    expect(location.reload).not.toHaveBeenCalled();
    // Secrets never stay in the address bar.
    expect(location.hash).toBe('');
  }
  state(2);
  await vi.waitFor(() => expect(element('title').textContent).toBe('Slide 2'));
  open(pairing({ device: random(16) }));
  expect(location.reload).toHaveBeenCalledTimes(1);
});

it.each(['touch', 'mouse'])('rejects %s presses across waiting and reconnect without swallowing the next activation', async pointerType => {
  const { buttons, state, receive, sent, commands, vibrate } = await phone();
  const down = (button: EventTarget) => button.dispatchEvent(Object.assign(new Event('pointerdown'), {
    pointerType, isPrimary: true, button: 0,
  }));
  const click = (button: EventTarget, detail = 1) => button.dispatchEvent(Object.assign(new Event('click'), { detail }));
  let seq = 1;
  const expected: string[] = [];
  for (const button of buttons) {
    state(++seq, { total: 0 });
    await vi.waitFor(() => expect(button.disabled).toBe(true));
    down(button);
    state(++seq, { total: 2, index: 0 });
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    click(button);

    down(button);
    receive({ op: 'offline' });
    await vi.waitFor(() => expect(button.disabled).toBe(true));
    state(++seq, { total: 2, index: 0 });
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    click(button);
    down(button);
    button.dispatchEvent(new Event('pointercancel'));
    click(button);
    expect(vibrate).toHaveBeenCalledTimes(expected.length);

    for (const detail of [1, 0]) {
      if (detail) down(button);
      click(button, detail);
      expected.push(button.getAttribute('data-c') ?? 'pause');
      await vi.waitFor(() => expect(commands()).toEqual(expected));
      receive({ op: 'ack', seq: sent.at(-1) });
    }
  }
  expect(vibrate).toHaveBeenCalledTimes(expected.length);
});

it('clears presenter content and queued commands while paired before Play, then resumes on the same socket', async () => {
  const { buttons, element, state, receive, commands, swipe, tap, sent } = await phone();
  const waiting = { total: 0, index: 0, paused: true, elapsed: 0, nextIndex: -1, title: '연결됨 · Mac에서 발표 시작을 기다리는 중' };
  const live = { total: 3, index: 0, nextIndex: 1, notes: '도입', hasCard: true };
  state(2, { ...live, paused: true, blackout: true });
  await vi.waitFor(() => expect(element('notes').textContent).toBe('도입'));
  tap();
  tap();
  await vi.waitFor(() => expect(commands()).toEqual(['pause']));
  state(3, waiting);
  await vi.waitFor(() => expect(element('banner').textContent).toContain('발표 시작'));
  expect(element('dot').className).toBe('on');
  expect(buttons.every(button => button.disabled)).toBe(true);
  expect(element('card').hidden).toBe(true);
  expect(element('timer').hidden).toBe(true);
  expect(element('timer').getAttribute('aria-label')).toBeUndefined();
  for (const id of ['timer', 'notes', 'nextTitle', 'title']) expect(element(id).textContent).toBe('');
  receive({ op: 'ack', seq: 2 });
  buttons.forEach(button => button.dispatchEvent(new Event('click')));
  swipe(0, 160);
  swipe(-160, 0);
  receive({ op: 'offline' });
  await vi.waitFor(() => expect(element('dot').className).toBe('off'));
  receive({ op: 'online' });
  await vi.waitFor(() => expect(sent).toEqual([1, 2, 3]));
  receive({ op: 'ack', seq: 3 });
  state(4, waiting);
  await vi.waitFor(() => expect(element('dot').className).toBe('on'));
  expect(commands()).toEqual(['pause']);
  expect(buttons.every(button => button.disabled)).toBe(true);
  state(5, live);
  await vi.waitFor(() => expect(element('notes').textContent).toBe('도입'));
  expect(element('card').hidden || element('timer').hidden).toBe(false);
  expect(element('banner').textContent).toBe('');
  expect(buttons.every(button => !button.disabled)).toBe(true);
  swipe(0, 160);
  await vi.waitFor(() => expect(commands()).toEqual(['pause', 'next']));
});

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

it('shows a keyword card in place of the notes and keeps the scroll when the same text returns', async () => {
  const { element, state } = await phone();
  const notes = element('notes');
  const shown = (seq: number) => vi.waitFor(() => expect(element('title').textContent).toBe('Slide ' + seq));
  state(2, { notes: '도입↓첫째↓둘째', step: 1, more: true });
  await shown(2);
  expect(notes.className).toBe('');
  expect(notes.attributes.get('aria-label')).toBe('발표자 노트');
  const spans = notes.appendChild.mock.calls.map(([span]) => span as { className: string; textContent: string });
  expect(spans.filter(span => span.className === 'mark').map(span => span.textContent)).toEqual(['↓1', '↓2']);
  expect(spans.filter(span => span.className === 'now').map(span => span.textContent)).toEqual(['첫째']);
  notes.scrollTop = 300;
  notes.appendChild.mockClear();
  state(3, { notes: '도입↓첫째↓둘째', step: 1, more: true, paused: true, blackout: true });
  await shown(3);
  expect(notes.appendChild).not.toHaveBeenCalled();
  expect(notes.scrollTop).toBe(300);

  state(4, { notes: '첫째 요점', hasCard: true, step: 1 });
  await shown(4);
  expect([notes.className, notes.textContent, notes.scrollTop]).toEqual(['keywords', '첫째 요점', 0]);
  expect(notes.attributes.get('aria-label')).toBe('핵심 키워드');
  notes.scrollTop = 120;
  state(5, { notes: '첫째 요점', hasCard: true, step: 1, paused: true });
  await shown(5);
  expect(notes.scrollTop).toBe(120);
  state(6, { notes: '둘째 요점', hasCard: true, step: 2 });
  await shown(6);
  expect([notes.textContent, notes.scrollTop]).toEqual(['둘째 요점', 0]);

  // A Mac without keyword cards sends no hasCard: the notes come back.
  state(7, { notes: '도입↓첫째', step: 0, more: true });
  await shown(7);
  expect([notes.className, notes.attributes.get('aria-label')]).toEqual(['', '발표자 노트']);
  state(8, { notes: '', hasCard: true });
  await shown(8);
  expect([notes.className, notes.textContent]).toEqual(['empty', '노트 없음']);
});

it('labels next as the down step and keeps the next and prev commands', () => {
  expect(html).toContain('<button type="button" id="go" data-c="next">↓ 다음 단계</button>');
  expect(html).toContain('<button type="button" id="prev" data-c="prev">↑ 이전</button>');
  expect(html).toMatch(/#card, #notes \{ touch-action: pan-y pinch-zoom; overscroll-behavior: contain; \}/);
  expect(html).toContain('html { overscroll-behavior-y: none; }');
  expect(script).toContain("send(dy > 0 ? 'next' : 'prev')");
  expect(script).toContain("send(dx < 0 ? 'next' : 'prev')");
});

it('maps swipes: down is next, up is prev, sideways as before, and a drag that scrolls sends nothing', async () => {
  const { receive, sent, commands, swipe } = await phone();
  const expected = ['next', 'prev', 'next', 'prev'];
  for (const [dx, dy] of [[0, 160], [0, -160], [-160, 0], [160, 0]]) {
    const before = sent.length;
    swipe(dx, dy);
    await vi.waitFor(() => expect(sent.length).toBe(before + 1));
    receive({ op: 'ack', seq: sent[sent.length - 1] });
  }
  swipe(0, 160, 120); // the page scrolled under the finger
  swipe(30, 40);      // too short
  swipe(90, 80);      // diagonal
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(commands()).toEqual(expected);
});

it.each(['notes', 'keywords'])('keeps vertical swipes inside long %s at both scroll boundaries', async mode => {
  const { element, state, swipe, commands, receive, sent } = await phone();
  const notes = element('notes');
  state(2, { notes: '긴 내용', hasCard: mode === 'keywords' });
  await vi.waitFor(() => expect(element('title').textContent).toBe('Slide 2'));
  const target = mode === 'keywords' ? notes : element('noteText');
  notes.clientHeight = 100;
  notes.scrollHeight = 300;
  notes.scrollTop = 0;
  swipe(0, 160, 0, target);
  notes.scrollTop = notes.scrollHeight - notes.clientHeight;
  swipe(0, -160, 0, target);

  await new Promise(resolve => setTimeout(resolve, 50));
  expect(commands()).toEqual([]);

  // Horizontal swipes, the title and navigation buttons remain active.
  const actions = [
    () => swipe(-160, 0, 0, target),
    () => swipe(160, 0, 0, target),
    () => swipe(0, 160, 0, element('title')),
    () => element('prev').dispatchEvent(new Event('click')),
    () => element('go').dispatchEvent(new Event('click')),
  ];
  for (const action of actions) {
    const before = sent.length;
    action();
    await vi.waitFor(() => expect(sent.length).toBe(before + 1));
    receive({ op: 'ack', seq: sent.at(-1) });
  }
  notes.scrollHeight = notes.clientHeight;
  notes.scrollTop = 0;
  swipe(0, 160, 0, target);
  await vi.waitFor(() => expect(commands()).toEqual(['next', 'prev', 'next', 'prev', 'next', 'next']));
});

it('inlines the Astryx Butter light tokens and styles the page only through them', () => {
  const tokens = execFileSync(process.execPath, ['scripts/butter-css.mjs'], { cwd: new URL('..', import.meta.url), encoding: 'utf8' }).trim();
  const style = html.slice(html.indexOf('<style>') + 7, html.indexOf('</style>'));
  for (const line of tokens.split('\n')) expect(style).toContain(line.trim());
  expect(html).toContain('<meta name="color-scheme" content="light">');
  const rules = style.slice(style.indexOf('--radius-full'));
  expect(rules.match(/#[\da-f]{3,8}\b|rgba?\(/gi) ?? []).toEqual([]);
  expect(rules).not.toMatch(/var\(--(bg|card|line|text|dim|accent|go|warn)\)/);
  expect(rules).toContain('#go { flex: 1.6; background: var(--color-accent)');
});
