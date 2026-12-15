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
        self.assertEqual(len(f), 1)
        self.assertIn('https://h/b/', f[0])

    def test_sitemap_new_may_list_more_urls_and_reports_them(self):
        old = b'<urlset><url><loc>https://h/a/</loc></url></urlset>'
        new = b'<urlset><url><loc>https://h/a/</loc></url><url><loc>https://h/z/</loc></url></urlset>'
        info = []
        f = vp.compare('/sitemap.xml', ok(old, 'application/xml'), ok(new, 'application/xml'), False, info)
        self.assertEqual(f, [])
        self.assertEqual(len(info), 1)
        self.assertIn('https://h/z/', info[0])


class CacheControl(unittest.TestCase):
    PAGES = 'max-age=600'

    def test_deck_header_within_the_pages_lifetime_passes(self):
        old = ok(b'x', cache_control=self.PAGES)
        new = ok(b'x', cache_control='public, max-age=600, s-maxage=31536000')
        self.assertEqual(vp.compare('/d/a.html', old, new, False), [])
        self.assertEqual(vp.compare('/d/a.html', old, ok(b'x', cache_control='Public, MAX-AGE=300'), False), [])

    def test_immutable_fails(self):
        old = ok(b'x', cache_control=self.PAGES)
        new = ok(b'x', cache_control='public, max-age=300, immutable')
        f = vp.compare('/d/a.html', old, new, False)
        self.assertEqual(len(f), 1)
        self.assertIn('immutable', f[0])
        # Even when Pages sends no max-age at all.
        self.assertEqual(len(vp.compare('/d/a.html', ok(b'x'), ok(b'x', cache_control='Immutable'), False)), 1)

    def test_longer_browser_max_age_fails(self):
        old = ok(b'x', cache_control=self.PAGES)
        new = ok(b'x', cache_control='public, max-age=31536000')
        f = vp.compare('/d/a.html', old, new, False)
        self.assertEqual(len(f), 1)
        self.assertIn('max-age', f[0])
        self.assertIn('31536000', f[0])

    def test_missing_browser_max_age_fails(self):
        old = ok(b'x', cache_control=self.PAGES)
        for header in (None, 'public', 's-maxage=60'):
            new = ok(b'x', **({} if header is None else {'cache_control': header}))
            self.assertEqual(len(vp.compare('/d/a.html', old, new, False)), 1, header)

    def test_only_compared_when_old_is_200(self):
        old = R(301, {'location': '/d/', 'cache-control': self.PAGES}, b'')
        new = R(301, {'location': '/d/', 'cache-control': 'max-age=31536000, immutable'}, b'')
        self.assertEqual(vp.compare('/d', old, new, False), [])

    def test_parse_cache_control(self):
        self.assertEqual(vp.parse_cache_control('public, max-age=600, s-maxage=31536000'),
                         {'public': None, 'max-age': '600', 's-maxage': '31536000'})
        self.assertEqual(vp.parse_cache_control(' MAX-AGE="60" ,Immutable'), {'max-age': '60', 'immutable': None})
        self.assertEqual(vp.parse_cache_control(None), {})


