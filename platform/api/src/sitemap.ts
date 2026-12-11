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
