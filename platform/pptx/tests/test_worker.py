"""The worker's own rules, on synthetic files. Standard library only; the browser and LibreOffice are in test_container.py."""
import json
import shutil
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / "tests")]
import fixture  # noqa: E402
from worker import build, convert, intake  # noqa: E402
from worker.common import CONVERTER, Refused  # noqa: E402


class Case(unittest.TestCase):
    def setUp(self):
        self.folder = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.folder)

    def intake(self, slides=fixture.DEMO, **more):
        fixture.write(self.folder / "in.pptx", slides, **more)
        return intake.main({"folder": str(self.folder)})

    def refused(self, code, **more):
        with self.assertRaises(Refused) as caught:
            self.intake(**more)
        self.assertEqual(caught.exception.code, code)

    def convert(self, slides=fixture.DEMO, title="덱"):
        self.intake(slides)
        return convert.main({"folder": str(self.folder), "title": title})


class Intake(Case):
    def test_reads_slides_and_drops_only_links_that_load(self):
        checked = self.intake()
        self.assertEqual((checked["hidden"], checked["links"]), ([False, False, True, False], 1))
        with zipfile.ZipFile(self.folder / "reference.pptx") as archive:
            links = archive.read("ppt/slides/_rels/slide4.xml.rels").decode()
        self.assertNotIn("192.0.2.1", links)
        self.assertIn("https://example.com/", links)

    def test_refuses_entities_macros_and_what_is_not_a_pptx(self):
        slide = "ppt/slides/slide1.xml"
        self.refused("unsafe_xml", **{slide: '<!DOCTYPE x [<!ENTITY a "b">]><p:sld/>'})
        self.refused("unsafe_xml", **{slide: '<?xml version="1.0" encoding="UTF-16"?><x/>'.encode("utf-16")})
        for name in ("ppt/charts/chart1.bin", "ppt/theme/theme9"):  # the declared type can still make it a chart
            self.refused("unsafe_xml", **{name: '\n<!DOCTYPE x [<!ENTITY a SYSTEM "file:///etc/passwd">]><c:chart/>'})
            self.refused("unsafe_xml", **{name: "<x/>".encode("utf-16")})
            self.refused("unsafe_xml", **{name: " " * 300 + "<!DOCTYPE x><c:chart/>"})
            self.refused("unsafe_xml", **{name: '<?xml version="1.0" encoding="UTF-7"?>+ADw-!DOCTYPE x+AD4-<x/>'})
            self.refused("unsafe_xml", **{name: '<?xml version="1>0"\nencoding = "utf-7" ?><x/>'})
            self.refused("unsafe_xml", **{name: '<?xml version="1.0"?><!DOCTYPE x><x/>'.encode("cp037")})
        self.intake(**{"ppt/charts/chart1.xml": "\ufeff<?xml version='1.0' encoding='utf-8' standalone='yes'?><c:chart/>"})
        self.intake(**{"ppt/media/logo.svg": '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x"><svg/>'})
        with zipfile.ZipFile(self.folder / "reference.pptx") as archive:
            self.assertNotIn(b"DOCTYPE", archive.read("ppt/media/logo.svg"))
        self.refused("macros", **{"ppt/vbaProject.bin": b"x"})
        self.refused("not_pptx", **{"ppt/presentation.xml": "<broken"})
        self.refused("not_pptx", **{"../evil": b"x"})
        self.refused("empty", slides=[])
        self.refused("too_many_slides", slides=[{"lines": ["x"]}] * 301)
        for raw, code in ((b"not a zip", "not_pptx"), (b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1rest", "encrypted")):
            (self.folder / "in.pptx").write_bytes(raw)
            with self.assertRaises(Refused) as caught:
                intake.main({"folder": str(self.folder)})
            self.assertEqual(caught.exception.code, code)

    def test_libreoffice_gets_svg_pictures_without_entities_that_name_a_file(self):
        inside = '<!DOCTYPE svg [<!ENTITY a "red">]><svg xmlns="http://www.w3.org/2000/svg"><path fill="&a;"/></svg>'
        outside = '<!DOCTYPE svg [<!ENTITY a SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><text>&a;</text></svg>'
        self.assertIn(b'<path fill="red"', intake.plain_svg(inside.encode()))
        for raw in (inside.encode(), outside.encode(), outside.encode("utf-16"), b"<broken"):
            self.assertNotRegex(intake.plain_svg(raw), rb"ENTITY|DOCTYPE|passwd|root:")

    def test_a_zip_bomb_stops_at_the_real_size(self):
        limit, intake.UNPACKED_LIMIT = intake.UNPACKED_LIMIT, 1 << 20
        self.addCleanup(setattr, intake, "UNPACKED_LIMIT", limit)
        self.refused("too_big", **{"ppt/media/zeros.bin": bytes(20 << 20)})

    def test_a_bomb_that_declares_a_small_size_never_reaches_the_converter(self):
        path = fixture.write(self.folder / "in.pptx", fixture.DEMO, **{"ppt/media/zeros.bin": bytes(8 << 20)})
        raw = bytearray(path.read_bytes())
        size = (8 << 20).to_bytes(4, "little")
        while (at := raw.find(size)) >= 0:
            raw[at:at + 4] = (10).to_bytes(4, "little")
        path.write_bytes(raw)
        with self.assertRaises(Refused):
            intake.main({"folder": str(self.folder)})

    def test_a_transparent_outline_does_not_hide_the_reference_text(self):
        clear = '<a:rPr lang="ko-KR" sz="3200"><a:ln w="9525"><a:solidFill><a:srgbClr val="FFFFFF"><a:alpha val="0"/></a:srgbClr></a:solidFill></a:ln></a:rPr>'
        slide = fixture.parts(fixture.DEMO)["ppt/slides/slide1.xml"].replace('<a:rPr lang="ko-KR" sz="3200"/>', clear)
        self.intake(**{"ppt/slides/slide1.xml": slide})
        for name, kept in (("deck.pptx", True), ("reference.pptx", False)):
            with zipfile.ZipFile(self.folder / name) as archive:
                self.assertEqual("<a:ln " in archive.read("ppt/slides/slide1.xml").decode(), kept, name)


class Publish(Case):
    def build(self, pictures):
        (self.folder / "originals").mkdir()
        for number in pictures:
            (self.folder / "originals" / f"{number}.jpg").write_bytes(b"\xff\xd8picture %d" % number)
        build.main({"folder": str(self.folder), "pictures": pictures})
        return (self.folder / "site/index.html").read_text()

    def test_notes_stay_out_of_every_published_file(self):
        reply = self.convert()
        self.assertEqual((reply["notes"], reply["titles"][0]), (2, "분기 실적 요약"))
        self.build([3])
        for path in (self.folder / "site").rglob("*"):
            if path.is_file():
                self.assertNotIn(b"NOTE-MARKER", path.read_bytes(), path.name)
        self.assertIn("NOTE-MARKER", (self.folder / "slides.json").read_text())

    def test_a_slide_may_talk_about_speaker_notes(self):
        from worker.build import NOTES
        self.assertIsNone(NOTES.search('<p title="a data-speaker-notes b">&lt;aside&gt; data-speaker-notes</p>'))
        for markup in ('<ASIDE class="x">', '<div data-speaker-notes>', '<p a="1" b="2 > 1" data-speaker-notes="x">'):
            self.assertIsNotNone(NOTES.search(markup), markup)

    def test_a_swapped_slide_is_a_picture_with_its_text_and_nothing_to_edit(self):
        self.convert()
        html = self.build([2])
        section = html.split('data-rp-id="s002"')[1].split("</section>")[0]
        self.assertIn("<h2>구성도 &lt;v2&gt; &amp; 계획</h2><p>그림이 있는 슬라이드입니다</p>", section)
        self.assertNotIn("data-rp-id", section)
        images = {p.name for p in (self.folder / "site/images").iterdir()}
        self.assertEqual(len(images), 1, "the slide's own image is no longer published")
        self.assertIn(images.pop(), section)
        self.assertEqual((self.folder / "site/_fw/4.0/remarp.js").read_bytes(), (CONVERTER / "_fw/4.0/remarp.js").read_bytes())
        self.assertIn('data-rp-id="u001"', html)

    def test_an_unknown_slide_is_refused(self):
        self.convert()
        with self.assertRaises(Refused):
            self.build([9])

    def test_a_title_cannot_become_markup_in_the_presenter_window(self):
        self.convert(title="<img src=x onerror=alert(1)>")
        html = self.build([])
        self.assertIn("<title>‹img src=x onerror=alert(1)›</title>", html)

    def test_a_page_over_4_mb_is_still_searched_for_secrets(self):
        key = "AKIA" + "QWERTYUIOPASDFGH"
        filler = [{"lines": ["본문 " + "가나다라마바사 " * 9000]} for _ in range(28)]
        self.convert([*filler, {"lines": ["끝", f"키 {key}"]}])
        self.build([])
        self.assertGreater((self.folder / "site/index.html").stat().st_size, 4 << 20)
        render = {"measured": True, "total": 29, "visible": 29, "hidden": [], "errors": 0}
        quality = build.check({"folder": str(self.folder), "render": render})
        rules = {item["rule"] for item in quality["findings"]}
        self.assertTrue(any("aws_access_key" in rule for rule in rules), rules)
        self.assertNotIn(key, json.dumps(quality))
        self.assertFalse(rules & {"entry_unscanned", "unscanned", "scan_timeout"}, rules)
        self.assertEqual(quality["coverage"], 1)


if __name__ == "__main__":
    unittest.main()
