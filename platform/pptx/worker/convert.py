"""The converter the Mac app runs, on the checked PPTX. Speaker notes leave the page here and stay in the private job."""
import base64
import json
import sys
from pathlib import Path

from .common import CONVERTER, HTML_LIMIT, MB, Refused, lines, step

sys.path[:0] = [str(CONVERTER / "app")]


def main(request):
    import compile as converter
    folder = Path(request["folder"])
    # The runtime writes the page title into the presenter window as HTML.
    title = request["title"].replace("<", "‹").replace(">", "›")
    try:
        deck = converter.document({"title": title, "pptx": str(folder / "deck.pptx")})
    except ValueError as error:  # the converter's own messages; a decode error is not one of them
        if type(error) is not ValueError and type(error).__name__ != "LimitError":
            raise
        raise Refused("not_convertible", str(error)[:200]) from None
    html = deck["html"].encode("utf-8")
    if len(html) > HTML_LIMIT:
        raise Refused("too_big", f"변환한 결과가 {HTML_LIMIT // MB}MB보다 큽니다. 슬라이드를 나눠서 올려 주세요.")
    site = folder / "site"
    (site / "images").mkdir(parents=True)
    (site / "index.html").write_bytes(html)
    for name, encoded in deck["assets"].items():
        (site / name).write_bytes(base64.b64decode(encoded))
    # A slide without a heading goes by its first line, not by "Slide 3".
    titles = [next(iter(lines(row["body"])), row["title"])[:120] for row in deck["slides"]]
    slides = [{"title": row["title"], "notes": row["notes"]} for row in deck["slides"]]
    (folder / "slides.json").write_text(json.dumps(slides, ensure_ascii=False), encoding="utf-8")
    return {"notice": deck["notice"].splitlines(), "titles": titles,
            "notes": sum(bool(row["notes"]) for row in slides), "htmlBytes": len(html)}


if __name__ == "__main__":
    step(main)
