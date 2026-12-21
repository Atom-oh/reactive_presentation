import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { customerHash } from '../api/src/customer.js';

const dir = fileURLToPath(new URL('../lib/customer-pages/', import.meta.url));
const gateHtml = readFileSync(`${dir}customer-gate.html`, 'utf8');
const listHtml = readFileSync(`${dir}customer.html`, 'utf8');
// The official Astryx Butter light tokens, as the repo's generator prints them.
const butterCss = execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/butter-css.mjs', import.meta.url))], {
  encoding: 'utf8',
}).trimEnd();
const styleOf = (html: string): string => html.match(/<style>\n([\s\S]*?)\n<\/style>/)![1];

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
  deckTitle(entry: Record<string, unknown>): { title: string; date: string };
  parseCatalog(text: string): unknown[] | null;
  init(): Promise<void>;
};

const gate = load<Gate>(gateHtml, ['customerFromPath', 'customerHash', 'cookieFor', 'wasRecentAttempt', 'init']);
const list = load<List>(listHtml, ['deckHref', 'deckTitle', 'parseCatalog', 'init']);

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
    vi.stubGlobal('sharePDF', vi.fn());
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
    const cards = page.byId.decks.children.map(card => card.children[0]);
    expect(page.byId.decks.children[0].children[1].text).toBe('PDF로 저장');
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

  const FILE_TITLE = 'Demo_Part1_기초_20250102.html';

  it('reads a file-name title as words and moves a trailing date to the meta', () => {
    expect(list.deckTitle({ slug: 'sample-one', title: FILE_TITLE })).toEqual({
      title: 'Demo Part1 기초',
      date: '2025-01-02',
    });
    // The catalog date wins and the digits stay; a number that is not a date stays in the title.
    expect(list.deckTitle({ slug: 's', title: 'A_B_20250102.htm', date: '2026-12-01' })).toEqual({
      title: 'A B 20250102',
      date: '2026-12-01',
    });
    expect(list.deckTitle({ slug: 's', title: 'Build_20261399' }).title).toBe('Build 20261399');
    expect(list.deckTitle({ slug: 's', title: '20250102' })).toEqual({ title: '20250102', date: '' });
    expect(list.deckTitle({ slug: 'vllm', title: '예시 운영 가이드' }).title).toBe('예시 운영 가이드');
    expect(list.deckTitle({ slug: 'only-slug' })).toEqual({ title: 'only-slug', date: '' });
  });

  it.each([null, 'data:image/png;base64,AA==', { poster: 'data:image/png;base64,AA==', video: 'data:video/mp4;base64,AA==' }])(
    'preserves catalog titles without displayName for legacy logo %j', async (logo) => {
      vi.stubGlobal('fetch', async (url: string) => Response.json(url === 'logo.json' ? logo : [{ slug: 'demo', title: FILE_TITLE }]));
      vi.stubGlobal('matchMedia', () => ({ matches: true }));
      const page = fakePage('/sample/', [...IDS, 'heading', 'logo']);
      await list.init();
      expect(page.byId.decks.children[0].children[0].text).toBe(FILE_TITLE);
      expect(page.byId.heading.textContent).toBe('');
      if (logo) expect(page.byId.logo).toMatchObject({ src: 'data:image/png;base64,AA==' });
    },
  );

  it('brands the page from logo metadata and links the raw slug and entry, not the cleaned title', async () => {
    vi.stubGlobal('sharePDF', vi.fn());
    vi.stubGlobal('fetch', async (url: string) => Response.json(url === 'logo.json'
      ? { displayName: '예시기업', poster: 'data:image/png;base64,AA==' }
      : [
        { slug: 'sample-one', entry: 'index.html', title: FILE_TITLE },
        { slug: 'sample-two', entry: 'toc.html', title: 'Part2_실습.html', duration: 40 },
      ]));
    const page = fakePage('/sample/', [...IDS, 'heading', 'logo']);
    await list.init();
    expect(page.byId.heading.textContent).toBe('예시기업 전용 발표자료');
    expect((page.document as { title?: string }).title).toBe('예시기업 전용 발표자료');
    const cards = page.byId.decks.children.map(card => card.children[0]);
    expect(page.byId.decks.children[0].children[1].text).toBe('PDF로 저장');
    expect(cards.map((c) => c.href)).toEqual(['/sample/sample-one/', '/sample/sample-two/toc.html']);
    expect(cards[0].children[0].textContent).toBe('Demo Part1 기초');
    expect(cards[0].text).toContain('2025-01-02');
    expect(cards[1].children[0].textContent).toBe('Part2 실습');
    expect(cards[1].text).toContain('40분');
  });

  it('keeps the shared heading for other customers', async () => {
    respond('[]');
    const page = fakePage('/acme/', [...IDS, 'heading']);
    page.byId.heading.textContent = '장표 목록';
    await list.init();
    expect(page.byId.heading.textContent).toBe('장표 목록');
    expect((page.document as { title?: string }).title).toBeUndefined();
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
      // The generated palette's own header comment is not page copy.
      expect(html.replace(butterCss, '')).not.toMatch(/[—·]/);
    }
  });

  it('open their one style block with the Butter light palette, byte for byte', () => {
    expect(butterCss).toMatch(/^\/\* Astryx Butter [^\n]*\*\/\n:root \{\n  color-scheme: light;\n/);
    for (const html of [gateHtml, listHtml]) {
      expect(html.match(/<style>/g)).toHaveLength(1);
      expect(styleOf(html).startsWith(`${butterCss}\n`)).toBe(true);
    }
  });

  it('take every color from the palette: no literal color and no other root block', () => {
    for (const html of [gateHtml, listHtml]) {
      const own = styleOf(html).slice(butterCss.length);
      expect(own).not.toMatch(/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(|\bcolor-scheme\b|:root|data-customer/i);
      expect(own).toMatch(/var\(--color-background-body\)/);
      expect(own).toMatch(/var\(--color-text-primary\)/);
      expect(own).toMatch(/var\(--color-accent\)/);
      // Script-toggled parts (logo, video, stop button, status, error) must stay hidden when told to.
      expect(own).toContain('[hidden] { display: none !important; }');
      // Every var() the page reads is one the palette defines.
      for (const [, name] of own.matchAll(/var\((--[a-z0-9-]+)\)/g)) expect(butterCss).toContain(`  ${name}: `);
    }
  });

  it('keep the gate to the customer password alone, with no sign-in provider', () => {
    const body = gateHtml.slice(gateHtml.indexOf('<body>'), gateHtml.indexOf('<script>'));
    expect(body.match(/<input\b/g)).toHaveLength(1);
    expect(body.match(/<button\b/g)).toHaveLength(1);
    expect(body).not.toMatch(/google|apple|kakao|naver|github|microsoft|sso|oauth|구글|애플|카카오|네이버|소셜/i);
    // Readable on a phone without zooming in: the field and button use the 18px step.
    expect(styleOf(gateHtml)).toMatch(/input \{[^}]*font-size: var\(--font-size-lg\)/);
  });

  it('keep the logo poster and its video in the same box, so the swap does not move the page', () => {
    expect(styleOf(listHtml)).toContain('#logo.motion-poster, #motion { max-width: min(100%, 15rem); max-height: 8.4375rem; }');
    expect(listHtml).toContain('<video id="motion" aria-label="고객 로고" muted playsinline hidden></video>');
    expect(listHtml).toContain('<button id="stopMotion" type="button" aria-label="로고 영상 정지" hidden>정지</button>');
  });
});
