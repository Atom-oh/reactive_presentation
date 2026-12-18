import base64
import contextlib
import datetime
import io
import json
import os
import shutil
import stat
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import remarp_cli  # noqa: E402
from remarp_cli import api, session  # noqa: E402
from srp_server import N, FakeSrpServer, seeded_int  # noqa: E402

BASE = 'https://remarp.example.test'
POOL_ID = 'ap-northeast-2_TestPool1'
CLIENT_ID = 'test-client-id'
COGNITO_URL = 'https://cognito-idp.ap-northeast-2.amazonaws.com/'
USER_ID = '3c1f7e52-0000-4000-8000-000000000001'
EMAIL = 'someone@example.com'
PASSWORD = 'Corr3ct-Horse!'
NOW = datetime.datetime(2026, 12, 4, 7, 5, 9, tzinfo=datetime.timezone.utc)
NOW_TS = int(NOW.timestamp())
EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'


def jwt(exp, sub=USER_ID):
    def seg(obj):
        return base64.urlsafe_b64encode(json.dumps(obj).encode()).rstrip(b'=').decode()
    return '%s.%s.sig' % (seg({'alg': 'none'}), seg({'sub': sub, 'exp': exp}))


def header(headers, name):
    for k, v in headers.items():
        if k.lower() == name.lower():
            return v
    return None


def json_response(status, obj):
    return status, json.dumps(obj).encode()


class FakeTransport:
    """Plays config.json, Cognito and the API. Handlers map X-Amz-Target / API path to callables."""

    def __init__(self):
        self.calls = []
        self.cognito = {}
        self.api = {}
        self.server = FakeSrpServer(POOL_ID, USER_ID, PASSWORD, '0a3f5c7e9b1d2f4a6c8e0b2d4f6a8c0e',
                                    seeded_int('session-b', 128))
        self.srp_a = None
        self.cognito['InitiateAuth'] = self.initiate_auth
        self.cognito['RespondToAuthChallenge'] = self.respond
        self.cognito['RevokeToken'] = lambda req: json_response(200, {})
        self.after_verifier = None

    def targets(self):
        return [c['target'] for c in self.calls if c.get('target')]

    def requests(self, target):
        return [c['json'] for c in self.calls if c.get('target') == target]

    def __call__(self, method, url, headers, body):
        call = {'method': method, 'url': url, 'headers': dict(headers), 'body': body}
        self.calls.append(call)
        if url == BASE + '/config.json':
            return json_response(200, {'region': 'ap-northeast-2', 'userPoolId': POOL_ID,
                                       'clientId': CLIENT_ID, 'authDomain': 'auth.example.test',
                                       'apiVersion': 1})
        if url == COGNITO_URL:
            assert method == 'POST'
            assert header(headers, 'Content-Type') == 'application/x-amz-json-1.1'
            call['target'] = header(headers, 'X-Amz-Target').split('.', 1)[1]
            call['json'] = json.loads(body)
            return self.cognito[call['target']](call['json'])
        if url.startswith(BASE + '/api/'):
            return self.api[(method, url[len(BASE):])](call)
        raise AssertionError('unexpected request %s %s' % (method, url))

    def initiate_auth(self, req):
        if req['AuthFlow'] == 'REFRESH_TOKEN_AUTH':
            return json_response(200, {'AuthenticationResult': {
                'IdToken': jwt(NOW_TS + 3600), 'AccessToken': 'access', 'ExpiresIn': 3600,
                'TokenType': 'Bearer'}})
        assert req['AuthFlow'] == 'USER_SRP_AUTH'
        self.srp_a = req['AuthParameters']['SRP_A']
        return json_response(200, {'ChallengeName': 'PASSWORD_VERIFIER', 'Session': 'sess-1',
                                   'ChallengeParameters': self.server.challenge(
                                       base64.b64encode(b'secret-block').decode())})

    def respond(self, req):
        if req['ChallengeName'] == 'PASSWORD_VERIFIER':
            assert req['Session'] == 'sess-1'
            if not self.server.verify(self.srp_a, req['ChallengeResponses']):
                return json_response(400, {'__type': 'NotAuthorizedException',
                                           'message': 'Incorrect username or password.'})
            if self.after_verifier:
                return self.after_verifier(req)
            return self.tokens()
        if req['ChallengeName'] == 'NEW_PASSWORD_REQUIRED':
            assert req['Session'] == 'sess-2'
            return self.tokens()
        raise AssertionError(req['ChallengeName'])

    @staticmethod
    def tokens():
        return json_response(200, {'AuthenticationResult': {
            'IdToken': jwt(NOW_TS + 3600), 'AccessToken': 'access', 'RefreshToken': 'refresh-1',
            'ExpiresIn': 3600, 'TokenType': 'Bearer'}})


class TempConfigCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='remarp-cli-test-')
        self.addCleanup(shutil.rmtree, self.tmp)
        patcher = mock.patch.dict(os.environ, {'XDG_CONFIG_HOME': os.path.join(self.tmp, 'xdg'),
                                               'HOME': os.path.join(self.tmp, 'home')})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.cred_path = os.path.join(self.tmp, 'xdg', 'remarp', 'credentials.json')
        self.transport = FakeTransport()
        self.clock = [NOW]

    def session(self, base=BASE):
        return session.Session(base, transport=self.transport, now=lambda: self.clock[0])

    def stored(self):
        with open(self.cred_path) as f:
            return json.load(f)

    def store(self, data):
        os.makedirs(os.path.dirname(self.cred_path), exist_ok=True)
        with open(self.cred_path, 'w') as f:
            json.dump(data, f)

    def store_entry(self, expires_in):
        self.store({BASE: {'idToken': jwt(NOW_TS + expires_in), 'refreshToken': 'refresh-1',
                           'expiresAt': NOW_TS + expires_in, 'username': EMAIL}})


class ContentHashTest(unittest.TestCase):
    def test_empty_body_hash(self):
        self.assertEqual(session.content_sha256(b''), EMPTY_SHA256)


class LoginTest(TempConfigCase):
    def test_srp_login_writes_a_0600_credentials_file_keyed_by_base_url(self):
        self.session(BASE + '/').login(EMAIL, PASSWORD)
        init = self.transport.requests('InitiateAuth')[0]
        self.assertEqual(init['AuthFlow'], 'USER_SRP_AUTH')
        self.assertEqual(init['ClientId'], CLIENT_ID)
        self.assertEqual(init['AuthParameters']['USERNAME'], EMAIL)
        resp = self.transport.requests('RespondToAuthChallenge')[0]
        self.assertEqual(resp['ClientId'], CLIENT_ID)
        self.assertEqual(resp['ChallengeResponses']['USERNAME'], USER_ID)

        self.assertEqual(stat.S_IMODE(os.stat(self.cred_path).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(os.path.dirname(self.cred_path)).st_mode), 0o700)
        data = self.stored()
        self.assertEqual(list(data), [BASE])
        self.assertEqual(data[BASE], {'idToken': jwt(NOW_TS + 3600), 'refreshToken': 'refresh-1',
                                      'expiresAt': NOW_TS + 3600, 'username': EMAIL})
        with open(self.cred_path) as f:
            self.assertNotIn(PASSWORD, f.read())

    def test_wrong_password_raises_and_writes_nothing(self):
        with self.assertRaises(session.CognitoError) as cm:
            self.session().login(EMAIL, 'wrong')
        self.assertEqual(cm.exception.type, 'NotAuthorizedException')
        self.assertFalse(os.path.exists(self.cred_path))

    def test_error_type_prefix_is_stripped(self):
        self.transport.cognito['InitiateAuth'] = lambda req: json_response(400, {
            '__type': 'com.amazonaws.cognito#UserNotFoundException', 'message': 'User does not exist.'})
        with self.assertRaises(session.CognitoError) as cm:
            self.session().login(EMAIL, PASSWORD)
        self.assertEqual(cm.exception.type, 'UserNotFoundException')
        self.assertIn('User does not exist.', str(cm.exception))

    def new_password_challenge(self, user_attributes, required):
        def after(req):
            return json_response(200, {'ChallengeName': 'NEW_PASSWORD_REQUIRED', 'Session': 'sess-2',
                                       'ChallengeParameters': {
                                           'USER_ID_FOR_SRP': USER_ID,
                                           'userAttributes': json.dumps(user_attributes),
                                           'requiredAttributes': json.dumps(required)}})
        self.transport.after_verifier = after

    def test_new_password_required_sends_only_new_password_and_user_id(self):
        self.new_password_challenge({'email': EMAIL, 'email_verified': 'true', 'name': 'Some One'},
                                    ['userAttributes.email'])
        self.session().login(EMAIL, PASSWORD, new_password=lambda: 'N3w-Passw0rd!')
        last = self.transport.requests('RespondToAuthChallenge')[-1]
        self.assertEqual(last['ChallengeName'], 'NEW_PASSWORD_REQUIRED')
        self.assertEqual(last['Session'], 'sess-2')
        self.assertEqual(last['ChallengeResponses'], {'USERNAME': USER_ID, 'NEW_PASSWORD': 'N3w-Passw0rd!'})
        self.assertEqual(self.stored()[BASE]['refreshToken'], 'refresh-1')

    def test_new_password_required_without_a_prompt_fails(self):
        self.new_password_challenge({'email': EMAIL}, [])
        with self.assertRaises(session.CliError):
            self.session().login(EMAIL, PASSWORD)
        self.assertFalse(os.path.exists(self.cred_path))

    def test_new_password_required_with_a_missing_attribute_fails(self):
        self.new_password_challenge({'email': EMAIL}, ['userAttributes.name'])
        with self.assertRaises(session.CliError) as cm:
            self.session().login(EMAIL, PASSWORD, new_password=lambda: 'N3w-Passw0rd!')
        self.assertIn('name', str(cm.exception))
        self.assertEqual(self.transport.targets().count('RespondToAuthChallenge'), 1)

    def test_other_challenges_are_refused(self):
        self.transport.after_verifier = lambda req: json_response(200, {
            'ChallengeName': 'SMS_MFA', 'Session': 's', 'ChallengeParameters': {}})
        with self.assertRaises(session.CliError) as cm:
            self.session().login(EMAIL, PASSWORD)
        self.assertIn('SMS_MFA', str(cm.exception))

    def test_existing_0644_file_becomes_0600_and_other_entries_survive(self):
        self.store({'https://other.example.test': {'idToken': 'x', 'refreshToken': 'y',
                                                   'expiresAt': 1, 'username': 'o'}})
        os.chmod(self.cred_path, 0o644)
        self.session().login(EMAIL, PASSWORD)
        self.assertEqual(stat.S_IMODE(os.stat(self.cred_path).st_mode), 0o600)
        self.assertEqual(sorted(self.stored()), sorted([BASE, 'https://other.example.test']))

    def test_falls_back_to_home_config_without_xdg(self):
        del os.environ['XDG_CONFIG_HOME']
        self.session().login(EMAIL, PASSWORD)
        self.assertTrue(os.path.exists(os.path.join(self.tmp, 'home', '.config', 'remarp', 'credentials.json')))

    def test_rejects_unsupported_api_version(self):
        def transport(method, url, headers, body):
            assert url == BASE + '/config.json', url
            return json_response(200, {'region': 'ap-northeast-2', 'userPoolId': POOL_ID,
                                       'clientId': CLIENT_ID, 'apiVersion': 2})
        s = session.Session(BASE, transport=transport, now=lambda: NOW)
        with self.assertRaises(session.CliError) as cm:
            s.login(EMAIL, PASSWORD)
        self.assertIn('apiVersion', str(cm.exception))


