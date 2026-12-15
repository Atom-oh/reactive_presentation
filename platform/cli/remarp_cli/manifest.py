"""Deck folder manifests: POSIX relative NFC paths with SHA-256 and size."""
from __future__ import annotations

import hashlib
import os
import sys
import unicodedata
from html.parser import HTMLParser
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Tuple

from .session import CliError

SKIP_DIRS = frozenset({'.git', '__pycache__'})
SKIP_FILES = frozenset({'.git', '.DS_Store', '.remarp-manifest.json'})
_CHUNK = 1 << 20
_warned_env: set = set()  # disk paths already reported; import scans each folder more than once


def is_env_file(name: str) -> bool:
    """`.env` and `.env.<anything>` hold secrets; they are never published as deck sources."""
    return name == '.env' or name.startswith('.env.')


class ScannedFile:
    """One manifest entry plus where its bytes come from (a file on disk or inline data)."""

    def __init__(self, path: str, sha256: str, size: int, source: Optional[Path] = None,
                 data: Optional[bytes] = None):
        self.path, self.sha256, self.size, self.source, self.data = path, sha256, size, source, data

    @classmethod
    def from_bytes(cls, path: str, data: bytes) -> 'ScannedFile':
        return cls(path, hashlib.sha256(data).hexdigest(), len(data), data=data)

    def entry(self) -> dict:
        return {'path': self.path, 'sha256': self.sha256, 'size': self.size}

    def read(self) -> bytes:
        """The bytes that were hashed; refuses a file that changed since the scan."""
        if self.data is not None:
            return self.data
        if self.source is None:
            raise CliError('%s has no source' % self.path)
        try:
            data = self.source.read_bytes()
        except OSError as e:
            raise CliError('cannot read %s: %s' % (self.source, e.strerror or e)) from e
        if len(data) != self.size or hashlib.sha256(data).hexdigest() != self.sha256:
            raise CliError('%s changed while publishing; run the command again' % self.source)
        return data


def _hash_file(path: Path) -> tuple:
    h = hashlib.sha256()
    size = 0
    try:
        with open(path, 'rb') as f:
            for chunk in iter(lambda: f.read(_CHUNK), b''):
                h.update(chunk)
                size += len(chunk)
    except OSError as e:
        raise CliError('cannot read %s: %s' % (path, e.strerror or e)) from e
    return h.hexdigest(), size


def _folded(segment: str) -> str:
    return unicodedata.normalize('NFC', unicodedata.normalize('NFC', segment).casefold())


def find_collision(paths: Iterable[str]) -> Optional[Tuple[str, str]]:
    """Two paths that would be one file or folder on a normalisation- or case-insensitive filesystem."""
    spelled: Dict[str, str] = {}
    files: Dict[str, str] = {}
    for path in paths:
        full = '/'.join(_folded(p) for p in path.split('/'))
        if full in files:
            return files[full], path
        files[full] = path
        parts = path.split('/')
        for i in range(1, len(parts) + 1):
            prefix = '/'.join(parts[:i])
            key = '/'.join(_folded(p) for p in parts[:i])
            other = spelled.setdefault(key, prefix)
            if other != prefix:
                return other, prefix
    return None


def _inside(root: str, path: str) -> bool:
    return os.path.commonpath([root, path]) == root


def scan_files(folder: Path) -> List[ScannedFile]:
    folder = Path(folder)
    if not folder.is_dir():
        raise CliError('%s is not a folder' % folder)
    root = os.path.realpath(str(folder))
    found: List[Tuple[str, str]] = []  # (raw relative path, disk path)

    def scan_error(error: OSError) -> None:
        # os.walk otherwise silently drops unreadable asset folders from a new revision.
        raise CliError('cannot scan %s: %s' % (error.filename or root, error.strerror or error)) from error

    for dirpath, dirnames, filenames in os.walk(root, onerror=scan_error):
        rel_dir = os.path.relpath(dirpath, root)
        for d in list(dirnames):
            if d in SKIP_DIRS:
                dirnames.remove(d)
            elif os.path.islink(os.path.join(dirpath, d)):
                raise CliError('%s is a directory symlink, which remarp does not follow'
                               % os.path.join(rel_dir, d))
        dirnames.sort()
        for name in sorted(filenames):
            if name in SKIP_FILES or name.endswith('.pyc'):
                continue
            disk = os.path.join(dirpath, name)
            rel = os.path.normpath(os.path.join(rel_dir, name)).replace(os.sep, '/')
            if is_env_file(name):
                if disk not in _warned_env:
                    _warned_env.add(disk)
                    print('remarp: warning: skipped %s (environment files are never uploaded)' % rel,
                          file=sys.stderr)
                continue
            if os.path.islink(disk) and not _inside(root, os.path.realpath(disk)):
                raise CliError('%s is a symlink to outside the folder' % rel)
            if not os.path.isfile(disk):
                continue  # sockets, FIFOs, broken links
            found.append((rel, disk))
    clash = find_collision(rel for rel, _ in found)
    if clash:
        raise CliError('%s and %s would be the same file on macOS or Windows; rename one' % clash)
    out = []
    for rel, disk in found:
        sha256, size = _hash_file(Path(disk))
        out.append(ScannedFile(unicodedata.normalize('NFC', rel), sha256, size, source=Path(disk)))
    return sorted(out, key=lambda f: f.path)


