"""Tests for verify-parity.py; no network (a fake fetcher stands in for both hosts)."""
import hashlib
import importlib.util
import os
import http.server
import threading
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location('verify_parity', os.path.join(_HERE, 'verify-parity.py'))
vp = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(vp)

R = vp.Response


def ok(body=b'x', ctype='text/html; charset=utf-8', status=200, **headers):
    h = {'content-type': ctype}
    h.update({k.lower().replace('_', '-'): v for k, v in headers.items()})
    return R(status, h, body)


class Normalizers(unittest.TestCase):
    def test_content_type_ignores_case_and_parameter_order(self):
        a = vp.norm_content_type('Text/HTML; Charset=UTF-8; x=1')
        b = vp.norm_content_type('text/html; x=1; charset=utf-8')
        self.assertEqual(a, b)
        self.assertNotEqual(a, vp.norm_content_type('text/html'))

    def test_missing_content_type(self):
        self.assertEqual(vp.norm_content_type(None), '')

    def test_location_is_compared_as_path(self):
        self.assertEqual(vp.location_path('https://presentation.atomai.click/a/b/'), '/a/b/')
        self.assertEqual(vp.location_path('/a/b/'), '/a/b/')
        self.assertEqual(vp.location_path('https://x.example/a?q=1'), '/a?q=1')
        self.assertIsNone(vp.location_path(None))

    def test_sitemap_locs(self):
        xml = b'<urlset><url><loc> https://h/a/ </loc></url><url><loc>https://h/b?x=1&amp;y=2</loc></url></urlset>'
        self.assertEqual(vp.sitemap_locs(xml), {'https://h/a/', 'https://h/b?x=1&y=2'})

    def test_hidden_segment(self):
        self.assertTrue(vp.hidden_segment('vllm-on-eks/_theme/a.css'))
        self.assertTrue(vp.hidden_segment('claude-code-fsi/x/.claude/y'))
        self.assertFalse(vp.hidden_segment('common/theme.css'))
        self.assertFalse(vp.hidden_segment('a/b.c/d'))


class Plan(unittest.TestCase):
    TRACKED = ['index.html', 'robots.txt', 'sitemap.xml', 'favicon.png', 'CLAUDE.md', 'README.md', 'CNAME',
               '화해.md', 'docs/a.html', 'common/theme.css', 'common/_x/y.css', 'CallOps',
               'deck-a/index.html', 'deck-a/01.html', 'deck-a/_presentation.md', 'deck-a/notes/n.md',
               'deck-a/.claude/z.json', 'deck-a/img/p.png', 'other/index.html']

    def plan(self):
        return vp.build_plan(self.TRACKED, ['deck-a'], ('common', 'favicon.png', 'CallOps'))

    def test_migrated_set(self):
        p = self.plan()
        self.assertIn('deck-a/01.html', p.files)
        self.assertIn('common/theme.css', p.files)
        self.assertIn('CallOps', p.files)
        self.assertIn('index.html', p.files)
        self.assertIn('robots.txt', p.files)
        for gone in ('CLAUDE.md', '화해.md', 'docs/a.html', 'other/index.html'):
            self.assertNotIn(gone, p.files)

    def test_internal_paths_are_the_tracked_remainder(self):
        p = self.plan()
        self.assertEqual(set(p.internal), {'CLAUDE.md', 'README.md', 'CNAME', '화해.md', 'docs/a.html',
                                           'other/index.html'})

    def test_expected_404s(self):
        p = self.plan()
        self.assertTrue(p.expect404('deck-a/_presentation.md'))
        self.assertTrue(p.expect404('deck-a/notes/n.md'))
        self.assertTrue(p.expect404('deck-a/.claude/z.json'))
        self.assertTrue(p.expect404('common/_x/y.css'))
        self.assertFalse(p.expect404('deck-a/01.html'))
        self.assertFalse(p.expect404('index.html'))

    def test_folders_with_and_without_slash(self):
        p = self.plan()
        self.assertIn('deck-a', p.folders)
        self.assertIn('deck-a/img', p.folders)
        self.assertIn('common', p.folders)
        self.assertNotIn('deck-a/.claude', p.folders)
        self.assertNotIn('docs', p.folders)

    def test_request_paths(self):
        p = self.plan()
        reqs = [r for r, _ in p.requests()]
        self.assertIn('/deck-a/01.html', reqs)
        self.assertIn('/deck-a', reqs)
        self.assertIn('/deck-a/', reqs)
        self.assertIn('/', reqs)
        self.assertIn('/deck-a/_presentation.md', reqs)
        self.assertEqual(len(reqs), len(set(reqs)))