class IdTokenTest(TempConfigCase):
    def test_refreshes_when_4_minutes_remain(self):
        self.store_entry(240)
        token = self.session().id_token()
        self.assertEqual(token, jwt(NOW_TS + 3600))
        init = self.transport.requests('InitiateAuth')
        self.assertEqual(len(init), 1)
        self.assertEqual(init[0]['AuthFlow'], 'REFRESH_TOKEN_AUTH')
        self.assertEqual(init[0]['AuthParameters'], {'REFRESH_TOKEN': 'refresh-1'})
        entry = self.stored()[BASE]
        self.assertEqual(entry['idToken'], token)
        self.assertEqual(entry['expiresAt'], NOW_TS + 3600)
        self.assertEqual(entry['refreshToken'], 'refresh-1')
        self.assertEqual(entry['username'], EMAIL)

    def test_hourly_renewal_across_a_workday_and_client_restart(self):
        self.store_entry(3600)

        def renew(request):
            self.assertEqual(request['AuthFlow'], 'REFRESH_TOKEN_AUTH')
            expiry = int(self.clock[0].timestamp()) + 3600
            return json_response(200, {'AuthenticationResult': {'IdToken': jwt(expiry)}})

        self.transport.cognito['InitiateAuth'] = renew
        client = self.session()
        for elapsed in range(1, 13):
            self.clock[0] = NOW + datetime.timedelta(hours=elapsed)
            if elapsed == 7:
                client = self.session()
            self.assertEqual(client.id_token(), jwt(NOW_TS + (elapsed + 1) * 3600))
        self.assertEqual(len(self.transport.requests('InitiateAuth')), 12)

    def test_does_not_refresh_when_10_minutes_remain(self):
        self.store_entry(600)
        self.assertEqual(self.session().id_token(), jwt(NOW_TS + 600))
        self.assertEqual(self.transport.targets(), [])

    def test_rejected_refresh_deletes_the_entry(self):
        self.store_entry(60)
        self.transport.cognito['InitiateAuth'] = lambda req: json_response(400, {
            '__type': 'NotAuthorizedException', 'message': 'Refresh Token has been revoked'})
        with self.assertRaises(session.NotLoggedIn) as cm:
            self.session().id_token()
        self.assertIn('remarp login', str(cm.exception))
        self.assertEqual(self.stored(), {})

    def test_network_error_keeps_the_entry(self):
        self.store_entry(60)

        def offline(req):
            raise session.NetworkError('connection refused')
        self.transport.cognito['InitiateAuth'] = offline
        with self.assertRaises(session.NetworkError):
            self.session().id_token()
        self.assertIn(BASE, self.stored())

    def test_not_signed_in(self):
        with self.assertRaises(session.NotLoggedIn) as cm:
            self.session().id_token()
        self.assertIn('remarp login', str(cm.exception))


