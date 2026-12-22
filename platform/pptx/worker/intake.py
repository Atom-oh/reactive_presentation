"""Checks an uploaded PPTX before anything else reads it, and writes the two copies the other steps use.

`deck.pptx` has the same parts repacked with their true sizes, for the converter. `reference.pptx` is what
LibreOffice draws the originals from: without external links, embedded fonts and fully transparent text outlines.
"""
import re
import zipfile
from pathlib import Path

from .common import ENTRY_LIMIT, MB, PPTX_LIMIT, SLIDE_LIMIT, UNPACKED_LIMIT, XML_LIMIT, Refused, step

try:
    from defusedxml import ElementTree as ET
except ImportError:  # the DTD and entity check below does not depend on it
    from xml.etree import ElementTree as ET

BROKEN = Refused("not_pptx", "PPTX 파일을 읽을 수 없습니다. PowerPoint에서 .pptx로 다시 저장해서 올려 주세요.")
TOO_BIG = Refused("too_big", "PPTX 안의 내용이 너무 큽니다. 그림을 압축하거나 슬라이드를 나눠서 올려 주세요.")
RELATIONSHIP = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
# LibreOffice hides text whose outline is fully transparent. PowerPoint shows it.
CLEAR_OUTLINE = re.compile(
    rb'(<a:(?:rPr|endParaRPr)[^>]*>)<a:ln[^>]*><a:solidFill><a:(\w+) [^>]*><a:alpha val="0"/></a:\2></a:solidFill></a:ln>')


def read(archive, info, limit):
    """The entry's real content: a declared size is only a claim."""
    out = bytearray()
    with archive.open(info) as handle:
        while chunk := handle.read(MB):
            out += chunk
            if len(out) > limit:
                raise TOO_BIG
    return bytes(out)


BLANK = b"\xef\xbb\xbf\xff\xfe\0 \t\r\n"
EBCDIC = b"\x4c\x6f\xa7\x94"  # `<?xm` there; some parsers recognize it


def check_xml(raw):
    """Refuses a DTD, and every encoding that could hide one from this search. PowerPoint writes UTF-8."""
    if len(raw) > XML_LIMIT:
        raise TOO_BIG
    start = raw.lstrip(BLANK)
    encoding = re.match(rb"""<\?xml\b(?:(?!\?>).)*?\bencoding\s*=\s*["']([^"']*)""", start, re.S)
    if (b"\0" in raw or start[:1] not in (b"", b"<") or (encoding and encoding[1].lower() not in (b"utf-8", b"us-ascii"))
            or re.search(rb"<!\s*(DOCTYPE|ENTITY)", raw, re.I)):
        raise Refused("unsafe_xml", "허용하지 않는 XML 선언이 든 파일입니다. PowerPoint에서 다시 저장해서 올려 주세요.")


def is_xml(name, raw):
    """By content too: what a part is follows from its declared type, not from its file name. SVG pictures are media,
    and drawing programs write a DOCTYPE into them: LibreOffice gets them without it, the converter cleans its own."""
    if name.lower().endswith((".xml", ".rels", ".vml")):
        return True
    return not name.lower().endswith(".svg") and raw.lstrip(BLANK).startswith((b"<", EBCDIC))


def plain_svg(raw):
    """The picture without its DOCTYPE. The parser opens no file for an entity; a picture that needs one stays empty."""
    from xml.etree.ElementTree import ParseError, fromstring, register_namespace, tostring
    register_namespace("", "http://www.w3.org/2000/svg")
    register_namespace("xlink", "http://www.w3.org/1999/xlink")
    try:
        return tostring(fromstring(raw), encoding="UTF-8", xml_declaration=True)
    except (ParseError, ValueError, LookupError):
        return b'<svg xmlns="http://www.w3.org/2000/svg"/>'


def local(raw):
    """Relationships without those that load something from outside the file. A hyperlink loads nothing by itself."""
    root = ET.fromstring(raw)
    outside = [r for r in root if r.get("TargetMode") == "External" and not r.get("Type", "").endswith("/hyperlink")]
    if not outside:
        return raw, 0
    from xml.etree.ElementTree import register_namespace, tostring
    register_namespace("", "http://schemas.openxmlformats.org/package/2006/relationships")
    for item in outside:
        root.remove(item)
    return tostring(root, encoding="UTF-8", xml_declaration=True), len(outside)


