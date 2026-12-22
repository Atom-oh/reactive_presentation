// node --test render.test.mjs   (after npm ci; CHROMIUM: path of a Chromium binary, unless playwright-core has installed its own)
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { inflateSync } from 'node:zlib';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { chromium } from 'playwright-core';
import { loadPublic, renderDeck } from './render.mjs';

const SITE = 'https://deck.test';
const color = value => `<div style="position:absolute;inset:0;background:${value}"></div>`;
const DECK = `<!doctype html><html lang="ko"><meta charset="utf-8"><title>테스트 덱</title>
<style>.slide { display: none; position: absolute; inset: 0 } .slide.active { display: block }
.fragment { opacity: 0 } .fragment.visible { opacity: 1 }</style>
<div class="slide-deck">
  <section class="slide active"><a href="https://internal.example/">링크</a><aside class="notes">${color('rgb(255,0,0)')}</aside>
    <div class="fragment">${color('rgb(0,255,0)')}</div></section>
  <section class="slide" data-hidden="true">${color('rgb(255,0,0)')}</section>
  <section class="slide" id="steps"><img src="/common/logo.svg"><img src="100%.png"><img src="https://tracker.example/pixel.png"></section>
</div>
<script>
  let step = 0;
  document.querySelector('#steps').__canvasStep = () => {
    if (step === 3) return false;
    if (++step === 3) document.querySelector('#steps').insertAdjacentHTML('beforeend', ${JSON.stringify(color('rgb(0,0,255)'))});
  };
</script></html>`;
const page = body => ({ contentType: 'text/html; charset=utf-8', body: Buffer.from(body) });

let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined }); });
after(() => browser.close());

const render = (files, entry) => renderDeck(browser, { entry: SITE + entry, load: async path => files[path] ?? null });

/** The fill colours each page's content sets, as "r g b". */
async function fills(pdf) {
  const document = await PDFDocument.load(pdf);
  return document.getPages().map(({ node }) => {
    assert.equal(node.get(PDFName.of('Annots')), undefined, 'links are removed');
    const contents = node.Contents();
    const streams = contents instanceof PDFRawStream ? [contents] : contents.asArray().map(ref => document.context.lookup(ref));
    const text = streams.map(stream => inflateSync(stream.contents).toString('latin1')).join('\n');
    return new Set([...text.matchAll(/([\d.]+ [\d.]+ [\d.]+) rg/g)].map(match => match[1]));
  });
}

test('prints visible slides in their final state, without notes or links', async () => {
  const logo = { contentType: 'image/svg+xml', body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>') };
  const result = await render({ '/deck/index.html': page(DECK), '/common/logo.svg': logo }, '/deck/index.html');
  assert.equal(result.pages, 2);
  const [first, second] = await fills(result.pdf);
  assert.ok(first.has('0 1 0'), 'the fragment is shown');
  assert.ok(second.has('0 0 1'), 'every canvas step has played');
  assert.ok(!first.has('1 0 0') && !second.has('1 0 0'), 'notes and hidden slides stay out');
  assert.deepEqual(result.missing, ['/deck/100%.png']);
  assert.deepEqual(result.blocked, ['tracker.example']);
  assert.equal((await PDFDocument.load(result.pdf)).getTitle(), '테스트 덱');
});

test('follows the blocks of a table of contents', async () => {
  const toc = page('<a class="block-card" href="1.html">1</a><a class="block-card" href="2.html">2</a><a class="block-card" href="/other/">x</a>');
  const result = await render({ '/deck/toc.html': toc, '/deck/1.html': page(DECK), '/deck/2.html': page(DECK) }, '/deck/toc.html');
  assert.equal(result.pages, 4);
});

test('reads shared files from the public site only', async t => {
  const fetched = t.mock.method(globalThis, 'fetch', async () => new Response('x', { headers: { 'content-type': 'image/png' } }));
  for (const path of ['/common/logo.png', '//other.example/x', '/\\\\other.example/x', '/a?b#c']) await loadPublic(SITE, path);
  assert.deepEqual(fetched.mock.calls.map(call => String(call.arguments[0])), [
    `${SITE}/common/logo.png`, `${SITE}//other.example/x`, `${SITE}///other.example/x`, `${SITE}/a%3Fb%23c`,
  ]);
});

test('fails instead of storing a PDF of a missing page', async () => {
  await assert.rejects(render({}, '/deck/index.html'), /answered 404/);
});
