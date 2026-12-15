import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import remarp_cli  # noqa: E402
from remarp_cli import cli, publish  # noqa: E402
from remarp_cli.api import ApiError  # noqa: E402
from remarp_cli.session import CliError, NetworkError  # noqa: E402
from fake_platform import FakePlatform, sha  # noqa: E402

DECK = {
    'index.html': b'<html>toc</html>',
    '01-intro.html': b'<html>intro</html>',
    'common/slide-framework.js': b'// framework',
    'common/theme.css': b'body{}',
}


def make_folder(root: Path, files: dict) -> Path:
    for rel, data in files.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    return root


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='remarp-publish-'))
        self.addCleanup(shutil.rmtree, self.tmp)
        self.api = FakePlatform()
        self.out = io.StringIO()
        stdout = contextlib.redirect_stdout(self.out)
        stdout.__enter__()
        self.addCleanup(stdout.__exit__, None, None, None)

    def folder(self, files=None, name='deck-a'):
        return make_folder(self.tmp / name, dict(DECK if files is None else files))


class PublishNewDeckTest(Base):
    def test_viewer_is_bundled_once_and_protects_pulled_edits(self):
        path = 'common/slide-framework.js'
        source = b'class SlideFramework {}'
        folder = self.folder({path: source, 'index.html': b'<html>deck</html>'})
        publish.publish(self.api, folder, 'deck-a')
        self.assertEqual((folder / path).read_bytes(), source)
        dest = self.tmp / 'pull'
        publish.pull(self.api, 'deck-a', dest)
        runtime = (dest / path).read_bytes()
        self.assertTrue(runtime.startswith(source))
        self.assertEqual(runtime.count(b'remarp mobile viewer sha256:'), 1)
        self.assertEqual(publish.publish(self.api, dest, 'deck-a'), 1)
        (dest / path).write_bytes(runtime + b'// hand edit')
        with self.assertRaisesRegex(CliError, 'modified mobile viewer'):
            publish.publish(self.api, dest, 'deck-a', allow_common_changes=True)
        self.assertEqual(len(self.api.commits()), 1)

    def test_html_v1_pulled_viewer_accepts_the_same_shared_framework(self):
        folder = self.folder({'index.html': b'<html data-rp-format="1" data-rp-fw="4.0"></html>'})
        root = self.folder({'4.0/remarp.js': b'class SlideFramework {}', '4.0/theme.css': b'body{}'}, 'fw')
        publish.publish(self.api, folder, 'deck-a', framework_root=root)
        dest = self.tmp / 'pull'
        publish.pull(self.api, 'deck-a', dest)
        self.assertIn(b'remarp mobile viewer sha256:', (dest / '_fw/4.0/remarp.js').read_bytes())
        self.assertEqual(publish.publish(self.api, dest, 'deck-a', framework_root=root), 1)
        (root / '4.0/remarp.js').write_bytes(b'class SlideFramework { changed() {} }')
        with self.assertRaisesRegex(CliError, 'differs'):
            publish.publish(self.api, dest, 'deck-a', framework_root=root)

    def test_html_v1_requires_runtime_before_any_requests_and_preserves_local_files(self):
        folder = self.folder({'index.html': b'<html data-rp-format="1" data-rp-fw="4.0"></html>'})
        root = self.folder({'4.0/remarp.js': b'// framework'}, 'framework')
        with self.assertRaisesRegex(CliError, 'theme.css'):
            publish.publish(self.api, folder, 'deck-a', framework_root=root)
        self.assertEqual(self.api.calls, [])
        (root / '4.0/theme.css').write_bytes(b'body{}')
        (root / '4.0/unrelated.txt').write_bytes(b'private')
        publish.publish(self.api, folder, 'deck-a', framework_root=root)
        self.assertEqual(set(self.api.heads[('deck-a', 1)]),
                         {'index.html', '_fw/4.0/remarp.js', '_fw/4.0/theme.css'})
        self.assertFalse((folder / '_fw').exists())
        with self.assertRaisesRegex(CliError, 'framework-root'):
            publish.publish(self.api, folder, 'deck-a')
        self.assertEqual(len(self.api.commits()), 1)
        dest = self.tmp / 'pulled'
        publish.pull(self.api, 'deck-a', dest)
        self.assertEqual(publish.publish(self.api, dest, 'deck-a'), 1)
        (dest / '_fw/4.0/remarp.js').write_bytes(b'changed')
        with self.assertRaisesRegex(CliError, 'differs'):
            publish.publish(self.api, dest, 'deck-a', framework_root=root)

    def test_creates_uploads_and_commits(self):
        folder = self.folder(dict(DECK, **{'_presentation.md': b'---\nremarp: true\ntitle: "Deck A: intro"\n---\n'}))
        rev = publish.publish(self.api, folder, 'deck-a')
        self.assertEqual(rev, 1)
        create = [c for c in self.api.calls if c[:2] == ('POST', '/api/v1/decks')]
        self.assertEqual(create[0][2], {'slug': 'deck-a', 'title': 'Deck A: intro'})
        [commit] = self.api.commits()
        self.assertEqual(commit[2]['baseRev'], 0)
        self.assertEqual(sorted(f['path'] for f in commit[2]['files']), sorted(list(DECK) + ['_presentation.md']))
        self.assertNotIn('size', commit[2]['files'][0])
        self.assertEqual(self.api.heads[('deck-a', 1)]['index.html'][0], sha(DECK['index.html']))
        state = json.loads((folder / '.remarp-manifest.json').read_text())
        self.assertEqual((state['slug'], state['rev'], state['vid']), ('deck-a', 1, self.api.decks['deck-a']['headVid']))

    def test_the_first_publish_makes_the_folder_tracked(self):
        folder = self.folder()
        publish.publish(self.api, folder, 'deck-a')
        (folder / '01-intro.html').write_bytes(b'v2')
        self.assertEqual(publish.publish(self.api, folder, 'deck-a'), 2)
        self.assertEqual(self.api.commits()[-1][2]['baseRev'], 1)
        self.assertEqual(json.loads((folder / '.remarp-manifest.json').read_text())['rev'], 2)

    def test_puts_send_only_the_returned_headers_and_the_exact_body(self):
        publish.publish(self.api, self.folder(), 'deck-a')
        puts = [c for c in self.api.s3_calls if c[0] == 'PUT']
        self.assertEqual(len(puts), len(DECK))
        for _, url, headers, body in puts:
            self.assertEqual(list(headers), ['x-amz-checksum-sha256'])
            self.assertNotIn('X-Remarp-Token', headers)
            self.assertIn(sha(body), url)

    def test_title_falls_back_to_the_folder_name(self):
        for i, md in enumerate([None, b'---\nremarp: true\ntitle: ""\n---\n', b'no front matter\n']):
            files = dict(DECK)
            if md is not None:
                files['_presentation.md'] = md
            publish.publish(self.api, self.folder(files, name='deck-%d' % i), 'deck-%d' % i)
            self.assertEqual(self.api.decks['deck-%d' % i]['title'], 'deck-%d' % i)

    def test_skips_blobs_the_platform_already_has(self):
        self.api.blobs[sha(DECK['common/theme.css'])] = DECK['common/theme.css']
        publish.publish(self.api, self.folder(), 'deck-a')
        self.assertEqual(len([c for c in self.api.s3_calls if c[0] == 'PUT']), len(DECK) - 1)

    def test_a_file_changed_after_the_scan_is_refused(self):
        folder = self.folder()
        real_post = self.api.post

        def post(path, body=None):
            if path.endswith('/uploads'):
                (folder / 'index.html').write_bytes(b'edited meanwhile')
            return real_post(path, body)

        self.api.post = post
        with self.assertRaises(CliError):
            publish.publish(self.api, folder, 'deck-a')
        self.assertEqual(self.api.commits(), [])

    def test_a_failed_put_stops_before_the_commit(self):
        self.api.transport = lambda *a: (403, b'<Error>AccessDenied</Error>')
        self.api.session.transport = self.api.transport
        with self.assertRaises(CliError) as cm:
            publish.publish(self.api, self.folder(), 'deck-a')
        self.assertIn('403', str(cm.exception))
        self.assertEqual(self.api.commits(), [])


