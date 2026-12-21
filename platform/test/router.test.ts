import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('../lib/edge/router.js', import.meta.url), 'utf8');

const KVS = new Map<string, string>([
  ['common', 's'],
  ['mac', 'd:untrusted'],
  ['relay', 'd:untrusted'],
  ['CallOps', 's'],
  ['favicon.png', 's'],
  ['sitemap.xml', 'm'],
  ['catalog.json', 'm'],
  ['claude-code-fsi', 'd:v3-0a1b2c3d'],
  ['checkpointless-training', 'd:v1-11111111'],
  ['vllm-on-eks', 'd:v2-22222222'],
  ['weird', 'zzz'],
  ['acme', 'c:32bfded024c81120d4569ec5f00b530a8b958e303680832d0309607c3d820b25'],
  ['beta', 'c:6b3aecc4658c9bcd22cb74d4836755b8444efbd07517d84675a0db8311aef8a0'],
  ['cust-a', 'p:acme:v1-aaaaaaaa'],
  ['cust-b', 'p:beta:v1-bbbbbbbb'],
]);

const stub = {
  kvs: () => ({
    get: async (key: string) => {
      if (!KVS.has(key)) throw new Error('KeyNotFound');
      return KVS.get(key);
    },
  }),
};

// Strip the ES import and expose the handler, as CloudFront's runtime does.
const body = source.replace(/import cf from 'cloudfront';?/, '');
const handler = new Function('cf', `${body}\nreturn handler;`)(stub) as (e: unknown) => Promise<any>;

type Cookies = Record<string, { value: string; multiValue?: { value: string }[] }>;
// Without cookies the request has no cookies key at all.
const run = (uri: string, querystring: Record<string, unknown> = {}, cookies?: Cookies) =>
  handler({ request: cookies ? { uri, querystring, headers: {}, cookies } : { uri, querystring, headers: {} } });
const uri = async (u: string) => (await run(u)).uri;
const uriWith = async (u: string, cookies: Cookies) => (await run(u, {}, cookies)).uri;
const statusWith = async (u: string, cookies: Cookies) => (await run(u, {}, cookies)).statusCode;
const redirect = async (u: string, qs?: Record<string, unknown>) => {
  const r = await run(u, qs);
  return { statusCode: r.statusCode, location: r.headers?.location?.value };
};
const status = async (u: string) => (await run(u)).statusCode;

