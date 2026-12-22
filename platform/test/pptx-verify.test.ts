import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkPage, checkSvg } from '../api/src/pptx/verify.js';

// The real converter, on a synthetic deck: what it writes must pass, or nobody could publish.
const pptx = fileURLToPath(new URL('../pptx', import.meta.url));
const folder = mkdtempSync(join(tmpdir(), 'remarp-verify-'));
let html: string;
beforeAll(() => {
  execFileSync('python3', ['-B', '-c', `
import sys, pathlib
sys.path[:0] = [${JSON.stringify(pptx)}, ${JSON.stringify(pptx + '/tests')}]
import fixture
from worker import build, convert, intake
f = pathlib.Path(sys.argv[1])
slides = [*fixture.DEMO, {"lines": ["제목", "본문"], "extra": fixture.SHAPES}]
fixture.write(f / "in.pptx", slides)
intake.main({"folder": str(f)}); convert.main({"folder": str(f), "title": 'A & B <"이름">'})
(f / "originals").mkdir(); (f / "originals/2.jpg").write_bytes(b"\\xff\\xd8x")
build.main({"folder": str(f), "pictures": [2]})
`, folder]);
  html = readFileSync(join(folder, 'site/index.html'), 'utf8');
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe('converted deck', () => {
  it('accepts what the converter writes, and names its pictures', () => {
    const images = checkPage(html);
    expect([...images].map(name => name.slice('images/'.length)).sort()).toEqual(readdirSync(join(folder, 'site/images')).sort());
    expect(html).toMatch(/<svg[\s\S]*<table class="doc-table"/);
    expect(html).toContain('linearGradient');
  });

  it.each([
    ['a script', '<script>alert(1)</script>'],
    ['a second framework tag', '<script src="_fw/4.0/remarp.js"></script>'],
    ['an event handler', '<img src="images/x.png" onerror="alert(1)">'],
    ['an unquoted attribute', '<p onclick=alert(1)>x</p>'],
    ['a script link', '<svg><path d="M0 0" href="javascript:alert(1)"></path></svg>'],
    ['an SVG that brings HTML back', '<svg><foreignObject><p>x</p></foreignObject></svg>'],
    ['a frame', '<iframe srcdoc="x"></iframe>'],
    ['a comment', '<!-- x -->'],
    ['a picture from elsewhere', '<img src="https://example.com/x.png">'],
    ['a picture outside the folder', '<img src="images/../../other/x.png">'],
    ['a style that loads', '<p style="background:url(https://example.com/x)">x</p>'],
    ['a style that hides a load in an entity', '<p style="background:&#117;rl(https://example.com/x)">x</p>'],
    ['a style that hides a load in an escape', '<p style="background:\\75rl(https://example.com/x)">x</p>'],
    ['a fill that loads', '<svg><path fill="url(https://example.com/x)"></path></svg>'],
    ['a fill that hides a load in an entity', '<svg><path fill="&#117;rl(https://example.com/x)"></path></svg>'],
    ['a fill that hides a load in an escape', '<svg><path fill="\\75rl(https://example.com/x)"></path></svg>'],
    ['speaker notes', '<aside class="notes">x</aside>'],
    ['speaker notes under another tag', '<div class="notes">x</div>'],
    ['an attribute the runtime could read', '<div data-src="x"></div>'],
    ['a form', '<form action="https://example.com"></form>'],
    ['a lone angle bracket', '1 < 2'],
  ])('refuses %s', (_name, markup) => {
    expect(() => checkPage(html.replace('</section>', `${markup}</section>`))).toThrow(/refused/);
  });

  it('refuses another head, and markup in the title', () => {
    expect(() => checkPage(html.replace('<head>', '<head><base href="https://example.com/">'))).toThrow(/refused/);
    expect(() => checkPage(html.replace('padding:0;', 'background:url(//example.com/x);'))).toThrow(/refused/);
    expect(() => checkPage(html.replace(/<title>[^<]*/, '<title>&lt;img src=x onerror=alert(1)&gt;'))).toThrow(/refused/);
  });

  it('checks SVG files', () => {
    const svg = (inner: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1">${inner}</svg>`;
    checkSvg(svg('<style>.a{fill:#fff}</style><defs><linearGradient id="g"></linearGradient></defs><path class="a" d="M0 0" fill="url(#g)"></path>'));
    for (const inner of ['<script>1</script>', '<path onload="1"></path>', '<style>@import "x"</style>', '<style>a{fill:url(http://x)}</style>',
      '<a href="https://example.com"></a>', '<image href="x"></image>', '<path fill="url(http://x)"></path>',
      '<path fill="&#117;rl(http://x)"></path>', '<path fill="\\75rl(http://x)"></path>', '<path clip-path="&#x75;rl(http://x)"></path>']) {
      expect(() => checkSvg(svg(inner)), inner).toThrow(/refused/);
    }
    expect(() => checkSvg('<html></html>')).toThrow(/refused/);
  });
});