class _DeckHeader(HTMLParser):
    version: Optional[str] = None

    def handle_starttag(self, tag, attrs):
        if tag == 'html':
            attributes = dict(attrs)
            if attributes.get('data-rp-format') == '1':
                self.version = attributes.get('data-rp-fw') or ''


VIEWER_PATHS = ('common/slide-framework.js', '_fw/4.0/remarp.js')
_VIEWER_MARKER = b'\n/* remarp mobile viewer sha256: '


def _framework_source(file: ScannedFile) -> bytes:
    """A pulled runtime can already have a generated tail. Keep hand edits safe."""
    data = file.read()
    source, marker, tail = data.rpartition(_VIEWER_MARKER)
    if not marker:
        return data
    digest, _, viewer = tail.partition(b' */\n')
    if hashlib.sha256(viewer).hexdigest().encode() != digest:
        raise CliError('modified mobile viewer in %s; reconcile edits before publishing' % file.path)
    return source


def include_mobile_viewer(files: List[ScannedFile]) -> None:
    """Bundle at the existing, versioned JS URL, including behind customer gates."""
    for index, file in enumerate(files):
        if file.path not in VIEWER_PATHS:
            continue
        source = _framework_source(file)
        if b'class SlideFramework' not in source:
            continue
        try:
            viewer = Path(__file__).with_name('mobile-viewer.js').read_bytes()
        except OSError as error:
            raise CliError('cannot read mobile-viewer.js: %s' % error) from error
        digest = hashlib.sha256(viewer).hexdigest().encode()
        files[index] = ScannedFile.from_bytes(file.path, source + _VIEWER_MARKER + digest + b' */\n' + viewer)


def include_framework(files: List[ScannedFile], root: Optional[Path]) -> None:
    """Bundle the shared HTML v1 runtime without changing the local deck."""
    entries = {f.path: f for f in files}
    if 'index.html' not in entries:
        return
    header = _DeckHeader()
    html = entries['index.html'].read()
    if b'data-rp-format' not in html.lower():
        return
    header.feed(html.decode('utf-8', errors='replace'))
    if header.version is None:
        return
    if header.version != '4.0':
        raise CliError('unsupported HTML v1 framework version: %r' % header.version)
    prefix = '_fw/4.0/'
    if root is not None:
        base = (root / '4.0').resolve()
        if base.parent != root.resolve() or not base.is_dir():
            raise CliError('expected a framework directory at %s/4.0' % root)
        for name in ('remarp.js', 'theme.css', 'contract.json', 'parts.html', 'slide-renderer.js', 'export-utils.js'):
            source = base / name
            if source.is_symlink():
                raise CliError('refusing framework symlink: %s' % source)
            if not source.is_file():
                continue
            try:
                digest, size = _hash_file(source)
            except OSError as error:
                raise CliError('cannot read %s: %s' % (source, error)) from error
            path = prefix + name
            if path in entries and entries[path].sha256 != digest:
                if name != 'remarp.js' or hashlib.sha256(_framework_source(entries[path])).hexdigest() != digest:
                    raise CliError('local %s differs from the shared framework' % path)
            entries[path] = ScannedFile(path, digest, size, source=source)
    for name in ('remarp.js', 'theme.css'):
        if prefix + name not in entries or not entries[prefix + name].size:
            raise CliError('missing %s%s for HTML v1; supply --framework-root <framework>' % (prefix, name))
    clash = find_collision(entries)
    if clash:
        raise CliError('%s and %s would be the same file on macOS or Windows' % clash)
    files[:] = sorted(entries.values(), key=lambda f: f.path)


def scan(folder: Path) -> List[dict]:
    return [f.entry() for f in scan_files(folder)]
