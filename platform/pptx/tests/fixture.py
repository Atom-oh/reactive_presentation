"""Small synthetic PPTX files, written with the standard library only."""
import struct
import zipfile
import zlib
from html import escape

A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
NS = (f'{A} xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
      'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"')
OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
TREE = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
MAP = ('<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" '
       'accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>')


def png(width=64, height=64, colour=(20, 120, 200)):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    rows = (b"\0" + bytes(colour) * width) * height
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))


def rels(items):
    return (HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + "".join(
        f'<Relationship Id="{key}" Type="{OFFICE}{kind}" Target="{target}"{extra}/>' for key, kind, target, extra in items) + "</Relationships>")


def text(number, lines, y, size=2400):
    body = "".join(f'<a:p><a:r><a:rPr lang="ko-KR" sz="{size}"/><a:t>{escape(line)}</a:t></a:r></a:p>' for line in lines)
    return (f'<p:sp><p:nvSpPr><p:cNvPr id="{number}" name="t{number}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm>'
            f'<a:off x="600000" y="{y}"/><a:ext cx="10800000" cy="900000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
            f'</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/>{body}</p:txBody></p:sp>')


def theme():
    colours = "".join(f'<a:{name}><a:srgbClr val="{value}"/></a:{name}>' for name, value in zip(
        ["dk1", "lt1", "dk2", "lt2", *(f"accent{i}" for i in range(1, 7)), "hlink", "folHlink"],
        ["000000", "FFFFFF", "1F2937", "F3F4F6", "2563EB", "16A34A", "DC2626", "D97706", "7C3AED", "0891B2", "2563EB", "7C3AED"]))
    font = '<a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/>'
    fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'
    return (f'{HEAD}<a:theme {A} name="t"><a:themeElements><a:clrScheme name="c">{colours}</a:clrScheme><a:fontScheme name="f">'
            f'<a:majorFont>{font}</a:majorFont><a:minorFont>{font}</a:minorFont></a:fontScheme><a:fmtScheme name="m">'
            f'<a:fillStyleLst>{fill * 3}</a:fillStyleLst><a:lnStyleLst>{f"<a:ln>{fill}</a:ln>" * 3}</a:lnStyleLst><a:effectStyleLst>'
            f'{"<a:effectStyle><a:effectLst/></a:effectStyle>" * 3}</a:effectStyleLst><a:bgFillStyleLst>{fill * 3}</a:bgFillStyleLst>'
            '</a:fmtScheme></a:themeElements></a:theme>')


