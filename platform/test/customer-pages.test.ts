import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { customerHash } from '../api/src/customer.js';

const dir = fileURLToPath(new URL('../lib/customer-pages/', import.meta.url));
const gateHtml = readFileSync(`${dir}customer-gate.html`, 'utf8');
const listHtml = readFileSync(`${dir}customer.html`, 'utf8');

function scriptOf(html: string): string {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  expect(scripts).toHaveLength(1);
  return scripts[0][1];
}

// Evaluated under Node's global crypto and TextEncoder; init() does not run without a document.
const load = <T>(html: string, names: string[]): T =>
  new Function(`${scriptOf(html)}\nreturn { ${names.join(', ')} };`)() as T;

type Gate = {
  customerFromPath(pathname: string): string;
  customerHash(customer: string, password: string): Promise<string>;
  cookieFor(customer: string, hash: string): string;
  wasRecentAttempt(flagValue: string | null, now: number): boolean;
  init(): void;
};
type List = {
  deckHref(customer: string, slug: string, entry: string): string;
  parseCatalog(text: string): unknown[] | null;
  init(): Promise<void>;
};

const gate = load<Gate>(gateHtml, ['customerFromPath', 'customerHash', 'cookieFor', 'wasRecentAttempt', 'init']);
const list = load<List>(listHtml, ['deckHref', 'parseCatalog', 'init']);

/** Just enough DOM for init(): elements by id, created elements and their children. */
class FakeElement {
  textContent = '';
  hidden = false;
  href = '';
  value = '';
  className = '';
  readonly children: FakeElement[] = [];
  readonly listeners: Record<string, (e: { preventDefault(): void }) => unknown> = {};
  constructor(readonly tag: string) {}
  appendChild(child: FakeElement) {
    this.children.push(child);
    return child;
  }
  addEventListener(type: string, fn: (e: { preventDefault(): void }) => unknown) {
    this.listeners[type] = fn;
  }
  focus() {}
  get text(): string {
    return this.textContent + this.children.map((c) => c.text).join('');
  }
}

function fakePage(pathname: string, ids: string[], storage: Map<string, string> | 'broken' = new Map()) {
  const byId = Object.fromEntries(ids.map((id) => [id, new FakeElement(id)]));
  const document = {
    cookie: '',
    getElementById: (id: string) => byId[id] ?? null,
    createElement: (tag: string) => new FakeElement(tag),
  };
  const fail = () => {
    throw new Error('storage disabled');
  };
  const sessionStorage =
    storage === 'broken'
      ? { getItem: fail, setItem: fail, removeItem: fail }
      : {
          getItem: (k: string) => storage.get(k) ?? null,
          setItem: (k: string, v: string) => void storage.set(k, String(v)),
          removeItem: (k: string) => void storage.delete(k),
        };
  const location = { pathname, reload: vi.fn() };
  vi.stubGlobal('document', document);
  vi.stubGlobal('sessionStorage', sessionStorage);
  vi.stubGlobal('location', location);
  return { byId, document, location };
}

afterEach(() => vi.unstubAllGlobals());

const HTTPS_NOTICE = '이 페이지는 HTTPS 주소로 열어야 비밀번호를 확인할 수 있습니다';