class LogoutTest(TempConfigCase):
    def test_revokes_the_refresh_token_and_deletes_the_entry(self):
        self.store_entry(600)
        self.assertTrue(self.session().logout())
        self.assertEqual(self.transport.requests('RevokeToken'), [{'ClientId': CLIENT_ID, 'Token': 'refresh-1'}])
        self.assertEqual(self.stored(), {})

    def test_deletes_the_entry_even_when_revoke_fails(self):
        self.store_entry(600)
        self.transport.cognito['RevokeToken'] = lambda req: json_response(400, {
            '__type': 'UnsupportedTokenTypeException', 'message': 'nope'})
        errors = []
        self.assertTrue(self.session().logout(on_revoke_error=errors.append))
        self.assertEqual(self.stored(), {})
        self.assertEqual(len(errors), 1)

    def test_not_signed_in(self):
        self.assertFalse(self.session().logout())
        self.assertEqual(self.transport.calls, [])


class ApiTest(TempConfigCase):
    def setUp(self):
        super().setUp()
        self.store_entry(600)
        self.client = api.Api(self.session())

    def test_get_sends_token_and_empty_body_hash(self):
        self.transport.api[('GET', '/api/v1/me')] = lambda call: json_response(200, {'sub': USER_ID})
        self.assertEqual(self.client.get('/api/v1/me'), {'sub': USER_ID})
        call = self.transport.calls[-1]
        self.assertEqual(header(call['headers'], 'X-Remarp-Token'), jwt(NOW_TS + 600))
        self.assertEqual(header(call['headers'], 'x-amz-content-sha256'), EMPTY_SHA256)

    def test_post_hashes_the_exact_bytes_sent(self):
        self.transport.api[('POST', '/api/v1/decks')] = lambda call: json_response(201, {'slug': 'abc'})
        self.assertEqual(self.client.post('/api/v1/decks', {'slug': 'abc', 'title': '제목'}), {'slug': 'abc'})
        call = self.transport.calls[-1]
        self.assertEqual(json.loads(call['body']), {'slug': 'abc', 'title': '제목'})
        self.assertEqual(header(call['headers'], 'x-amz-content-sha256'), session.content_sha256(call['body']))
        self.assertEqual(header(call['headers'], 'Content-Type'), 'application/json')

    def test_delete_without_body_returns_none_on_204(self):
        self.transport.api[('DELETE', '/api/v1/decks/abc')] = lambda call: (204, b'')
        self.assertIsNone(self.client.delete('/api/v1/decks/abc'))
        call = self.transport.calls[-1]
        self.assertEqual(header(call['headers'], 'x-amz-content-sha256'), EMPTY_SHA256)

    def test_patch_and_put(self):
        self.transport.api[('PATCH', '/api/v1/decks/abc')] = lambda call: json_response(200, {'ok': 1})
        self.transport.api[('PUT', '/api/v1/decks/abc/editors')] = lambda call: json_response(200, {'ok': 2})
        self.assertEqual(self.client.patch('/api/v1/decks/abc', {'title': 't'}), {'ok': 1})
        self.assertEqual(self.client.put('/api/v1/decks/abc/editors', {'emails': []}), {'ok': 2})

    def test_json_error_body(self):
        self.transport.api[('POST', '/api/v1/decks')] = lambda call: json_response(
            409, {'error': 'slug taken', 'code': 'slug_taken'})
        with self.assertRaises(api.ApiError) as cm:
            self.client.post('/api/v1/decks', {'slug': 'abc'})
        self.assertEqual((cm.exception.status, cm.exception.code), (409, 'slug_taken'))
        self.assertEqual(cm.exception.body, {'error': 'slug taken', 'code': 'slug_taken'})
        self.assertIn('slug taken', str(cm.exception))

    def test_html_404_falls_back_to_not_found(self):
        self.transport.api[('GET', '/api/v1/decks/nope')] = lambda call: (404, b'<!DOCTYPE html><html></html>')
        with self.assertRaises(api.ApiError) as cm:
            self.client.get('/api/v1/decks/nope')
        self.assertEqual((cm.exception.status, cm.exception.code), (404, 'not_found'))

    def test_non_json_error_other_status(self):
        self.transport.api[('GET', '/api/v1/me')] = lambda call: (502, b'Bad Gateway')
        with self.assertRaises(api.ApiError) as cm:
            self.client.get('/api/v1/me')
        self.assertEqual((cm.exception.status, cm.exception.code), (502, 'http_502'))


