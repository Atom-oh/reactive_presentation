"""What the worker's parts share: limits, and errors whose message the user may read."""
import json
import os
import re
import sys
from html import unescape
from pathlib import Path

HOME = Path(__file__).resolve().parent.parent
CONVERTER = HOME / "converter"
RUNTIME = "_fw/4.0"

MB = 1 << 20
PPTX_LIMIT = 96 * MB  # the converter's own limit (rebuild.LIMIT)
PDF_LIMIT = 96 * MB
UNPACKED_LIMIT = 512 * MB
XML_LIMIT = 64 * MB
ENTRY_LIMIT = 10_000
SLIDE_LIMIT = 300
HTML_LIMIT = 32 * MB
WIDTH = 1920


class Refused(Exception):
    """The file cannot be used. `message` is written for the user and quotes nothing from the file."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code, self.message = code, message


def lines(body):
    """The text of a converted slide, a line per paragraph. SVG titles and descriptions are not on the slide."""
    body = re.sub(r"<(title|desc|style)\b[^>]*>.*?</\1>", "", body, flags=re.S)
    text = re.sub(r"<br\b[^>]*>|</(?:p|h[1-6]|td|li|text)>", "\n", body)
    return [line for part in unescape(re.sub(r"<[^>]+>", "", text)).splitlines() if (line := " ".join(part.split()))]


def where(error):
    """The error's type and place. Its text could quote the document, so it is never logged."""
    trace = error.__traceback__
    while trace.tb_next:
        trace = trace.tb_next
    return f"{type(error).__name__} at {os.path.basename(trace.tb_frame.f_code.co_filename)}:{trace.tb_lineno}"


def step(main):
    """Runs one sandboxed step: a JSON request on stdin, a JSON reply in the file named by argv[1]."""
    reply = Path(sys.argv[1])
    try:
        result = main(json.load(sys.stdin))
    except Refused as refused:
        result = {"refused": {"code": refused.code, "message": refused.message}}
    except MemoryError:
        result = {"refused": {"code": "too_big", "message": "파일이 너무 복잡해서 변환할 수 없습니다. 슬라이드를 나눠서 올려 주세요."}}
    except Exception as error:  # noqa: BLE001
        result = {"failed": where(error)}
    reply.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
