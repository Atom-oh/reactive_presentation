"""The converter copy is exactly the pinned commit's. No network."""
import importlib.util
import shutil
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
        self.assertEqual(set(refresh.FILES), {p.relative_to(refresh.COPY).as_posix() for p in refresh.COPY.rglob("*")
                                              if p.is_file() and "__pycache__" not in p.parts})

    def test_an_edited_added_or_missing_file_is_named(self):
        with tempfile.TemporaryDirectory() as folder:
            copy = Path(folder) / "converter"
            shutil.copytree(refresh.COPY, copy, ignore=shutil.ignore_patterns("__pycache__"))
            with (copy / "app/rebuild.py").open("a") as handle:
                handle.write("\n")
            (copy / "app/extra.py").write_text("")
            (copy / "LICENSE").unlink()
            self.assertEqual(refresh.problems(copy), ["missing: LICENSE", "not in the lock: app/extra.py", "edited: app/rebuild.py"])


if __name__ == "__main__":
    unittest.main()
