const storage = sessionStorage;
const encoder = new TextEncoder();
const callback = location.origin + '/index.html';
let config;
let session;
let refreshing;
let signedOut = false;

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
const hash = async text => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));

async function login(openCustomers) {
  const flow = { openCustomers, state: random(), nonce: random(), verifier: random(), created: Date.now() };
  storage.setItem('flow', JSON.stringify(flow));
  const query = new URLSearchParams({
    client_id: config.clientId, response_type: 'code', redirect_uri: callback, scope: 'openid email profile',
    state: flow.state, nonce: flow.nonce, code_challenge_method: 'S256',
    code_challenge: base64url(await hash(flow.verifier)),
  });
  location.replace('https://' + config.authDomain + '/oauth2/authorize?' + query);
}

export async function logout() {
  signedOut = true;
  const token = session?.refresh;
  storage.clear();
  session = null;
  const client_id = config.clientId;
  const domain = 'https://' + config.authDomain;
  if (token) {
    await fetch(domain + '/oauth2/revoke', {
      method: 'POST', body: new URLSearchParams({ client_id, token }), signal: AbortSignal.timeout(3000),
    }).catch(() => {});
  }
  const params = new URLSearchParams({ client_id, logout_uri: location.origin + '/signed-out.html' });
  location.replace(domain + '/logout?' + params);
}

function expired() {
  storage.removeItem('session');
  session = null;
  return new Error('세션이 만료되었습니다. 다시 로그인하세요.');
}

// The API verifies the signature, token use, pool, audience and expiry before returning any data.
async function exchange(params, nonce) {
  const res = await fetch('https://' + config.authDomain + '/oauth2/token', {
    method: 'POST', redirect: 'error', body: new URLSearchParams({ client_id: config.clientId, ...params }),
  });
  if (!res.ok) throw expired();
  const tokens = await res.json();
  const payload = tokens.id_token.split('.')[1].replaceAll('-', '+').replaceAll('_', '/');
  const claims = JSON.parse(atob(payload));
  if (signedOut || claims.iss !== config.issuer || claims.aud !== config.clientId || claims.token_use !== 'id' ||
      !claims.sub || !Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now() ||
      (nonce ? claims.nonce !== nonce : claims.sub !== session?.sub)) throw expired();
  session = {
    sub: claims.sub, id: tokens.id_token, expires: claims.exp * 1000,
    refresh: tokens.refresh_token || session?.refresh,
  };
  storage.setItem('session', JSON.stringify(session));
}

export async function initialize() {
  const query = new URLSearchParams(location.search);
  let openCustomers = location.hash === '#customers';
  const isCallback = location.pathname === '/index.html';
  history.replaceState(null, '', '/');
  config = await (await fetch('/web.json', { cache: 'no-store' })).json();
  if (isCallback || query.has('code') || query.has('error')) {
    const flow = JSON.parse(storage.getItem('flow'));
    storage.removeItem('flow');
    if (!isCallback || !flow || Date.now() - flow.created > 600000 || query.has('error') ||
        query.getAll('code').length !== 1 || !query.get('code') ||
        query.getAll('state').length !== 1 || query.get('state') !== flow.state) {
      throw new Error('로그인 요청을 확인할 수 없습니다. 다시 시작하세요.');
    }
    await exchange({
      grant_type: 'authorization_code', code: query.get('code'), redirect_uri: callback, code_verifier: flow.verifier,
    }, flow.nonce);
    openCustomers = flow.openCustomers === true;
  } else {
    session = JSON.parse(storage.getItem('session'));
    if (!session) return login(openCustomers);
  }
  return { baseUrl: config.baseUrl, openCustomers };
}

async function refresh() {
  if (!session?.refresh) throw expired();
  refreshing ??= exchange({ grant_type: 'refresh_token', refresh_token: session.refresh })
    .finally(() => { refreshing = null; });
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
  forbidden: '이 작업을 수행할 권한이 없습니다.', unknown_customer: '고객 경로를 다시 확인하세요.',
  bad_request: '입력 내용을 확인하세요. 슬라이드는 1~300장까지 지원합니다.',
};

export async function api(path, method = 'GET', data) {
  if (!session || session.expires < Date.now() + 60000) await refresh();
  const body = JSON.stringify(data);
  const headers = {};
  if (body) {
    headers['content-type'] = 'application/json';
    headers['x-amz-content-sha256'] = Array.from(await hash(body), b => b.toString(16).padStart(2, '0')).join('');
  }
  const send = () => fetch(config.baseUrl + '/api/v1/' + path, {
    method, body, credentials: 'omit', redirect: 'error', headers: { ...headers, 'x-remarp-token': session.id },
  });
  let response = await send();
  if (response.status === 401) {
    await refresh();
    response = await send();
    if (response.status === 401) throw expired();
  }
  if (response.status === 204) return;
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(messages[result.code] || '요청을 처리하지 못했습니다. 목록을 새로 고쳐 확인하세요.');
  return result;
}
