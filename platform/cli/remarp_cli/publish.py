"""remarp publish and pull: upload a deck folder as it is, or download a version of one."""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import urllib.parse
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from . import manifest
from .api import ApiError
from .session import CliError, NetworkError

EXIT_COMMON_CHANGED = 3
EXIT_STALE_BASE = 4
STATE_FILE = '.remarp-manifest.json'
_TRANSIENT_RETRIES = 2
_FRONT_MATTER = re.compile(r'\A\ufeff?---\r?\n(.*?)\r?\n---(?:\r?\n|\Z)', re.S)


class CommandExit(CliError):
    """A refusal with its own process exit code."""

    def __init__(self, message: str, exit_code: int):
        super().__init__(message)
        self.exit_code = exit_code


def deck_path(slug: str, suffix: str = '') -> str:
    return '/api/v1/decks/%s%s' % (urllib.parse.quote(slug, safe=''), suffix)


def _yaml_scalar(raw: str) -> str:
    raw = raw.strip()
    if len(raw) >= 2 and raw[0] == raw[-1] == '"':
        try:
            return str(json.loads(raw))
        except ValueError:
            return raw[1:-1]
    if len(raw) >= 2 and raw[0] == raw[-1] == "'":
        return raw[1:-1].replace("''", "'")
    return re.sub(r'\s+#.*$', '', raw)


def presentation_title(folder: Path) -> str:
    """The top-level `title:` of `_presentation.md` front matter, or ''."""
    try:
        text = (Path(folder) / '_presentation.md').read_text(encoding='utf-8')
    except (OSError, UnicodeDecodeError):
        return ''
    m = _FRONT_MATTER.match(text)
    if not m:
        return ''
    for line in m.group(1).splitlines():
        t = re.match(r'title:(.*)$', line)
        if t:
            return _yaml_scalar(t.group(1)).strip()
    return ''


