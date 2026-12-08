"""Authenticated JSON calls to the Remarp platform API."""
from __future__ import annotations

import json
from typing import Any, Optional

from .session import CliError, Session, content_sha256


class ApiError(CliError):
    def __init__(self, status: int, code: str, body: Any):
        message = body.get('error') if isinstance(body, dict) and body.get('error') else code
        super().__init__('HTTP %d %s: %s' % (status, code, message))
        self.status = status
        self.code = code
        self.body = body

    @classmethod
    def from_response(cls, status: int, raw: bytes) -> 'ApiError':
        try:
            body: Any = json.loads(raw)
        except ValueError:
            body = raw.decode('utf-8', 'replace')
        if isinstance(body, dict) and isinstance(body.get('code'), str):
            return cls(status, body['code'], body)
        # A 404 body may be the hub's HTML error page rather than API JSON.
        return cls(status, 'not_found' if status == 404 else 'http_%d' % status, body)


class Api:
    def __init__(self, session: Session):
        self.session = session

    def get(self, path: str) -> Any:
        return self.request('GET', path)

    def post(self, path: str, body: Any = None) -> Any:
        return self.request('POST', path, body)

    def patch(self, path: str, body: Any = None) -> Any:
        return self.request('PATCH', path, body)

    def put(self, path: str, body: Any = None) -> Any:
        return self.request('PUT', path, body)

    def delete(self, path: str, body: Any = None) -> Any:
        return self.request('DELETE', path, body)

    def request(self, method: str, path: str, body: Any = None) -> Any:
        if not path.startswith('/'):
            raise ValueError('API path must start with /: %r' % path)
        data = b'' if body is None else json.dumps(body, ensure_ascii=False).encode('utf-8')
        headers = {
            'Accept': 'application/json',
            'X-Remarp-Token': self.session.id_token(),
            'x-amz-content-sha256': content_sha256(data),
        }
        if body is not None:
            headers['Content-Type'] = 'application/json'
        send: Optional[bytes] = None if method == 'GET' else data
        status, raw = self.session.transport(method, self.session.base_url + path, headers, send)
        if not 200 <= status < 300:
            raise ApiError.from_response(status, raw)
        if status == 204 or not raw.strip():
            return None
        try:
            return json.loads(raw)
        except ValueError as e:
            raise CliError('%s %s returned a non-JSON body' % (method, path)) from e
