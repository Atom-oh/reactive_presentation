import { describe, expect, it } from 'vitest';
import { buildSitemap } from '../api/src/sitemap.js';

const BASE = 'https://presentation.atomai.click';
const locs = (xml: string) => [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);

describe('buildSitemap', () => {
  it('lists only the root when there are no decks', () => {
    const xml = buildSitemap([], BASE);
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
    expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    expect(locs(xml)).toEqual([`${BASE}/`]);
  });

  it('lists a folder URL per deck, sorted by slug, root first', () => {
    const xml = buildSitemap(
      [
        { slug: 'zeta', entry: 'index.html' },
        { slug: 'alpha', entry: 'toc.html' },
        { slug: 'checkpointless-training', entry: 'docs/index.html' },
      ],
      BASE,
    );
    expect(locs(xml)).toEqual([
      `${BASE}/`,
      `${BASE}/alpha/`,
      `${BASE}/checkpointless-training/docs/`,
      `${BASE}/zeta/`,
    ]);
  });

  it('trims a trailing slash from the base URL', () => {
    expect(locs(buildSitemap([{ slug: 'a1', entry: 'index.html' }], `${BASE}/`))).toEqual([`${BASE}/`, `${BASE}/a1/`]);
  });

  it('percent-encodes entry directory segments and XML-escapes the result', () => {
    const xml = buildSitemap([{ slug: 'a1', entry: '소개 & 개요/index.html' }], BASE);
    expect(locs(xml)).toEqual([`${BASE}/`, `${BASE}/a1/${encodeURIComponent('소개 & 개요')}/`]);
    expect(xml).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;)/);
  });
});
