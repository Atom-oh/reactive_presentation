import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deckSlug } from '../api/src/workspace.js';

const dashboard = '../lib/dashboard/';
const mixed = '한글 ABC #1!';
const slug = 'abc-1-6c582d49f14a7d29c4f953b6';

describe('dashboard and API deck names', () => {
  it('matches the Mac routing key, preserving legacy links and distinguishing case and symbols', async () => {
    const browser = await import(dashboard + 'deck-name.js');
    expect(deckSlug(mixed)).toBe(slug);
    expect(deckSlug('sample_deck')).toBe('sample-deck');
    expect(deckSlug(' abc ')).toBe('abc');
    expect(deckSlug(mixed.normalize('NFD'))).toBe(slug);
    const names = [mixed, mixed.toLowerCase(), mixed + '!', '가나다', '#', 'A'.repeat(256)];
    expect(new Set(names.map(deckSlug)).size).toBe(names.length);
    for (const name of names) {
      expect(await browser.deckSlug(name)).toBe(deckSlug(name));
      expect(deckSlug(name)).toMatch(/^[a-z0-9][a-z0-9-]{1,62}$/);
    }
    for (const name of ['', '.', '..', 'a/b', 'a\\b', 'a\0b', '가'.repeat(257)]) {
      expect(() => deckSlug(name)).toThrow();
      await expect(browser.deckSlug(name)).rejects.toThrow();
    }
  });
});

const origin = 'https://presentation.example';
const parent = { postMessage: vi.fn() };
const key = 'remarp.session.v1';
const hour = 3600000;
const shared = new Map<string, string>();
const saved = () => JSON.parse(shared.get(key)!);
const renew = vi.fn<() => Promise<Response>>();

function tokens(sub = 'first', login = false) {
  const claims = {
    sub, iss: origin, aud: 'client', token_use: 'id', exp: Date.now() / 1000 + 3600,
    nonce: login ? 'nonce' : undefined,
  };
  return Response.json({
    id_token: 'x.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.x',
    refresh_token: login ? 'synthetic' : undefined,
  });
}

async function tab(account?: string) {
  vi.resetModules();
  const flow = JSON.stringify({ destination: '/hub/mine/', nonce: 'nonce', verifier: 'test', state: 'state', created: Date.now() });
  vi.stubGlobal('sessionStorage', { getItem: () => flow, removeItem: vi.fn() });
  const page = account ? 'auth' : 'mine';
  if (account) {
    parent.postMessage.mockImplementationOnce(() => {
      const message = new Event('message');
      Object.assign(message, {
        source: parent, origin, data: { type: 'callback', callback: '?code=' + account + '&state=state' },
      });
      window.dispatchEvent(message);
    });
  }
  const session = await import(dashboard + 'session.js');
  await session.initialize({ page });
  if (account) expect(parent.postMessage).toHaveBeenCalledWith({ type: 'route', url: '/hub/mine/' }, origin);
  parent.postMessage.mockClear();
  return session;
}