def read_state(folder: Path) -> Optional[dict]:
    """The `.remarp-manifest.json` that `pull` leaves, when present and well-formed."""
    try:
        data = json.loads((Path(folder) / STATE_FILE).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    if isinstance(data, dict) and isinstance(data.get('slug'), str) and isinstance(data.get('rev'), int):
        return data
    return None


def _write_state(folder: Path, slug: str, rev: int, vid: Any) -> None:
    (Path(folder) / STATE_FILE).write_text(json.dumps({'slug': slug, 'rev': rev, 'vid': vid}, indent=2) + '\n',
                                           encoding='utf-8')


def head_files(api: Any, slug: str, rev: int) -> Tuple[Dict[str, str], Any]:
    """{path: sha256} of a version and its vid."""
    listing = api.get(deck_path(slug, '/files?rev=%d' % rev)) or {}
    return {f['path']: f['sha256'] for f in listing.get('files') or []}, listing.get('vid')


def local_files(files: Sequence[manifest.ScannedFile]) -> Dict[str, str]:
    return {f.path: f.sha256 for f in files}


def upload_missing(api: Any, uploads_path: str, files: Sequence[manifest.ScannedFile]) -> int:
    """Asks for presigned PUTs and sends each missing blob; returns how many were sent."""
    resp = api.post(uploads_path, {'files': [f.entry() for f in files]}) or {}
    by_hash = {f.sha256: f for f in files}
    uploads = resp.get('uploads') or []
    for u in uploads:
        f = by_hash.get(u.get('sha256'))
        if f is None or not isinstance(u.get('url'), str):
            raise CliError('the platform asked for a blob that was not offered: %r' % u.get('sha256'))
        body = f.read()
        # Exactly the signed headers: no token, and the body length the URL was signed for.
        status, raw = api.session.transport('PUT', u['url'], dict(u.get('headers') or {}), body)
        if status != 200:
            raise CliError('upload of %s failed: HTTP %d %s' % (f.path, status, raw[:200].decode('utf-8', 'replace')))
    return len(uploads)


def _commit(api: Any, slug: str, base_rev: int, files: Sequence[manifest.ScannedFile],
            request_id: Optional[str], unreleased: bool = False) -> dict:
    rid = request_id or str(uuid.uuid4())
    body_files = [{'path': f.path, 'sha256': f.sha256} for f in files]
    # Refused when the owner released the deck after it was read, so a private version never goes live by surprise.
    guard = {'unreleased': True} if unreleased else {}
    stale_retries = 0
    transport_retries = 0
    fresh_id_used = False
    while True:
        try:
            return api.post(deck_path(slug, '/versions'),
                            {'baseRev': base_rev, 'requestId': rid, 'files': body_files, **guard}) or {}
        except ApiError as e:
            if e.status == 409 and e.code == 'stale_base':
                head = e.body.get('headRev') if isinstance(e.body, dict) else None
                # Same head as our base: a transaction conflict, not a newer version.
                if head == base_rev and stale_retries < _TRANSIENT_RETRIES:
                    stale_retries += 1
                    continue
                raise CommandExit('%s: the platform head is rev %s, not the base rev %d; nothing was published. '
                                  'Pull the head (remarp pull %s) and reapply your changes.'
                                  % (slug, head if head is not None else '?', base_rev, slug),
                                  EXIT_STALE_BASE) from e
            if e.status == 409 and e.code == 'released':
                raise CommandExit('%s: its owner released the deck in the meantime; nothing was published. Publish '
                                  'again to update the live deck.' % slug, EXIT_STALE_BASE) from e
            if e.status == 409 and e.code == 'vid_collision' and not fresh_id_used:
                fresh_id_used = True
                rid = str(uuid.uuid4())
                continue
            if e.status >= 500 and transport_retries < _TRANSIENT_RETRIES:
                transport_retries += 1
                continue
            raise
        except NetworkError:
            if transport_retries >= _TRANSIENT_RETRIES:
                raise
            transport_retries += 1


def _create_deck(api: Any, slug: str, title: str, customer: Optional[str]) -> dict:
    body = {'slug': slug, 'title': title}
    if customer is not None:
        body['customer'] = customer
    try:
        return api.post('/api/v1/decks', body) or {}
    except ApiError as e:
        if e.status == 400 and e.code == 'unknown_customer':
            raise CliError('there is no customer named %s; an admin creates it with remarp customer set %s'
                           % (customer, customer)) from e
        if e.status == 400 and e.code == 'reserved':
            raise CliError('%s cannot be a deck slug: it is a reserved word or a customer name' % slug) from e
        raise


def deck_url(api: Any, slug: str, customer: Optional[str]) -> str:
    prefix = '/%s' % customer if customer else ''
    return '%s%s/%s/' % (api.session.base_url, prefix, slug)


def _note_unreleased(deck: dict) -> None:
    if deck.get('unreleased'):
        print('Not public yet: the URL answers 404 until the owner releases the deck in Remarp for Mac.')


def publish(api: Any, folder: Path, slug: str, allow_common_changes: bool = False,
            request_id: Optional[str] = None, base_rev: Optional[int] = None, write_state: bool = True,
            overwrite: bool = False, customer: Optional[str] = None, framework_root: Optional[Path] = None,
            refresh_viewer: bool = False) -> int:
    """Publishes the folder byte for byte as the deck's next version; returns the head rev afterwards.

    The base is `base_rev`, else the folder's pulled rev, else the head only when the deck has none yet
    or `overwrite` is set; any other base than the head is refused, so no one's version is lost unseen.
    `customer` makes a new deck a customer deck; an existing deck keeps its own and must not differ.
    """
    folder = Path(folder)
    files = manifest.scan_files(folder)
    manifest.include_framework(files, framework_root)
    if not files:
        raise CliError('%s has no files to publish' % folder)
    try:
        deck = api.get(deck_path(slug)) or {}
    except ApiError as e:
        if e.status != 404:
            raise
        title = presentation_title(folder) or folder.resolve().name
        deck = _create_deck(api, slug, title, customer)
        print('Created deck %s' % slug)
    else:
        if customer is not None and deck.get('customer') != customer:
            owner = 'belongs to customer %s' % deck['customer'] if deck.get('customer') else 'is a public deck'
            raise CliError('%s %s, so it cannot be published for customer %s; nothing was published. '
                           'Publish under another slug instead.' % (slug, owner, customer))
    url = deck_url(api, slug, deck.get('customer'))
    head_rev = int(deck.get('headRev') or 0)

    if base_rev is None:
        state = read_state(folder)
        if state is not None and state['slug'] == slug:
            base_rev = state['rev']
        elif head_rev > 0 and not overwrite:
            raise CommandExit('%s: the platform already has rev %d and this folder was not pulled from it; '
                              'nothing was published. Pull the head into a new folder (remarp pull %s <folder>) '
                              'and reapply your changes there, or pass --overwrite to replace the head with '
                              'this folder.' % (slug, head_rev, slug), EXIT_STALE_BASE)
        else:
            base_rev = head_rev
    if base_rev != head_rev:
        raise CommandExit('%s: this copy is based on rev %d but the platform head is rev %d; nothing was '
                          'published. Pull the head and reapply your changes.' % (slug, base_rev, head_rev),
                          EXIT_STALE_BASE)

    if head_rev > 0:
        head, head_vid = head_files(api, slug, head_rev)
        local = local_files(files)
        if local == head and not refresh_viewer:
            print('%s: no changes (rev %d)' % (slug, head_rev))
            print('URL: %s' % url)
            _note_unreleased(deck)
            if write_state:
                _write_state(folder, slug, head_rev, head_vid)
            return head_rev
        changed = sorted(p for p in set(local) | set(head)
                         if p.startswith('common/') and local.get(p) != head.get(p))
        if changed and not allow_common_changes:
            raise CommandExit(
                '%s: these common/ files differ from rev %d:\n  %s\nA rebuild may have replaced hand fixes; '
                'pass --allow-common-changes to publish them anyway.' % (slug, head_rev, '\n  '.join(changed)),
                EXIT_COMMON_CHANGED)

    sent = upload_missing(api, deck_path(slug, '/uploads'), files)
    result = _commit(api, slug, head_rev, files, request_id, bool(deck.get('unreleased')))
    rev = int(result.get('rev') or 0)
    print('Published %s rev %d (%d files, %d uploaded)' % (slug, rev, len(files), sent))
    print('URL: %s' % url)
    _note_unreleased(deck)
    if write_state:
        _write_state(folder, slug, rev, result.get('vid'))
    return rev


def _safe_relative(path: Any) -> str:
    if not isinstance(path, str) or not path or path.startswith('/') or '\\' in path or '\x00' in path:
        raise CliError('refusing unsafe path from the platform: %r' % (path,))
    parts = path.split('/')
    if any(p in ('', '.', '..') for p in parts) or ':' in parts[0]:
        raise CliError('refusing unsafe path from the platform: %r' % (path,))
    return path


def pull(api: Any, slug: str, dest: Path, rev: Optional[int] = None) -> int:
    """Downloads a version (default: head) into `dest`, which must be absent or empty; returns its rev."""
    dest = Path(dest)
    try:
        return _pull(api, slug, dest, rev)
    except OSError as e:
        raise CliError('cannot write %s: %s' % (e.filename or dest, e.strerror or e)) from e


def _pull(api: Any, slug: str, dest: Path, rev: Optional[int]) -> int:
    if dest.is_symlink():
        raise CliError('%s is a symlink; pull into a real folder' % dest)
    if dest.exists() and (not dest.is_dir() or any(dest.iterdir())):
        raise CliError('%s already exists and is not an empty folder' % dest)
    suffix = '/files' if rev is None else '/files?rev=%d' % rev
    listing = api.get(deck_path(slug, suffix)) or {}
    files: List[Dict[str, Any]] = listing.get('files') or []
    paths = [_safe_relative(f.get('path')) for f in files]
    clash = manifest.find_collision(paths)
    if clash:
        raise CliError('%s: %s and %s would be the same file on macOS or Windows; nothing was downloaded'
                       % ((slug,) + clash))

    tmp = dest.parent / ('.%s.remarp-pull-%d' % (dest.name, os.getpid()))
    shutil.rmtree(str(tmp), ignore_errors=True)
    tmp.mkdir(parents=True)
    try:
        root = os.path.realpath(str(tmp))
        for f, rel in zip(files, paths):
            target = tmp.joinpath(*rel.split('/'))
            if os.path.commonpath([root, os.path.realpath(str(target))]) != root:
                raise CliError('refusing unsafe path from the platform: %r' % rel)
            status, body = api.session.transport('GET', f['url'], {}, None)
            if status != 200:
                raise CliError('download of %s failed: HTTP %d' % (rel, status))
            if hashlib.sha256(body).hexdigest() != f.get('sha256') or len(body) != f.get('size'):
                raise CliError('download of %s does not match its manifest hash' % rel)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(body)
        got_rev = int(listing.get('rev') or 0)
        _write_state(tmp, slug, got_rev, listing.get('vid'))
        if dest.exists():
            dest.rmdir()
        os.replace(str(tmp), str(dest))
    except BaseException:
        shutil.rmtree(str(tmp), ignore_errors=True)
        raise
    print('Pulled %s rev %d into %s (%d files)' % (slug, got_rev, dest, len(files)))
    return got_rev
