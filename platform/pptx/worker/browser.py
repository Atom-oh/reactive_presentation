"""Opens the converted deck as a viewer's browser would: a picture of every slide, and the measurement the
quality check needs. The browser gets the deck's own files and nothing else."""
import mimetypes
import re
from pathlib import Path
from urllib.parse import unquote, urlsplit

from playwright.sync_api import sync_playwright

from .common import CONVERTER, RUNTIME, WIDTH, step

ORIGIN = "https://deck.invalid"
# Uncaught errors from the first script on, as the Mac app counts them.
ERRORS = """(() => { let count = 0;
  Object.defineProperty(window, '__errors', { value: () => count });
  addEventListener('error', e => { if (e instanceof ErrorEvent && !/ResizeObserver loop/.test(String(e.message))) count++; }, true);
  addEventListener('unhandledrejection', () => { count++; });
})()"""
# The same rule as the app's PublishRender.swift: text or media on screen, visible and not transparent.
SHOW = """async i => {
  const slide = deck.slides[i];
  deck.transitioning = false;
  deck.showSlide(i, false);
  for (const a of document.getAnimations()) if (Number.isFinite(a.effect?.getComputedTiming().endTime)) a.finish();
  const images = [...slide.querySelectorAll('img')];
  await Promise.all(images.map(m => { m.loading = 'eager'; return m.decode().catch(() => {}); }));
  await document.fonts.ready;
  await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
  const onScreen = r => r.width >= 1 && r.height >= 1 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
  const seen = el => {
    if (getComputedStyle(el).visibility !== 'visible') return false;
    for (let e = el; e; e = e.parentElement) if (Number(getComputedStyle(e).opacity) <= 0) return false;
    return true;
  };
  let shows = [...slide.querySelectorAll('img,svg')].slice(0, 200).some(m => onScreen(m.getBoundingClientRect()) && seen(m));
  const walker = document.createTreeWalker(slide, NodeFilter.SHOW_TEXT), range = document.createRange();
  for (let node = walker.nextNode(), n = 0; !shows && node && n < 400; node = walker.nextNode()) {
    if (!node.data.trim()) continue;
    n++;
    range.selectNodeContents(node);
    shows = [...range.getClientRects()].some(onScreen) && seen(node.parentElement);
  }
  const box = slide.getBoundingClientRect();
  return { shows, broken: images.filter(m => m.complete && !m.naturalWidth).length,
           box: { x: box.x, y: box.y, width: box.width, height: box.height } };
}"""


def main(request):
    site, shots = Path(request["site"]).resolve(), request.get("shots")
    height = round(WIDTH / request["ratio"])
    blocked = set()

    def answer(route):
        url = urlsplit(route.request.url)
        name = unquote(url.path).lstrip("/")
        home, allowed = (CONVERTER, CONVERTER / RUNTIME) if name.startswith(RUNTIME + "/") else (site, site)
        path = (home / name).resolve()
        if f"{url.scheme}://{url.netloc}" != ORIGIN or not path.is_relative_to(allowed) or not path.is_file():
            blocked.add("outside" if url.netloc != "deck.invalid" else "missing")
            return route.abort()
        return route.fulfill(body=path.read_bytes(), content_type=mimetypes.guess_type(name)[0] or "application/octet-stream")

    with sync_playwright() as playwright:
        # Fargate's /dev/shm has 64 MB.
        browser = playwright.chromium.launch(args=["--disable-dev-shm-usage", "--no-zygote", "--disable-gpu", "--font-render-hinting=none"])
        context = browser.new_context(viewport={"width": WIDTH, "height": height}, service_workers="block",
                                      locale="ko-KR", timezone_id="Asia/Seoul")
        context.add_init_script(ERRORS)
        context.route("**/*", answer)
        context.route_web_socket(re.compile(".*"), lambda socket: socket.close())
        page = context.new_page()
        page.goto(ORIGIN + "/index.html", wait_until="load", timeout=120_000)
        page.evaluate("document.fonts.ready.then(() => 1)")
        # The slide alone: no thumbnails, counter or progress bar of the viewer.
        page.evaluate("deck.hideSidebar && deck.hideSidebar()")
        page.add_style_tag(content="body > :not(.slide-deck), .slide-deck > :not(.rp-block) { display: none !important }")
        page.evaluate("dispatchEvent(new Event('resize'))")
        total = page.evaluate("deck.totalSlides")
        hidden, broken, count = [], [], 0
        for i in range(total):
            seen = page.evaluate(SHOW, i)
            if not seen["shows"]:
                hidden.append(i)
            if seen["broken"]:
                broken.append(i)
                count += seen["broken"]
            if shots:
                page.screenshot(path=f"{shots}/{i + 1}.jpg", type="jpeg", quality=88, clip=seen["box"])
                Path(shots, "done").write_text(str(i + 1))
        errors = page.evaluate("__errors()")
        browser.close()
    return {"render": {"measured": True, "total": total, "visible": total - len(hidden), "hidden": hidden[:8], "errors": errors,
                       "broken_images": count, "broken_slides": broken[:1000], "broken_outside": 0},
            "blank": hidden, "blocked": sorted(blocked)}


if __name__ == "__main__":
    step(main)
