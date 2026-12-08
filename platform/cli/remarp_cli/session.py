"""Cognito sign-in state for one Remarp base URL, stored in the user's credentials file."""
from __future__ import annotations

import base64
import datetime
import hashlib
import http.client
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Callable, Optional, Tuple

from . import srp

TIMEOUT = 30
REFRESH_MARGIN = 300
_TARGET_PREFIX = 'AWSCognitoIdentityProviderService.'

# (method, url, headers, body) -> (status, body)
Transport = Callable[[str, str, dict, Optional[bytes]], Tuple[int, bytes]]


class CliError(Exception):
    pass


class NetworkError(CliError):
    pass


class NotLoggedIn(CliError):
    pass


class RedirectRefused(NetworkError):
    pass


class CognitoError(CliError):
    def __init__(self, type_: str, message: str):
        super().__init__('%s: %s' % (type_, message) if message else type_)
        self.type = type_
        self.message = message


def content_sha256(body: bytes) -> str:
    return hashlib.sha256(body).hexdigest()


def utc_now() -> datetime.datetime:
    return datetime.datetime.now(datetime.timezone.utc)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    # Returning None makes urllib raise HTTPError for the 3xx instead of following it.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


# No endpoint redirects, and following one would copy X-Remarp-Token to the target.
_OPENER = urllib.request.build_opener(_NoRedirect)


def http_transport(method: str, url: str, headers: dict, body: Optional[bytes]) -> Tuple[int, bytes]:
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with _OPENER.open(req, timeout=TIMEOUT) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:  # subclass of URLError: must come first
        try:
            if 300 <= e.code < 400:
                target = urllib.parse.urljoin(url, e.headers.get('Location') or '')
                raise RedirectRefused('%s %s answered HTTP %d redirecting to %s; refusing to follow'
                                      % (method, url, e.code, urllib.parse.urlsplit(target).netloc or '?'))
            try:
                return e.code, e.read()
            except (http.client.HTTPException, OSError):
                return e.code, b''
        finally:
            e.close()
    except (urllib.error.URLError, http.client.HTTPException, OSError) as e:
        raise NetworkError('%s %s failed: %s' % (method, url, getattr(e, 'reason', e))) from e


def normalize_base_url(base_url: str) -> str:
    """Strips the trailing slash; refuses anything but https (plain http only for loopback)."""
    base = base_url.rstrip('/')
    parts = urllib.parse.urlsplit(base)
    local = parts.scheme == 'http' and parts.hostname in ('localhost', '127.0.0.1')
    if not (parts.scheme == 'https' or local) or not parts.hostname:
        raise CliError('base URL must be https:// (got %r)' % base_url)
    return base


def credentials_path() -> str:
    xdg = os.environ.get('XDG_CONFIG_HOME')
    root = xdg if xdg and os.path.isabs(xdg) else os.path.join(os.path.expanduser('~'), '.config')
    return os.path.join(root, 'remarp', 'credentials.json')


def _load_all() -> dict:
    path = credentials_path()
    try:
        with open(path, encoding='utf-8') as f:
            data = json.load(f)
    except FileNotFoundError:
        return {}
    except OSError as e:
        raise CliError('cannot read %s: %s' % (path, e.strerror or e)) from e
    except ValueError as e:
        raise CliError('%s is not valid JSON (%s); delete it and sign in again' % (path, e)) from e
    if not isinstance(data, dict):
        raise CliError('%s is not a JSON object; delete it and sign in again' % path)
    return data


def _save_all(data: dict) -> None:
    save_private_json(credentials_path(), data)


def save_private_json(path: str, data: dict) -> None:
    """Replaces `path` atomically with mode 0600 (its folder 0700)."""
    try:
        _write_private(path, data)
    except OSError as e:
        raise CliError('cannot write %s: %s' % (path, e.strerror or e)) from e


