import contextlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from remarp_cli import importer, publish  # noqa: E402
from fake_platform import FakePlatform, ReadOnlyApi  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[3]

# Mirrors the real hub markup: the class sits on a wrapping div, the anchor inside it.
HUB = '''<!DOCTYPE html>
<html lang="ko">
<head>
  <style>
    .hub-card { display: flex; }
    .hub-card h2 { margin: 0; }
  </style>
</head>
<body>
  <div class="hub-main">
    <h2 class="hub-section-title">Training Sessions</h2>
    <div class="hub-grid">
      <div class="hub-card">
        <a href="deck-one/index.html" style="text-decoration:none;color:inherit;display:contents;">
          <div class="card-icon">&#127758;</div>
          <h2>ECS &rarr; EKS Deep Dive</h2>
          <p class="card-desc">VPC/네트워킹 &amp; 트래픽 — 데이터 동기화</p>
          <div class="card-blocks">
            <span class="block-tag">Foundation</span>
            <span class="block-tag">Networking &amp; Gateway</span>
            <span class="block-tag">DR & Failover</span>
          </div>
          <div class="card-meta">
            <span>2.5h Deep Dive</span>
            <span>5 Blocks / 88 Slides</span>
            <span>Korean</span>
          </div>
        </a>
        <div class="card-export">
          <button class="export-btn" onclick="event.stopPropagation();HubExport.exportPDF('deck-one','x')"><svg viewBox="0 0 24 24"><path d="M14 2H6"/></svg>PDF</button>
        </div>
      </div>

      <!-- vLLM on EKS -->
      <div class="hub-card" data-href="vllm-style/toc.html">
        <a href="vllm-style/toc.html" style="display:contents;">
          <div class="card-icon">&#9889;</div>
          <h2>vLLM style</h2>
          <p class="card-desc">toc entry</p>
          <div class="card-blocks">
            <span class="block-tag">vLLM 기초</span>
          </div>
          <div class="card-meta">
            <span>1시간 세션</span>
            <span>35 Slides</span>
          </div>
        </a>
      </div>
    </div>
  </div>
  <script>
  document.querySelectorAll('.hub-card').forEach(function(card) {});
  </script>
  <script src="common/export-utils.js"></script>
</body>
</html>
'''

MD = b'---\nremarp: true\ntitle: "vLLM style deck"\n---\n'

TREE = {
    'index.html': HUB.encode('utf-8'),
    'robots.txt': b'User-agent: *\n',
    'sitemap.xml': b'<urlset/>',
    'CLAUDE.md': b'# repo',
    'favicon.png': b'png',
    'common/theme.css': b'body{}',
    'common/pptx-theme/images/logo_1.png': b'logo',
    'CallOps/index.html': b'<html>callops</html>',
    'docs/plan.md': b'plan',
    'extra-folder/index.html': b'<html>not linked</html>',
    'deck-one/index.html': b'<html>one</html>',
    'deck-one/01-a.html': b'<html>a</html>',
    'deck-one/common/slide-framework.js': b'// one',
    'vllm-style/toc.html': b'<html>toc</html>',
    'vllm-style/_presentation.md': MD,
    'vllm-style/common/slide-framework.js': b'// vllm',
}


class Base(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='remarp-import-'))
        self.addCleanup(shutil.rmtree, self.root)
        self.xdg = Path(tempfile.mkdtemp(prefix='remarp-xdg-'))
        self.addCleanup(shutil.rmtree, self.xdg)
        env = mock.patch.dict(os.environ, {'XDG_CONFIG_HOME': str(self.xdg)})
        env.start()
        self.addCleanup(env.stop)
        for rel, data in TREE.items():
            p = self.root / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(data)
        self.git('init', '-q')
        self.commit()
        self.out = io.StringIO()

    def git(self, *args):
        subprocess.run(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false',
                        '-c', 'core.hooksPath=' + os.devnull, '-C', str(self.root)] + list(args),
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def commit(self):
        self.git('add', '-A')
        self.git('commit', '-q', '--allow-empty', '-m', 'tree')

    def run_import(self, api, dry_run=False, root=None, **kwargs):
        with contextlib.redirect_stdout(self.out):
            return importer.run(api, root or self.root, dry_run=dry_run, **kwargs)

    def state(self):
        path = self.xdg / 'remarp' / 'import-state.json'
        return json.loads(path.read_text()) if path.exists() else None