describe('router', () => {
  it.each([{ 'service-worker': { value: 'script' } }, { 'sec-fetch-dest': { value: 'serviceworker' } }])(
    'refuses service worker registration before routing scripts', async headers => {
      for (const uri of ['/claude-code-fsi/app.js', '/acme/cust-a/app.js', '/common/app.js']) {
        expect((await handler({ request: { uri, headers } })).statusCode).toBe(403);
      }
    },
  );
  it.each(['/mac', '/mac/', '/mac/install.sh', '/mac/other.sh', '/%6dac/install.sh', '/mac%2finstall.sh'])(
    'refuses %s even with a stale deck mapping', async (path) => {
      expect(await status(path)).toBe(404);
    },
  );
  it.each(['/relay', '/relay/', '/relay/ws', '/relay/index.html', '/%72elay/', '/relay%2fws'])(
    'refuses %s outside the relay behaviors even with a stale deck mapping', async (path) => {
      expect(await status(path)).toBe(404);
    },
  );
  it('routes deck paths to the pinned version', async () => {
    expect(await uri('/claude-code-fsi/01-regulation.html')).toBe('/decks/claude-code-fsi/v3-0a1b2c3d/01-regulation.html');
    expect(await uri('/claude-code-fsi/')).toBe('/decks/claude-code-fsi/v3-0a1b2c3d/index.html');
    expect(await uri('/checkpointless-training/docs/')).toBe('/decks/checkpointless-training/v1-11111111/docs/index.html');
  });
  it('redirects extensionless last segments to a trailing slash', async () => {
    expect(await redirect('/claude-code-fsi')).toEqual({ statusCode: 301, location: '/claude-code-fsi/' });
    expect(await redirect('/checkpointless-training/docs')).toEqual({
      statusCode: 301,
      location: '/checkpointless-training/docs/',
    });
    expect(await redirect('/assets/app')).toEqual({ statusCode: 301, location: '/assets/app/' });
  });
  it('never redirects off-site', async () => {
    for (const u of ['//evil.com/x', '///evil.com/x', '/\\evil.com/x', '/\\/evil.com/x']) {
      const loc = (await run(u)).headers.location.value as string;
      expect(loc).toMatch(/^\/[^/\\]/);
    }
    expect((await run('//evil.com/x')).headers.location.value).toBe('/evil.com/x/');
  });
  it('keeps the querystring on a redirect', async () => {
    const r = await run('/claude-code-fsi', { theme: { value: 'dark' }, a: { value: '1', multiValue: [{ value: '1' }, { value: '2' }] } });
    expect(r.headers.location.value).toBe('/claude-code-fsi/?theme=dark&a=1&a=2');
  });
  it('answers 404 for deck markdown, including encoded dots', async () => {
    expect(await status('/claude-code-fsi/_presentation.md')).toBe(404);
    expect(await status('/claude-code-fsi/_presentation.v1%2Emd')).toBe(404);
    expect(await status('/claude-code-fsi/sub/NOTES.MD')).toBe(404);
  });
  it.each([
    '/vllm-on-eks/_theme/x/logo.png',
    '/claude-code-fsi/demo/scenarios/fee-calc/.claude/settings.json',
    '/claude-code-fsi/demo/scenarios/fee-calc/src/__init__.py',
    '/claude-code-fsi/.claude/',
    '/common/_x.css',
    '/common/sub/.hidden.js',
    '/claude-code-fsi/%5Ftheme/logo.png',
    '/claude-code-fsi/demo/%2Eclaude/settings.json',
    '/common/%5fx.css',
    '/claude-code-fsi/a%2F_b.png',
    '/claude-code-fsi/bad%E0.png',
  ])('answers 404 for a deck or static path with a . or _ segment: %s', async (u) => {
    expect(await status(u)).toBe(404);
  });
  it('still routes hub and meta paths with _ segments', async () => {
    expect(await uri('/assets/_astro/a.js')).toBe('/hub/assets/_astro/a.js');
    expect(await uri('/_next/a.js')).toBe('/hub/_next/a.js');
    expect(await uri('/claude-code-fsi/assets/a_b.png')).toBe('/decks/claude-code-fsi/v3-0a1b2c3d/assets/a_b.png');
    expect(await uri('/common/theme_dark.css')).toBe('/static/common/theme_dark.css');
  });
  it('serves static markdown', async () => {
    expect(await uri('/CallOps/PLAN.md')).toBe('/static/CallOps/PLAN.md');
  });
  it('routes static and meta keys', async () => {
    expect(await uri('/common/theme.css')).toBe('/static/common/theme.css');
    expect(await uri('/favicon.png')).toBe('/static/favicon.png');
    expect(await uri('/catalog.json')).toBe('/meta/catalog.json');
    expect(await uri('/sitemap.xml')).toBe('/meta/sitemap.xml');
  });
  it('sends everything else to the hub', async () => {
    expect(await uri('/')).toBe('/hub/index.html');
    expect(await uri('/index.html')).toBe('/hub/index.html');
    expect(await uri('/assets/app.js')).toBe('/hub/assets/app.js');
    expect(await uri('/unknown-deck/x.html')).toBe('/hub/unknown-deck/x.html');
  });
  it('treats an unknown KVS value as a miss', async () => {
    expect(await uri('/weird/x.html')).toBe('/hub/weird/x.html');
  });
  it('preserves percent-encoding', async () => {
    expect(await uri('/claude-code-fsi/media/%ED%95%9C.png')).toBe('/decks/claude-code-fsi/v3-0a1b2c3d/media/%ED%95%9C.png');
  });
  it('leaves the querystring untouched on a rewrite', async () => {
    const qs = { theme: { value: 'dark' } };
    const r = await run('/claude-code-fsi/01-regulation.html', qs);
    expect(r.querystring).toEqual(qs);
  });
  it.each([
    '/claude-code-fsi/../common/theme.css',
    '/claude-code-fsi/%2E%2E/blobs/x',
    '/common/%2e%2e/x.css',
    '/common/a%2F..%2Fb.css',
    '/../hub/index.html',
    '/assets/../x.js',
    '/..',
    '/x/..',
    '/../x',
    '/sitemap.xml/..%2F..%2Fblobs',
  ])('answers 404 for a .. segment on every route, before the KVS: %s', async (u) => {
    const calls: string[] = [];
    const h = new Function('cf', `${body}\nreturn handler;`)({
      kvs: () => ({ get: async (k: string) => (calls.push(k), KVS.get(k)) }),
    });
    expect((await h({ request: { uri: u, querystring: {}, headers: {} } })).statusCode).toBe(404);
    expect(calls).toEqual([]);
  });
  it('still routes names that merely contain ..', async () => {
    expect(await uri('/assets/a..b.js')).toBe('/hub/assets/a..b.js');
    expect(await uri('/claude-code-fsi/v1..2.html')).toBe('/decks/claude-code-fsi/v3-0a1b2c3d/v1..2.html');
  });
  it('skips the KVS lookup for the root', async () => {
    const calls: string[] = [];
    const h = new Function('cf', `${body}\nreturn handler;`)({
      kvs: () => ({ get: async (k: string) => (calls.push(k), Promise.reject(new Error('x'))) }),
    });
    await h({ request: { uri: '/', querystring: {}, headers: {} } });
    expect(calls).toEqual([]);
  });
});

