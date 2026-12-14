import contextlib
import hashlib
import io
import os
import shutil
import sys
import tempfile
import unicodedata
import unittest
from unittest.mock import patch
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from remarp_cli import manifest  # noqa: E402
from remarp_cli.session import CliError  # noqa: E402


def write(root: Path, rel: str, data: bytes = b'x') -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data)


class ScanTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='remarp-scan-'))
        self.addCleanup(shutil.rmtree, self.root)

    def test_skips_os_and_tool_files_and_sorts_posix_paths(self):
        write(self.root, 'index.html', b'<html>')
        write(self.root, 'b/02.html', b'two')
        write(self.root, 'b/01.html', b'one')
        write(self.root, 'a.css', b'')
        for junk in ('.DS_Store', 'b/.DS_Store', '.git/config', '__pycache__/m.cpython-39.pyc',
                     'tools/x.pyc', '.remarp-manifest.json'):
            write(self.root, junk)
        entries = manifest.scan(self.root)
        self.assertEqual([e['path'] for e in entries], ['a.css', 'b/01.html', 'b/02.html', 'index.html'])
        self.assertEqual(entries[1], {'path': 'b/01.html', 'sha256': hashlib.sha256(b'one').hexdigest(), 'size': 3})
        self.assertEqual(entries[0]['size'], 0)
        self.assertEqual(manifest.scan(self.root), entries)  # stable

    def test_unreadable_asset_folder_aborts_the_scan(self):
        write(self.root, 'index.html')
        write(self.root, 'images/logo.png')
        scandir = os.scandir

        def deny_images(path):
            if Path(path).name == 'images':
                raise PermissionError(13, 'Permission denied', path)
            return scandir(path)

        with patch('os.scandir', side_effect=deny_images), self.assertRaisesRegex(CliError, 'images'):
            manifest.scan(self.root)

    def test_skips_a_git_file_from_a_worktree(self):
        write(self.root, '.git', b'gitdir: /elsewhere')
        write(self.root, 'index.html')
        self.assertEqual([e['path'] for e in manifest.scan(self.root)], ['index.html'])

    def test_skips_env_files_with_one_warning_each(self):
        for rel in ('.env', 'demo/.env', '.env.local', 'demo/app/.env.production', '.envrc', 'env.txt', 'a.env'):
            write(self.root, rel)
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            paths = [e['path'] for e in manifest.scan(self.root)]
        self.assertEqual(paths, ['.envrc', 'a.env', 'env.txt'])
        lines = err.getvalue().splitlines()
        self.assertEqual(len(lines), 4, lines)
        for rel in ('.env', 'demo/.env', '.env.local', 'demo/app/.env.production'):
            self.assertEqual(sum(1 for line in lines if line.startswith('remarp: warning: skipped %s ' % rel)), 1, rel)
        again = io.StringIO()
        with contextlib.redirect_stderr(again):
            manifest.scan(self.root)
        self.assertEqual(again.getvalue(), '')

    def test_keeps_other_dotfiles(self):
        write(self.root, 'videos/.gitignore')
        self.assertEqual([e['path'] for e in manifest.scan(self.root)], ['videos/.gitignore'])

    def test_normalises_paths_to_nfc(self):
        nfd = unicodedata.normalize('NFD', '화해.html')
        write(self.root, nfd, b'k')
        [entry] = manifest.scan(self.root)
        self.assertEqual(entry['path'], unicodedata.normalize('NFC', '화해.html'))
        self.assertNotEqual(entry['path'], nfd)

    def test_refuses_names_that_collide_after_nfc(self):
        write(self.root, unicodedata.normalize('NFD', 'é.html'))
        write(self.root, unicodedata.normalize('NFC', 'é.html'))
        with self.assertRaises(CliError):
            manifest.scan(self.root)

    def test_refuses_names_that_differ_only_in_case(self):
        write(self.root, 'img/Logo.png', b'a')
        write(self.root, 'img/logo.png', b'b')
        with self.assertRaises(CliError) as cm:
            manifest.scan(self.root)
        self.assertIn('logo.png', str(cm.exception).lower())

    def test_refuses_directories_that_differ_only_in_case(self):
        write(self.root, 'Assets/a.png')
        write(self.root, 'assets/a.png')
        with self.assertRaises(CliError):
            manifest.scan(self.root)

    def test_follows_a_file_symlink_inside_the_folder(self):
        write(self.root, 'rec/a.mp4', b'video')
        (self.root / 'assets').mkdir()
        os.symlink('../rec/a.mp4', str(self.root / 'assets' / 'a.mp4'))
        entries = {e['path']: e for e in manifest.scan(self.root)}
        self.assertEqual(entries['assets/a.mp4']['sha256'], hashlib.sha256(b'video').hexdigest())
        self.assertEqual(entries['assets/a.mp4']['size'], 5)

    def test_refuses_a_symlink_leaving_the_folder(self):
        outside = Path(tempfile.mkdtemp(prefix='remarp-outside-'))
        self.addCleanup(shutil.rmtree, outside)
        write(outside, 'secret.txt')
        os.symlink(str(outside / 'secret.txt'), str(self.root / 'leak.txt'))
        with self.assertRaises(CliError) as cm:
            manifest.scan(self.root)
        self.assertIn('leak.txt', str(cm.exception))

    def test_refuses_a_directory_symlink(self):
        write(self.root, 'real/a.html')
        os.symlink('real', str(self.root / 'alias'))
        with self.assertRaises(CliError):
            manifest.scan(self.root)

    def test_scan_files_reads_the_bytes_it_hashed(self):
        write(self.root, 'a.html', b'abc')
        [f] = manifest.scan_files(self.root)
        self.assertEqual(f.read(), b'abc')
        (self.root / 'a.html').write_bytes(b'changed')
        with self.assertRaises(CliError):
            f.read()


if __name__ == '__main__':
    unittest.main()
