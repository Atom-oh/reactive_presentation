import { PutObjectCommand } from '@aws-sdk/client-s3';
import { s3 } from './aws-clients.js';
import { requiredEnv } from './env.js';
import { listDecks } from './store.js';

const DEFAULT_BASE_URL = 'https://presentation.atomai.click';

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const xmlEscape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c] ?? c);

/** The root plus one folder URL per deck: the folder holding its entry page. */
export function buildSitemap(decks: { slug: string; entry: string }[], baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const urls = [
    `${base}/`,
    ...[...decks]
      .sort((a, b) => byCodeUnit(a.slug, b.slug))
      .map((d) => {
        const dir = d.entry.slice(0, Math.max(0, d.entry.lastIndexOf('/')));
        return `${base}/${d.slug}/${dir === '' ? '' : `${dir.split('/').map(encodeURIComponent).join('/')}/`}`;
      }),
  ];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map((u) => `  <url><loc>${xmlEscape(u)}</loc></url>`),
    '</urlset>',
    '',
  ].join('\n');
}

/** Rewrites `meta/sitemap.xml` from the live decks (a head version, not deleted or taken down). */
export async function publishSitemap(): Promise<void> {
  const decks = (await listDecks()).filter((d) => d.headVid);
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
