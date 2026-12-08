import { describe, expect, it } from 'vitest';
import { contentTypeFor } from '../api/src/content-type.js';

describe('contentTypeFor', () => {
  it.each([
    ['index.html', 'text/html; charset=utf-8'],
    ['common/theme.css', 'text/css; charset=utf-8'],
    ['common/slide-framework.js', 'application/javascript; charset=utf-8'],
    ['data/x.json', 'application/json; charset=utf-8'],
    ['run.sh', 'application/x-sh'],
    ['media/a.webm', 'video/webm'],
    ['onto/a.ttl', 'text/turtle; charset=utf-8'],
    ['data/a.csv', 'text/csv; charset=utf-8'],
    ['img/a.svg', 'image/svg+xml'],
    ['img/a.png', 'image/png'],
    ['img/a.jpg', 'image/jpeg'],
    ['img/a.jpeg', 'image/jpeg'],
    ['img/a.gif', 'image/gif'],
    ['img/a.webp', 'image/webp'],
    ['media/a.mp4', 'video/mp4'],
    ['fonts/a.woff2', 'font/woff2'],
    ['a.pdf', 'application/pdf'],
    ['sitemap.xml', 'application/xml'],
    ['notes.txt', 'text/plain; charset=utf-8'],
    ['_presentation.md', 'text/markdown; charset=utf-8'],
  ])('%s → %s', (path, type) => {
    expect(contentTypeFor(path)).toBe(type);
  });

  it('ignores extension case', () => {
    expect(contentTypeFor('IMG/A.PNG')).toBe('image/png');
  });

  it.each(['Makefile', 'arch.drawio', 'a.bin', 'dir.html/file', '.html.bak', 'x.'])('%s → application/octet-stream', (path) => {
    expect(contentTypeFor(path)).toBe('application/octet-stream');
  });
});
