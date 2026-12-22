"""The conversion function. One job per call: `convert` an uploaded PPTX, or `build` the files to publish.

Everything it knows about S3 comes with the call: credentials that expire within the hour and open this job's
folder only. The API reads `status.json` for progress and treats all of it as untrusted.
"""
import base64
import hashlib
import json
import re
import shutil
import tarfile
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import boto3
from botocore.config import Config

from . import jail
from .common import MB, PDF_LIMIT, PPTX_LIMIT, WIDTH, Refused, where

FAILED = "변환하는 중 오류가 났습니다. 다시 시도해도 같으면 PowerPoint에서 파일을 다시 저장해서 올려 주세요."
TYPES = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
         ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
         ".jpeg": "image/jpeg", ".gif": "image/gif", ".txt": "text/plain; charset=utf-8"}


class Job:
    def __init__(self, event):
        if not re.fullmatch(r"jobs/[0-9a-f-]{36}", event["prefix"]):
            raise ValueError("prefix")
        if event["action"] == "build" and not re.fullmatch(r"[0-9a-f-]{36}", event["buildId"]):
            raise ValueError("buildId")  # before a status is written: it would replace the conversion's
        self.bucket, self.prefix = event["bucket"], event["prefix"]
        access = event["credentials"]
        self.s3 = boto3.client(
            "s3", aws_access_key_id=access["accessKeyId"], aws_secret_access_key=access["secretAccessKey"],
            aws_session_token=access["sessionToken"],
            config=Config(connect_timeout=5, read_timeout=60, retries={"max_attempts": 4, "mode": "standard"},
                          max_pool_connections=16, s3={"addressing_style": "path"} if event.get("pathStyle") else None))
        self.folder = None
        self.status_name = "status.json"
        self.started = time.time()
        self.steps = {}
        self.current = None

    def own(self, path):
        """A file a sandboxed step wrote: never a link it left to something only this process can read."""
        path = Path(path)
        if path.is_symlink() or not path.is_file() or not path.resolve().is_relative_to(self.folder):
            raise RuntimeError("unexpected file")
        return path

    def put(self, name, body):
        body = body if isinstance(body, bytes) else self.own(body).read_bytes()
        digest = hashlib.sha256(body)
        # The API copies a file only under the checksum S3 verified here.
        self.s3.put_object(Bucket=self.bucket, Key=f"{self.prefix}/{name}", Body=body,
                           ContentType=TYPES.get(Path(name).suffix, "application/octet-stream"),
                           ChecksumSHA256=base64.b64encode(digest.digest()).decode())
        return digest.hexdigest(), len(body)

    def put_all(self, files):
        with ThreadPoolExecutor(12) as pool:
            return list(pool.map(lambda item: self.put(*item), files))

    def get(self, name, target, limit):
        size = 0
        with Path(target).open("ab") as out:
            for chunk in self.s3.get_object(Bucket=self.bucket, Key=f"{self.prefix}/{name}")["Body"].iter_chunks(MB):
                size += len(chunk)
                if size > limit:
                    raise Refused("too_big", "파일이 너무 큽니다.")
                out.write(chunk)
        return size

    def upload(self, kind, count, target, limit):
        """The file the browser sent in pieces."""
        for number in range(count):
            limit -= self.get(f"in/{kind}.{number:03d}", target, limit)

    def report(self, state, step=None, done=0, total=0, **more):
        now = time.time()
        if self.current and self.current[0] != step:
            self.steps[self.current[0]] = round(now - self.current[1], 1)
            self.current = None
        if step and not self.current:
            self.current = (step, now)
        self.put(self.status_name, json.dumps({"state": state, "step": step, "done": done, "total": total,
                                               "at": int(now), **more}, ensure_ascii=False).encode())


class Progress:
    """Reports how many slide pictures exist while a step that draws them runs."""

    def __init__(self, job, step, folder, total):
        self.args = job, step, Path(folder), total
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self.watch, daemon=True)

    def watch(self):
        job, step, folder, total = self.args
        shown = -1
        while not self.stop.wait(2):
            done = min(total, sum(1 for _ in folder.glob("*.jpg")))
            if done != shown:
                shown = done
                try:
                    job.report("running", step, done, total)
                except Exception as error:  # noqa: BLE001 - progress is a courtesy, the job goes on
                    print(json.dumps({"progress": type(error).__name__}))

    def __enter__(self):
        self.thread.start()

    def __exit__(self, *_):
        self.stop.set()
        self.thread.join()


def output(args, timeout=60):
    """A sandboxed program's own output, for the few whose output is read here."""
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder, "out")
        code = jail.run(["/bin/sh", "-c", 'out=$1; shift; exec "$@" > "$out"', "sh", str(path), *args],
                        timeout=timeout, memory_mb=1024)
        if path.is_symlink():  # as in `own`
            raise RuntimeError("unexpected file")
        return code, path.read_text(encoding="utf-8", errors="replace")[:4 * MB]


