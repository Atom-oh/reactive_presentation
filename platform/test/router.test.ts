import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('../lib/edge/router.js', import.meta.url), 'utf8');

const KVS = new Map<string, string>([
  ['common', 's'],
  ['CallOps', 's'],
  ['favicon.png', 's'],
  ['sitemap.xml', 'm'],
  ['catalog.json', 'm'],
  ['claude-code-fsi', 'd:v3-0a1b2c3d'],
  ['checkpointless-training', 'd:v1-11111111'],
  ['vllm-on-eks', 'd:v2-22222222'],
  ['weird', 'zzz'],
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

const run = (uri: string, querystring: Record<string, unknown> = {}) =>
  handler({ request: { uri, querystring, headers: {} } });
const uri = async (u: string) => (await run(u)).uri;
const redirect = async (u: string, qs?: Record<string, unknown>) => {
  const r = await run(u, qs);
  return { statusCode: r.statusCode, location: r.headers?.location?.value };
};
const status = async (u: string) => (await run(u)).statusCode;

describe('router', () => {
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
