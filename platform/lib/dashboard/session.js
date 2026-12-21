// Only the isolated dashboard origin shares sessions. OAuth flows and recovery drafts stay tab-local.
const key = 'remarp.session.v1';
const lifetime = 30 * 86400000;
export let sharedStorage;
export let tabStorage;

function useStorage(storage) {
  try {
    const shared = storage.localStorage;
    const tab = storage.sessionStorage;
    shared.getItem(key);
    tab.removeItem('session');
    sharedStorage = shared;
    tabStorage = tab;
    return true;
  } catch {
    return false;
  }
}

// Some browsers require a user gesture before an embedded account can use storage.
// Keep the callback in the parent until the frame is ready to finish the PKCE flow.
async function prepareStorage() {
  if (useStorage(globalThis)) return true;
  async function request() {
    try {
      const handle = await document.requestStorageAccess({ localStorage: true, sessionStorage: true });
      return useStorage(handle || globalThis);
    } catch {
      return false;
    }
  }
  // A previous grant can be reused after returning from Cognito without a second click.
  const permission = await navigator.permissions?.query({ name: 'storage-access' }).catch(() => null);
  if (permission?.state === 'granted' && await request()) return true;
  const status = document.getElementById('status');
  const allow = document.getElementById('allowStorage');
  const back = document.getElementById('backToHub');
  back.href = config.baseUrl + '/';
  back.hidden = false;
  const blocked = '브라우저에서 이 사이트의 서드 파티 쿠키와 저장소 접근을 허용한 뒤 다시 로그인하세요.';
  if (!document.requestStorageAccess) {
    status.textContent = blocked;
    return false;
  }
  status.textContent = '로그인 상태를 유지하려면 계정 저장소 접근을 허용해 주세요.';
  allow.hidden = false;
  return new Promise(resolve => {
    allow.onclick = async () => {
      allow.disabled = true;
      if (await request()) {
        allow.hidden = back.hidden = true;
        status.textContent = '';
        resolve(true);
      } else {
        status.textContent = blocked;
        allow.disabled = false;
      }
    };
  });
}

function readSession() {
  const raw = sharedStorage.getItem(key);
  if (!raw) return null;
  try {
    const saved = JSON.parse(raw);
    if (saved.client === config.clientId && saved.issuer === config.issuer &&
        Number.isFinite(saved.deadline) && saved.deadline > Date.now() && Number.isFinite(saved.expires) &&
        saved.id && saved.sub && saved.login) return saved;
  } catch { /* Discard an incomplete record. */ }
  if (sharedStorage.getItem(key) === raw) sharedStorage.removeItem(key);
  return null;
}

export function hasSession() {
  return !signedOut && !!session && readSession()?.login === session.login;
}

function currentSession() {
  const saved = readSession();
  if (signedOut || !saved || saved.login !== session?.login) throw expired();
  return saved;
}

// Keep logout and account changes independent of a slow token request.
function withLock(name, action) {
  return navigator.locks ? navigator.locks.request(name, action) : Promise.resolve().then(action);
}

function invalidate(previous) {
  return withLock(key, () => {
    const saved = readSession();
    if (saved && saved.login === previous.login && saved.id === previous.id) {
      sharedStorage.removeItem(key);
      changes?.postMessage('changed');
      notifyHub('session', null);
    }
    throw expired();
  });
}

const encoder = new TextEncoder();
let callback;
let retryDestination;
let changes;

export function onAccountChange(check) {
  window.addEventListener('storage', check);
  try {
    changes = new BroadcastChannel(key);
    changes.addEventListener('message', check);
  } catch { /* Storage and visibility events remain available in restricted contexts. */ }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) check();
  });
}

export function retryLogin() {
  if (!config) return location.reload();
  const params = new URLSearchParams({ returnTo: retryDestination || '/' });
  notifyHub('route', '/hub/signin/#' + params);
}

export function notifyHub(type, url) {
  if (!config) return location.reload();
  window.parent.postMessage({ type, url }, config.baseUrl);
}
let config;
let session;
let refreshing;
let signedOut = false;

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
const hash = async text => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));

async function login(destination) {
  const flow = { destination, state: random(), nonce: random(), verifier: random(), created: Date.now() };
  tabStorage.setItem('flow', JSON.stringify(flow));
  const query = new URLSearchParams({
    client_id: config.clientId, response_type: 'code', redirect_uri: callback, scope: 'openid email profile',
    state: flow.state, nonce: flow.nonce, code_challenge_method: 'S256',
    code_challenge: base64url(await hash(flow.verifier)),
  });
  notifyHub('authorize', 'https://' + config.authDomain + '/oauth2/authorize?' + query);
}