describe('isolated dashboard sessions', () => {
  beforeEach(() => {
    shared.clear();
    renew.mockReset().mockImplementation(async () => tokens());
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.stubGlobal('window', Object.assign(new EventTarget(), { parent, top: parent, crossOriginIsolated: true }));
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => shared.get(key) ?? null,
      setItem: (key: string, value: string) => shared.set(key, value),
      removeItem: (key: string) => shared.delete(key),
    });
    const queues = new Map<string, Promise<unknown>>();
    vi.stubGlobal('navigator', { locks: {
      request(name: string, action: () => Promise<unknown>) {
        const next = (queues.get(name) ?? Promise.resolve()).then(action);
        queues.set(name, next.catch(() => {}));
        return next;
      },
    } });
    vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
      if (url === '/web.json') return Response.json({ issuer: origin, clientId: 'client', baseUrl: origin, authDomain: 'dashboard.example' });
      if (url.endsWith('/oauth2/token')) {
        const account = (options.body as URLSearchParams).get('code');
        return account ? tokens(account, true) : renew();
      }
      return Response.json({ ok: true });
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('restores only same-origin hub, shared slide and customer URLs', async () => {
    const { returnPath } = await import(dashboard + 'session.js');
    for (const path of ['/?folder=cloud#list', '/index.html?folder=', '/demo/?present=1#slide-5', '/acme/demo/']) {
      expect(returnPath(path, origin)).toBe(path);
    }
    for (const path of [null, 'https://outside.example/', '//outside.example', '/\\outside.example',
      '/x/..//outside.example', '/hub/signin/', '/hub/auth/', '/login/']) {
      expect(returnPath(path, origin)).toBe('/');
    }
  });

  it('requires isolation for both menus and account views, keeping anonymous visits passive', async () => {
    vi.resetModules();
    vi.stubGlobal('window', { parent, top: parent, crossOriginIsolated: false });
    vi.stubGlobal('sessionStorage', { removeItem: vi.fn() });
    parent.postMessage.mockClear();
    const session = await import(dashboard + 'session.js');
    await expect(session.initialize({ page: 'public' })).rejects.toThrow('공개 발표자료');
    await expect(session.initialize({ page: 'mine' })).rejects.toThrow('공개 발표자료');
    vi.stubGlobal('window', { parent, top: parent, crossOriginIsolated: true });
    await expect(session.initialize({ page: 'public' })).resolves.toBeUndefined();
    expect(parent.postMessage).not.toHaveBeenCalled();
  });

  it('explains blocked storage instead of sending the user through a sign-in loop', async () => {
    vi.resetModules();
    vi.stubGlobal('localStorage', { getItem() { throw new DOMException('Denied', 'SecurityError'); } });
    const status = { textContent: '' };
    vi.stubGlobal('document', { getElementById: (id: string) => id === 'status' ? status : {} });
    const session = await import(dashboard + 'session.js');
    parent.postMessage.mockClear();
    await session.initialize({ page: 'signin' });
    expect(status.textContent).toContain('저장소 접근');
    expect(parent.postMessage).not.toHaveBeenCalled();
  });

  it('reuses a browser storage grant for the returning public header', async () => {
    const first = await tab('first');
    const handle = { localStorage, sessionStorage };
    expect(first.hasSession()).toBe(true);
    vi.resetModules();
    vi.stubGlobal('localStorage', { getItem() { throw new DOMException('Denied', 'SecurityError'); } });
    vi.stubGlobal('navigator', { permissions: { query: async () => ({ state: 'granted' }) } });
    vi.stubGlobal('document', { requestStorageAccess: async () => handle });
    const header = await import(dashboard + 'session.js');
    await header.initialize({ page: 'public' });
    expect(header.hasSession()).toBe(true);
  });

  it('requires a new confirmation after renewal and accepts only a 204 for deletion', async () => {
    const session = await tab('first');
    const remove = () => session.api('decks/demo?baseRev=2', 'DELETE');
    const request = vi.mocked(fetch);
    request.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(remove()).rejects.toThrow('다시 확인');
    expect(renew).toHaveBeenCalledOnce();
    expect(request.mock.calls.filter(([, options]) => options?.method === 'DELETE')).toHaveLength(1);
    request.mockResolvedValueOnce(Response.json({ code: 'stale_base', headRev: 3 }, { status: 409 }));
    await expect(remove()).rejects.toThrow('최신 버전을 확인');
    expect(request).toHaveBeenLastCalledWith(origin + '/api/v1/decks/demo?baseRev=2',
      expect.objectContaining({ method: 'DELETE', body: undefined }));
    request.mockResolvedValueOnce(Response.json({}));
    await expect(remove()).rejects.toThrow('삭제 결과');
    request.mockResolvedValueOnce(Response.json({ code: 'catalog_pending' }, { status: 503 }));
    await expect(remove()).rejects.toThrow('삭제 결과');
    request.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(remove()).resolves.toBeUndefined();
  });

  it('only considers a failed DELETE transport or 5xx eligible for recovery', async () => {
    const session = await tab('first');
    const request = vi.mocked(fetch);
    const remove = () => session.api('decks/demo?baseRev=2', 'DELETE').catch(session.uncertainDeletion);
    for (const status of [200, 202, 301, 307, 401, 403, 404, 409, 429, 500, 503]) {
      request.mockResolvedValueOnce(new Response(null, { status }));
      expect(await remove()).toBe(status >= 500);
    }
    request.mockRejectedValueOnce(new DOMException('cancel', 'AbortError'));
    expect(await remove()).toBe(false);
    request.mockRejectedValueOnce(new TypeError('connection lost'));
    expect(await remove()).toBe(true);
    expect(request).toHaveBeenLastCalledWith(origin + '/api/v1/decks/demo?baseRev=2',
      expect.objectContaining({ redirect: 'manual' }));
    vi.setSystemTime(Date.now() + hour);
    renew.mockRejectedValueOnce(new TypeError('token server offline'));
    request.mockClear();
    expect(await remove()).toBe(false);
    expect(request.mock.calls.some(([, options]) => options?.method === 'DELETE')).toBe(false);
  });

  it('stops at a cleanup 404 without falling back to a normal DELETE', async () => {
    const session = await tab('first');
    const account = { sub: 'first', isAdmin: false };
    const request = vi.mocked(fetch);
    request.mockClear()
      .mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(session.cleanupDeletedDeck(account, 'demo', 2)).rejects.toThrow('정리 요청');
    expect(request).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenLastCalledWith(origin + '/api/v1/decks/demo/cleanup?baseRev=2',
      expect.objectContaining({ method: 'DELETE' }));
  });

  it('sends only a cleanup request for the same account and missing revision', async () => {
    const session = await tab('first');
    const account = { sub: 'first', isAdmin: false };
    const request = vi.mocked(fetch);
    request.mockClear()
      .mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(Response.json({ code: 'not_found' }, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(session.cleanupDeletedDeck(account, 'demo', 2)).resolves.toBe(true);
    expect(request.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [origin + '/api/v1/me', 'GET'],
      [origin + '/api/v1/decks/demo', 'GET'],
      [origin + '/api/v1/decks/demo/cleanup?baseRev=2', 'DELETE'],
    ]);
  });

  it.each([200, 401, 403, 503])('never retries deletion after a detail response of %s', async status => {
    const session = await tab('first');
    const account = { sub: 'first', isAdmin: false };
    const request = vi.mocked(fetch);
    request.mockClear().mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(Response.json({ slug: 'demo', headRev: 2 }, { status }));
    const result = session.cleanupDeletedDeck(account, 'demo', 2);
    if (status === 200) await expect(result).resolves.toBe(false);
    else await expect(result).rejects.toThrow();
    expect(request.mock.calls.some(([, options]) => options?.method === 'DELETE')).toBe(false);
  });

  it('can recheck a late commit after GET 200 and only clean the original deleted version', async () => {
    const session = await tab('first');
    const account = { sub: 'first', isAdmin: false };
    const request = vi.mocked(fetch);
    const check = () => session.cleanupDeletedDeck(account, 'demo', 2);
    request.mockClear()
      .mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(Response.json({ slug: 'demo', headRev: 2 }))
      .mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(check()).resolves.toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
    await expect(check()).resolves.toBe(true);
    expect(request.mock.calls.filter(([, init]) => init?.method === 'DELETE').map(([url]) => url))
      .toEqual([origin + '/api/v1/decks/demo/cleanup?baseRev=2']);
    request.mockClear().mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(Response.json({ slug: 'demo', headRev: 3 }));
    await expect(check()).rejects.toThrow('버전이 변경');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('aborts cleanup when another tab switches accounts during the 404 check', async () => {
    const session = await tab('first');
    const account = { sub: 'first', isAdmin: false };
    const request = vi.mocked(fetch);
    request.mockClear().mockResolvedValueOnce(Response.json(account)).mockImplementationOnce(async () => {
      shared.set(key, JSON.stringify({ ...saved(), sub: 'other', login: 'new' }));
      return Response.json({ code: 'not_found' }, { status: 404 });
    });
    await expect(session.cleanupDeletedDeck(account, 'demo', 2)).rejects.toThrow('만료');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('renews hourly through a 12-hour day and restores a window without extending the 30-day limit', async () => {
    const start = Date.now();
    const deadline = start + 30 * 24 * hour;
    const first = await tab('first');
    const login = saved().login;
    vi.setSystemTime(start + hour / 2);
    await first.api('me');
    expect(renew).not.toHaveBeenCalled();

    for (let elapsed = 1; elapsed <= 12; elapsed++) {
      vi.setSystemTime(start + elapsed * hour);
      await first.api('me');
      expect(renew).toHaveBeenCalledTimes(elapsed);
      expect(saved()).toMatchObject({ login, deadline, expires: Date.now() + hour });
    }
    expect(parent.postMessage).not.toHaveBeenCalled();

    vi.setSystemTime(start + 13 * hour);
    const second = await tab();
    expect(second.hasSession()).toBe(true);
    await Promise.all([second.api('me'), first.api('me'), second.api('workspace')]);
    expect(renew).toHaveBeenCalledTimes(13);
    expect(parent.postMessage).not.toHaveBeenCalled();

    // A final renewal can issue an ID token that outlives the original session.
    vi.setSystemTime(deadline - hour / 2);
    await second.api('me');
    expect(renew).toHaveBeenCalledTimes(14);
    expect(saved()).toMatchObject({ login, deadline, expires: deadline + hour / 2 });
    vi.setSystemTime(deadline);
    await expect(first.api('me')).rejects.toThrow('만료');
    expect(second.hasSession()).toBe(false);
    expect(shared.has(key)).toBe(false);
    expect(renew).toHaveBeenCalledTimes(14);
  });

  it.each(['logout', 'switch'])('discards a late renewal after %s in another window', async action => {
    const first = await tab('first');
    const second = await tab();
    vi.setSystemTime(Date.now() + 12 * hour);
    let finish!: (response: Response) => void;
    const started = new Promise<void>(resolve => {
      renew.mockImplementationOnce(() => new Promise(done => {
        finish = done;
        resolve();
      }));
    });
    const request = first.api('me');
    await started;
    if (action === 'logout') await second.logout();
    else await tab('other');
    finish(tokens());
    await expect(request).rejects.toThrow('만료');
    expect(first.hasSession()).toBe(false);
    if (action === 'logout') expect(shared.has(key)).toBe(false);
    else expect(saved().sub).toBe('other');
  });

  it('keeps the new account signed in when a stale tab tries to log out', async () => {
    const first = await tab('first');
    const other = await tab('other');
    await first.logout();
    expect(other.hasSession()).toBe(true);
    expect(saved().sub).toBe('other');
    expect(parent.postMessage).toHaveBeenCalledWith({ type: 'reload', url: '/' }, origin);
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/oauth2/revoke'), expect.anything());
  });

  it('retains a session on transient failure and clears it on rejected renewal', async () => {
    const first = await tab('first');
    vi.setSystemTime(Date.now() + 12 * hour);
    for (const error of [new DOMException('Timeout', 'TimeoutError'), new TypeError('Network error')]) {
      renew.mockRejectedValueOnce(error);
      await expect(first.api('me')).rejects.toThrow('로그인 서버에 잠시 연결할 수 없습니다');
      expect(first.hasSession()).toBe(true);
    }
    renew.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(first.api('me')).rejects.toThrow('잠시');
    expect(first.hasSession()).toBe(true);
    renew.mockResolvedValueOnce(new Response(null, { status: 400 }));
    await expect(first.api('me')).rejects.toThrow('만료');
    expect(first.hasSession()).toBe(false);
  });
});