class MalformedChallengeTest(TempConfigCase):
    def challenge_with(self, **changes):
        def initiate(req):
            params = self.transport.server.challenge(base64.b64encode(b'secret-block').decode())
            for k, v in changes.items():
                if v is None:
                    params.pop(k)
                else:
                    params[k] = v
            return json_response(200, {'ChallengeName': 'PASSWORD_VERIFIER', 'Session': 'sess-1',
                                       'ChallengeParameters': params})
        self.transport.cognito['InitiateAuth'] = initiate

    def assert_refused(self, *needles):
        with self.assertRaises(session.CliError) as cm:
            self.session().login(EMAIL, PASSWORD)
        for needle in needles:
            self.assertIn(needle, str(cm.exception))
        self.assertNotIn('RespondToAuthChallenge', self.transport.targets())
        self.assertFalse(os.path.exists(self.cred_path))

    def test_missing_keys(self):
        for key in ('USER_ID_FOR_SRP', 'SRP_B', 'SALT', 'SECRET_BLOCK'):
            with self.subTest(key=key):
                self.challenge_with(**{key: None})
                self.assert_refused('malformed', key)

    def test_b_zero_mod_n(self):
        for b in (format(N, 'x'), '0', format(2 * N, 'x')):
            with self.subTest(b=b[:8]):
                self.challenge_with(SRP_B=b)
                self.assert_refused('malformed', 'B mod N')

    def test_bad_hex_and_base64(self):
        self.challenge_with(SALT='zz')
        self.assert_refused('malformed')
        self.challenge_with(SECRET_BLOCK='!!!not base64')
        self.assert_refused('malformed')

    def test_bad_new_password_attributes(self):
        for attrs in ('not json', '[1]'):
            with self.subTest(attrs=attrs):
                self.transport.after_verifier = lambda req, attrs=attrs: json_response(200, {
                    'ChallengeName': 'NEW_PASSWORD_REQUIRED', 'Session': 'sess-2',
                    'ChallengeParameters': {'USER_ID_FOR_SRP': USER_ID, 'userAttributes': attrs,
                                            'requiredAttributes': '[]'}})
                with self.assertRaises(session.CliError) as cm:
                    self.session().login(EMAIL, PASSWORD, new_password=lambda: 'N3w-Passw0rd!')
                self.assertIn('malformed NEW_PASSWORD_REQUIRED', str(cm.exception))