def track(folder: Path, slug: str = 'deck-a', rev: int = 1) -> Path:
    (folder / '.remarp-manifest.json').write_text(json.dumps({'slug': slug, 'rev': rev, 'vid': 'v%d-x' % rev}))
    return folder


class PublishExistingDeckTest(Base):
    def setUp(self):
        super().setUp()
        self.api.seed('deck-a', DECK)

    def folder(self, files=None, name='deck-a'):
        return track(super().folder(files, name))

    def test_identical_manifest_is_no_changes(self):
        rev = publish.publish(self.api, self.folder(), 'deck-a')
        self.assertEqual(rev, 1)
        self.assertIn('no changes', self.out.getvalue())
        self.assertEqual(self.api.writes(), [])

    def test_changed_common_file_exits_3_naming_it(self):
        files = dict(DECK, **{'common/slide-framework.js': b'// rebuilt default', '01-intro.html': b'new'})
        with self.assertRaises(publish.CommandExit) as cm:
            publish.publish(self.api, self.folder(files), 'deck-a')
        self.assertEqual(cm.exception.exit_code, 3)
        self.assertIn('common/slide-framework.js', str(cm.exception))
        self.assertNotIn('01-intro.html', str(cm.exception))
        self.assertEqual(self.api.writes(), [])

    def test_added_or_removed_common_files_count_as_changes(self):
        files = dict(DECK, **{'common/new.js': b'n'})
        del files['common/theme.css']
        with self.assertRaises(publish.CommandExit) as cm:
            publish.publish(self.api, self.folder(files), 'deck-a')
        self.assertIn('common/new.js', str(cm.exception))
        self.assertIn('common/theme.css', str(cm.exception))

    def test_allow_common_changes_proceeds(self):
        files = dict(DECK, **{'common/slide-framework.js': b'// rebuilt default'})
        rev = publish.publish(self.api, self.folder(files), 'deck-a', allow_common_changes=True)
        self.assertEqual(rev, 2)
        self.assertEqual(self.api.commits()[0][2]['baseRev'], 1)

    def test_non_common_change_publishes(self):
        rev = publish.publish(self.api, self.folder(dict(DECK, **{'01-intro.html': b'v2'})), 'deck-a')
        self.assertEqual(rev, 2)
        self.assertEqual([c[1] for c in self.api.calls if c[1].endswith('/files?rev=1')], ['/api/v1/decks/deck-a/files?rev=1'])

    def test_stale_base_exits_4_with_the_head_rev(self):
        self.api.commit_errors = [ApiError(409, 'stale_base', {'code': 'stale_base', 'headRev': 7})]
        with self.assertRaises(publish.CommandExit) as cm:
            publish.publish(self.api, self.folder(dict(DECK, **{'01-intro.html': b'v2'})), 'deck-a')
        self.assertEqual(cm.exception.exit_code, 4)
        self.assertIn('7', str(cm.exception))
        self.assertEqual(len(self.api.commits()), 1)

    def test_transient_stale_base_retries_with_the_same_request_id(self):
        transient = ApiError(409, 'stale_base', {'code': 'stale_base', 'headRev': 1})
        self.api.commit_errors = [transient, transient]
        rev = publish.publish(self.api, self.folder(dict(DECK, **{'01-intro.html': b'v2'})), 'deck-a')
        self.assertEqual(rev, 2)
        ids = [c[2]['requestId'] for c in self.api.commits()]
        self.assertEqual(len(ids), 3)
        self.assertEqual(len(set(ids)), 1)

    def test_transient_stale_base_gives_up_after_two_retries(self):
        transient = ApiError(409, 'stale_base', {'code': 'stale_base', 'headRev': 1})
        self.api.commit_errors = [transient] * 3
        with self.assertRaises(publish.CommandExit) as cm:
            publish.publish(self.api, self.folder(dict(DECK, **{'01-intro.html': b'v2'})), 'deck-a')
        self.assertEqual(cm.exception.exit_code, 4)
        self.assertEqual(len(self.api.commits()), 3)

    def test_network_error_retries_with_the_same_request_id(self):
        self.api.commit_errors = [NetworkError('reset')]
        publish.publish(self.api, self.folder(dict(DECK, **{'01-intro.html': b'v2'})), 'deck-a')
        ids = [c[2]['requestId'] for c in self.api.commits()]
        self.assertEqual(len(ids), 2)
        self.assertEqual(ids[0], ids[1])

    def test_a_network_error_does_not_use_up_the_stale_base_retries(self):
        transient = ApiError(409, 'stale_base', {'code': 'stale_base', 'headRev': 1})
        self.api.commit_errors = [NetworkError('reset'), transient, transient]
        rev = publish.publish(self.api, self.folder(dict(DECK, **{'01-intro.html': b'v2'})), 'deck-a')
        self.assertEqual(rev, 2)
        self.assertEqual(len({c[2]['requestId'] for c in self.api.commits()}), 1)

    def test_vid_collision_retries_once_with_a_fresh_request_id(self):
        collision = ApiError(409, 'vid_collision', {'code': 'vid_collision'})
        self.api.commit_errors = [collision]
        rid = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
        publish.publish(self.api, self.folder(dict(DECK, **{'01-intro.html': b'v2'})), 'deck-a', request_id=rid)
        ids = [c[2]['requestId'] for c in self.api.commits()]
        self.assertEqual(ids[0], rid)
        self.assertNotEqual(ids[1], rid)
        self.api.commit_errors = [collision, collision]
        with self.assertRaises(ApiError):
            publish.publish(self.api, track(Base.folder(self, dict(DECK, **{'01-intro.html': b'v3'})), rev=2),
                            'deck-a')

    def test_pulled_folder_uses_its_rev_as_the_base(self):
        folder = self.folder(dict(DECK, **{'01-intro.html': b'mine'}))
        (folder / '.remarp-manifest.json').write_text(json.dumps({'slug': 'deck-a', 'rev': 1, 'vid': 'v1-x'}))
        self.api.decks['deck-a']['headRev'] = 2
        self.api.heads[('deck-a', 2)] = self.api.heads[('deck-a', 1)]
        with self.assertRaises(publish.CommandExit) as cm:
            publish.publish(self.api, folder, 'deck-a')
        self.assertEqual(cm.exception.exit_code, 4)
        self.assertEqual(self.api.writes(), [])

    def test_pulled_folder_records_the_new_rev(self):
        folder = self.folder(dict(DECK, **{'01-intro.html': b'mine'}))
        (folder / '.remarp-manifest.json').write_text(json.dumps({'slug': 'deck-a', 'rev': 1, 'vid': 'v1-x'}))
        rev = publish.publish(self.api, folder, 'deck-a')
        state = json.loads((folder / '.remarp-manifest.json').read_text())
        self.assertEqual((state['slug'], state['rev']), ('deck-a', rev))

    def test_no_changes_records_the_head(self):
        folder = self.folder()
        (folder / '.remarp-manifest.json').unlink()
        self.assertEqual(publish.publish(self.api, folder, 'deck-a', base_rev=1), 1)
        state = json.loads((folder / '.remarp-manifest.json').read_text())
        self.assertEqual((state['slug'], state['rev'], state['vid']), ('deck-a', 1, 'v1-00000000'))

    def test_write_state_false_leaves_the_folder_alone(self):
        folder = Base.folder(self, dict(DECK, **{'01-intro.html': b'v2'}))
        self.assertEqual(publish.publish(self.api, folder, 'deck-a', base_rev=1, write_state=False), 2)
        self.assertEqual(publish.publish(self.api, Base.folder(self, name='same'), 'deck-a', base_rev=2,
                                         allow_common_changes=True, write_state=False), 3)
        self.assertFalse((folder / '.remarp-manifest.json').exists())
        self.assertFalse((self.tmp / 'same' / '.remarp-manifest.json').exists())

    def test_explicit_base_rev_wins_over_the_folder_state(self):
        folder = track(Base.folder(self, dict(DECK, **{'01-intro.html': b'v2'})), rev=5)
        self.assertEqual(publish.publish(self.api, folder, 'deck-a', base_rev=1), 2)
        self.assertEqual(self.api.commits()[0][2]['baseRev'], 1)

    def test_explicit_base_rev_behind_the_head_is_stale(self):
        self.api.decks['deck-a']['headRev'] = 2
        self.api.heads[('deck-a', 2)] = self.api.heads[('deck-a', 1)]
        with self.assertRaises(publish.CommandExit) as cm:
            publish.publish(self.api, Base.folder(self, dict(DECK, **{'01-intro.html': b'v2'})), 'deck-a',
                            base_rev=1, overwrite=True)
        self.assertEqual(cm.exception.exit_code, 4)
        self.assertEqual(self.api.writes(), [])