export async function logout() {
  signedOut = true;
  const token = await withLock(key, () => {
    const saved = readSession();
    if (!saved || saved.login !== session?.login) return;
    sharedStorage.removeItem(key);
    changes?.postMessage('changed');
    return saved.refresh;
  });
  tabStorage.removeItem('flow');
  tabStorage.removeItem('recovery');
  session = null;
  const client_id = config.clientId;
  const domain = 'https://' + config.authDomain;
  if (token) {
    await fetch(domain + '/oauth2/revoke', {
      method: 'POST', body: new URLSearchParams({ client_id, token }), signal: AbortSignal.timeout(3000),
    }).catch(() => {});
  }
  // Another tab may have signed in while revocation was in flight.
  if (readSession()) {
    notifyHub('reload', '/');
    return;
  }
  const params = new URLSearchParams({ client_id, logout_uri: config.baseUrl + '/' });
  notifyHub('session', null);
  notifyHub('logout', domain + '/logout?' + params);
}

function expired() {
  return new Error('세션이 만료되었습니다. 다시 로그인하세요.');
}

// The API verifies the signature, token use, pool, audience and expiry before returning any data.
async function exchange(params, nonce, previous) {
  const unavailable = '로그인 서버에 잠시 연결할 수 없습니다. 다시 시도하세요.';
  const res = await fetch('https://' + config.authDomain + '/oauth2/token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    body: new URLSearchParams({ client_id: config.clientId, ...params }),
  }).catch(error => {
    if (error.name === 'TimeoutError' || error instanceof TypeError) throw new Error(unavailable);
    throw error;
  });
  if (res.status >= 500 || res.status === 429) throw new Error(unavailable);
  if (!res.ok) {
    if (previous) return invalidate(previous);
    throw expired();
  }
  const tokens = await res.json();
  const payload = tokens.id_token.split('.')[1].replaceAll('-', '+').replaceAll('_', '/');
  const claims = JSON.parse(atob(payload));
  if (claims.iss !== config.issuer || claims.aud !== config.clientId || claims.token_use !== 'id' ||
      !claims.sub || !Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now() ||
      (previous ? claims.sub !== previous.sub : claims.nonce !== nonce)) {
    if (previous) return invalidate(previous);
    throw expired();
  }
  await withLock(key, () => {
    if (signedOut) throw expired();
    if (previous && currentSession().id !== previous.id) return;
    const next = {
      client: config.clientId, issuer: config.issuer,
      login: previous?.login ?? random(),
      deadline: previous?.deadline ?? Date.now() + lifetime,
      sub: claims.sub, id: tokens.id_token, expires: claims.exp * 1000,
      refresh: tokens.refresh_token || previous?.refresh,
    };
    sharedStorage.setItem(key, JSON.stringify(next));
    session = next;
    if (!previous) changes?.postMessage('changed');
  });
}

// Keep the original URL tab-local alongside OAuth state, including folder queries and slide fragments.
export function returnPath(value, origin) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return '/';
  try {
    const target = new URL(value, origin);
    if (target.origin !== origin || target.pathname.startsWith('//') ||
        /^\/(login|hub\/(auth|signin))(\/|$)/.test(target.pathname)) return '/';
    return target.pathname + target.search + target.hash;
  } catch {
    return '/';
  }
}

