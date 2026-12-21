"""In-memory stand-in for the platform API and S3 presigned URLs, shaped like platform/api/src."""
import base64
import hashlib
import json
import re
import urllib.parse
from types import SimpleNamespace

from remarp_cli.api import ApiError
from remarp_cli.cli import JS_WHITESPACE

UUID_V4 = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def b64(hex_digest: str) -> str:
    return base64.b64encode(bytes.fromhex(hex_digest)).decode('ascii')


class FakePlatform:
    def __init__(self):
        self.decks = {}       # slug -> deck detail dict
        self.heads = {}       # (slug, rev) -> {path: (sha256, size)}
        self.blobs = {}       # sha256 -> bytes
        self.static = {}      # 'static/common/x.css' -> sha256
        self.edge = {}        # KVS
        self.calls = []       # (method, path, body)
        self.s3_calls = []    # (method, url, headers, body)
        self.commit_errors = []  # ApiErrors raised by the next commits, in order
        self.editors = []
        self.customers = {}   # name -> {} (the API keeps only a hash, in the KVS)
        self.customer_errors = []  # ApiErrors raised by the next admin customer calls, in order
        self.customer_warnings = []  # warnings a successful customer PUT reports
        self.session = SimpleNamespace(transport=self.transport, base_url='https://fake.test')

    # --- helpers for tests
    def writes(self, prefix=''):
        return [c for c in self.calls if c[0] != 'GET' and c[1].startswith(prefix)]

    def commits(self, slug=None):
        return [c for c in self.calls
                if c[0] == 'POST' and c[1].endswith('/versions') and (slug is None or '/%s/' % slug in c[1])]

    def seed(self, slug, files, **fields):
        """A deck at rev 1 holding `files` ({path: bytes})."""
        manifest = {}
        for path, data in files.items():
            self.blobs[sha(data)] = data
            manifest[path] = (sha(data), len(data))
        self.decks[slug] = dict({'slug': slug, 'title': slug, 'tags': [], 'entry': 'index.html',
                                 'headRev': 1, 'headVid': 'v1-00000000'}, **fields)
        self.heads[(slug, 1)] = manifest

    # --- Api surface
    def get(self, path):
        return self.request('GET', path)

    def post(self, path, body=None):
        return self.request('POST', path, body)

    def patch(self, path, body=None):
        return self.request('PATCH', path, body)

    def put(self, path, body=None):
        return self.request('PUT', path, body)

    def delete(self, path, body=None):
        return self.request('DELETE', path, body)

    def request(self, method, path, body=None):
        self.calls.append((method, path, json.loads(json.dumps(body))))
        parts = urllib.parse.urlsplit(path)
        query = dict(urllib.parse.parse_qsl(parts.query))
        segs = parts.path.split('/')[3:]  # after /api/v1
        if segs[0] == 'decks':
            if len(segs) == 1 and method == 'POST':
                return self._create(body)
            slug = urllib.parse.unquote(segs[1])
            rest = segs[2:]
            deck = self.decks.get(slug)
            if deck is None:
                raise ApiError(404, 'not_found', '<html>hub 404</html>')
            if not rest and method == 'GET':
                return dict(deck, versions=[{'rev': r} for (s, r) in self.heads if s == slug])
            if not rest and method == 'PATCH':
                deck.update(body)
                return dict(deck)
            if rest == ['files'] and method == 'GET':
                return self._files(slug, int(query.get('rev', deck['headRev'])))
            if rest == ['uploads'] and method == 'POST':
                return self._uploads(body)
            if rest == ['versions'] and method == 'POST':
                return self._commit(slug, body)
            if rest == ['editors'] and method == 'PUT':
                self.editors = sorted(set(self.editors + ['sub-of-' + e for e in body.get('add', [])])
                                      - set(body.get('remove', [])))
                return {'editors': self.editors}
        if segs[:2] == ['admin', 'customers'] and len(segs) == 3:
            return self._admin_customer(method, urllib.parse.unquote(segs[2]), body)
        if segs == ['customers'] and method == 'GET':
            return {'customers': [
                {'name': n, 'decks': len([d for d in self.decks.values()
                                          if d.get('customer') == n and d.get('headRev')])}
                for n in sorted(self.customers)]}
        if segs[0] == 'admin' and method == 'POST':
            if segs[1] == 'uploads':
                return self._uploads(body)
            if segs[1] == 'static':
                for f in body['files']:
                    assert f['sha256'] in self.blobs, f
                    self.static['%s/%s' % (body['target'], f['path'])] = f['sha256']
                    if body['target'] == 'static':
                        self.edge[f['path'].split('/')[0]] = 's'
                return {'target': body['target'], 'copied': len(body['files'])}
        raise AssertionError('unexpected %s %s' % (method, path))

    def _create(self, body):
        slug = body['slug']
        if slug in self.customers:
            raise ApiError(400, 'reserved', {'code': 'reserved'})
        if 'customer' in body and body['customer'] not in self.customers:
            raise ApiError(400, 'unknown_customer', {'code': 'unknown_customer'})
        if slug in self.decks:
            raise ApiError(409, 'slug_taken', {'code': 'slug_taken'})
        self.decks[slug] = {'slug': slug, 'title': body.get('title') or slug, 'tags': [],
                            'entry': 'index.html', 'headRev': 0}
        if 'customer' in body:
            self.decks[slug]['customer'] = body['customer']
        return dict(self.decks[slug])

    def _admin_customer(self, method, name, body):
        if self.customer_errors:
            raise self.customer_errors.pop(0)
        if method == 'PUT':
            password = body.get('password')
            # Code points without edge whitespace, as the API counts the minimum.
            if not isinstance(password, str) or len(password.strip(JS_WHITESPACE)) < 8:
                raise ApiError(400, 'weak_password', {'code': 'weak_password',
                                                      'error': 'password must be at least 8 characters'})
            if name in self.decks:
                raise ApiError(409, 'deck_route', {'code': 'deck_route', 'error': 'a deck is named %s' % name})
            created = name not in self.customers
            self.customers[name] = {}
            return {'customer': name, 'created': created, **({'warnings': self.customer_warnings} if self.customer_warnings else {})}
        if method == 'DELETE':
            if name not in self.customers:
                raise ApiError(404, 'not_found', {'code': 'not_found'})
            if any(d.get('customer') == name for d in self.decks.values()):
                raise ApiError(409, 'customer_has_decks',
                               {'code': 'customer_has_decks', 'error': '%s still has decks (taken-down ones included)' % name})
            del self.customers[name]
            return None
        raise AssertionError('unexpected %s customer %s' % (method, name))

    def _files(self, slug, rev):
        manifest = self.heads.get((slug, rev))
        if manifest is None:
            raise ApiError(404, 'not_found', {'code': 'not_found'})
        return {'rev': rev, 'vid': 'v%d-00000000' % rev, 'files': [
            {'path': p, 'sha256': h, 'size': n, 'url': 'https://s3.fake/get/%s' % h}
            for p, (h, n) in sorted(manifest.items())]}

    def _uploads(self, body):
        out, seen = [], set()
        for f in body['files']:
            h = f['sha256']
            if h in self.blobs or h in seen:
                continue
            seen.add(h)
            out.append({'sha256': h, 'url': 'https://s3.fake/put/%s?size=%d' % (h, f['size']),
                        'headers': {'x-amz-checksum-sha256': b64(h)}})
        return {'uploads': out}

    def _commit(self, slug, body):
        assert UUID_V4.match(body['requestId']), body['requestId']
        if self.commit_errors:
            raise self.commit_errors.pop(0)
        deck = self.decks[slug]
        if body['baseRev'] != deck['headRev']:
            raise ApiError(409, 'stale_base', {'code': 'stale_base', 'headRev': deck['headRev']})
        manifest = {}
        for f in body['files']:
            if f['sha256'] not in self.blobs:
                raise ApiError(400, 'missing_blob', {'code': 'missing_blob'})
            manifest[f['path']] = (f['sha256'], len(self.blobs[f['sha256']]))
        rev = deck['headRev'] + 1
        vid = 'v%d-%s' % (rev, body['requestId'].replace('-', '')[:8])
        self.heads[(slug, rev)] = manifest
        deck.update(headRev=rev, headVid=vid)
        return {'rev': rev, 'vid': vid}

    # --- S3 presigned URLs
    def transport(self, method, url, headers, body):
        self.s3_calls.append((method, url, dict(headers), body))
        parts = urllib.parse.urlsplit(url)
        if method == 'PUT' and parts.path.startswith('/put/'):
            h = parts.path[len('/put/'):]
            size = int(dict(urllib.parse.parse_qsl(parts.query))['size'])
            # Mirrors S3 rejecting a body whose signed checksum or length differ.
            if headers != {'x-amz-checksum-sha256': b64(h)} or body is None or len(body) != size or sha(body) != h:
                return 400, b'<Error>BadDigest</Error>'
            self.blobs[h] = body
            return 200, b''
        if method == 'GET' and parts.path.startswith('/get/'):
            h = parts.path[len('/get/'):]
            return (200, self.blobs[h]) if h in self.blobs else (404, b'')
        raise AssertionError('unexpected S3 %s %s' % (method, url))


class ReadOnlyApi:
    """Fails the test on any write; records reads."""

    def __init__(self):
        self.calls = []
        self.session = SimpleNamespace(transport=self._refuse, base_url='https://fake.test')

    def get(self, path):
        self.calls.append(('GET', path))
        raise ApiError(404, 'not_found', '')

    def _refuse(self, *args, **kwargs):
        raise AssertionError('write attempted: %r' % (args,))

    post = patch = put = delete = _refuse
