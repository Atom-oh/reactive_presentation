// A deck's PDF is stored next to its files as <slug>.pdf, behind the same route and password as the deck.
// `entry` is /<slug>/... for a public deck and /<customer>/<slug>/... for a customer deck.
async function findDeckPDF(entry) {
  const { origin, pathname } = new URL(entry, location.href);
  if (origin !== location.origin) return null;
  const folders = pathname.split('/').slice(1, -1).slice(0, 2);
  for (; folders.length; folders.pop()) {
    const url = '/' + folders.join('/') + '/' + folders.at(-1) + '.pdf';
    const response = await fetch(url, { method: 'HEAD', cache: 'no-store' }).catch(() => null);
    // The password page also answers 200, as HTML.
    if (response?.ok && response.headers.get('content-type')?.startsWith('application/pdf')) return url;
  }
  return null;
}

window.sharePDF = async function sharePDF(entry) {
  // Browsers only allow a new window during the click itself, so open it before looking for the file.
  const preview = window.open('about:blank', '_blank');
  const file = await findDeckPDF(entry);
  if (!file) return printDeck(entry, preview);
  preview?.close();
  const link = document.createElement('a');
  link.href = file;
  link.download = '';
  document.body.append(link);
  link.click();
  link.remove();
};

// For decks without a stored PDF: open the browser's print dialog.
// Render only the same viewer URLs as the catalog, including the customer prefix.
async function printDeck(entry, preview) {
  if (!preview) return alert('팝업을 허용한 후 다시 시도해 주세요.');
  if (preview.closed) return;
  const output = preview.document;
  output.documentElement.lang = 'ko';
  output.title = '발표자료';
  const status = output.createElement('p');
  status.textContent = 'PDF를 준비하고 있습니다…';
  output.body.append(status);

  function style(doc, css) {
    const sheet = doc.createElement('style');
    sheet.textContent = css;
    doc.head.append(sheet);
  }

  style(output, `
    @page { size: 1920px 1080px; margin: 0 }
    body { margin: 0; font: 18px system-ui; background: #f5f6f8; color: #202124 }
    p { padding: 1rem; margin: 0 }
    iframe { display: block; width: 1920px; height: 1080px; border: 0; break-after: page }
    @media print { p { display: none } iframe:last-child { break-after: auto } }
  `);

  const source = output.createElement('iframe');
  source.style.cssText = 'position:fixed;left:-10000px;top:0;width:1920px;height:1080px;border:0';
  source.tabIndex = -1;
  source.setAttribute('aria-hidden', 'true');

  async function load(url) {
    // A frame's load event also fires for the platform's HTML error pages.
    const response = await fetch(url, { method: 'HEAD', cache: 'no-store', mode: 'same-origin' });
    if (!response.ok || !response.headers.get('content-type')?.includes('text/html')) throw Error();
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(reject, 45000);
      source.onload = () => {
        clearTimeout(timeout);
        resolve();
      };
      source.src = url;
      if (!source.isConnected) output.body.prepend(source);
    });
    if (preview.closed) throw Error();
    const doc = source.contentDocument;
    if (!doc || doc.querySelector('#gate-form')) throw Error();
    return doc;
  }

  const excluded = [
    'script', 'iframe', 'object', 'embed', 'form', 'input', 'textarea', 'button',
    '.rp-detail-store', '.rp-overlay-ui', '.rp-notes', '[data-notes]', '[data-rp-notes]',
    '.notes', '.speaker-notes', '.presenter-notes', '[data-private]', '[hidden]', '[data-speaker-notes]',
    '[data-hidden="true"]', '.is-skipped', '.canvas-controls', '.export-toolbar',
    '.slide-sidebar', '.nav-hint', '.progress-bar'
  ].join(',');

  // Each page keeps the original viewport, theme and relative asset paths.
  // Only the source frame runs the presentation runtime.
  async function page(doc, content, isSlide) {
    const frame = output.createElement('iframe');
    frame.sandbox = 'allow-same-origin';
    output.body.append(frame);
    const print = frame.contentDocument;
    print.documentElement.lang = doc.documentElement.lang || 'ko';
    print.documentElement.className = doc.documentElement.className;
    if (doc.documentElement.dataset.theme) print.documentElement.dataset.theme = doc.documentElement.dataset.theme;
    print.body.className = doc.body.className;
    print.body.classList.remove('sidebar-visible', 'overview-mode');
    const base = print.createElement('base');
    base.href = doc.baseURI;
    print.head.append(base);
    const styles = Array.from(doc.head.querySelectorAll('style,link[rel=stylesheet]'), node => {
      if (node.media.trim().toLowerCase() === 'print') return;
      const copy = print.importNode(node, true);
      const ready = copy.tagName === 'LINK' && new Promise((resolve, reject) => {
        const timeout = setTimeout(reject, 45000);
        copy.onload = copy.onerror = () => {
          clearTimeout(timeout);
          resolve();
        };
      });
      print.head.append(copy);
      return ready;
    });
    const copy = print.importNode(content, true);
    const canvases = content.querySelectorAll('canvas');
    copy.querySelectorAll('canvas').forEach((canvas, index) => {
      const bitmap = print.createElement('img');
      bitmap.className = canvas.className;
      bitmap.style.cssText = canvas.style.cssText;
      try {
        bitmap.src = canvases[index].toDataURL();
      } catch {
        // The browser forbids reading a canvas containing cross-origin pixels.
        const label = print.createElement('span');
        label.textContent = canvas.getAttribute('aria-label') || '외부 이미지가 포함된 그림은 원본에서 확인해 주세요.';
        canvas.replaceWith(label);
        return;
      }
      canvas.replaceWith(bitmap);
    });
    copy.querySelectorAll(excluded).forEach(node => node.remove());
    copy.querySelectorAll('img').forEach(image => image.loading = 'eager');
    if (isSlide) {
      let root = copy;
      for (let parent = content.parentElement; parent && parent !== doc.body; parent = parent.parentElement) {
        const wrapper = print.importNode(parent, false);
        wrapper.append(root);
        root = wrapper;
        if (parent.matches('.slide-deck')) break;
      }
      print.body.append(root);
    } else if (content === doc.body) {
      print.body.replaceChildren(...copy.childNodes);
    } else {
      print.body.append(copy);
    }
    // SVG anchors can carry both the current and legacy link attributes.
    print.body.querySelectorAll('a, area').forEach(link => {
      link.removeAttribute('href');
      link.removeAttributeNS('http://www.w3.org/1999/xlink', 'href');
    });
    style(print, `
      * { print-color-adjust: exact !important; animation: none !important; transition: none !important }
      html, body { margin: 0 !important; padding: 0 !important; display: block !important }
      body > .slide-deck { position: relative !important; inset: auto !important; width: 1920px !important;
        height: 1080px !important; max-width: none !important; max-height: none !important; margin: 0 !important; transform: none !important }
      .slide.active { position: absolute !important; inset: 0 !important; opacity: 1 !important; visibility: visible !important; break-after: auto !important }
      .fragment.visible:not(.fade-out) { opacity: 1 !important; visibility: visible !important }
    `);
    await Promise.all(styles);
    // A deck's own Ctrl+P rules often flatten the slide or switch to a
    // different color scheme. Preserve the screen design in this copy.
    for (const sheet of print.styleSheets) {
      if (sheet.href && new URL(sheet.href).origin !== location.origin) continue;
      let rules;
      try {
        rules = sheet.cssRules;
      } catch {
        continue; // A same-origin request can redirect to a font CDN.
      }
      for (const rule of rules) {
        if (rule.media?.mediaText === 'print') rule.media.mediaText = 'not all';
      }
    }
    await Promise.all([...print.images].map(image => image.decode().catch(() => {})));
    print.body.getBoundingClientRect();
    await print.fonts.ready;
    if (!isSlide) {
      frame.style.height = print.documentElement.scrollHeight + 'px';
    }
  }

  async function render(doc) {
    const selector = doc.querySelector('.slide-deck')
      ? '.slide-deck > .slide, .slide-deck > .rp-block > .slide'
      : '.slide, .rp-slide, [data-rp-slide], html[data-rp-web-slides] body > section';
    const slides = [...doc.querySelectorAll(selector)].filter(slide => !slide.closest(excluded));
    if (!slides.length) {
      if (doc.querySelector(selector)) return;
      const main = doc.querySelector('main, article') || doc.body;
      if ((!main.innerText.trim() && !main.querySelector('img, canvas')) || main.closest(excluded)) throw Error();
      await page(doc, main, false);
      return;
    }
    // Finalize all steps together so animation time does not grow per slide.
    for (const slide of slides) {
      slide.classList.remove('entering', 'leaving');
      slide.classList.add('active');
      slide.querySelectorAll('.fragment').forEach(item => item.classList.add('visible'));
      if (typeof slide.__canvasStep === 'function') {
        // Older blocks have no canvasMaxStep. Bound custom handlers that never return false.
        for (let i = 0; i < 100; i++) {
          if (slide.__canvasStep('next') === false) break;
        }
      }
    }
    await doc.fonts.ready;
    doc.defaultView.ReactiveFit?.fitAll({ force: true });
    if (slides.some(slide => slide.querySelector('canvas'))) {
      // The longest step in the published IAM diagrams lasts 3.2 seconds.
      await new Promise(resolve => setTimeout(resolve, 4200));
    }
    for (const slide of slides) {
      if (preview.closed) throw Error();
      await page(doc, slide, true);
      status.textContent = (output.querySelectorAll('iframe').length - 1) + '장 준비 완료…';
    }
  }

  try {
    const url = new URL(entry, location.href);
    if (url.origin !== location.origin) throw Error();
    url.hash = url.search = '';
    const doc = await load(url);
    output.title = doc.title.trim() || output.title;
    const directory = new URL('.', url).href;
    const blocks = new Set();
    if (!doc.querySelector('.slide')) {
      for (const link of doc.querySelectorAll('a.block-card, a.block-link, .doc-content a.card[href]')) {
        if (!link.closest(excluded) && link.href.startsWith(directory) && link.pathname.endsWith('.html')) blocks.add(link.href);
      }
    }
    if (blocks.size) {
      for (const block of blocks) await render(await load(block));
    } else {
      await render(doc);
    }
    source.remove();
    if (!output.querySelector('iframe')) throw Error();
    status.textContent = '인쇄 대상에서 ‘PDF로 저장’을 선택하세요.';
    preview.print();
  } catch {
    if (!preview.closed) {
      output.body.replaceChildren(status);
      status.textContent = 'PDF를 준비하지 못했습니다. 자료 접근 권한을 확인한 후 다시 시도해 주세요.';
    }
  } finally {
    source.remove();
  }
}
