import { PutObjectCommand } from '@aws-sdk/client-s3';
import { s3 } from './aws-clients.js';
import { requiredEnv } from './env.js';
import { readManifest } from './manifest.js';
import { mapLimit } from './map-limit.js';
import { listDecks } from './store.js';

const DEFAULT_BASE_URL = 'https://presentation.atomai.click';

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const xmlEscape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c] ?? c);

/** The deck pages a sitemap lists: top-level `*.html` plus `docs/index.html`. */
export function sitemapPaths(paths: string[]): string[] {
  return paths.filter((p) => (!p.includes('/') && p.endsWith('.html')) || p === 'docs/index.html').sort(byCodeUnit);
}

export function buildSitemap(decks: { slug: string; htmlPaths: string[] }[], baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const urls = [...decks]
    .sort((a, b) => byCodeUnit(a.slug, b.slug))
    .flatMap((d) =>
      [...d.htmlPaths]
        .sort(byCodeUnit)
        .map((p) => `${base}/${d.slug}/${p.split('/').map(encodeURIComponent).join('/')}`),
    );
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map((u) => `  <url><loc>${xmlEscape(u)}</loc></url>`),
    '</urlset>',
    '',
  ].join('\n');
}

/** Rewrites `meta/sitemap.xml` from every live deck's head manifest. */
export async function publishSitemap(): Promise<void> {
  const heads = (await listDecks()).flatMap((d) => (d.headVid ? [{ slug: d.slug, vid: d.headVid }] : []));
  const decks = await mapLimit(heads, 8, async ({ slug, vid }) => ({
    slug,
    htmlPaths: sitemapPaths((await readManifest(slug, vid)).map((e) => e.path)),
  }));
  await s3().send(
    new PutObjectCommand({
      Bucket: requiredEnv('BUCKET'),
      Key: 'meta/sitemap.xml',
      Body: buildSitemap(decks, process.env.BASE_URL || DEFAULT_BASE_URL),
      ContentType: 'application/xml',
      CacheControl: 'public, max-age=300',
    }),
  );
}