def slides(parts):
    """The size and the slides in order: whether each is hidden."""
    presentation = ET.fromstring(parts["ppt/presentation.xml"])
    targets = {r.get("Id"): r.get("Target", "") for r in ET.fromstring(parts["ppt/_rels/presentation.xml.rels"])}
    hidden = []
    for item in presentation.findall("./{*}sldIdLst/{*}sldId"):
        target = targets[item.attrib[RELATIONSHIP]]
        name = target.lstrip("/") if target.startswith("/") else "ppt/" + target
        hidden.append(ET.fromstring(parts[name]).get("show", "1") in ("0", "false"))
    size = presentation.find("./{*}sldSz")
    width, height = (int(size.get("cx")), int(size.get("cy"))) if size is not None else (12192000, 6858000)
    if width <= 0 or height <= 0 or not 0.2 <= width / height <= 5:
        raise Refused("page_size", "슬라이드의 가로세로 비율을 지원하지 않습니다.")
    return hidden, width / height


def main(request):
    folder = Path(request["folder"])
    path = folder / "in.pptx"
    if path.stat().st_size > PPTX_LIMIT:
        raise Refused("too_big", f"PPTX는 {PPTX_LIMIT // MB}MB까지 올릴 수 있습니다.")
    with path.open("rb") as handle:
        if handle.read(8) == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
            raise Refused("encrypted", "암호가 걸렸거나 옛 형식(.ppt)인 파일입니다. 암호를 풀고 .pptx로 저장해서 올려 주세요.")
    try:
        with zipfile.ZipFile(path) as archive, zipfile.ZipFile(folder / "deck.pptx", "w") as deck, \
                zipfile.ZipFile(folder / "reference.pptx", "w") as reference:
            entries = archive.infolist()
            names = {info.filename.lower() for info in entries}
            if len(entries) > ENTRY_LIMIT:
                raise TOO_BIG
            if len(names) != len(entries) or any(
                    n.startswith("/") or "\\" in n or ".." in n.split("/") or info.flag_bits & 1
                    or info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                    for info in entries for n in [info.filename]):
                raise BROKEN
            if any(n.endswith("vbaproject.bin") or n.startswith("ppt/activex/") for n in names):
                raise Refused("macros", "매크로나 ActiveX가 든 파일은 올릴 수 없습니다. 매크로 없이 .pptx로 저장해서 올려 주세요.")
            left, links, kept = UNPACKED_LIMIT, 0, {}
            for info in entries:
                if info.is_dir():
                    continue
                name = info.filename
                raw = read(archive, info, left)
                left -= len(raw)
                drawn = raw
                if is_xml(name, raw):
                    check_xml(raw)
                    if name.endswith(".rels"):
                        drawn, removed = local(raw)
                        links += removed
                    elif name == "ppt/presentation.xml":  # LibreOffice stops at a list whose fonts are gone
                        drawn = re.sub(rb"<p:embeddedFontLst>.*?</p:embeddedFontLst>", b"", raw, flags=re.S)
                    elif name.startswith("ppt/slides/"):
                        drawn = CLEAR_OUTLINE.sub(rb"\1", raw)
                    if name in ("ppt/presentation.xml", "ppt/_rels/presentation.xml.rels") or name.startswith("ppt/slides/slide"):
                        kept[name] = raw
                elif name.lower().endswith(".svg"):
                    drawn = plain_svg(raw)
                method = zipfile.ZIP_DEFLATED if name.lower().endswith((".xml", ".rels", ".vml", ".emf", ".wmf")) else zipfile.ZIP_STORED
                deck.writestr(name, raw, method, 1)
                if not name.startswith("ppt/fonts/"):
                    reference.writestr(name, drawn, method, 1)
            hidden, ratio = slides(kept)
    except (zipfile.BadZipFile, KeyError, ValueError, SyntaxError, EOFError, NotImplementedError, OSError) as error:
        if isinstance(error, OSError) and error.errno:
            raise
        raise BROKEN from None
    except Exception as error:
        if type(error).__module__ == "zlib":
            raise BROKEN from None
        raise
    if not hidden:
        raise Refused("empty", "슬라이드가 없는 파일입니다.")
    if len(hidden) > SLIDE_LIMIT:
        raise Refused("too_many_slides", f"슬라이드는 {SLIDE_LIMIT}장까지 변환할 수 있습니다. 나눠서 올려 주세요.")
    return {"hidden": hidden, "ratio": ratio, "links": links}


if __name__ == "__main__":
    step(main)