def pdf_pages(path, limit):
    """[(width, height)] of each page as shown, or None when it is not a readable PDF."""
    code, text = output(["pdfinfo", "-f", "1", "-l", str(limit), str(path)])
    pages = int(match[1]) if (match := re.search(r"^Pages:\s+(\d+)$", text, re.M)) else 0
    if code or not pages:
        return None
    sizes = re.findall(r"^Page\s+\d+ size:\s+([\d.]+) x ([\d.]+)", text, re.M)
    turns = re.findall(r"^Page\s+\d+ rot:\s+(\d+)", text, re.M)
    if pages > limit or len(sizes) != pages or len(turns) != pages:
        return []
    return [(float(h), float(w)) if int(turn) % 180 else (float(w), float(h)) for (w, h), turn in zip(sizes, turns)]


def usable(pages, slides, ratio):
    """Whether these pages are these slides: which PDF page shows each slide (None: a hidden slide left out)."""
    if not pages or any(h <= 0 or abs(w / h / ratio - 1) > 0.02 for w, h in pages):
        return None
    if len(pages) == len(slides):
        return list(range(1, len(slides) + 1))
    if len(pages) == slides.count(False):
        number = iter(range(1, len(pages) + 1))
        return [None if hidden else next(number) for hidden in slides]
    return None


def draw(job, pdf, pages, folder, ratio):
    """A picture of each original slide. poppler starts again for every part so its memory stays bounded."""
    raw = folder.parent / "pages"
    for made in (raw, folder):  # an earlier PDF may have left some
        shutil.rmtree(made, ignore_errors=True)
        made.mkdir()
    height = round(WIDTH / ratio)
    last = max(page for page in pages if page)
    with Progress(job, "originals", raw, last):
        for first in range(1, last + 1, 40):
            code = jail.run(["pdftoppm", "-f", str(first), "-l", str(min(last, first + 39)), "-scale-to-x", str(WIDTH), "-scale-to-y",
                             str(height), "-jpeg", "-jpegopt", "quality=88", str(pdf), str(raw / "p")], timeout=240, memory_mb=1500)
            if code:
                return False
    drawn = {int(path.stem.rpartition("-")[2]): path for path in raw.glob("p-*.jpg")}
    for number, page in enumerate(pages, 1):
        if page is None:
            continue
        if page not in drawn:
            return False
        shutil.move(drawn[page], folder / f"{number}.jpg")
    return True


def office(folder):
    """LibreOffice's PDF of the originals, hidden slides included. A 178-slide deck needed 2.9 GB."""
    export = 'pdf:impress_pdf_Export:{"ExportHiddenSlides":{"type":"boolean","value":"true"}}'
    code = jail.run(["soffice", f"-env:UserInstallation=file://{folder}/office", "--headless", "--norestore", "--nolockcheck",
                     "--convert-to", export, "--outdir", str(folder), str(folder / "reference.pptx")], timeout=400, memory_mb=4000)
    path = folder / "reference.pdf"
    return path if code == 0 and path.is_file() else None