class ParseCardsTest(unittest.TestCase):
    def test_reads_cards_not_css_or_section_titles(self):
        cards = importer.parse_hub_cards(HUB)
        self.assertEqual([c.slug for c in cards], ['deck-one', 'vllm-style'])
        one = cards[0]
        self.assertEqual(one.entry, 'index.html')
        self.assertEqual(one.title, 'ECS → EKS Deep Dive')
        self.assertEqual(one.description, 'VPC/네트워킹 & 트래픽 — 데이터 동기화')
        self.assertEqual(one.icon, '\U0001F30E')
        self.assertEqual(one.tags, ['Foundation', 'Networking & Gateway', 'DR & Failover'])
        self.assertEqual(one.duration, 150)
        self.assertEqual(cards[1].entry, 'toc.html')
        self.assertEqual(cards[1].duration, 60)

    def test_entry_keeps_the_path_below_the_deck(self):
        html = '<div class="hub-card"><a href="study/docs/index.html"><h2>S</h2></a></div>'
        [card] = importer.parse_hub_cards(html)
        self.assertEqual((card.slug, card.entry), ('study', 'docs/index.html'))

    def test_ignores_links_that_are_not_deck_folders(self):
        html = ''.join('<div class="hub-card"><a href="%s"><h2>x</h2></a></div>' % h
                       for h in ('https://example.com/a/b.html', '/abs/index.html', 'file.html', '#top'))
        self.assertEqual(importer.parse_hub_cards(html), [])

    def test_duration_text(self):
        cases = {'2.5h Deep Dive': 150, '2h Training': 120, '~75min Session': 75, '~120min Training': 120,
                 '~10h Study': 600, '1시간 세션': 60, '15min Lightning Talk': 15, '90분': 90,
                 'Korean': None, '': None, '5 Blocks / 88 Slides': None}
        for text, want in cases.items():
            self.assertEqual(importer.parse_duration(text), want, text)


class DryRunTest(Base):
    def test_lists_two_decks_and_the_static_set_without_calls(self):
        api = ReadOnlyApi()
        report = self.run_import(api, dry_run=True)
        self.assertEqual([c.slug for c in report.decks], ['deck-one', 'vllm-style'])
        self.assertEqual(report.decks[1].entry, 'toc.html')
        self.assertEqual(report.static['static'],
                         ['CallOps/index.html', 'common/pptx-theme/images/logo_1.png', 'common/theme.css',
                          'favicon.png'])
        self.assertEqual(report.static['meta'], ['robots.txt'])
        self.assertEqual(report.static['hub'], ['404.html', 'index.html'])
        self.assertEqual(api.calls, [])
        self.assertEqual(report.exit_code, 0)
        self.assertIsNone(self.state())
        out = self.out.getvalue()
        self.assertIn('deck-one', out)
        self.assertIn('vllm-style', out)
        self.assertNotIn('extra-folder', out)

    def test_a_non_card_folder_is_static_only_when_it_is_a_static_prefix(self):
        (self.root / 'eks-capabilities').mkdir()
        (self.root / 'eks-capabilities' / 'a.html').write_bytes(b'x')
        self.commit()
        report = self.run_import(ReadOnlyApi(), dry_run=True)
        self.assertIn('eks-capabilities/a.html', report.static['static'])
        every = [p for paths in report.static.values() for p in paths]
        self.assertFalse(any(p.startswith(('extra-folder', 'docs/', 'CLAUDE', 'sitemap')) for p in every))

    def test_a_card_without_its_folder_fails_that_deck(self):
        (self.root / 'index.html').write_text(HUB.replace('deck-one/index.html', 'gone/index.html'))
        self.commit()
        report = self.run_import(ReadOnlyApi(), dry_run=True)
        self.assertIn('gone', report.failed)
        self.assertNotEqual(report.exit_code, 0)


