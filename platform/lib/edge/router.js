import cf from 'cloudfront';

const kvs = cf.kvs('__KVS_ID__');

function queryString(qs) {
  const parts = [];
  for (const key in qs) {
    const q = qs[key];
    const values = q.multiValue ? q.multiValue.map((m) => m.value) : [q.value];
    for (const v of values) parts.push(v === '' ? key : key + '=' + v);
  }
  return parts.length ? '?' + parts.join('&') : '';
}

function isMarkdown(uri) {
  // S3 decodes the key, so %2E must not slip past the check.
  let decoded = uri;
  try {
    decoded = decodeURIComponent(uri);
  } catch (e) {
    return true;
  }
  return decoded.toLowerCase().endsWith('.md');
}

async function handler(event) {
  const request = event.request;
  const uri = request.uri;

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

  let value = null;
  if (first !== '') {
    try {
      value = await kvs.get(first);
    } catch (e) {
      value = null;
    }
  }

  let prefix = '/hub';
  let path = uri;
  if (value === 's') {
    prefix = '/static';
  } else if (value === 'm') {
    prefix = '/meta';
  } else if (typeof value === 'string' && value.indexOf('d:') === 0 && value.length > 2) {
    if (isMarkdown(uri)) return { statusCode: 404, statusDescription: 'Not Found' };
    prefix = '/decks/' + first + '/' + value.slice(2);
    path = rest;
  }

  if (path.endsWith('/')) path += 'index.html';
  else if (path === '/index.html' || path === '') path = '/index.html';
  request.uri = prefix + path;
  return request;
}