describe('customer-gate.html', () => {
  it('hashes like the API, over UTF-8 and without trimming', async () => {
    expect(await gate.customerHash('acme', '비밀번호한글1')).toBe(customerHash('acme', '비밀번호한글1'));
    expect(await gate.customerHash('acme', 'correct-horse-9')).toBe(
      '32bfded024c81120d4569ec5f00b530a8b958e303680832d0309607c3d820b25',
    );
    expect(await gate.customerHash('beta', 'correct-horse-9')).toBe(customerHash('beta', 'correct-horse-9'));
    expect(await gate.customerHash('acme', ' correct-horse-9')).not.toBe(await gate.customerHash('acme', 'correct-horse-9'));
  });

  it('takes the customer from the first path segment', () => {
    expect(gate.customerFromPath('/acme/cust-a/01.html')).toBe('acme');
    expect(gate.customerFromPath('/acme/')).toBe('acme');
  });

  it('scopes the cookie to the customer path', () => {
    expect(gate.cookieFor('acme', 'ab')).toBe('rp_c_acme=ab; Path=/acme/; Max-Age=2592000; Secure; SameSite=Lax');
  });

  it('counts a try as recent for 30 seconds', () => {
    const now = 1_800_000_000_000;
    expect(gate.wasRecentAttempt(String(now), now)).toBe(true);
    expect(gate.wasRecentAttempt(String(now - 29_000), now)).toBe(true);
    expect(gate.wasRecentAttempt(String(now - 31_000), now)).toBe(false);
    expect(gate.wasRecentAttempt(String(now + 5_000), now)).toBe(false);
    for (const garbage of [null, '', '1', 'abc', 'NaN', 'Infinity', ' ']) {
      expect(gate.wasRecentAttempt(garbage, now)).toBe(false);
    }
  });

  it('writes the cookie, remembers the try and reloads; the password goes nowhere else', async () => {
    const storage = new Map<string, string>();
    const before = Date.now();
    const { byId, document, location } = fakePage('/acme/cust-a/01.html', ['gate-form', 'password', 'error'], storage);
    gate.init();
    expect(byId.error.hidden).toBe(true);
    byId.password.value = 'correct-horse-9';
    const preventDefault = vi.fn();
    await byId['gate-form'].listeners.submit({ preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    expect(document.cookie).toBe(gate.cookieFor('acme', customerHash('acme', 'correct-horse-9')));
    const at = Number(storage.get('rp_gate_tried_acme'));
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
    expect(location.reload).toHaveBeenCalledTimes(1);
    expect([...storage.values()].join()).not.toContain('correct-horse-9');
  });

  it('shows the wrong-password message once after a failed try', () => {
    const storage = new Map([['rp_gate_tried_acme', String(Date.now() - 2_000)]]);
    const { byId } = fakePage('/acme/', ['gate-form', 'password', 'error'], storage);
    gate.init();
    expect(byId.error.hidden).toBe(false);
    expect(byId.error.textContent).toBe('비밀번호가 맞지 않습니다');
    expect(storage.has('rp_gate_tried_acme')).toBe(false);
  });

  it('ignores and clears a stale or garbage try flag', () => {
    for (const flag of [String(Date.now() - 31_000), '1', 'abc']) {
      const storage = new Map([['rp_gate_tried_acme', flag]]);
      const { byId } = fakePage('/acme/', ['gate-form', 'password', 'error'], storage);
      gate.init();
      expect(byId.error.hidden).toBe(true);
      expect(byId.error.textContent).toBe('');
      expect(storage.has('rp_gate_tried_acme')).toBe(false);
    }
  });

  it('says the page needs HTTPS when crypto.subtle is missing, without throwing', async () => {
    vi.stubGlobal('crypto', {});
    const storage = new Map<string, string>();
    const { byId, document, location } = fakePage('/acme/', ['gate-form', 'password', 'error'], storage);
    expect(() => gate.init()).not.toThrow();
    expect(byId.error.hidden).toBe(false);
    expect(byId.error.textContent).toBe(HTTPS_NOTICE);
    byId.password.value = 'correct-horse-9';
    await expect(byId['gate-form'].listeners.submit({ preventDefault: vi.fn() })).resolves.toBeUndefined();
    expect(byId.error.textContent).toBe(HTTPS_NOTICE);
    expect(document.cookie).toBe('');
    expect(storage.size).toBe(0);
    expect(location.reload).not.toHaveBeenCalled();
  });

  it('keeps the password out of a native form submit', () => {
    const input = gateHtml.match(/<input[^>]*type="password"[^>]*>/);
    expect(input).not.toBeNull();
    expect(input![0]).not.toMatch(/\bname=/);
  });

  it('loads nothing from the customer path', () => {
    // Every request under /<customer>/ is the gate itself until the cookie is set.
    expect(gateHtml).not.toMatch(/\b(?:src|href|action)=|<link\b|url\(|@import|fetch\(/);
    expect(gateHtml).not.toMatch(/innerHTML/);
  });
});

describe('customer.html', () => {
  it('links decks under the customer path', () => {
    expect(list.deckHref('acme', 'cust-a', 'index.html')).toBe('/acme/cust-a/');
    expect(list.deckHref('acme', 'vllm', 'toc.html')).toBe('/acme/vllm/toc.html');
  });

  it('accepts only a JSON array', () => {
    expect(list.parseCatalog('<!doctype html><html>')).toBeNull(); // gate or hub 404 (Review Focus 5)
    expect(list.parseCatalog('{"a":1}')).toBeNull();
    expect(list.parseCatalog('null')).toBeNull();
    expect(list.parseCatalog('[]')).toEqual([]);
  });

  const IDS = ['decks', 'status'];
  const respond = (body: string, status = 200) =>
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status })));

  it('reloads once on a non-catalog answer, then shows a message instead of looping', async () => {
    const storage = new Map<string, string>();
    respond('<!doctype html><html>', 404);
    let page = fakePage('/acme/', IDS, storage);
    await list.init();
    expect(page.location.reload).toHaveBeenCalledTimes(1);
    expect(storage.has('rp_list_reload_acme')).toBe(true);

    respond('<!doctype html><html>');
    page = fakePage('/acme/', IDS, storage);
    await list.init();
    expect(page.location.reload).not.toHaveBeenCalled();
    expect(page.byId.status.textContent).toBe('목록을 불러오지 못했습니다');
  });

  it('shows the message without reloading when sessionStorage is unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('offline');
      }),
    );
    const page = fakePage('/acme/', IDS, 'broken');
    await list.init();
    expect(page.location.reload).not.toHaveBeenCalled();
    expect(page.byId.status.textContent).toBe('목록을 불러오지 못했습니다');
  });

  it('fetches catalog.json without the cache and renders cards as text', async () => {
    const storage = new Map([
      ['rp_list_reload_acme', '1'],
      ['rp_gate_tried_acme', '1'],
    ]);
    const entries = [
      { slug: 'cust-a', title: '<b>제목</b>', description: '설명', date: '2026-12-01', duration: 30, entry: 'index.html' },
      { slug: 'vllm', title: 'vLLM', entry: 'toc.html' },
    ];
    respond(JSON.stringify(entries));
    const page = fakePage('/acme/', IDS, storage);
    await list.init();
    expect(fetch).toHaveBeenCalledWith('catalog.json', { cache: 'no-store' });
    expect(storage.size).toBe(0);
    const cards = page.byId.decks.children;
    expect(cards.map((c) => c.href)).toEqual(['/acme/cust-a/', '/acme/vllm/toc.html']);
    expect(cards[0].text).toContain('<b>제목</b>');
    expect(cards[0].text).toContain('설명');
    expect(cards[0].text).toContain('2026-12-01');
    expect(cards[0].text).toContain('30분');
    expect(page.byId.status.hidden).toBe(true);
  });

  it('says so when the customer has no decks', async () => {
    respond('[]');
    const page = fakePage('/acme/', IDS);
    await list.init();
    expect(page.byId.decks.children).toEqual([]);
    expect(page.byId.status.textContent).toBe('아직 장표가 없습니다');
  });

  it('renders with textContent only', () => {
    expect(listHtml).not.toMatch(/innerHTML/);
  });
});

describe('both pages', () => {
  it('are the only files deployed, noindex, with Korean copy free of em dash and middle dot', () => {
    expect(readdirSync(dir).sort()).toEqual(['customer-gate.html', 'customer.html']);
    for (const html of [gateHtml, listHtml]) {
      expect(html).toContain('<meta name="robots" content="noindex">');
      expect(html).not.toMatch(/[—·]/);
    }
  });
});