class ImportRunTest(Base):
    def test_first_import_publishes_static_decks_then_the_hub(self):
        api = FakePlatform()
        report = self.run_import(api)
        self.assertEqual(report.exit_code, 0, report.failed)
        self.assertEqual(report.published, {'deck-one': 1, 'vllm-style': 1})
        self.assertEqual(api.decks['vllm-style']['entry'], 'toc.html')
        one = api.decks['deck-one']
        self.assertEqual(one['title'], 'ECS → EKS Deep Dive')
        self.assertEqual(one['tags'], ['Foundation', 'Networking & Gateway', 'DR & Failover'])
        self.assertEqual(one['duration'], 150)
        self.assertEqual(one['icon'], '\U0001F30E')
        patches = {c[1]: c[2] for c in api.calls if c[0] == 'PATCH'}
        # A deck with _presentation.md gets only what the Markdown cannot carry.
        self.assertEqual(patches['/api/v1/decks/vllm-style'], {'entry': 'toc.html', 'icon': '⚡'})
        self.assertEqual(set(patches['/api/v1/decks/deck-one']), {'title', 'description', 'icon', 'tags', 'duration'})
        self.assertEqual(sorted(api.static), [
            'hub/404.html', 'hub/index.html', 'meta/robots.txt', 'static/CallOps/index.html',
            'static/common/pptx-theme/images/logo_1.png', 'static/common/theme.css', 'static/favicon.png'])
        self.assertEqual(api.edge, {'common': 's', 'favicon.png': 's', 'CallOps': 's'})
        order = [c[2]['target'] if c[1] == '/api/v1/admin/static' else c[1] for c in api.writes()
                 if c[1] == '/api/v1/admin/static' or c[1].endswith('/versions')]
        self.assertEqual(order, ['static', 'meta', '/api/v1/decks/deck-one/versions',
                                 '/api/v1/decks/vllm-style/versions', 'hub'])
        self.assertIn(b'404', api.blobs[api.static['hub/404.html']])
        self.assertEqual(self.state(), {'https://fake.test': {'deck-one': 1, 'vllm-style': 1}})
        # Import keeps its own record; it leaves no state file in the repository.
        self.assertFalse((self.root / 'deck-one' / '.remarp-manifest.json').exists())

    def test_rerun_without_changes_publishes_nothing(self):
        api = FakePlatform()
        self.run_import(api)
        api.calls.clear()
        report = self.run_import(api)
        self.assertEqual(report.exit_code, 0, report.failed)
        self.assertEqual(api.writes('/api/v1/decks'), [])
        self.assertEqual(sorted(report.unchanged), ['deck-one', 'vllm-style'])

    def test_rerun_with_one_changed_file_republishes_only_that_deck(self):
        api = FakePlatform()
        self.run_import(api)
        api.calls.clear()
        (self.root / 'deck-one' / '01-a.html').write_bytes(b'<html>a v2</html>')
        self.commit()
        report = self.run_import(api)
        self.assertEqual(report.published, {'deck-one': 2})
        self.assertEqual([c[1] for c in api.commits()], ['/api/v1/decks/deck-one/versions'])
        self.assertEqual(api.commits()[0][2]['baseRev'], 1)
        self.assertEqual(self.state()['https://fake.test'], {'deck-one': 2, 'vllm-style': 1})

    def test_allow_common_changes_reaches_every_deck(self):
        api = FakePlatform()
        self.run_import(api)
        (self.root / 'deck-one' / 'common' / 'slide-framework.js').write_bytes(b'// rebuilt')
        (self.root / 'vllm-style' / 'common' / 'slide-framework.js').write_bytes(b'// rebuilt')
        self.commit()
        report = self.run_import(api, allow_common_changes=True)
        self.assertEqual(report.exit_code, 0, report.failed)
        self.assertEqual(report.published, {'deck-one': 2, 'vllm-style': 2})

    def test_cli_import_passes_allow_common_changes(self):
        from remarp_cli import cli
        seen = {}

        def fake_run(api, root, dry_run=False, allow_common_changes=False):
            seen.update(root=root, dry_run=dry_run, allow=allow_common_changes)
            return importer.ImportReport()
        with mock.patch.object(importer, 'run', fake_run), mock.patch.object(cli, 'Api', lambda s: None):
            self.assertEqual(cli.main(['--base-url', 'https://fake.test', 'import', str(self.root),
                                       '--allow-common-changes']), 0)
        self.assertEqual(seen, {'root': self.root, 'dry_run': False, 'allow': True})

    def test_rerun_guards_common_and_carries_on_with_other_decks(self):
        api = FakePlatform()
        self.run_import(api)
        (self.root / 'deck-one' / 'common' / 'slide-framework.js').write_bytes(b'// rebuilt')
        (self.root / 'vllm-style' / 'toc.html').write_bytes(b'<html>toc v2</html>')
        self.commit()
        api.calls.clear()
        report = self.run_import(api)
        self.assertEqual(report.exit_code, 3)
        self.assertIn('common/slide-framework.js', report.failed['deck-one'])
        self.assertEqual(report.published, {'vllm-style': 2})