def convert(job, event, folder):
    job.report("running", "check")
    job.upload("pptx", event["parts"]["pptx"], folder / "in.pptx", PPTX_LIMIT)
    checked = jail.step("intake", {"folder": str(folder)}, timeout=180, memory_mb=2000)
    (folder / "in.pptx").unlink()
    hidden, ratio = checked["hidden"], checked["ratio"]
    total = len(hidden)

    job.report("running", "convert", 0, total)
    deck = jail.step("convert", {"folder": str(folder), "title": event["title"]}, timeout=240, memory_mb=2400)
    (folder / "deck.pptx").unlink()
    if len(deck["titles"]) != total:
        raise RuntimeError("slide count")

    job.report("running", "originals", 0, total)
    originals = folder / "originals"
    source, note, drawn = "libreoffice", None, False
    if event["parts"].get("pdf"):
        pdf = folder / "in.pdf"
        job.upload("pdf", event["parts"]["pdf"], pdf, PDF_LIMIT)
        pages = usable(pdf_pages(pdf, total), hidden, ratio)
        drawn = bool(pages) and draw(job, pdf, pages, originals, ratio)
        if drawn:
            source = "pdf"
        elif pages:
            note = "올린 PDF를 그림으로 바꾸지 못해서 쓰지 않았습니다. 원본 그림은 서버에서 만들었습니다."
        else:
            note = "올린 PDF의 쪽수나 비율이 PPTX와 달라서 쓰지 않았습니다. 원본 그림은 서버에서 만들었습니다."
    if not drawn:
        pdf = office(folder)
        pages = usable(pdf_pages(pdf, total), hidden, ratio) if pdf else None
        drawn = bool(pages) and draw(job, pdf, pages, originals, ratio)
    if not drawn:
        raise Refused("no_original", "원본 그림을 만들지 못했습니다. PowerPoint에서 PDF로 내보낸 파일을 함께 올려 주세요.")

    job.report("running", "results", 0, total)
    results = folder / "results"
    results.mkdir()
    with Progress(job, "results", results, total):
        seen = jail.step("browser", {"site": str(folder / "site"), "shots": str(results), "ratio": ratio},
                         timeout=420, memory_mb=3500)
    if seen["render"]["total"] != total:
        raise RuntimeError("the deck shows another number of slides")

    job.report("running", "compare", 0, total)
    have = [number for number in range(1, total + 1) if (originals / f"{number}.jpg").is_file()]
    scores = dict(zip(have, jail.step("compare", {"originals": str(originals), "results": str(results), "numbers": have,
                                                "ratio": ratio}, timeout=180, memory_mb=1000)["scores"]))
    job.put_all([(f"work/{kind.name}/{path.name}", path) for kind in (originals, results) for path in kind.glob("*.jpg")])
    with tarfile.open(folder / "site.tar", "w") as archive:
        for name in ("site", "slides.json"):
            archive.add(folder / name, name)
    job.put("work/site.tar", folder / "site.tar")
    notes = [(n, row["notes"]) for n, row in enumerate(json.loads(job.own(folder / "slides.json").read_text()), 1) if row["notes"]]
    job.put("work/notes.txt", "\n\n".join(f"[{n}]\n{text}" for n, text in notes).encode())
    result = {"slides": [{"title": title, "hidden": hidden[n - 1], "original": n in scores, "difference": scores.get(n)}
                         for n, title in enumerate(deck["titles"], 1)],
              "ratio": ratio, "notice": deck["notice"], "source": source, "sourceNote": note, "notes": deck["notes"],
              "links": checked["links"]}
    job.put("work/result.json", json.dumps(result, ensure_ascii=False).encode())
    job.report("ready", None, total, total)
    return {"slides": total, "htmlBytes": deck["htmlBytes"], "source": source}


def build(job, event, folder):
    target = f"build/{event['buildId']}"
    job.status_name = f"{target}/status.json"
    job.report("running", "build")
    job.get("work/site.tar", folder / "site.tar", 512 * MB)
    with tarfile.open(folder / "site.tar") as archive:
        archive.extractall(folder, filter="data")
    pictures = sorted(set(event["pictures"]))
    (folder / "originals").mkdir()
    for number in pictures:
        job.get(f"work/originals/{int(number)}.jpg", folder / "originals" / f"{int(number)}.jpg", 32 * MB)
    jail.step("build", {"folder": str(folder), "pictures": pictures}, timeout=120, memory_mb=2000)
    job.report("running", "check")
    try:
        render = jail.step("browser", {"site": str(folder / "site"), "ratio": event["ratio"]}, timeout=420, memory_mb=3500)["render"]
    except (Refused, RuntimeError):
        render = {"measured": False, "reason": "timeout"}
    quality = jail.step("build", {"folder": str(folder), "render": render}, timeout=240, memory_mb=2000)
    site = folder / "site"
    files = sorted(path for path in site.rglob("*") if path.is_file())
    names = [path.relative_to(site).as_posix() for path in files]
    stored = job.put_all([(f"{target}/files/{name}", path) for name, path in zip(names, files)])
    manifest = [{"path": name, "sha256": digest, "size": size} for name, (digest, size) in zip(names, stored)]
    job.put(f"{target}/result.json", json.dumps({"files": manifest, "quality": quality, "pictures": pictures},
                                                ensure_ascii=False).encode())
    job.report("ready")
    return {"files": len(files), "bytes": sum(size for _, size in stored), "score": quality["score"]}


def handler(event, _context=None):
    jail.protect_parent()
    jail.clear_temp()
    jail.peak[0] = 0
    job = Job(event)
    summary = {"job": event["prefix"][5:], "action": event["action"]}
    try:
        with tempfile.TemporaryDirectory(prefix="job-") as folder:
            job.folder = Path(folder).resolve()
            summary.update({"convert": convert, "build": build}[event["action"]](job, event, job.folder))
    except Refused as refused:
        summary["refused"] = refused.code
        job.report("failed", code=refused.code, message=refused.message)
    except Exception as error:  # noqa: BLE001
        # This worker's own RuntimeErrors name a step and a place, never the document.
        summary["failed"] = where(error) + (f": {error}" if type(error) is RuntimeError else "")
        job.report("failed", code="internal", message=FAILED)
    finally:
        jail.clear_temp()
    summary.update(seconds=round(time.time() - job.started, 1), steps=job.steps, peakMb=jail.peak_mb())
    print(json.dumps(summary))
    return summary