class Classifications(unittest.TestCase):
    TRACKED = ['index.html', 'common/t.css', 'deck-a/index.html', 'deck-a/notes.md', 'deck-a/_p.md',
               'deck-a/img/p.png', 'deck-a/docs/index.html', 'deck-a/research.html', 'deck-a/research/r.md',
               'deck-a/docker/Dockerfile', 'CLAUDE.md', 'CNAME']

    def run_plan(self, old, new, tracked=None):
        tracked = tracked or self.TRACKED
        plan = vp.build_plan(tracked, ['deck-a'], ('common',))

        def fetch(base, path):
            return {'OLD': old, 'NEW': new}[base].get(path, ok(b'', status=404))
        return vp.run(plan, 'OLD', 'NEW', fetch, lambda p: b'', workers=2)

    BASE = {'/': ok(b'hub'), '/index.html': ok(b'hub'), '/common/t.css': ok(b'c', 'text/css'),
            '/deck-a/index.html': ok(b'd'), '/deck-a/': ok(b'd'), '/deck-a': R(301, {'location': '/deck-a/'}, b''),
            '/common': R(301, {'location': '/common/'}, b''), '/deck-a/docs/index.html': ok(b'g'),
            '/deck-a/docs/': ok(b'g'), '/deck-a/docs': R(301, {'location': '/deck-a/docs/'}, b''),
            '/deck-a/img': R(301, {'location': '/deck-a/img/'}, b''),
            '/deck-a/research.html': ok(b'r'), '/deck-a/img/p.png': ok(b'p', 'image/png'),
            '/deck-a/docker/Dockerfile': ok(b'df', 'application/octet-stream'),
            '/deck-a/docker': R(301, {'location': '/deck-a/docker/'}, b''),
            '/deck-a/research': R(301, {'location': '/deck-a/research/'}, b'')}

    def pair(self, old_extra, new_extra=None):
        old, new = dict(self.BASE), dict(self.BASE)
        old.update(old_extra)
        new.update(new_extra or {})
        return old, new

    def test_kind(self):
        plan = vp.build_plan(self.TRACKED, ['deck-a'], ('common',))
        self.assertEqual(plan.kind('deck-a/_p.md', '/deck-a/_p.md'), 'hidden')
        self.assertEqual(plan.kind('deck-a/notes.md', '/deck-a/notes.md'), 'deck-md')
        self.assertEqual(plan.kind('deck-a/img', '/deck-a/img/'), 'readme-index')
        self.assertIsNone(plan.kind('deck-a/docs', '/deck-a/docs/'))
        self.assertEqual(plan.kind('deck-a/research', '/deck-a/research'), 'extensionless')
        self.assertEqual(plan.kind('deck-a/docker/Dockerfile', '/deck-a/docker/Dockerfile'), 'extensionless')
        self.assertIsNone(plan.kind('deck-a/docker', '/deck-a/docker'))
        self.assertIsNone(plan.kind('deck-a/index.html', '/deck-a/index.html'))

    def test_deck_md_old_200_new_404_is_expected_difference(self):
        old, new = self.pair({'/deck-a/notes.md': ok(b'n', 'text/markdown')})
        res = self.run_plan(old, new)
        self.assertEqual(res.failures, [])
        self.assertIn(('/deck-a/notes.md', 'deck-md'), res.expected_differences)

    def test_only_exact_deck_viewer_bundle_is_an_expected_difference(self):
        source = b'class SlideFramework {}'
        for path in ('common/slide-framework.js', '_fw/4.0/remarp.js'):
            url = '/deck-a/' + path
            files = [vp.manifest.ScannedFile.from_bytes(path, source)]
            vp.manifest.include_mobile_viewer(files)
            bundled = files[0].read()
            old = {url: ok(source, 'text/javascript')}
            result = self.run_plan(old, {url: ok(bundled, 'text/javascript')}, [url[1:]])
            self.assertEqual(result.failures, [])
            self.assertEqual(result.expected_differences, [(url, 'mobile-viewer')])
            for bad in (ok(bundled, 'text/plain'), ok(bundled + b'!', 'text/javascript'),
                        ok(b'changed' + bundled, 'text/javascript')):
                self.assertTrue(self.run_plan(old, {url: bad}, [url[1:]]).failures)
        static = '/common/slide-framework.js'
        self.assertTrue(self.run_plan({static: ok(source)}, {static: ok(bundled)}, [static[1:]]).failures)

    def test_deck_md_old_404_passes_silently(self):
        old, new = self.pair({})
        res = self.run_plan(old, new)
        self.assertEqual(res.failures, [])
        self.assertNotIn('deck-md', [t for _, t in res.expected_differences])

    def test_deck_md_served_by_new_fails(self):
        old, new = self.pair({'/deck-a/notes.md': ok(b'n')}, {'/deck-a/notes.md': ok(b'n')})
        res = self.run_plan(old, new)
        self.assertTrue(any('/deck-a/notes.md' in m for m in res.failures))

    def test_hidden_md_still_needs_404_on_both(self):
        old, new = self.pair({'/deck-a/_p.md': ok(b'n')})
        res = self.run_plan(old, new)
        self.assertTrue(any('/deck-a/_p.md' in m and 'both' in m for m in res.failures))

    def test_readme_index_old_200_new_404_is_expected_difference(self):
        old, new = self.pair({'/deck-a/img/': ok(b'readme')})
        res = self.run_plan(old, new)
        self.assertEqual(res.failures, [])
        self.assertIn(('/deck-a/img/', 'readme-index'), res.expected_differences)

    def test_readme_index_served_by_new_fails(self):
        old, new = self.pair({'/deck-a/img/': ok(b'r')}, {'/deck-a/img/': ok(b'r')})
        res = self.run_plan(old, new)
        self.assertTrue(any('/deck-a/img/' in m for m in res.failures))

    def test_folder_with_index_html_is_compared_as_today(self):
        old, new = self.pair({}, {'/deck-a/docs/': ok(b'other')})
        res = self.run_plan(old, new)
        self.assertTrue(any('/deck-a/docs/' in m for m in res.failures))

    def test_extensionless_redirect_to_404_is_expected_difference(self):
        old, new = self.pair({'/deck-a/research': ok(b'r'), '/deck-a/docker/Dockerfile': ok(b'df')},
                             {'/deck-a/docker/Dockerfile': R(301, {'location': '/deck-a/docker/Dockerfile/'}, b'')})
        res = self.run_plan(old, new)
        self.assertEqual(res.failures, [])
        self.assertIn(('/deck-a/research', 'extensionless'), res.expected_differences)
        self.assertIn(('/deck-a/docker/Dockerfile', 'extensionless'), res.expected_differences)

    def test_extensionless_redirect_target_that_resolves_is_a_failure(self):
        old, new = self.pair({'/deck-a/research': ok(b'r')}, {'/deck-a/research/': ok(b'x')})
        res = self.run_plan(old, new)
        self.assertTrue(any('/deck-a/research' in m for m in res.failures))

    def test_extensionless_redirect_elsewhere_is_a_failure(self):
        old, new = self.pair({'/deck-a/research': ok(b'r')}, {'/deck-a/research': R(301, {'location': '/other/'}, b'')})
        res = self.run_plan(old, new)
        self.assertTrue(any('/deck-a/research' in m for m in res.failures))

    def test_internal_301_to_404_passes_and_is_tagged(self):
        old, new = self.pair({'/CNAME': ok(b'host', 'text/plain'), '/CLAUDE.md': ok(b'd', 'text/markdown')},
                             {'/CNAME': R(301, {'location': '/CNAME/'}, b'')})
        res = self.run_plan(old, new)
        self.assertEqual(res.failures, [])
        self.assertIn(('/CNAME', 'internal'), res.expected_differences)
        self.assertIn(('/CLAUDE.md', 'internal'), res.expected_differences)

    def test_internal_301_to_live_page_fails(self):
        old, new = self.pair({}, {'/CNAME': R(301, {'location': '/deck-a/'}, b'')})
        res = self.run_plan(old, new)
        self.assertTrue(any('/CNAME' in m for m in res.failures))

    def test_internal_200_on_new_fails(self):
        old, new = self.pair({}, {'/CLAUDE.md': ok(b'd')})
        res = self.run_plan(old, new)
        self.assertTrue(any('/CLAUDE.md' in m for m in res.failures))

    def test_summary_lists_tags_and_info(self):
        res = vp.Result(2, [], [('/a.md', 'deck-md')], ['info line'])
        text = vp.summary(res)
        self.assertIn('Expected differences (old 200, new 404 or 301\u2192404): 1', text)
        self.assertIn('/a.md', text)
        self.assertIn('deck-md', text)
        self.assertIn('info line', text)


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
        self.assertEqual(res.expected_differences, [('/CLAUDE.md', 'internal')])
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
