import { describe, expect, it } from 'vitest';
import { buildSitemap, sitemapPaths } from '../api/src/sitemap.js';

const BASE = 'https://presentation.atomai.click';
const locs = (xml: string) => [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);

describe('buildSitemap', () => {
  it('lists absolute URLs sorted', () => {
    const xml = buildSitemap(
      [
        { slug: 'zeta', htmlPaths: ['index.html'] },
        { slug: 'alpha', htmlPaths: ['02-b.html', 'index.html', '01-a.html'] },
      ],
      BASE,
    );
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
    expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    expect(locs(xml)).toEqual([
      `${BASE}/alpha/01-a.html`,
      `${BASE}/alpha/02-b.html`,
      `${BASE}/alpha/index.html`,
      `${BASE}/zeta/index.html`,
    ]);
  });

  it('trims a trailing slash from the base URL', () => {
    expect(locs(buildSitemap([{ slug: 'a1', htmlPaths: ['index.html'] }], `${BASE}/`))).toEqual([`${BASE}/a1/index.html`]);
  });

  it('percent-encodes path segments and XML-escapes the result', () => {
    const xml = buildSitemap([{ slug: 'a1', htmlPaths: ['소개 & 개요.html', 'docs/index.html'] }], BASE);
    expect(locs(xml)).toEqual([
      `${BASE}/a1/docs/index.html`,
      `${BASE}/a1/${encodeURIComponent('소개 & 개요.html')}`,
    ]);
    expect(xml).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;)/);
  });

  it('writes an empty urlset when there are no decks', () => {
    expect(locs(buildSitemap([], BASE))).toEqual([]);
  });
});

describe('sitemapPaths', () => {
  it('keeps top-level html files plus docs/index.html', () => {
    expect(
      sitemapPaths(['index.html', '01-a.html', 'common/theme.css', 'blocks/x.html', 'docs/index.html', 'docs/a.html', 'a.md']),
    ).toEqual(['01-a.html', 'docs/index.html', 'index.html']);
  });
});