class UntrackedFolderTest(Base):
    """A folder with no state for this slug never silently replaces an existing head."""

    def setUp(self):
        super().setUp()
        self.api.seed('deck-a', DECK)

    def test_refuses_to_replace_a_head_it_did_not_start_from(self):
        folder = self.folder(dict(DECK, **{'01-intro.html': b'older copy'}))
        with self.assertRaises(publish.CommandExit) as cm:
            publish.publish(self.api, folder, 'deck-a')
        self.assertEqual(cm.exception.exit_code, 4)
        self.assertIn('remarp pull deck-a', str(cm.exception))
        self.assertIn('--overwrite', str(cm.exception))
        self.assertEqual(self.api.writes(), [])
        self.assertFalse((folder / '.remarp-manifest.json').exists())

    def test_refuses_even_when_the_files_are_identical(self):
        with self.assertRaises(publish.CommandExit) as cm:
            publish.publish(self.api, self.folder(), 'deck-a')
        self.assertEqual(cm.exception.exit_code, 4)

    def test_state_for_another_slug_counts_as_untracked(self):
        folder = track(self.folder(dict(DECK, **{'01-intro.html': b'v2'})), slug='other', rev=1)
        with self.assertRaises(publish.CommandExit):
            publish.publish(self.api, folder, 'deck-a')
        self.assertEqual(publish.publish(self.api, folder, 'deck-a', overwrite=True), 2)
        self.assertEqual(json.loads((folder / '.remarp-manifest.json').read_text())['slug'], 'deck-a')

    def test_overwrite_publishes_on_the_head_and_records_it(self):
        folder = self.folder(dict(DECK, **{'01-intro.html': b'v2'}))
        self.assertEqual(publish.publish(self.api, folder, 'deck-a', overwrite=True), 2)
        self.assertEqual(self.api.commits()[0][2]['baseRev'], 1)
        state = json.loads((folder / '.remarp-manifest.json').read_text())
        self.assertEqual((state['slug'], state['rev']), ('deck-a', 2))

    def test_overwrite_with_identical_files_only_records_the_head(self):
        folder = self.folder()
        self.assertEqual(publish.publish(self.api, folder, 'deck-a', overwrite=True), 1)
        self.assertEqual(self.api.writes(), [])
        self.assertEqual(json.loads((folder / '.remarp-manifest.json').read_text())['rev'], 1)

    def test_overwrite_does_not_override_a_stale_pulled_copy(self):
        folder = track(self.folder(dict(DECK, **{'01-intro.html': b'v2'})), rev=1)
        self.api.decks['deck-a']['headRev'] = 2
        self.api.heads[('deck-a', 2)] = self.api.heads[('deck-a', 1)]
        with self.assertRaises(publish.CommandExit) as cm:
            publish.publish(self.api, folder, 'deck-a', overwrite=True)
        self.assertEqual(cm.exception.exit_code, 4)

    def test_roll_back_to_an_older_rev(self):
        """The README recipe: pull the old rev, drop its state file, publish with --overwrite."""
        publish.publish(self.api, track(self.folder(dict(DECK, **{'common/theme.css': b'bad{}'}), name='v2')),
                        'deck-a', allow_common_changes=True)
        old = self.tmp / 'rev1'
        publish.pull(self.api, 'deck-a', old, rev=1)
        with self.assertRaises(publish.CommandExit):
            publish.publish(self.api, old, 'deck-a', allow_common_changes=True)
        (old / '.remarp-manifest.json').unlink()
        self.assertEqual(publish.publish(self.api, old, 'deck-a', overwrite=True, allow_common_changes=True), 3)
        self.assertEqual(self.api.heads[('deck-a', 3)], self.api.heads[('deck-a', 1)])