def _write_private(path: str, data: dict) -> None:
    folder = os.path.dirname(path)
    os.makedirs(folder, mode=0o700, exist_ok=True)
    os.chmod(folder, 0o700)
    tmp = '%s.%d.tmp' % (path, os.getpid())
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        if hasattr(os, 'fchmod'):
            os.fchmod(fd, 0o600)  # os.open's mode only applies on creation
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            fd = -1
            json.dump(data, f, indent=2, sort_keys=True)
            f.write('\n')
        os.replace(tmp, path)
    except BaseException:
        if fd >= 0:
            os.close(fd)
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def _describe(e: Exception) -> str:
    return 'missing %s' % e if isinstance(e, KeyError) else str(e) or type(e).__name__


def _jwt_exp(token: str) -> Optional[int]:
    try:
        seg = token.split('.')[1]
        claims = json.loads(base64.urlsafe_b64decode(seg + '=' * (-len(seg) % 4)))
        return int(claims['exp'])
    except (IndexError, ValueError, KeyError, TypeError):
        return None


class Session:
    def __init__(self, base_url: str, *, transport: Optional[Transport] = None,
                 now: Optional[Callable[[], datetime.datetime]] = None):
        self.base_url = normalize_base_url(base_url)
        self.transport = transport or http_transport
        self._now = now or utc_now
        self._config: Optional[dict] = None

    def config(self) -> dict:
        if self._config is None:
            url = self.base_url + '/config.json'
            status, body = self.transport('GET', url, {'Accept': 'application/json'}, None)
            if status != 200:
                raise CliError('could not read %s (HTTP %d)' % (url, status))
            try:
                cfg = json.loads(body)
            except ValueError as e:
                raise CliError('%s is not JSON' % url) from e
            if not isinstance(cfg, dict) or cfg.get('apiVersion') != 1:
                raise CliError('%s: unsupported apiVersion %r; update the remarp CLI'
                               % (url, cfg.get('apiVersion') if isinstance(cfg, dict) else None))
            region, pool, client = cfg.get('region'), cfg.get('userPoolId'), cfg.get('clientId')
            if not (isinstance(region, str) and re.fullmatch(r'[a-z0-9-]+', region)
                    and isinstance(pool, str) and '_' in pool and isinstance(client, str) and client):
                raise CliError('%s is missing region, userPoolId or clientId' % url)
            self._config = cfg
        return self._config

    def entry(self) -> Optional[dict]:
        entry = _load_all().get(self.base_url)
        keys = ('idToken', 'refreshToken', 'expiresAt', 'username')
        if not (isinstance(entry, dict) and all(k in entry for k in keys)
                and isinstance(entry['expiresAt'], (int, float))):
            return None
        return entry

    def login(self, username: str, password: str,
              new_password: Optional[Callable[[], str]] = None) -> None:
        cfg = self.config()
        client = srp.SrpClient(cfg['userPoolId'], cfg['clientId'])
        resp = self._cognito('InitiateAuth', {
            'AuthFlow': 'USER_SRP_AUTH',
            'ClientId': cfg['clientId'],
            'AuthParameters': client.start(username),
        })
        user_id = None
        for _ in range(3):
            if 'AuthenticationResult' in resp:
                break
            name = resp.get('ChallengeName')
            params = resp.get('ChallengeParameters') or {}
            if name == 'PASSWORD_VERIFIER' and user_id is None:
                try:
                    responses = client.answer(params, password, self._now())
                except (KeyError, ValueError, TypeError) as e:  # includes the B % N and u == 0 refusals
                    raise CliError('refusing a malformed PASSWORD_VERIFIER challenge: %s' % _describe(e)) from e
                user_id = responses['USERNAME']
            elif name == 'NEW_PASSWORD_REQUIRED':
                responses = self._new_password_responses(params, user_id, new_password)
            else:
                raise CliError('sign-in needs the %s challenge, which remarp does not support' % name)
            req = {'ChallengeName': name, 'ClientId': cfg['clientId'], 'ChallengeResponses': responses}
            if resp.get('Session'):
                req['Session'] = resp['Session']
            resp = self._cognito('RespondToAuthChallenge', req)
        result = resp.get('AuthenticationResult')
        if not result:
            raise CliError('sign-in did not finish (last challenge %s)' % resp.get('ChallengeName'))
        self._store(result, username, refresh_token=result.get('RefreshToken'))

    @staticmethod
    def _new_password_responses(params: dict, user_id: Optional[str],
                                new_password: Optional[Callable[[], str]]) -> dict:
        try:
            have = json.loads(params.get('userAttributes') or '{}')
            required = json.loads(params.get('requiredAttributes') or '[]')
            missing = [a.split('.', 1)[-1] for a in required if a.split('.', 1)[-1] not in have]
            target = params.get('USER_ID_FOR_SRP') or user_id
            if not isinstance(have, dict) or not isinstance(target, str):
                raise ValueError('userAttributes or USER_ID_FOR_SRP')
        except (ValueError, TypeError, AttributeError) as e:
            raise CliError('refusing a malformed NEW_PASSWORD_REQUIRED challenge: %s' % _describe(e)) from e
        if missing:
            raise CliError('the account is missing required attributes (%s); ask an admin to set them'
                           % ', '.join(missing))
        if new_password is None:
            raise CliError('a new password is required; sign in with `remarp login`')
        return {'USERNAME': target, 'NEW_PASSWORD': new_password()}

    def id_token(self) -> str:
        entry = self.entry()
        if not entry:
            raise NotLoggedIn('not signed in to %s; run remarp login' % self.base_url)
        if entry['expiresAt'] - self._now().timestamp() >= REFRESH_MARGIN:
            return entry['idToken']
        cfg = self.config()
        try:
            resp = self._cognito('InitiateAuth', {
                'AuthFlow': 'REFRESH_TOKEN_AUTH',
                'ClientId': cfg['clientId'],
                'AuthParameters': {'REFRESH_TOKEN': entry['refreshToken']},
            })
        except CognitoError as e:
            if e.type == 'NotAuthorizedException':
                self._delete()
                raise NotLoggedIn('the session for %s has ended; run remarp login' % self.base_url) from e
            raise
        result = resp.get('AuthenticationResult') or {}
        if not result.get('IdToken'):
            raise CliError('token refresh returned no ID token')
        # The refresh token rotates only when the client enables rotation.
        self._store(result, entry['username'], refresh_token=result.get('RefreshToken') or entry['refreshToken'])
        return result['IdToken']

    def logout(self, on_revoke_error: Optional[Callable[[CliError], None]] = None) -> bool:
        """Revokes the refresh token and forgets the entry; False when not signed in."""
        entry = self.entry()
        if not entry:
            return False
        try:
            self._cognito('RevokeToken', {'ClientId': self.config()['clientId'], 'Token': entry['refreshToken']})
        except CliError as e:
            if on_revoke_error:
                on_revoke_error(e)
        self._delete()
        return True

    def _store(self, result: dict, username: str, refresh_token: Optional[str]) -> None:
        id_token = result.get('IdToken')
        if not id_token or not refresh_token:
            raise CliError('sign-in returned no tokens')
        expires_at = _jwt_exp(id_token)
        if expires_at is None:
            expires_at = int(self._now().timestamp()) + int(result.get('ExpiresIn', 3600))
        data = _load_all()
        data[self.base_url] = {'idToken': id_token, 'refreshToken': refresh_token,
                               'expiresAt': expires_at, 'username': username}
        _save_all(data)

    def _delete(self) -> None:
        data = _load_all()
        if data.pop(self.base_url, None) is not None:
            _save_all(data)

    def _cognito(self, target: str, payload: dict) -> dict:
        url = 'https://cognito-idp.%s.amazonaws.com/' % self.config()['region']
        status, body = self.transport('POST', url, {
            'Content-Type': 'application/x-amz-json-1.1',
            'X-Amz-Target': _TARGET_PREFIX + target,
        }, json.dumps(payload).encode('utf-8'))
        try:
            data = json.loads(body) if body else {}
        except ValueError:
            data = None
        if status == 200 and isinstance(data, dict):
            return data
        if not isinstance(data, dict):
            raise CognitoError('HTTP%d' % status, 'unexpected response from Cognito %s' % target)
        type_ = str(data.get('__type') or 'HTTP%d' % status).rsplit('#', 1)[-1]
        raise CognitoError(type_, str(data.get('message') or data.get('Message') or ''))