class ImportStateTest(Base):
    """Import replaces only heads it produced itself (state per base URL and slug)."""

    @staticmethod
    def local(slug):
        return {p[len(slug) + 1:]: data for p, data in TREE.items() if p.startswith(slug + '/')}

    def test_adopts_legacy_and_bundled_heads_without_bypassing_common_guard(self):
        api = FakePlatform()
        path = 'common/slide-framework.js'
        source = b'class SlideFramework {}'
        (self.root / 'deck-one' / path).write_bytes(source)
        self.commit()
        api.seed('deck-one', {**self.local('deck-one'), path: source})
        self.assertEqual(self.run_import(api).exit_code, publish.EXIT_COMMON_CHANGED)
        self.assertNotIn('deck-one: unchanged', self.out.getvalue())
        self.assertEqual(api.commits('deck-one'), [])
        upgraded = self.run_import(api, allow_common_changes=True)
        self.assertEqual(upgraded.published, {'deck-one': 2})
        (self.xdg / 'remarp' / 'import-state.json').unlink()
        self.assertIn('deck-one', self.run_import(api).unchanged)
        self.assertEqual(len(api.commits('deck-one')), 1)

    def test_adopts_an_unrecorded_head_equal_to_the_local_folder(self):
        api = FakePlatform()
        api.seed('deck-one', self.local('deck-one'))
        report = self.run_import(api)
        self.assertEqual(report.exit_code, 0, report.failed)
        self.assertIn('deck-one', report.unchanged)
        self.assertEqual(api.commits('deck-one'), [])
        self.assertIn('deck-one: adopting rev 1 as base', self.out.getvalue())
        self.assertEqual(self.state(), {'https://fake.test': {'deck-one': 1, 'vllm-style': 1}})
        # Metadata from the card still applies to an adopted deck.
        self.assertEqual(api.decks['deck-one']['duration'], 150)

    def test_refuses_an_unrecorded_head_that_differs(self):
        api = FakePlatform()
        api.seed('deck-one', dict(self.local('deck-one'), **{'01-a.html': b'<html>published elsewhere</html>'}))
        report = self.run_import(api)
        self.assertEqual(report.exit_code, publish.EXIT_STALE_BASE)
        self.assertIn('not produced by import', report.failed['deck-one'])
        self.assertEqual(api.commits('deck-one'), [])
        self.assertEqual(report.published, {'vllm-style': 1})
        self.assertEqual(self.state(), {'https://fake.test': {'vllm-style': 1}})
        # The hub still goes out last.
        self.assertIn('hub/index.html', api.static)

    def test_rerun_after_a_platform_side_publish_fails_that_deck(self):
        api = FakePlatform()
        self.run_import(api)
        other = self.root.parent / (self.root.name + '-colleague')
        self.addCleanup(shutil.rmtree, other, True)
        with contextlib.redirect_stdout(io.StringIO()):
            publish.pull(api, 'deck-one', other)
            (other / '01-a.html').write_bytes(b'<html>colleague fix</html>')
            self.assertEqual(publish.publish(api, other, 'deck-one'), 2)
        for change in (False, True):
            if change:
                (self.root / 'deck-one' / 'index.html').write_bytes(b'<html>one v2</html>')
                self.commit()
            api.calls.clear()
            report = self.run_import(api)
            self.assertEqual(report.exit_code, publish.EXIT_STALE_BASE, change)
            self.assertIn('deck-one', report.failed)
            self.assertEqual(api.decks['deck-one']['headRev'], 2)
            self.assertEqual(api.writes('/api/v1/decks/deck-one'), [])
            self.assertEqual(self.state()['https://fake.test']['deck-one'], 1)
            self.assertIn('vllm-style', report.unchanged)

    def test_records_are_kept_per_base_url(self):
        api = FakePlatform()
        self.run_import(api)
        api.session.base_url = 'https://other.test/'
        report = self.run_import(api)
        self.assertEqual(sorted(report.unchanged), ['deck-one', 'vllm-style'])
        self.assertIn('adopting rev 1 as base', self.out.getvalue())
        self.assertEqual(self.state(), {'https://fake.test': {'deck-one': 1, 'vllm-style': 1},
                                        'https://other.test': {'deck-one': 1, 'vllm-style': 1}})

    def test_a_broken_state_file_stops_before_any_upload(self):
        (self.xdg / 'remarp').mkdir()
        (self.xdg / 'remarp' / 'import-state.json').write_text('{not json')
        api = FakePlatform()
        with self.assertRaises(importer.CliError) as cm:
            self.run_import(api)
        self.assertIn('import-state.json', str(cm.exception))
        self.assertEqual(api.writes(), [])

    def test_ignores_a_state_file_left_in_the_deck_folder(self):
        (self.root / 'deck-one' / '.remarp-manifest.json').write_text(
            json.dumps({'slug': 'deck-one', 'rev': 7, 'vid': 'v7-x'}))
        report = self.run_import(FakePlatform())
        self.assertEqual(report.exit_code, 0, report.failed)
        self.assertEqual(report.published['deck-one'], 1)