class PullTest(Base):
    def setUp(self):
        super().setUp()
        self.api.seed('deck-a', DECK)

    def test_downloads_the_head_and_records_it(self):
        dest = self.tmp / 'out'
        publish.pull(self.api, 'deck-a', dest)
        for rel, data in DECK.items():
            self.assertEqual((dest / rel).read_bytes(), data)
        state = json.loads((dest / '.remarp-manifest.json').read_text())
        self.assertEqual(state['slug'], 'deck-a')
        self.assertEqual(state['rev'], 1)
        for _, _, headers, _ in self.api.s3_calls:
            self.assertNotIn('X-Remarp-Token', headers)
        # A pulled copy republishes as "no changes".
        self.assertEqual(publish.publish(self.api, dest, 'deck-a'), 1)
        self.assertEqual(self.api.writes(), [])

    def test_pulls_a_given_rev(self):
        self.api.heads[('deck-a', 2)] = {}
        publish.pull(self.api, 'deck-a', self.tmp / 'out', rev=1)
        self.assertIn(('GET', '/api/v1/decks/deck-a/files?rev=1', None), self.api.calls)

    def test_refuses_a_non_empty_destination(self):
        dest = self.tmp / 'out'
        dest.mkdir()
        (dest / 'keep.txt').write_text('mine')
        with self.assertRaises(CliError):
            publish.pull(self.api, 'deck-a', dest)
        self.assertEqual((dest / 'keep.txt').read_text(), 'mine')

    def test_refuses_unsafe_paths(self):
        for bad in ('../escape.html', '/etc/x', 'a/../../b', 'a\\b', ''):
            self.api.heads[('deck-a', 1)] = {bad: (sha(b'x'), 1)}
            self.api.blobs[sha(b'x')] = b'x'
            dest = self.tmp / 'out'
            with self.assertRaises(CliError, msg=bad):
                publish.pull(self.api, 'deck-a', dest)
            self.assertFalse(dest.exists())
            self.assertFalse((self.tmp / 'escape.html').exists())

    def test_refuses_paths_that_are_one_file_on_macos_or_windows_before_downloading(self):
        for a, b in (('caf\u00e9.html', 'cafe\u0301.html'), ('img/Logo.png', 'img/logo.png'),
                     ('Docs/a.html', 'docs/b.html'), ('a.html', 'a.html')):
            self.api.blobs.update({sha(b'1'): b'1', sha(b'2'): b'2'})
            listing = {'rev': 1, 'vid': 'v1-x', 'files': [
                {'path': p, 'sha256': sha(d), 'size': 1, 'url': 'https://s3.fake/get/' + sha(d)}
                for p, d in ((a, b'1'), (b, b'2'))]}
            self.api.s3_calls.clear()
            with mock.patch.object(self.api, 'get', return_value=listing), \
                    self.assertRaises(CliError, msg=(a, b)) as cm:
                publish.pull(self.api, 'deck-a', self.tmp / 'out')
            self.assertIn('same file', str(cm.exception))
            self.assertEqual(self.api.s3_calls, [])
            self.assertFalse((self.tmp / 'out').exists())

    def test_a_symlinked_destination_is_a_cli_error(self):
        (self.tmp / 'real').mkdir()
        os.symlink(str(self.tmp / 'real'), str(self.tmp / 'link'))
        with self.assertRaises(CliError):
            publish.pull(self.api, 'deck-a', self.tmp / 'link')
        self.assertEqual([p.name for p in self.tmp.iterdir() if 'remarp-pull' in p.name], [])

    def test_filesystem_errors_become_cli_errors(self):
        dest = self.tmp / 'out'
        with mock.patch.object(Path, 'write_bytes', side_effect=PermissionError(13, 'Permission denied')):
            with self.assertRaises(CliError) as cm:
                publish.pull(self.api, 'deck-a', dest)
        self.assertIn('Permission denied', str(cm.exception))
        self.assertFalse(dest.exists())

    def test_refuses_a_body_whose_hash_differs(self):
        h = sha(DECK['index.html'])
        self.api.blobs[h] = b'tampered'
        with self.assertRaises(CliError):
            publish.pull(self.api, 'deck-a', self.tmp / 'out')
        self.assertFalse((self.tmp / 'out').exists())


