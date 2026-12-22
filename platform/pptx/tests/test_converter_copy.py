"""The converter copy is exactly the pinned commit's. No network."""
import importlib.util
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("refresh_converter", ROOT / "refresh-converter.py")
refresh = importlib.util.module_from_spec(spec)
spec.loader.exec_module(refresh)


class ConverterCopy(unittest.TestCase):
    def test_the_copy_is_unedited(self):
        self.assertEqual(refresh.problems(), [], "edit oh-my-cloud-skills and run refresh-converter.py instead")

    def test_an_edited_added_or_missing_file_is_named(self):
        with tempfile.TemporaryDirectory() as folder:
            copy = Path(folder) / "converter"
            shutil.copytree(refresh.COPY, copy, ignore=shutil.ignore_patterns("__pycache__"))
            with (copy / "app/rebuild.py").open("a") as handle:
                handle.write("\n")
            (copy / "app/extra.py").write_text("")
            (copy / "LICENSE").unlink()
            self.assertEqual(refresh.problems(copy), ["missing: LICENSE", "not in the lock: app/extra.py", "edited: app/rebuild.py"])

    def test_a_refresh_brings_modules_and_runtime_files_that_are_new(self):
        with tempfile.TemporaryDirectory() as folder:
            files = {"LICENSE": "x", f"{refresh.SKILL}/scripts/rp_html.py": "", f"{refresh.RUNTIME}/fonts/new.js": "",
                     f"{refresh.APP}/compile.py": "import json\nimport document_html", f"{refresh.APP}/publish_check.py": "",
                     f"{refresh.APP}/document_html.py": "def draw():\n    from metafile import draw",
                     f"{refresh.APP}/metafile.py": "import compile", f"{refresh.APP}/assist_api.py": ""}
            for name, text in files.items():
                path = Path(folder, name)
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text)

            def git(*args):
                return subprocess.run(["git", "-C", folder, "-c", "user.name=t", "-c", "user.email=t@example.com",
                                       "-c", "commit.gpgsign=false", *args], check=True, capture_output=True, text=True).stdout
            git("init", "-q")
            git("add", ".")
            git("commit", "-qm", "x")
            copied = refresh.read(folder, git("rev-parse", "HEAD").strip())
        self.assertEqual(set(copied), {"LICENSE", "vendor/remarp/scripts/rp_html.py", "_fw/4.0/fonts/new.js", "app/compile.py",
                                       "app/publish_check.py", "app/document_html.py", "app/metafile.py"})


if __name__ == "__main__":
    unittest.main()