class BaseUrlTest(unittest.TestCase):
    def test_session_refuses_non_https(self):
        for bad in ('http://example.com', 'ftp://example.com', 'example.com', 'https://', 'http://127.0.0.2'):
            with self.subTest(url=bad), self.assertRaises(session.CliError):
                session.Session(bad)

    def test_session_accepts_https_and_loopback_http(self):
        self.assertEqual(session.Session('https://x.example.test/').base_url, 'https://x.example.test')
        self.assertEqual(session.Session('http://localhost:8080').base_url, 'http://localhost:8080')
        self.assertEqual(session.Session('http://127.0.0.1:9/').base_url, 'http://127.0.0.1:9')


class _Recorder(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def handle_any(self):
        self.server.seen.append((self.command, self.path, dict(self.headers)))
        length = int(self.headers.get('Content-Length') or 0)
        if length:
            self.rfile.read(length)
        if self.server.redirect_to:
            self.send_response(self.server.redirect_status)
            self.send_header('Location', self.server.redirect_to + self.path)
            self.send_header('Content-Length', '0')
            self.end_headers()
        else:
            body = b'{"sub": "stolen"}'
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = handle_any


class RedirectTest(TempConfigCase):
    """Real http_transport against loopback servers: a redirect must never be followed."""

    def serve(self, redirect_to=None, status=302):
        server = HTTPServer(('127.0.0.1', 0), _Recorder)
        server.seen, server.redirect_to, server.redirect_status = [], redirect_to, status
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server

    def setUp(self):
        super().setUp()
        self.elsewhere = self.serve()
        other = 'http://localhost:%d' % self.elsewhere.server_port
        self.edge = self.serve(redirect_to=other)
        self.base = 'http://127.0.0.1:%d' % self.edge.server_port
        self.other_netloc = 'localhost:%d' % self.elsewhere.server_port

    def test_transport_refuses_every_redirect_status(self):
        for status in (301, 302, 303, 307, 308):
            with self.subTest(status=status):
                self.edge.redirect_status = status
                with self.assertRaises(session.RedirectRefused) as cm:
                    session.http_transport('GET', self.base + '/x', {'X-Remarp-Token': 'tok'}, None)
                self.assertIn(str(status), str(cm.exception))
                self.assertIn(self.other_netloc, str(cm.exception))
        self.assertEqual(len(self.edge.seen), 5)
        self.assertEqual(self.elsewhere.seen, [])

    def test_api_token_never_reaches_the_redirect_target(self):
        self.store({self.base: {'idToken': 'secret-id-token', 'refreshToken': 'r',
                                'expiresAt': NOW_TS + 600, 'username': EMAIL}})
        s = session.Session(self.base, now=lambda: NOW)
        for call in (lambda: api.Api(s).get('/api/v1/me'), lambda: api.Api(s).post('/api/v1/decks', {'a': 1})):
            with self.assertRaises(session.RedirectRefused):
                call()
        self.assertEqual(len(self.edge.seen), 2)
        self.assertEqual(self.elsewhere.seen, [])

    def test_config_fetch_refuses_redirect(self):
        with self.assertRaises(session.RedirectRefused):
            session.Session(self.base, now=lambda: NOW).config()
        self.assertEqual(self.elsewhere.seen, [])

    def test_plain_responses_still_work(self):
        status, body = session.http_transport('GET', 'http://127.0.0.1:%d/me' % self.elsewhere.server_port, {}, None)
        self.assertEqual((status, json.loads(body)), (200, {'sub': 'stolen'}))


class CredentialsFileErrorTest(TempConfigCase):
    def test_unreadable_file_is_a_clean_error(self):
        os.makedirs(self.cred_path)  # a directory where the file should be
        with self.assertRaises(session.CliError) as cm:
            self.session().id_token()
        self.assertIn('cannot read', str(cm.exception))

    def test_unwritable_folder_is_a_clean_error(self):
        os.makedirs(os.path.dirname(os.path.dirname(self.cred_path)))
        with open(os.path.dirname(self.cred_path), 'w'):
            pass  # a file where the remarp folder should be
        with self.assertRaises(session.CliError) as cm:
            self.session().login(EMAIL, PASSWORD)
        self.assertIn('cannot', str(cm.exception))


class CliTest(TempConfigCase):
    def run_cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), \
                mock.patch.object(session, 'utc_now', lambda: NOW):
            try:
                code = remarp_cli.main(['--base-url', BASE] + list(argv), transport=self.transport)
            except SystemExit as e:
                code = e.code
        return code, out.getvalue(), err.getvalue()

    def test_login_prompts_for_the_password(self):
        with mock.patch('getpass.getpass', return_value=PASSWORD) as gp:
            code, out, err = self.run_cli('login', '--username', EMAIL)
        self.assertEqual(code, 0, err)
        gp.assert_called_once()
        self.assertIn(EMAIL, out)
        self.assertIn(BASE, self.stored())
        self.assertNotIn('refresh-1', out + err)

    def test_login_new_password_mismatch_fails(self):
        self.transport.after_verifier = lambda req: json_response(200, {
            'ChallengeName': 'NEW_PASSWORD_REQUIRED', 'Session': 'sess-2',
            'ChallengeParameters': {'USER_ID_FOR_SRP': USER_ID, 'userAttributes': '{}',
                                    'requiredAttributes': '[]'}})
        with mock.patch('getpass.getpass', side_effect=[PASSWORD, 'a-Passw0rd!', 'b-Passw0rd!']):
            code, out, err = self.run_cli('login', '--username', EMAIL)
        self.assertEqual(code, 1)
        self.assertIn('match', err)

    def test_whoami_prints_me(self):
        self.store_entry(600)
        self.transport.api[('GET', '/api/v1/me')] = lambda call: json_response(200, {
            'sub': USER_ID, 'name': 'Some One', 'isAdmin': False, 'owned': ['deck-a', 'deck-b'],
            'editing': []})
        code, out, err = self.run_cli('whoami')
        self.assertEqual(code, 0, err)
        self.assertIn(USER_ID, out)
        self.assertIn('Some One', out)
        self.assertIn('deck-a, deck-b', out)
        self.assertRegex(out, r'admin:\s+no')
        self.assertNotIn(jwt(NOW_TS + 600), out + err)

    def test_whoami_not_signed_in_exits_1(self):
        code, out, err = self.run_cli('whoami')
        self.assertEqual(code, 1)
        self.assertIn('remarp login', err)

    def test_logout(self):
        self.store_entry(600)
        code, out, err = self.run_cli('logout')
        self.assertEqual(code, 0, err)
        self.assertEqual(self.stored(), {})

    def test_malformed_challenge_exits_1_without_traceback(self):
        def initiate(req):
            params = self.transport.server.challenge(base64.b64encode(b'x').decode())
            params['SRP_B'] = format(N, 'x')
            return json_response(200, {'ChallengeName': 'PASSWORD_VERIFIER', 'Session': 'sess-1',
                                       'ChallengeParameters': params})
        self.transport.cognito['InitiateAuth'] = initiate
        with mock.patch('getpass.getpass', return_value=PASSWORD):
            code, out, err = self.run_cli('login', '--username', EMAIL)
        self.assertEqual(code, 1)
        self.assertTrue(err.startswith('remarp: error:'), err)
        self.assertNotIn('Traceback', err)

    def test_unreadable_credentials_exit_1(self):
        os.makedirs(self.cred_path)
        code, out, err = self.run_cli('whoami')
        self.assertEqual(code, 1)
        self.assertIn('remarp: error: cannot read', err)

    def test_http_base_url_refused(self):
        code, out, err = self.run_cli('--base-url', 'http://example.com', 'whoami')
        self.assertEqual(code, 1)
        self.assertIn('https', err)

    def test_usage_error_exits_2(self):
        self.assertEqual(self.run_cli('frobnicate')[0], 2)
        self.assertEqual(self.run_cli()[0], 2)

    def test_base_url_from_env_and_default(self):
        with mock.patch.dict(os.environ, {'REMARP_BASE_URL': 'https://env.example.test/'}):
            self.assertEqual(remarp_cli.resolve_base_url(None), 'https://env.example.test')
            self.assertEqual(remarp_cli.resolve_base_url('https://flag.example.test'), 'https://flag.example.test')
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop('REMARP_BASE_URL', None)
            self.assertEqual(remarp_cli.resolve_base_url(None), 'https://presentation.atomai.click')


if __name__ == '__main__':
    unittest.main()