class CliTest(Base):
    def run_cli(self, *argv):
        err = io.StringIO()
        with contextlib.redirect_stderr(err), mock.patch.object(cli, 'Api', lambda session: self.api):
            code = remarp_cli.main(['--base-url', 'https://fake.test'] + list(argv))
        return code, err.getvalue()

    def test_publish_maps_common_changes_to_exit_3(self):
        self.api.seed('deck-a', DECK)
        folder = track(self.folder(dict(DECK, **{'common/theme.css': b'x'})))
        code, err = self.run_cli('publish', str(folder))
        self.assertEqual(code, 3, err)
        self.assertIn('common/theme.css', err)
        code, err = self.run_cli('publish', str(folder), '--allow-common-changes')
        self.assertEqual(code, 0, err)

    def test_publish_defaults_the_slug_to_the_folder_name(self):
        self.run_cli('publish', str(self.folder(name='my-deck')))
        self.assertIn('my-deck', self.api.decks)
        self.run_cli('publish', str(self.folder(name='other')), '--slug', 'renamed')
        self.assertIn('renamed', self.api.decks)

    def test_stale_base_maps_to_exit_4(self):
        self.api.seed('deck-a', DECK)
        self.api.commit_errors = [ApiError(409, 'stale_base', {'code': 'stale_base', 'headRev': 3})]
        code, err = self.run_cli('publish', str(track(self.folder(dict(DECK, **{'01-intro.html': b'v2'})))))
        self.assertEqual(code, 4, err)
        self.assertEqual(len(self.api.commits()), 1)

    def test_publish_overwrite_flag(self):
        self.api.seed('deck-a', DECK)
        folder = self.folder(dict(DECK, **{'01-intro.html': b'v2'}))
        code, err = self.run_cli('publish', str(folder))
        self.assertEqual(code, 4, err)
        self.assertIn('--overwrite', err)
        code, err = self.run_cli('publish', str(folder), '--overwrite')
        self.assertEqual(code, 0, err)
        self.assertEqual(self.api.decks['deck-a']['headRev'], 2)

    def test_pull_defaults_to_a_folder_named_after_the_slug(self):
        self.api.seed('deck-a', DECK)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(str(self.tmp))
        code, err = self.run_cli('pull', 'deck-a')
        self.assertEqual(code, 0, err)
        self.assertTrue((self.tmp / 'deck-a' / 'index.html').is_file())

    def test_pull_into_a_symlink_shows_an_error_not_a_traceback(self):
        self.api.seed('deck-a', DECK)
        (self.tmp / 'real').mkdir()
        os.symlink(str(self.tmp / 'real'), str(self.tmp / 'link'))
        code, err = self.run_cli('pull', 'deck-a', str(self.tmp / 'link'))
        self.assertEqual(code, 1)
        self.assertIn('remarp: error:', err)
        self.assertNotIn('Traceback', err)

    def test_editors_add_and_remove(self):
        self.api.seed('deck-a', DECK)
        code, err = self.run_cli('editors', 'deck-a', '--add', 'kim@example.com')
        self.assertEqual(code, 0, err)
        self.assertIn(('PUT', '/api/v1/decks/deck-a/editors', {'add': ['kim@example.com']}), self.api.calls)
        self.run_cli('editors', 'deck-a', '--remove', 'sub-of-kim@example.com')
        self.assertIn(('PUT', '/api/v1/decks/deck-a/editors', {'remove': ['sub-of-kim@example.com']}),
                      self.api.calls)
        self.assertIn('sub-of-kim@example.com', self.out.getvalue())

    def test_editors_needs_exactly_one_action(self):
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                remarp_cli.main(['editors', 'deck-a'])
            with self.assertRaises(SystemExit):
                remarp_cli.main(['editors', 'deck-a', '--add', 'a@b.c', '--remove', 'sub'])


