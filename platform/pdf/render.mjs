// Renders a published deck to one PDF: one page per slide, as the slide looks once its fragments have played.
// The live deck is printed slide by slide instead of a copy of its DOM, so its own runtime, styles and
// widgets decide what a page looks like.
import { PDFDocument, PDFName } from 'pdf-lib';

const WIDTH = 1920;
const HEIGHT = 1080;
const LOAD_TIMEOUT = 60_000;
// Entry animations and count-ups; the longest canvas step in the published decks lasts 3.2 seconds.
const SETTLE_MS = 1_500;
const CANVAS_SETTLE_MS = 4_200;

// Decks run arbitrary scripts here. They reach their own files and these font and library CDNs, nothing else:
// no analytics hits, no internal addresses, nowhere to send a customer deck.
const CDN_HOSTS = new Set([
  'fonts.googleapis.com', 'fonts.gstatic.com', 'cdn.jsdelivr.net', 'cdnjs.cloudflare.com', 'unpkg.com',
]);

/** Runs in the page before any deck script. */
function installHelpers() {
  let framework;
  // First DOMContentLoaded listener: SlideFramework is defined by now and shows its first slide right after.
  document.addEventListener('DOMContentLoaded', () => {
    if (typeof SlideFramework === 'undefined') return;
    const show = SlideFramework.prototype.showSlide;
    SlideFramework.prototype.showSlide = function (...args) {
      framework = this;
      return show.apply(this, args);
    };
  });

  const PRIVATE = '.notes, .speaker-notes, .presenter-notes, .rp-notes, .rp-detail-store, [data-private], [data-speaker-notes]';
  const HIDDEN_SLIDE = '[data-hidden="true"], [hidden], .is-skipped, [data-private]';
  const DECK_PARTS = '.slide, .rp-block, .slide-footer, .slide-logo, .slide-number, .slide-counter, .slide-ref, .slide-refs';
  let slides = [];

  window.__remarpPdf = {
    /** Finds the slides, and removes the viewer's own controls around them. Returns the slide indexes to print. */
    prepare() {
      const selector = document.querySelector('.slide-deck')
        ? '.slide-deck > .slide, .slide-deck > .rp-block > .slide'
        : '.slide, .rp-slide, [data-rp-slide], html[data-rp-web-slides] body > section';
      slides = framework?.slides?.length ? [...framework.slides] : [...document.querySelectorAll(selector)];
      if (!slides.length) return [];

      const style = document.createElement('style');
      style.textContent = `
        ${PRIVATE}, .rp-save-pdf { display: none !important }
        .canvas-controls, input, textarea { visibility: hidden !important }
        [data-pdf-hidden] { display: none !important }`;
      document.head.append(style);
      // The framework scales the deck around its thumbnail sidebar until told that it is gone.
      framework?.hideSidebar?.();
      document.body.classList.remove('sidebar-visible', 'overview-mode');
      const deck = document.querySelector('.slide-deck');
      if (deck) {
        for (const child of deck.children) if (!child.matches(DECK_PARTS)) child.dataset.pdfHidden = '';
        for (let node = deck; node !== document.body; node = node.parentElement) {
          for (const sibling of node.parentElement.children) {
            if (sibling !== node && !sibling.matches('style, link, script')) sibling.dataset.pdfHidden = '';
          }
        }
      }
      window.dispatchEvent(new Event('resize'));
      return slides.map((slide, index) => index)
        .filter(index => !slides[index].closest(HIDDEN_SLIDE) && !framework?.isHidden?.(index));
    },

    /** Shows one slide with every fragment and canvas step played. Click-to-explore widgets keep their opening state. */
    show(index) {
      const slide = slides[index];
      if (framework) {
        framework.transitioning = false;
        framework.showSlide(index, false);
      } else {
        for (const other of slides) other.classList.toggle('active', other === slide);
      }
      slide.classList.remove('entering', 'leaving');
      for (const item of slide.querySelectorAll('.fragment')) item.classList.add('visible');
      if (typeof slide.__canvasStep === 'function') {
        // Older blocks have no step count. Bound custom handlers that never return false.
        for (let i = 0; i < 100 && slide.__canvasStep('next') !== false; i++);
      }
      window.ReactiveFit?.fitSlide?.(slide);
      return !!slide.querySelector('canvas');
    },

    /** Finishes entry animations and waits for the fonts and images this slide brought in. */
    async settle() {
      for (const animation of document.getAnimations()) {
        if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
      }
      const images = [...document.images].filter(image => image.getClientRects().length);
      for (const image of images) image.loading = 'eager';
      await Promise.all(images.map(image => image.decode().catch(() => {})));
      await document.fonts.ready;
    },

    /** The block pages a table of contents links to, in order. */
    blocks() {
      const directory = new URL('.', location.href).href;
      const links = document.querySelectorAll('a.block-card, a.block-link, .doc-content a.card[href]');
      return [...new Set([...links]
        .filter(link => link.href.startsWith(directory) && link.pathname.endsWith('.html'))
        .map(link => link.origin + link.pathname))];
    },
  };
}

