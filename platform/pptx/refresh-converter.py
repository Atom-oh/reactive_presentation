#!/usr/bin/env python3
"""Copy the PPTX converter from Atom-oh/oh-my-cloud-skills at one commit, or check the copy.

    python3 platform/pptx/refresh-converter.py --from <clone of oh-my-cloud-skills> <commit>
    python3 platform/pptx/refresh-converter.py --check

The Remarp Mac app and this platform run the same converter. Its source is the other repository:
fix it there, then refresh. `converter/` is never edited here, and `--check` (also run by the tests)
fails when a file differs from `converter.lock.json`, is missing or was added.
"""
import argparse
import hashlib
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
COPY = HERE / "converter"
LOCK = HERE / "converter.lock.json"
REPOSITORY = "https://github.com/Atom-oh/oh-my-cloud-skills"
SKILL = "plugins/aws-content-plugin/skills/reactive-presentation"
# Path in the copy -> path in the source. `app/` and `vendor/remarp/` sit as they do in the Mac app's
# bundle, which is how compile.py finds rp_html.py.
FILES = {
    "LICENSE": "LICENSE",
    **{f"app/{name}.py": f"tools/remarp-mac/app/{name}.py" for name in (
        "compile", "document_html", "pptx_chart", "pptx_shapes", "publish_check", "rebuild", "svg_clean")},
    "vendor/remarp/scripts/rp_html.py": f"{SKILL}/scripts/rp_html.py",
    **{f"_fw/4.0/{name}": f"{SKILL}/framework/4.0/{name}" for name in (
        "contract.json", "export-utils.js", "parts.html", "remarp.js", "slide-renderer.js", "theme.css")},
}


def problems(copy=COPY, lock=LOCK):
    """What differs between the copy and its lock, one line per file."""
    want = json.loads(lock.read_text(encoding="utf-8"))["files"]
    have = {path.relative_to(copy).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
            for path in copy.rglob("*") if path.is_file() and "__pycache__" not in path.parts}
    return ([f"missing: {name}" for name in sorted(want.keys() - have.keys())]
            + [f"not in the lock: {name}" for name in sorted(have.keys() - want.keys())]
            + [f"edited: {name}" for name in sorted(want.keys() & have.keys()) if want[name] != have[name]])


def refresh(clone, commit):
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise SystemExit("give the full 40-character commit")

    def show(path):
        return subprocess.run(["git", "-C", str(clone), "show", f"{commit}:{path}"], check=True, capture_output=True).stdout
    # Read everything first, so a missing file or commit leaves the current copy as it is.
    contents = {name: show(source) for name, source in FILES.items()}
    shutil.rmtree(COPY, ignore_errors=True)
    for name, data in contents.items():
        target = COPY / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    LOCK.write_text(json.dumps({
        "repository": REPOSITORY, "commit": commit,
        "files": {name: hashlib.sha256(data).hexdigest() for name, data in sorted(contents.items())},
    }, indent=2) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--from", dest="clone", type=Path)
    parser.add_argument("commit", nargs="?")
    args = parser.parse_args()
    if args.check == bool(args.clone and args.commit):
        parser.error("use --check, or --from <clone> <commit>")
    if not args.check:
        refresh(args.clone, args.commit)
    found = problems()
    print("\n".join(found) or f"converter matches {json.loads(LOCK.read_text())['commit']}")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main())