def parts(slides):
    """`slides`: [{lines, notes?, picture?, hidden?, external?, extra?}]; `extra` is shape XML."""
    count = len(slides)
    kinds = {"presentation.xml": "presentation.main", "slideMasters/slideMaster1.xml": "slideMaster",
             "slideLayouts/slideLayout1.xml": "slideLayout"}
    out = {}
    out["_rels/.rels"] = rels([("rId1", "officeDocument", "ppt/presentation.xml", "")])
    out["ppt/presentation.xml"] = (
        f'{HEAD}<p:presentation {NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rIdM"/></p:sldMasterIdLst><p:sldIdLst>'
        + "".join(f'<p:sldId id="{255 + n}" r:id="rId{n}"/>' for n in range(1, count + 1))
        + '</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>')
    out["ppt/_rels/presentation.xml.rels"] = rels(
        [(f"rId{n}", "slide", f"slides/slide{n}.xml", "") for n in range(1, count + 1)]
        + [("rIdM", "slideMaster", "slideMasters/slideMaster1.xml", ""), ("rIdT", "theme", "theme/theme1.xml", "")])
    out["ppt/theme/theme1.xml"] = theme()
    out["ppt/slideMasters/slideMaster1.xml"] = (
        f'{HEAD}<p:sldMaster {NS}><p:cSld><p:spTree>{TREE}</p:spTree></p:cSld>{MAP}'
        '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>')
    out["ppt/slideMasters/_rels/slideMaster1.xml.rels"] = rels(
        [("rId1", "slideLayout", "../slideLayouts/slideLayout1.xml", ""), ("rId2", "theme", "../theme/theme1.xml", "")])
    out["ppt/slideLayouts/slideLayout1.xml"] = (
        f'{HEAD}<p:sldLayout {NS} type="blank"><p:cSld><p:spTree>{TREE}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>')
    out["ppt/slideLayouts/_rels/slideLayout1.xml.rels"] = rels([("rId1", "slideMaster", "../slideMasters/slideMaster1.xml", "")])
    for n, slide in enumerate(slides, 1):
        links = [("rId1", "slideLayout", "../slideLayouts/slideLayout1.xml", "")]
        lines, shapes = slide["lines"], ""
        for i, line in enumerate(lines):
            shapes += text(10 + i, [line], 500000 + i * 800000, 3200 if i == 0 else 2000)
        if slide.get("picture"):
            links.append(("rId3", "image", "../media/image1.png", ""))
            out["ppt/media/image1.png"] = png()
            shapes += ('<p:pic><p:nvPicPr><p:cNvPr id="90" name="pic"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId3"/>'
                       '<a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="8000000" y="3000000"/><a:ext cx="3000000" cy="3000000"/>'
                       '</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>')
        shapes += slide.get("extra", "")
        if slide.get("external"):
            links.append(("rId4", "image", slide["external"], ' TargetMode="External"'))
            links.append(("rId5", "hyperlink", "https://example.com/", ' TargetMode="External"'))
        if slide.get("notes"):
            links.append(("rId2", "notesSlide", f"../notesSlides/notesSlide{n}.xml", ""))
            out[f"ppt/notesSlides/notesSlide{n}.xml"] = (
                f'{HEAD}<p:notes {NS}><p:cSld><p:spTree>{TREE}<p:sp><p:nvSpPr><p:cNvPr id="2" name="n"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/>'
                f'</p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>{escape(slide["notes"])}</a:t></a:r></a:p></p:txBody></p:sp>'
                '</p:spTree></p:cSld></p:notes>')
            out[f"ppt/notesSlides/_rels/notesSlide{n}.xml.rels"] = rels([("rId1", "slide", f"../slides/slide{n}.xml", "")])
            kinds[f"notesSlides/notesSlide{n}.xml"] = "notesSlide"
        hidden = ' show="0"' if slide.get("hidden") else ""
        out[f"ppt/slides/slide{n}.xml"] = (f'{HEAD}<p:sld {NS}{hidden}><p:cSld><p:spTree>{TREE}{shapes}</p:spTree></p:cSld>'
                                           '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>')
        out[f"ppt/slides/_rels/slide{n}.xml.rels"] = rels(links)
        kinds[f"slides/slide{n}.xml"] = "slide"
    out["[Content_Types].xml"] = (
        f'{HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" '
        'ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
        '<Default Extension="png" ContentType="image/png"/>'
        + "".join(f'<Override PartName="/ppt/{name}" ContentType="application/vnd.openxmlformats-officedocument.presentationml.{kind}+xml"/>'
                  for name, kind in kinds.items())
        + '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/></Types>')
    return out


def write(path, slides, **more):
    """A PPTX at `path`. `more` replaces or adds parts by name."""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, body in {**parts(slides), **more}.items():
            archive.writestr(name, body)
    return path


# A gradient star, a line and a table: the converter draws the first two as SVG.
SHAPES = (
    '<p:sp><p:nvSpPr><p:cNvPr id="50" name="star"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="600000" y="2600000"/>'
    '<a:ext cx="1500000" cy="1500000"/></a:xfrm><a:prstGeom prst="star5"><a:avLst/></a:prstGeom><a:gradFill><a:gsLst><a:gs pos="0">'
    '<a:srgbClr val="2563EB"/></a:gs><a:gs pos="100000"><a:srgbClr val="16A34A"/></a:gs></a:gsLst><a:lin ang="5400000"/></a:gradFill></p:spPr></p:sp>'
    '<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="51" name="line"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr><a:xfrm><a:off x="2600000" y="2700000"/>'
    '<a:ext cx="2000000" cy="1000000"/></a:xfrm><a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:ln w="38100"><a:solidFill><a:srgbClr val="DC2626"/>'
    '</a:solidFill><a:tailEnd type="triangle"/></a:ln></p:spPr></p:cxnSp>'
    '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="52" name="table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm>'
    '<a:off x="5200000" y="2600000"/><a:ext cx="6000000" cy="1000000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">'
    '<a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="3000000"/><a:gridCol w="3000000"/></a:tblGrid>'
    + "".join('<a:tr h="500000">' + "".join(f'<a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:rPr sz="1600"/><a:t>{cell}</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>'
                                            for cell in row) + "</a:tr>" for row in (("항목", "값"), ("비용", "120")))
    + '</a:tbl></a:graphicData></a:graphic></p:graphicFrame>')

DEMO = [
    {"lines": ["분기 실적 요약", "매출은 전년보다 12% 늘었습니다", "Cloud 비용은 8% 줄었습니다"], "notes": "NOTE-MARKER 첫 장에서는 인사를 합니다"},
    {"lines": ["구성도 <v2> & 계획", "그림이 있는 슬라이드입니다"], "picture": True},
    {"lines": ["숨긴 슬라이드", "부록 자료"], "hidden": True, "notes": "NOTE-MARKER 숨긴 장의 노트"},
    {"lines": ["다음 단계", "담당자를 정하고 일정을 확인합니다"], "external": "http://192.0.2.1/track.png"},
]