class CustomerDeckTest(Base):
    def setUp(self):
        super().setUp()
        self.api.customers.update({'acme': {}, 'beta': {}})

    def uploads_or_commits(self):
        return [c for c in self.api.calls if c[0] == 'POST' and c[1].endswith(('/uploads', '/versions'))]

    def test_publish_with_customer_creates_a_customer_deck(self):
        self.assertEqual(publish.publish(self.api, self.folder(), 'deck-a', customer='acme'), 1)
        create = [c for c in self.api.calls if c[:2] == ('POST', '/api/v1/decks')]
        self.assertEqual(create[0][2], {'slug': 'deck-a', 'title': 'deck-a', 'customer': 'acme'})
        self.assertEqual(self.api.decks['deck-a']['customer'], 'acme')
        self.assertIn('URL: https://fake.test/acme/deck-a/\n', self.out.getvalue())

    def test_public_publish_sends_no_customer(self):
        publish.publish(self.api, self.folder(), 'deck-a')
        create = [c for c in self.api.calls if c[:2] == ('POST', '/api/v1/decks')]
        self.assertNotIn('customer', create[0][2])

    def test_republish_without_customer_keeps_the_customer(self):
        self.api.seed('deck-a', DECK, customer='acme')
        folder = track(self.folder(dict(DECK, **{'01-intro.html': b'v2'})))
        self.assertEqual(publish.publish(self.api, folder, 'deck-a'), 2)
        self.assertEqual(len(self.api.commits()), 1)
        self.assertEqual(self.api.decks['deck-a']['customer'], 'acme')
        self.assertIn('URL: https://fake.test/acme/deck-a/\n', self.out.getvalue())

    def test_republish_with_the_same_customer_publishes(self):
        self.api.seed('deck-a', DECK, customer='acme')
        folder = track(self.folder(dict(DECK, **{'01-intro.html': b'v2'})))
        self.assertEqual(publish.publish(self.api, folder, 'deck-a', customer='acme'), 2)

    def test_other_customer_is_refused_before_upload(self):
        self.api.seed('deck-a', DECK, customer='acme')
        # Untracked on purpose: the customer refusal comes before the not-pulled one.
        folder = self.folder(dict(DECK, **{'01-intro.html': b'v2'}))
        with self.assertRaises(CliError) as cm:
            publish.publish(self.api, folder, 'deck-a', customer='beta')
        self.assertNotIsInstance(cm.exception, publish.CommandExit)
        self.assertIn('acme', str(cm.exception))
        self.assertEqual(self.uploads_or_commits(), [])
        self.assertEqual(self.api.writes(), [])
        self.assertNotIn('URL:', self.out.getvalue())

    def test_customer_on_a_public_deck_is_refused(self):
        self.api.seed('deck-a', DECK)
        with self.assertRaises(CliError) as cm:
            publish.publish(self.api, track(self.folder(dict(DECK, **{'01-intro.html': b'v2'}))), 'deck-a',
                            customer='acme')
        self.assertIn('public', str(cm.exception))
        self.assertEqual(self.uploads_or_commits(), [])
        self.assertEqual(self.api.s3_calls, [])

    def test_public_publish_prints_the_public_url(self):
        publish.publish(self.api, self.folder(), 'deck-a')
        self.assertIn('URL: https://fake.test/deck-a/\n', self.out.getvalue())

    def test_no_changes_prints_the_url(self):
        self.api.seed('deck-a', DECK, customer='acme')
        self.assertEqual(publish.publish(self.api, track(self.folder()), 'deck-a'), 1)
        self.assertIn('no changes', self.out.getvalue())
        self.assertIn('URL: https://fake.test/acme/deck-a/\n', self.out.getvalue())

    def test_unknown_customer_is_a_clear_error(self):
        with self.assertRaises(CliError) as cm:
            publish.publish(self.api, self.folder(), 'deck-a', customer='gamma')
        self.assertIn('no customer named gamma', str(cm.exception))
        self.assertIn('remarp customer set gamma', str(cm.exception))
        self.assertNotIn('deck-a', self.api.decks)
        self.assertEqual(self.uploads_or_commits(), [])

    def test_a_slug_that_is_a_customer_name_is_a_clear_error(self):
        with self.assertRaises(CliError) as cm:
            publish.publish(self.api, self.folder(name='acme'), 'acme')
        self.assertIn('acme cannot be a deck slug', str(cm.exception))
        self.assertIn('customer name', str(cm.exception))
        self.assertEqual(self.uploads_or_commits(), [])

    def test_cli_customer_flag(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err), mock.patch.object(cli, 'Api', lambda session: self.api):
            code = remarp_cli.main(['--base-url', 'https://fake.test', 'publish', str(self.folder()),
                                    '--customer', 'acme'])
        self.assertEqual(code, 0, err.getvalue())
        self.assertEqual(self.api.decks['deck-a']['customer'], 'acme')
        with contextlib.redirect_stderr(err), mock.patch.object(cli, 'Api', lambda session: self.api):
            code = remarp_cli.main(['--base-url', 'https://fake.test', 'publish', str(self.folder()),
                                    '--customer', 'beta'])
        self.assertEqual(code, 1)
        self.assertIn('remarp: error:', err.getvalue())
        self.assertIn('acme', err.getvalue())


if __name__ == '__main__':
    unittest.main()