export async function initialize(portal) {
  config = await (await fetch('/web.json', { cache: 'no-store' })).json();
  // Only an isolated, top-level hub shell can delegate this browser capability.
  // A deck cannot opt into it via its URL, DOM attributes or a referrer policy.
  if (window.parent !== window.top || !window.crossOriginIsolated) {
    throw new Error('공개 발표자료에서 다시 열어 주세요.');
  }
  retryDestination = returnPath(portal.returnTo, config.baseUrl);
  callback = config.baseUrl + '/hub/auth/';
  const isCallback = portal.page === 'auth';
  if (!await prepareStorage()) return;
  if (isCallback) {
    const query = await new Promise(resolve => {
      function receive(event) {
        if (event.source !== window.parent || event.origin !== config.baseUrl || event.data?.type !== 'callback') return;
        window.removeEventListener('message', receive);
        resolve(new URLSearchParams(event.data.callback));
      }
      window.addEventListener('message', receive);
      notifyHub('ready');
    });
    const flow = JSON.parse(tabStorage.getItem('flow'));
    retryDestination = returnPath(flow?.destination, config.baseUrl);
    tabStorage.removeItem('flow');
    if (!flow?.nonce || !flow.verifier || !flow.state || !Number.isFinite(flow.created) ||
        Date.now() - flow.created > 600000 || query.has('error') ||
        query.getAll('code').length !== 1 || !query.get('code') ||
        query.getAll('state').length !== 1 || query.get('state') !== flow.state) {
      throw new Error('로그인 요청을 확인할 수 없습니다. 다시 시작하세요.');
    }
    await exchange({
      grant_type: 'authorization_code', code: query.get('code'), redirect_uri: callback, code_verifier: flow.verifier,
    }, flow.nonce);
    notifyHub('session', session.deadline);
    return notifyHub('route', retryDestination);
  }
  session = readSession();
  notifyHub('session', session?.deadline ?? null);
  if (!session && portal.logout) return notifyHub('reload', '/');
  const destination = portal.page === 'signin' ? retryDestination :
    portal.page === 'customers' ? '/hub/customers/' : '/hub/mine/' + (portal.manage ? '#customers' : '');
  if (!session) return login(destination);
  if (portal.page === 'signin') return notifyHub('route', destination);
  return { baseUrl: config.baseUrl, openCustomers: portal.manage };
}

async function refresh(previous) {
  const renew = async () => {
    const saved = currentSession();
    if (saved.id !== previous.id && saved.expires > Date.now() + 60000) return;
    if (!saved.refresh) return invalidate(saved);
    await exchange({ grant_type: 'refresh_token', refresh_token: saved.refresh }, undefined, saved);
  };
  refreshing ??= withLock(key + '.refresh', renew).finally(() => { refreshing = null; });
  await refreshing;
}

const messages = {
  folder_limit: '공개 폴더는 최대 256개까지 만들 수 있습니다.',
  folder_taken: '이미 사용 중인 이름입니다. 다른 폴더 이름을 입력하세요.',
  invalid_folder: '문자나 숫자로 시작하는 1~60자 이름을 입력하세요. 공백과 . _ + - 기호를 사용할 수 있습니다.',
  unknown_folder: '공개 폴더를 찾을 수 없습니다. 목록을 새로 고쳐 주세요.',
  folder_changed: '분류가 변경되었습니다. 목록을 새로 고친 뒤 다시 선택하세요.',
  conflict: '자료가 변경되었습니다. 목록을 새로 고친 뒤 다시 시도하세요.',
  draft_exists: '이미 같은 경로의 초안이 있습니다. 다른 경로를 입력하세요.',
  draft_changed: '다른 창에서 수정했습니다. 입력한 내용을 복사한 뒤 다시 열어 주세요.',
  invalid_public_path: '공개 경로는 폴더/덱 한 단계로 입력하세요.',
  slug_taken: '이미 사용 중인 덱 주소입니다. 다른 이름으로 새 초안을 만들어 주세요.',
  invalid_slug: '경로는 영문 소문자 또는 숫자로 시작하는 2~63자입니다. 하이픈도 사용할 수 있습니다.',
  wrong_target: '기존 자료와 게시 대상 또는 시작 파일이 다릅니다. 새 경로를 사용하세요.',
  catalog_pending: '변경 사항이 저장되었지만 공개 목록 갱신이 지연됩니다. 같은 요청을 다시 시도하세요.',
  taken_down: '게시 중단된 자료입니다. 목록을 다시 확인하세요.',
  not_found: '자료를 찾을 수 없습니다. 목록을 다시 확인하세요.',
  stale_base: '새 버전이 있습니다. 목록을 다시 열어 게시 대상을 확인하세요.',
  invalid_logo: 'PNG(250 KB 이하) 또는 오디오 트랙이 없는 MP4(2 MB 이하)를 선택하세요.',
  too_large: '초안 본문과 노트는 합계 350 KB까지 저장할 수 있습니다.',
  reserved: '예약된 경로입니다.', deck_route: '발표자료에서 사용하는 경로입니다.',
  route_taken: '사이트에서 사용 중인 경로입니다. 다른 고객 경로를 입력하세요.',
  password_view_denied: '이 계정은 고객 비밀번호를 볼 수 없습니다. 비밀번호가 필요하면 관리자에게 요청하세요.',
  customer_exists: '이미 등록된 고객 경로입니다. 목록에서 선택해 비밀번호를 재설정하세요.',
  weak_password: '비밀번호는 앞뒤 공백을 빼고 8자 이상 입력하세요.', password_too_long: '비밀번호는 128자까지 입력할 수 있습니다.',
  password_not_stored: '고객 경로에는 새 비밀번호가 적용됐지만 확인용 사본을 저장하지 못했습니다. 비밀번호를 다시 재설정하세요.',
  forbidden: '이 작업을 수행할 권한이 없습니다.', unknown_customer: '고객 경로를 다시 확인하세요.',
  bad_request: '입력 내용을 확인하세요. 슬라이드는 1~300장까지 지원합니다.',
};