class Compare(unittest.TestCase):
    def test_identical_passes(self):
        self.assertEqual(vp.compare('/a.html', ok(b'x'), ok(b'x'), False), [])

    def test_status_mismatch(self):
        f = vp.compare('/a.html', ok(b'x'), ok(b'', status=404), False)
        self.assertEqual(len(f), 1)
        self.assertIn('status', f[0])

    def test_body_hash_mismatch(self):
        f = vp.compare('/a.html', ok(b'x'), ok(b'y'), False)
        self.assertTrue(any('sha256' in m for m in f))

    def test_content_type_mismatch_reports_both_values(self):
        f = vp.compare('/a.css', ok(b'x', 'text/css; charset=utf-8'), ok(b'x', 'text/css'), False)
        self.assertEqual(len(f), 1)
        self.assertIn('text/css; charset=utf-8', f[0])
        self.assertIn('text/css', f[0])

    def test_content_type_parameter_order_is_fine(self):
        a = ok(b'x', 'text/html; a=1; charset=utf-8')
        b = ok(b'x', 'TEXT/html; charset=UTF-8; a=1')
        self.assertEqual(vp.compare('/a.html', a, b, False), [])

    def test_redirect_compares_location_path_not_body(self):
        old = R(301, {'location': 'https://presentation.atomai.click/d/'}, b'<html>pages</html>')
        new = R(301, {'location': '/d/'}, b'')
        self.assertEqual(vp.compare('/d', old, new, False), [])
        new2 = R(301, {'location': '/e/'}, b'')
        self.assertTrue(any('location' in m for m in vp.compare('/d', old, new2, False)))

    def test_expected_404_both_must_be_404(self):
        self.assertEqual(vp.compare('/d/_x', ok(b'', status=404), ok(b'z', status=404), True), [])
        f = vp.compare('/d/_x', ok(b'', status=404), ok(b'z'), True)
        self.assertEqual(len(f), 1)
        f = vp.compare('/d/_x', ok(b'z'), ok(b'', status=404), True)
        self.assertEqual(len(f), 1)

    def test_both_404_unexpected_is_equal(self):
        self.assertEqual(vp.compare('/d/', ok(b'a', status=404), ok(b'b', status=404), False), [])

    def test_sitemap_compares_url_sets(self):
        a = b'<urlset><url><loc>https://h/a/</loc></url><url><loc>https://h/b/</loc></url></urlset>'
        b = b'<?xml version="1.0"?>\n<urlset>\n<url><loc>https://h/b/</loc></url>\n<url><loc>https://h/a/</loc></url></urlset>'
        self.assertEqual(vp.compare('/sitemap.xml', ok(a, 'application/xml'), ok(b, 'application/xml'), False), [])
        c = b'<urlset><url><loc>https://h/a/</loc></url></urlset>'
        f = vp.compare('/sitemap.xml', ok(a, 'application/xml'), ok(c, 'application/xml'), False)
        self.assertTrue(any('https://h/b/' in m for m in f))


class Links(unittest.TestCase):
    def test_extract_parent_relative_links(self):
        html = ('<link rel="stylesheet" href="../common/theme.css?v=1"><a href="../other/#x">o</a>'
                '<img src="../common/img/a%20b.png"><a href="02.html">no</a><a href="/abs">no</a>'
                '<a href="../../outside">no</a><script src="../common/app.js"></script>')
        got = vp.extract_links('deck-a/01.html', html)
        self.assertEqual(sorted(got), ['common/app.js', 'common/img/a b.png', 'common/theme.css', 'other/'])

    def test_nested_file_resolution(self):
        got = vp.extract_links('deck-a/sub/p.html', '<a href="../x.html"></a><a href="../../y.html"></a>')
        self.assertEqual(sorted(got), ['deck-a/x.html', 'y.html'])