/**
 * A file outside the deck, such as the shared logo or an image of another deck. It comes from the public site
 * without a cookie, so a password deck's file is never included.
 */
export async function loadPublic(site, pathname) {
  const url = new URL(site);
  url.pathname = pathname; // never the host: `//other.example/x` is a valid path in a deck
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(LOAD_TIMEOUT) }).catch(() => null);
  if (!response?.ok) return null;
  return { body: Buffer.from(await response.arrayBuffer()), contentType: response.headers.get('content-type') ?? undefined };
}

/** A stray `%` in a file name is not an encoding; such a path is looked up as it is. */
function decodePath(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

async function openPage(context, url) {
  const page = await context.newPage();
  await page.emulateMedia({ media: 'screen' });
  const response = await page.goto(url, { waitUntil: 'load', timeout: LOAD_TIMEOUT });
  if (!response?.ok()) throw new Error(`${new URL(url).pathname} answered ${response?.status()}`);
  await page.evaluate(() => document.fonts.ready.then(() => {}));
  return page;
}

/**
 * `load(pathname)` returns `{ body, contentType }` for a file of this deck, or null. `entry` is the URL of the
 * deck's first page; its origin is never contacted over the network.
 */
export async function renderDeck(browser, { entry, load }) {
  const { origin } = new URL(entry);
  const context = await browser.newContext({
    viewport: { width: WIDTH, height: HEIGHT },
    deviceScaleFactor: 2, // canvases keep their detail when a page is enlarged
    serviceWorkers: 'block',
    locale: 'ko-KR',
    timezoneId: 'Asia/Seoul',
  });
  const missing = new Set();
  const blocked = new Set();
  try {
    await context.addInitScript(installHelpers);
    await context.routeWebSocket(/.*/, socket => socket.close());
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) {
        if (url.protocol === 'https:' && CDN_HOSTS.has(url.hostname)) return route.continue();
        blocked.add(url.hostname);
        return route.abort();
      }
      const file = await load(decodePath(url.pathname));
      if (file) return route.fulfill({ status: 200, contentType: file.contentType, body: file.body });
      missing.add(url.pathname);
      return route.fulfill({ status: 404, contentType: 'text/plain', body: '' });
    });

    const output = await PDFDocument.create();
    async function append(bytes) {
      const source = await PDFDocument.load(bytes);
      // Links can name internal or customer addresses; the page keeps only their text.
      for (const page of source.getPages()) page.node.delete(PDFName.of('Annots'));
      for (const page of await output.copyPages(source, source.getPageIndices())) output.addPage(page);
    }

    async function printSlides(page) {
      const indexes = await page.evaluate(() => window.__remarpPdf.prepare());
      for (const index of indexes) {
        const hasCanvas = await page.evaluate(i => window.__remarpPdf.show(i), index);
        await page.waitForTimeout(hasCanvas ? CANVAS_SETTLE_MS : SETTLE_MS);
        await page.evaluate(() => window.__remarpPdf.settle());
        await append(await page.pdf({ width: `${WIDTH}px`, height: `${HEIGHT}px`, printBackground: true, pageRanges: '1' }));
      }
      return indexes.length;
    }

    async function printDocument(page) {
      await page.evaluate(() => window.__remarpPdf.settle());
      await append(await page.pdf({ width: `${WIDTH}px`, height: `${HEIGHT}px`, printBackground: true }));
    }

    const first = await openPage(context, entry);
    const title = (await first.title()).trim();
    const blocks = (await first.locator('.slide').count()) ? [] : await first.evaluate(() => window.__remarpPdf.blocks());
    if (!blocks.length) {
      if (!(await printSlides(first))) await printDocument(first);
    }
    await first.close();
    for (const block of blocks) {
      const page = await openPage(context, block);
      if (!(await printSlides(page))) await printDocument(page);
      await page.close();
    }
    if (!output.getPageCount()) throw new Error('the deck has no visible slide');

    if (title) output.setTitle(title, { showInWindowTitleBar: true });
    output.setLanguage('ko');
    output.setProducer('Remarp');
    return {
      pdf: Buffer.from(await output.save()),
      pages: output.getPageCount(),
      missing: [...missing],
      blocked: [...blocked],
    };
  } finally {
    await context.close();
  }
}