export async function api(path, method = 'GET', data, { verifyDeletion = false } = {}) {
  const saved = currentSession();
  if (saved.expires <= Date.now() + 60000) await refresh(saved);
  const body = JSON.stringify(data);
  const headers = {};
  if (body) {
    headers['content-type'] = 'application/json';
    headers['x-amz-content-sha256'] = Array.from(await hash(body), b => b.toString(16).padStart(2, '0')).join('');
  }
  let sent;
  const send = async () => {
    sent = currentSession();
    const options = {
      method, body, credentials: 'omit', headers: { ...headers, 'x-remarp-token': sent.id },
      // Manual redirects distinguish a 3xx from a lost DELETE response without following it.
      redirect: method === 'DELETE' ? 'manual' : 'error',
      ...(method === 'DELETE' || verifyDeletion ? { signal: AbortSignal.timeout(30000) } : {}),
    };
    try {
      return await fetch(config.baseUrl + '/api/v1/' + path, options);
    } catch (error) {
      if (method === 'DELETE' && (error instanceof TypeError || error.name === 'TimeoutError')) {
        throw Object.assign(new Error('삭제 응답을 받지 못했습니다.'), { lostResponse: true });
      }
      throw error;
    }
  };
  let response = await send();
  if (response.status === 401) {
    await refresh(sent);
    if (method === 'DELETE' || verifyDeletion) {
      throw Object.assign(new Error('로그인 정보가 갱신되었습니다. 삭제할 자료를 다시 확인하세요.'), { status: 401 });
    }
    response = await send();
    if (response.status === 401) return invalidate(sent);
  }
  const result = response.status === 204 ? undefined : await response.json().catch(() => ({}));
  currentSession();
  if (method === 'DELETE' && response.status !== 204) {
    if (path.includes('/cleanup?') && response.status === 404) {
      throw Object.assign(new Error('정리 요청을 처리할 수 없습니다. 공유 주소와 목록을 확인하세요.'), { status: 404 });
    }
    if (response.status === 409 && result?.code === 'stale_base') {
      throw new Error('새 버전이 있어 삭제하지 않았습니다. 목록에서 최신 버전을 확인하고 다시 선택하세요.');
    }
    if (response.status === 403 || response.status === 404 || response.status === 409) {
      throw new Error(messages[result?.code] || '권한과 자료 상태를 확인하세요.');
    }
    throw Object.assign(new Error('삭제 결과를 확인할 수 없습니다. 목록과 게시 주소를 확인하세요.'), { status: response.status });
  }
  if (!response.ok) {
    throw Object.assign(new Error(messages[result?.code] || '요청을 처리하지 못했습니다. 목록을 새로 고쳐 확인하세요.'), {
      status: response.status, code: result?.code, body: result,
    });
  }
  return result;
}

export function uncertainDeletion(error) {
  return error.status >= 500 && error.status < 600 || error.lostResponse === true;
}

export async function cleanupDeletedDeck(account, slug, baseRev) {
  const current = await api('me', 'GET', undefined, { verifyDeletion: true });
  if (current.sub !== account.sub || current.isAdmin !== account.isAdmin) throw expired();
  const path = 'decks/' + slug;
  try {
    const latest = await api(path, 'GET', undefined, { verifyDeletion: true });
    if (latest?.slug !== slug || latest.headRev !== baseRev) throw new Error('자료 또는 버전이 변경되었습니다.');
    return false;
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  await api(path + '/cleanup?baseRev=' + baseRev, 'DELETE');
  return true;
}