class Run(unittest.TestCase):
    def fake(self, hosts):
        def fetch(base, path):
            return hosts[base].get(path, ok(b'', status=404))
        return fetch

    def test_end_to_end_counts_and_expected_differences(self):
        tracked = ['index.html', 'deck-a/index.html', 'CLAUDE.md']
        plan = vp.build_plan(tracked, ['deck-a'], ())
        page = {'/': ok(b'hub'), '/index.html': ok(b'hub'), '/deck-a/index.html': ok(b'd'),
                '/deck-a/': ok(b'd'), '/deck-a': R(301, {'location': '/deck-a/'}, b'')}
        old = dict(page)
        old['/CLAUDE.md'] = ok(b'doc', 'text/markdown')
        res = vp.run(plan, 'OLD', 'NEW', self.fake({'OLD': old, 'NEW': dict(page)}), lambda p: b'', workers=2)
        self.assertEqual(res.failures, [])
        self.assertEqual(res.expected_differences, ['/CLAUDE.md'])
        self.assertGreater(res.passed, 0)

    def test_internal_path_live_on_new_host_fails(self):
        plan = vp.build_plan(['index.html', 'CLAUDE.md'], [], ())
        page = {'/': ok(b'hub'), '/index.html': ok(b'hub'), '/CLAUDE.md': ok(b'doc')}
        res = vp.run(plan, 'OLD', 'NEW', self.fake({'OLD': page, 'NEW': page}), lambda p: b'', workers=2)
        self.assertEqual(len(res.failures), 1)
        self.assertIn('/CLAUDE.md', res.failures[0])

    def test_broken_link_on_new_host_fails(self):
        plan = vp.build_plan(['index.html', 'deck-a/01.html', 'common/t.css'], ['deck-a'], ('common',))
        html = b'<link href="../common/t.css">'
        old = {'/': ok(b'h'), '/index.html': ok(b'h'), '/deck-a/01.html': ok(html), '/common/t.css': ok(b'c', 'text/css'),
               '/deck-a': R(301, {'location': '/deck-a/'}, b''), '/deck-a/': ok(b'', status=404),
               '/common': R(301, {'location': '/common/'}, b''), '/common/': ok(b'', status=404)}
        new = dict(old)
        del new['/common/t.css']
        res = vp.run(plan, 'OLD', 'NEW', self.fake({'OLD': old, 'NEW': new}),
                     lambda p: html if p == 'deck-a/01.html' else b'', workers=2)
        self.assertTrue(any('/common/t.css' in m and 'link' in m for m in res.failures))

    def test_fetch_exception_is_a_failure(self):
        plan = vp.build_plan(['index.html'], [], ())

        def fetch(base, path):
            raise OSError('boom')
        res = vp.run(plan, 'OLD', 'NEW', fetch, lambda p: b'', workers=2)
        self.assertTrue(res.failures)
        self.assertTrue(all('boom' in m for m in res.failures))

    def test_summary_line(self):
        res = vp.Result(passed=3, failures=['a', 'b'], expected_differences=[])
        self.assertEqual(vp.summary(res).splitlines()[0], 'PASS 3 / FAIL 2')
        self.assertIn('a', vp.summary(res))


class Retry(unittest.TestCase):
    def test_retries_transient_then_succeeds(self):
        calls = []

        def once():
            calls.append(1)
            if len(calls) < 3:
                raise OSError('reset')
            return 'ok'
        self.assertEqual(vp.with_retry(once, attempts=3, sleep=lambda s: None), 'ok')

    def test_gives_up(self):
        def always():
            raise OSError('reset')
        with self.assertRaises(OSError):
            vp.with_retry(always, attempts=2, sleep=lambda s: None)