class CommittedFilesTest(Base):
    """Import sends only files git tracks unchanged, checked before any upload and in --dry-run."""

    def refused(self, dry_run=False):
        api = FakePlatform()
        with self.assertRaises(importer.CliError) as cm:
            self.run_import(api, dry_run=dry_run)
        self.assertEqual(api.calls, [])
        self.assertEqual(api.s3_calls, [])
        return str(cm.exception)

    def test_an_untracked_file_in_a_deck_is_refused(self):
        (self.root / 'deck-one' / 'scratch.html').write_bytes(b'local export')
        for dry_run in (False, True):
            msg = self.refused(dry_run)
            self.assertIn('deck-one/scratch.html', msg)
            self.assertIn('1 file', msg)

    def test_an_ignored_file_in_a_deck_is_refused(self):
        (self.root / '.gitignore').write_text('build/\n')
        self.commit()
        (self.root / 'deck-one' / 'build').mkdir()
        (self.root / 'deck-one' / 'build' / 'out.js').write_bytes(b'x')
        self.assertIn('deck-one/build/out.js', self.refused())

    def test_a_modified_or_staged_file_is_refused(self):
        (self.root / 'vllm-style' / 'toc.html').write_bytes(b'<html>edited</html>')
        (self.root / 'common' / 'theme.css').write_bytes(b'body{color:red}')
        (self.root / 'robots.txt').write_bytes(b'User-agent: *\nDisallow: /\n')
        (self.root / 'index.html').write_text(HUB + '<!-- edited -->')
        (self.root / 'deck-one' / 'new.html').write_bytes(b'staged')
        self.git('add', 'deck-one/new.html')
        msg = self.refused()
        for p in ('vllm-style/toc.html', 'common/theme.css', 'robots.txt', 'index.html', 'deck-one/new.html'):
            self.assertIn(p, msg)
        self.assertIn('5 files', msg)

    def test_lists_at_most_20_paths_and_the_total(self):
        for i in range(25):
            (self.root / 'deck-one' / ('x%02d.html' % i)).write_bytes(b'x')
        msg = self.refused()
        self.assertIn('25 files', msg)
        self.assertIn('deck-one/x19.html', msg)
        self.assertNotIn('deck-one/x20.html', msg)
        self.assertIn('5 more', msg)

    def test_changes_outside_what_import_sends_are_fine(self):
        (self.root / 'docs' / 'plan.md').write_bytes(b'edited')
        (self.root / 'extra-folder' / 'new.html').write_bytes(b'untracked')
        (self.root / 'deck-one' / '.remarp-manifest.json').write_text('{}')
        (self.root / 'deck-one' / '.DS_Store').write_bytes(b'x')
        report = self.run_import(FakePlatform())
        self.assertEqual(report.exit_code, 0, report.failed)

    def test_not_a_git_checkout_is_refused(self):
        shutil.rmtree(str(self.root / '.git'))
        with mock.patch.dict(os.environ, {'GIT_CEILING_DIRECTORIES': str(self.root.parent)}):
            msg = self.refused(dry_run=True)
        self.assertIn('git', msg)
        self.assertIn(str(self.root), msg)

    def test_missing_git_is_refused(self):
        with mock.patch.object(importer.subprocess, 'run', side_effect=FileNotFoundError(2, 'No such file', 'git')):
            msg = self.refused()
        self.assertIn('git', msg)

