"""The files to publish: the converted deck, with the slides the user chose shown as the original's picture."""
import hashlib
import json
import re
import shutil
import sys
from html import escape
from pathlib import Path

from .common import CONVERTER, HTML_LIMIT, RUNTIME, Refused, lines, step

sys.path[:0] = [str(CONVERTER / "app"), str(CONVERTER / "vendor/remarp/scripts")]

# A notes element or attribute. A slide may well talk about them in its text or in an attribute's value.
NOTES = re.compile(r'<aside\b|<[^<>"]*(?:"[^"]*"[^<>"]*)*?\sdata-speaker-notes\b', re.I)


def picture(body, name, number):
    """The original as an image. Its text lies under the image: found by search, read aloud, copied into the PDF."""
    text = lines(body)
    under = "".join(f"<{tag}>{escape(line)}</{tag}>" for tag, line in zip(["h2"] + ["p"] * len(text), text))
    alt = "" if text else f"슬라이드 {number} 그림"
    return (f'<div class="doc-text" style="font-size:12px;overflow:hidden">{under}</div>'
            f'<img src="{name}" alt="{alt}" style="position:absolute;inset:0;width:100%;height:100%">')


def main(request):
    import rp_html
    folder, chosen = Path(request["folder"]), set(request["pictures"])
    site = folder / "site"
    index = site / "index.html"
    html = index.read_text(encoding="utf-8")
    slides = rp_html.slides(rp_html.scan(html))
    if not chosen <= set(range(1, len(slides) + 1)):
        raise Refused("bad_slide", "없는 슬라이드 번호가 있습니다. 화면을 새로 고쳐 주세요.")
    for number, slide in reversed(list(enumerate(slides, 1))):
        if number in chosen:
            start, end = rp_html.content_span(html, slide)
            raw = (folder / "originals" / f"{number}.jpg").read_bytes()
            name = f"images/{hashlib.sha256(raw).hexdigest()}.jpg"
            (site / name).write_bytes(raw)
            html = html[:start] + picture(html[start:end], name, number) + html[end:]
    if len(html.encode("utf-8")) > HTML_LIMIT or NOTES.search(html):
        raise RuntimeError("unexpected page")
    index.write_text(html, encoding="utf-8")
    for image in (site / "images").iterdir():
        if f"images/{image.name}" not in html:
            image.unlink()
    shutil.copytree(CONVERTER / RUNTIME, site / RUNTIME)
    return {"slides": len(slides)}


def check(request):
    """The Mac app's quality check. Its limits are for a person waiting at a dialog: a page over 4 MB is skipped
    whole, secrets included. Here it reads every page this worker can make, and may take longer."""
    import publish_check
    folder = Path(request["folder"])
    publish_check.SCAN_FILE_LIMIT = HTML_LIMIT
    publish_check.SCAN_SECONDS = 90.0
    slides = json.loads((folder / "slides.json").read_text(encoding="utf-8"))
    return publish_check.run_request({"folder": str(folder / "site"), "render": request["render"],
                                      "slides": [{**row, "text": ""} for row in slides]})


if __name__ == "__main__":
    step(lambda request: check(request) if "render" in request else main(request))