class _Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        srv = self.server
        srv.hits[self.path] = srv.hits.get(self.path, 0) + 1
        n = srv.hits[self.path]
        if self.path == '/redir':
            self.send_response(301)
            self.send_header('Location', '/target')
            self.send_header('Content-Length', '0')
            self.end_headers()
        elif self.path == '/throttle' and n == 1:
            self.send_response(429)
            self.send_header('Retry-After', '2')
            self.send_header('Content-Length', '0')
            self.end_headers()
        elif self.path == '/alwaysbusy':
            self.send_response(503)
            self.send_header('Content-Length', '0')
            self.end_headers()
        elif self.path == '/truncated' and n == 1:
            self.send_response(200)
            self.send_header('Content-Length', '100')
            self.end_headers()
            self.wfile.write(b'short')
            self.close_connection = True
        else:
            self.send_response(200)
            self.send_header('Content-Type', 'text/plain')
            self.send_header('Content-Length', '2')
            self.end_headers()
            self.wfile.write(b'ok')


class Fetcher(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), _Handler)
        cls.srv.hits = {}
        cls.base = 'http://127.0.0.1:%d' % cls.srv.server_address[1]
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()

    def setUp(self):
        self.srv.hits.clear()
        self.sleeps = []
        self.fetch = vp.make_fetcher(5, sleep=self.sleeps.append)

    def test_redirect_returned_not_followed(self):
        r = self.fetch(self.base, '/redir')
        self.assertEqual(r.status, 301)
        self.assertEqual(r.headers['location'], '/target')
        self.assertNotIn('/target', self.srv.hits)

    def test_429_retried_honouring_retry_after(self):
        r = self.fetch(self.base, '/throttle')
        self.assertEqual((r.status, r.body), (200, b'ok'))
        self.assertEqual(self.srv.hits['/throttle'], 2)
        self.assertEqual(self.sleeps, [2])

    def test_incomplete_read_retried(self):
        r = self.fetch(self.base, '/truncated')
        self.assertEqual((r.status, r.body), (200, b'ok'))
        self.assertEqual(self.srv.hits['/truncated'], 2)

    def test_exhausted_retries_raise_fetch_error(self):
        with self.assertRaises(vp.FetchError) as cm:
            self.fetch(self.base, '/alwaysbusy')
        self.assertIn('503', str(cm.exception))
        self.assertEqual(self.srv.hits['/alwaysbusy'], 3)

    def test_retry_after_is_capped(self):
        self.assertEqual(vp.retry_delay('9999', 1), vp.MAX_RETRY_AFTER)
        self.assertEqual(vp.retry_delay(None, 2), 1.0)
        self.assertEqual(vp.retry_delay('junk', 1), 0.5)

    def test_fetch_error_is_not_a_parity_mismatch(self):
        plan = vp.build_plan(['index.html'], [], ())

        def fetch(base, path):
            raise vp.FetchError('gave up')
        res = vp.run(plan, 'OLD', 'NEW', fetch, lambda p: b'', workers=2)
        self.assertTrue(all('fetch error' in m for m in res.failures))


class Coverage(unittest.TestCase):
    def test_summary_reports_counts(self):
        res = vp.Result(1, [], [])
        text = vp.summary(res, {'decks': 13, 'static files': 5, 'requests': 40})
        self.assertIn('decks=13', text.splitlines()[1])
        self.assertIn('requests=40', text.splitlines()[1])

    def test_coverage_failures(self):
        tracked = ['index.html', 'a/index.html']
        self.assertEqual(vp.coverage_failures([], {}), ['no deck covered: the hub yields zero decks'])
        self.assertEqual(vp.coverage_failures(['a'], {}), [])
        fails = vp.coverage_failures(['a'], {'b': 'the hub links to b/ but there is no such folder'})
        self.assertEqual(len(fails), 1)
        self.assertIn('b', fails[0])
        self.assertEqual(vp.untracked_decks(['a', 'b'], tracked), ['b'])


if __name__ == '__main__':
    unittest.main()