describe('router: customer paths', () => {
  const OK = { rp_c_acme: { value: '32bfded024c81120d4569ec5f00b530a8b958e303680832d0309607c3d820b25' } };
  const BETA = { rp_c_beta: { value: '6b3aecc4658c9bcd22cb74d4836755b8444efbd07517d84675a0db8311aef8a0' } };

  it('routes a customer with the right cookie', async () => {
    expect(await uriWith('/acme/', OK)).toBe('/hub/customer.html');
    expect(await uriWith('/acme/index.html', OK)).toBe('/hub/customer.html');
    expect(await uriWith('/acme/catalog.json', OK)).toBe('/meta/customers/acme/catalog.json');
    expect(await uriWith('/acme/cust-a/', OK)).toBe('/decks/cust-a/v1-aaaaaaaa/index.html');
    expect(await uriWith('/acme/cust-a/01-intro.html', OK)).toBe('/decks/cust-a/v1-aaaaaaaa/01-intro.html');
    expect(await uriWith('/acme/favicon.png', OK)).toBe('/static/favicon.png');
    expect(await uriWith('/acme/common/theme.css', OK)).toBe('/static/common/theme.css');
  });
  it('sends a missing, wrong, stale or other-customer cookie to the gate', async () => {
    const stale = { rp_c_acme: { value: '590825cd3bb0faac93b1227d21701d6921abdba75033eb1c1646dbf044e4d8c2' } };
    for (const u of ['/acme/', '/acme/catalog.json', '/acme/cust-a/index.html']) {
      expect(await uri(u)).toBe('/hub/customer-gate.html');
      expect(await uriWith(u, {})).toBe('/hub/customer-gate.html');
      expect(await uriWith(u, { rp_c_acme: { value: 'c:32bf' } })).toBe('/hub/customer-gate.html');
      expect(await uriWith(u, { rp_c_acme: { value: '' } })).toBe('/hub/customer-gate.html');
      expect(await uriWith(u, { rp_c_beta: OK.rp_c_acme })).toBe('/hub/customer-gate.html');
      expect(await uriWith(u, BETA)).toBe('/hub/customer-gate.html');
      expect(await uriWith(u, stale)).toBe('/hub/customer-gate.html');
    }
  });
  it('gates before any other check under a customer', async () => {
    expect(await uri('/acme/cust-b/')).toBe('/hub/customer-gate.html');
    expect(await uri('/acme/cust-a/_presentation.md')).toBe('/hub/customer-gate.html');
    expect(await uri('/acme/nothing-here/')).toBe('/hub/customer-gate.html');
  });
  it('answers 404 for anything but its own decks and static keys under a customer', async () => {
    expect(await statusWith('/acme/cust-b/', OK)).toBe(404);
    expect(await statusWith('/beta/cust-a/', BETA)).toBe(404);
    expect(await statusWith('/acme/claude-code-fsi/', OK)).toBe(404);
    expect(await statusWith('/acme/beta/', OK)).toBe(404);
    expect(await statusWith('/acme/sitemap.xml', OK)).toBe(404);
    expect(await statusWith('/acme/weird/x.html', OK)).toBe(404);
    expect(await statusWith('/acme/nothing-here/', OK)).toBe(404);
    expect(await statusWith('/acme//x.html', OK)).toBe(404);
  });
  it('applies the public markdown and hidden-segment checks under a customer', async () => {
    expect(await statusWith('/acme/cust-a/_presentation.md', OK)).toBe(404);
    expect(await statusWith('/acme/cust-a/NOTES.MD', OK)).toBe(404);
    // An extensionless last segment is redirected first, so the brief's `.git/config` case is split in three.
    expect(await statusWith('/acme/cust-a/.git/config.json', OK)).toBe(404);
    expect(await statusWith('/acme/cust-a/.git/config/', OK)).toBe(404);
    expect(await redirect('/acme/cust-a/.git/config')).toEqual({ statusCode: 301, location: '/acme/cust-a/.git/config/' });
    expect(await statusWith('/acme/cust-a/%5Ftheme/logo.png', OK)).toBe(404);
    expect(await statusWith('/acme/common/_x.css', OK)).toBe(404);
    expect(await statusWith('/acme/cust-a/%2E%2E/x.html', OK)).toBe(404);
  });
  it('keeps customer decks off public paths', async () => {
    expect(await uri('/cust-a/')).toBe('/hub/cust-a/index.html');
    expect(await uriWith('/cust-a/01-intro.html', OK)).toBe('/hub/cust-a/01-intro.html');
  });
  it('allows only pinned framework files at the deck root, after customer authentication', async () => {
    for (const file of ['theme.css', 'remarp.js', 'parts.html', 'contract.json', 'slide-renderer.js', 'export-utils.js']) {
      const path = '/_fw/4.0/' + file;
      expect(await uri('/vllm-on-eks' + path)).toBe('/decks/vllm-on-eks/v2-22222222' + path);
      expect(await uriWith('/acme/cust-a' + path, OK)).toBe('/decks/cust-a/v1-aaaaaaaa' + path);
      expect(await uriWith('/acme/cust-a' + path, BETA)).toBe('/hub/customer-gate.html');
      expect(await statusWith('/beta/cust-a' + path, BETA)).toBe(404);
    }
    for (const path of ['_fw/4.0/notes.md', '_fw/4.0/private.js', '_fw/4.0/.env', '_fw/4.0/%2e%2e/remarp.js',
      '_fw/4.1/theme.css', 'other/_fw/4.0/remarp.js', '%5ffw/4.0/remarp.js']) {
      expect(await status('/vllm-on-eks/' + path)).toBe(404);
      expect(await statusWith('/acme/cust-a/' + path, OK)).toBe(404);
    }
  });
  it('redirects an extensionless customer path first', async () => {
    expect(await redirect('/acme')).toEqual({ statusCode: 301, location: '/acme/' });
    expect(await redirect('/acme/cust-a')).toEqual({ statusCode: 301, location: '/acme/cust-a/' });
  });
  it('never reaches a deleted customer catalog without a c: key', async () => {
    const gone = { rp_c_zz_gone: { value: OK.rp_c_acme.value }, 'rp_c_zz-gone': { value: OK.rp_c_acme.value } };
    expect(await uri('/zz-gone/catalog.json')).toBe('/hub/zz-gone/catalog.json');
    expect(await uriWith('/zz-gone/catalog.json', gone)).toBe('/hub/zz-gone/catalog.json');
    expect(await uriWith('/zz-gone/catalog.json', OK)).toBe('/hub/zz-gone/catalog.json');
  });
  it('never reaches meta/customers from a public path', async () => {
    expect(await uri('/catalog.json')).toBe('/meta/catalog.json');
    expect(await uriWith('/catalog.json', OK)).toBe('/meta/catalog.json');
    expect(await uriWith('/meta/customers/acme/catalog.json', OK)).toBe('/hub/meta/customers/acme/catalog.json');
    expect(await uriWith('/customers/acme/catalog.json', OK)).toBe('/hub/customers/acme/catalog.json');
    expect(await uriWith('/catalog.json/customers/acme/catalog.json', OK)).toBe('/meta/catalog.json/customers/acme/catalog.json');
    expect(await uriWith('/sitemap.xml/customers/acme/catalog.json', OK)).toBe('/meta/sitemap.xml/customers/acme/catalog.json');
    expect(await statusWith('/catalog.json/..%2Fcustomers%2Facme%2Fcatalog.json', OK)).toBe(404);
  });
  it('matches the customer key raw, so encoded or case variants fall to the hub', async () => {
    expect(await uriWith('/%61cme/catalog.json', OK)).toBe('/hub/%61cme/catalog.json');
    expect(await uriWith('/ACME/catalog.json', OK)).toBe('/hub/ACME/catalog.json');
    expect(await uriWith('/acme%2Fcatalog.json', OK)).toBe('/hub/acme%2Fcatalog.json');
    expect(await uri('/acme/%63ust-a/x.html')).toBe('/hub/customer-gate.html');
    expect(await statusWith('/acme/%63ust-a/x.html', OK)).toBe(404);
  });
  it('falls to the hub when the customer key lookup fails', async () => {
    const h = new Function('cf', `${body}\nreturn handler;`)({
      kvs: () => ({
        get: async (k: string) => {
          if (k === 'acme') throw new Error('KVS unavailable');
          return KVS.get(k);
        },
      }),
    });
    const call = async (u: string) => (await h({ request: { uri: u, querystring: {}, headers: {}, cookies: OK } })).uri;
    expect(await call('/acme/catalog.json')).toBe('/hub/acme/catalog.json');
    expect(await call('/acme/cust-a/index.html')).toBe('/hub/acme/cust-a/index.html');
  });
  it('answers 404 for an undecodable path under a customer', async () => {
    expect(await statusWith('/acme/cust-a/x.html%FF', OK)).toBe(404);
    expect(await statusWith('/acme/common/x.css%FF', OK)).toBe(404);
    expect(await statusWith('/acme/catalog.json%FF', OK)).toBe(404);
    expect(await uri('/acme/cust-a/x.html%FF')).toBe('/hub/customer-gate.html');
  });
  it('compares only the first cookie value, exactly', async () => {
    expect(await uri('/acme/logo.json')).toBe('/hub/customer-gate.html');
    expect(await uriWith('/acme/logo.json', BETA)).toBe('/hub/customer-gate.html');
    expect(await uriWith('/beta/logo.json', OK)).toBe('/hub/customer-gate.html');
    expect(await uriWith('/beta/logo.json', BETA)).toBe('/meta/customers/beta/logo.json');
    expect(await uriWith('/acme/logo.json', OK)).toBe('/meta/customers/acme/logo.json');
    expect(await uri('/meta/customers/acme/logo.json')).toBe('/hub/meta/customers/acme/logo.json');
    const hash = OK.rp_c_acme.value;
    const dup = { rp_c_acme: { value: 'wrong', multiValue: [{ value: 'wrong' }, { value: hash }] } };
    expect(await uriWith('/acme/', dup)).toBe('/hub/customer-gate.html');
    expect(await uriWith('/acme/', { rp_c_acme: { value: hash.toUpperCase() } })).toBe('/hub/customer-gate.html');
  });
});