class RealRepositoryDryRunTest(Base):
    EXPECTED = [
        'ai-agent-cases', 'aws-landing-zone', 'checkpointless-training', 'claude-code-fsi',
        'claude-code-plugin-marketplace', 'eks-automode-karpenter', 'eks-hybrid-nodes', 'eks-hybrid-nodes-1h',
        'eks-migration-from-ecs', 'eks-observability-ops', 'eks-workload-identity', 'multi-region-architecture',
        'vllm-on-eks',
    ]

    @unittest.skipUnless((REPO_ROOT / 'index.html').is_file() and (REPO_ROOT / 'vllm-on-eks').is_dir(),
                         'not inside the presentations repository')
    def test_finds_the_13_hub_decks_and_the_static_set(self):
        api = ReadOnlyApi()
        report = self.run_import(api, dry_run=True, root=REPO_ROOT)
        self.assertEqual(api.calls, [])
        self.assertEqual(report.failed, {})
        self.assertEqual(sorted(c.slug for c in report.decks), self.EXPECTED)
        entries = {c.slug: c.entry for c in report.decks}
        self.assertEqual(entries['vllm-on-eks'], 'toc.html')
        self.assertEqual(entries['checkpointless-training'], 'docs/index.html')
        self.assertEqual({p.split('/')[0] for p in report.static['static']},
                         {'common', 'favicon.png', 'CallOps', 'architecture-diagrams', 'eks-capabilities'})
        self.assertEqual(report.static['meta'], ['robots.txt'])
        self.assertEqual(report.static['hub'], ['404.html', 'index.html'])
        for c in report.decks:
            self.assertTrue(c.title and c.icon and c.description and c.tags, c.slug)
        # The two decks without _presentation.md take all metadata from their cards.
        cards = {c.slug: c for c in report.decks}
        self.assertEqual(cards['eks-observability-ops'].duration, 120)
        self.assertEqual(cards['checkpointless-training'].duration, 600)
        self.assertEqual(cards['eks-observability-ops'].title, 'EKS Auto Mode & Karpenter 운영')
        self.assertEqual(cards['checkpointless-training'].tags,
                         ['SageMaker & HyperPod', 'Distributed Training', 'Checkpointless', 'Deep Research'])
        self.assertEqual(len(cards['eks-observability-ops'].tags), 4)
        out = self.out.getvalue()
        if os.environ.get('REMARP_SHOW_DRY_RUN'):
            sys.stderr.write(out)


if __name__ == '__main__':
    unittest.main()
