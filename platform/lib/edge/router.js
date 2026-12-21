import cf from 'cloudfront';

const kvs = cf.kvs('__KVS_ID__');

function queryString(qs) {
  const parts = [];
  for (const key in qs) {
    const q = qs[key];
    const values = q.multiValue ? q.multiValue.map((m) => m.value) : [q.value];
    for (let i = 0; i < values.length; i++) parts.push(values[i] === '' ? key : key + '=' + values[i]);
  }
  return parts.length ? '?' + parts.join('&') : '';
}

// S3 decodes the key, so %2E, %5F and %2F must not slip past these checks; undecodable URIs are refused.
function decodedUri(uri) {
  try {
    return decodeURIComponent(uri);
  } catch (e) {
    return null;
  }
}

function isMarkdown(uri) {
  const decoded = decodedUri(uri);
  return decoded === null || decoded.toLowerCase().endsWith('.md');
}

// Pages (Jekyll) serves no path with a segment starting with . or _ (R21).
function hasHiddenSegment(uri) {
  const decoded = decodedUri(uri);
  return decoded === null || decoded.split('/').some((seg) => seg[0] === '.' || seg[0] === '_');
}

// HTML v1 pins a deck-local runtime. Keep the exception narrower than the _fw directory.
function readableDeckPath(path) {
  if (/^\/_fw\/4\.0\/(remarp\.js|theme\.css|contract\.json|parts\.html|slide-renderer\.js|export-utils\.js)$/.test(path)) {
    return true;
  }
  return !isMarkdown(path) && !hasHiddenSegment(path);
}

// Defence in depth: never hand a `..` segment to any prefix (blobs/ holds private sources).
function hasDotDotSegment(uri) {
  const decoded = decodedUri(uri);
  return decoded !== null && decoded.split('/').some((seg) => seg === '..');
}

const NOT_FOUND = { statusCode: 404, statusDescription: 'Not Found' };

async function kvsValue(key) {
  if (key === '') return null;
  try {
    return await kvs.get(key);
  } catch (e) {
    return null;
  }
}

function withIndex(path) {
  return path.endsWith('/') ? path + 'index.html' : path;
}

// Value `c:<hash>`: the cookie `rp_c_<customer>` must hold <hash>; only the customer's own decks and static keys are reachable.
async function customerRequest(request, customer, hash, rest) {
  const cookie = request.cookies ? request.cookies['rp_c_' + customer] : undefined;
  if (!cookie || cookie.value !== hash) {
    request.uri = '/hub/customer-gate.html';
    return request;
  }
  if (rest === '/' || rest === '/index.html') {
    request.uri = '/hub/customer.html';
    return request;
  }
  if (rest === '/logo.json') {
    request.uri = '/meta/customers/' + customer + '/logo.json';
    return request;
  }
  if (rest === '/catalog.json') {
    request.uri = '/meta/customers/' + customer + '/catalog.json';
    return request;
  }

  const slash = rest.indexOf('/', 1);
  const second = rest.slice(1, slash === -1 ? rest.length : slash);
  const value = await kvsValue(second);
  if (value === 's') {
    if (hasHiddenSegment(request.uri)) return NOT_FOUND;
    request.uri = '/static' + withIndex(rest);
    return request;
  }
  const own = 'p:' + customer + ':';
  if (typeof value === 'string' && value.indexOf(own) === 0 && value.length > own.length) {
    const path = slash === -1 ? '/' : rest.slice(slash);
    if (!readableDeckPath(path)) return NOT_FOUND;
    request.uri = '/decks/' + second + '/' + value.slice(own.length) + withIndex(path);
    return request;
  }
  return NOT_FOUND;
}

async function handler(event) {
  const request = event.request;
  const uri = request.uri;
  // Published scripts must never take control of navigations on the hub origin.
  const headers = request.headers || {};
  if (headers['service-worker'] || (headers['sec-fetch-dest'] && headers['sec-fetch-dest'].value === 'serviceworker')) {
    return { statusCode: 403, statusDescription: 'Forbidden' };
  }
  // Only a separate, admin-configured behavior may serve the installer or the phone relay.
  if (/^\/+(?:mac|relay)(?:\/|$)/.test(decodedUri(uri))) return NOT_FOUND;
  if (hasDotDotSegment(uri)) return NOT_FOUND;

  const last = uri.slice(uri.lastIndexOf('/') + 1);
  if (last !== '' && last.indexOf('.') === -1) {
    return {
      statusCode: 301,
      statusDescription: 'Moved Permanently',
      headers: { location: { value: '/' + uri.replace(/^[\/\\]+/, '') + '/' + queryString(request.querystring) } },
    };
  }

  const slash = uri.indexOf('/', 1);
  const first = uri.slice(1, slash === -1 ? uri.length : slash);
  const rest = slash === -1 ? '/' : uri.slice(slash);

  const value = await kvsValue(first);
  if (typeof value === 'string' && value.indexOf('c:') === 0 && value.length > 2) {
    return customerRequest(request, first, value.slice(2), rest);
  }

  let prefix = '/hub';
  let path = uri;
  if (value === 's') {
    if (hasHiddenSegment(uri)) return NOT_FOUND;
    prefix = '/static';
  } else if (value === 'm') {
    prefix = '/meta';
  } else if (typeof value === 'string' && value.indexOf('d:') === 0 && value.length > 2) {
    if (!readableDeckPath(rest)) return NOT_FOUND;
    prefix = '/decks/' + first + '/' + value.slice(2);
    path = rest;
  }

  if (path.endsWith('/')) path += 'index.html';
  else if (path === '/index.html' || path === '') path = '/index.html';
  request.uri = prefix + path;
  return request;
}
