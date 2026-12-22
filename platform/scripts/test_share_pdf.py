"""Chromium regression tests for the shared PDF viewer. See platform/README.md."""
import functools
import http.server
import shutil
import tempfile
import threading
import unittest
from pathlib import Path

import fitz
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
CUSTOMER = ROOT / 'platform/lib/customer-pages'
DECK = """<!doctype html><html lang="ko"><meta charset="utf-8"><title>테스트 자료</title>
<style>
.fragment { opacity: 0 }
.fragment.fade-out.visible { opacity: 0 }
</style>
<link rel="stylesheet" media="print" href="/print.css">
<div class="slide-deck"><div class="rp-block">
<section class="slide">
  <aside class="notes">PRIVATE-NOTE</aside>
  <template class="notes">PRIVATE-TEMPLATE</template>
  <span data-private>PRIVATE-DATA</span>
  <span data-speaker-notes>PRIVATE-SPEAKER</span>
  <input type="password">
  <span class="fragment">FINAL</span><span class="fragment fade-out">GONE</span>
  <a href="https://example.org/link">HTML</a>
  <svg width="120" height="40"><a xlink:href="https://example.org/svg"><text y="20">SVG</text></a></svg>
  <map name="links"><area href="https://example.org/area"></map>
</section>
<section class="slide" data-hidden="true">PRIVATE-SLIDE</section>
<section class="slide">END</section>
</div></div><script src="/viewer.js"></script></html>"""


class SharePDFTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        directory = tempfile.TemporaryDirectory()
        cls.addClassCleanup(directory.cleanup)
        root = Path(directory.name)
        (root / 'common').mkdir()
        shutil.copy(ROOT / 'common/share-pdf.js', root / 'common')
        shutil.copy(ROOT / 'platform/api/src/mobile-viewer.js.txt', root / 'viewer.js')
        shutil.copy(ROOT / 'index.html', root)
        (root / 'print.css').write_text('body { display:none !important }')
        (root / 'catalog.json').write_text('[{"slug":"deck","entry":"index.html"}]')
        (root / 'deck').mkdir()
        (root / 'deck/index.html').write_text(DECK, encoding='utf-8')
        (root / 'customer').mkdir()
        shutil.copy(CUSTOMER / 'customer.html', root / 'customer/index.html')
        shutil.copy(root / 'catalog.json', root / 'customer')
        shutil.copy(CUSTOMER / 'customer-gate.html', root / 'gate.html')
        # A public deck, a nested entry page, and a customer deck with stored PDFs.
        for folder in ['ready', 'ready/docs', 'customer/ready']:
            (root / folder).mkdir()
            (root / folder / 'index.html').write_text(DECK, encoding='utf-8')
        (root / 'ready/ready.pdf').write_bytes(b'%PDF-public')
        (root / 'customer/ready/ready.pdf').write_bytes(b'%PDF-customer')
        (root / 'toc.html').write_text(
            '<a class="block-link" href="deck/index.html">1</a><a class="block-link" href="gate.html">2</a>')
        handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=root)
        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
        cls.addClassCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        cls.addClassCleanup(server.shutdown)
        cls.base = f'http://127.0.0.1:{server.server_port}'
        playwright = sync_playwright().start()
        cls.addClassCleanup(playwright.stop)
        cls.browser = playwright.chromium.launch()
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        self.context = self.browser.new_context()
        self.addCleanup(self.context.close)
        self.page = self.context.new_page()
        self.page.set_default_timeout(5000)
        self.page.goto(self.base + '/deck/')
        self.page.wait_for_function("typeof sharePDF === 'function'")
        # Observe the native print request, then inspect the same preview via Chromium's PDF API.
        self.page.evaluate("""() => {
          const open = window.open.bind(window);
          window.open = (...args) => {
            const popup = open(...args);
            popup.print = () => { popup.printed = true };
            return popup;
          };
        }""")

    def test_print_visible_content_and_release_button_focus(self):
        with self.page.expect_popup() as opened:
            self.page.locator('.rp-save-pdf').click()
        popup = opened.value
        popup.wait_for_function('window.printed')
        self.assertEqual(popup.title(), '테스트 자료')
        self.assertEqual(len(popup.frames) - 1, 2)
        for frame in popup.frames[1:]:
            self.assertNotIn('PRIVATE', frame.content())
            self.assertEqual(frame.locator('a, area').evaluate_all(
                "links => links.filter(a => a.hasAttribute('href') || a.hasAttribute('xlink:href')).length"), 0)
        with fitz.open(stream=popup.pdf(prefer_css_page_size=True), filetype='pdf') as pdf:
            self.assertEqual(len(pdf), 2)
            self.assertIn('FINAL', pdf[0].get_text())
            self.assertNotIn('GONE', pdf[0].get_text())
            self.assertIn('END', pdf[1].get_text())
            for page in pdf:
                self.assertNotIn('PRIVATE', page.get_text())
                self.assertFalse(page.get_links())
        popup.close()
        self.page.keyboard.press('ArrowRight')
        button = self.page.locator('.rp-save-pdf')
        self.assertFalse(button.evaluate('b => b === document.activeElement'))
        self.assertEqual(button.evaluate('b => getComputedStyle(b).opacity'), '0')
        self.page.evaluate("() => { window.open = () => { window.reopened = true }; }")
        self.page.keyboard.press('Enter')
        self.assertFalse(self.page.evaluate('window.reopened'))

    def test_stored_pdf_downloads_and_closes_the_window(self):
        for path, body in [('/ready/', b'%PDF-public'), ('/ready/docs/index.html', b'%PDF-public'),
                           ('/customer/ready/', b'%PDF-customer')]:
            with self.subTest(path=path), self.page.expect_download() as download:
                self.page.evaluate('path => sharePDF(path)', path)
            self.assertEqual(download.value.suggested_filename, 'ready.pdf')
            self.assertEqual(Path(download.value.path()).read_bytes(), body)
            self.assertEqual(self.context.pages, [self.page])
        self.page.route('**/catalog.json', lambda route: route.fulfill(json=[{'slug': 'ready', 'entry': 'index.html'}]))
        self.page.goto(self.base + '/customer/')
        with self.page.expect_download() as download:
            self.page.get_by_text('PDF로 저장', exact=True).click()
        self.assertEqual(Path(download.value.path()).read_bytes(), b'%PDF-customer')
        self.assertEqual(self.context.pages, [self.page])

    def test_stored_pdf_downloads_with_popups_blocked(self):
        self.page.evaluate("() => { window.open = () => null }")
        with self.page.expect_download() as download:
            self.page.evaluate("() => { sharePDF('/ready/') }")
        self.assertEqual(Path(download.value.path()).read_bytes(), b'%PDF-public')

    def test_print_window_opens_before_the_lookup_answers(self):
        lookups = []
        self.page.route('**/deck.pdf', lambda route: lookups.append(route))
        with self.page.expect_popup() as opened:
            self.page.locator('.rp-save-pdf').click()
        self.page.wait_for_timeout(100)
        self.assertEqual(len(lookups), 1)
        lookups[0].fulfill(status=404)
        opened.value.wait_for_function('window.printed')
        opened.value.close()

    def test_password_page_is_never_saved_as_a_pdf(self):
        self.page.route('**/ready.pdf', lambda route: route.fulfill(path=CUSTOMER / 'customer-gate.html'))
        with self.page.expect_popup() as opened:
            self.page.evaluate("() => { sharePDF('/customer/ready/') }")
        opened.value.wait_for_function('window.printed')
        opened.value.close()

    def test_gate_discards_completed_blocks_without_printing(self):
        for path in ['/gate.html', '/toc.html']:
            with self.subTest(path=path), self.page.expect_popup() as opened:
                self.page.evaluate('path => sharePDF(path)', path)
            popup = opened.value
            self.assertIn('준비하지 못했습니다', popup.locator('body').inner_text())
            self.assertFalse(popup.evaluate('window.printed'))
            self.assertEqual(popup.locator('iframe').count(), 0)
            popup.close()

    def test_missing_script_keeps_links_and_hides_pdf_actions(self):
        self.page.route('https://**', lambda route: route.abort())
        self.page.route('**/common/share-pdf.js', lambda route: route.fulfill(status=404))
        for path, selector in [('/', '.hub-card a'), ('/customer/', '.card a')]:
            self.page.goto(self.base + path)
            self.page.locator(selector).first.wait_for()
            self.assertEqual(self.page.get_by_text('PDF로 저장', exact=True).count(), 0)


if __name__ == '__main__':
    unittest.main()
