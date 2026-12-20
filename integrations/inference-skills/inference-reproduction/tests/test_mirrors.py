import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from check_mirrors import check


class MirrorTest(unittest.TestCase):
    def setUp(self):
        base = tempfile.TemporaryDirectory()
        self.addCleanup(base.cleanup)
        self.a, self.b = [Path(base.name).resolve() / n / "delivery.json" for n in ("a", "b")]
        for p in (self.a, self.b):
            p.parent.mkdir()
            (p.parent / "kit").write_bytes(b"kit")
            p.write_text(json.dumps(dict(case="test", files={"kit": hashlib.sha256(b"kit").hexdigest()})))

    def test_pair(self):
        self.assertEqual(check(self.a, self.b)["files"], 1)

    def test_relative_manifest_arguments(self):
        script = Path(__file__).resolve().parents[1] / "scripts/check_mirrors.py"
        cwd = self.a.parent.parent / "work"
        cwd.mkdir()
        result = subprocess.run([sys.executable, "-B", script, "../a/delivery.json",
                                 "../b/delivery.json"], cwd=cwd, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), check(self.a, self.b))

    def test_invalid_artifact_paths(self):
        outside = self.a.parent.parent / "kit"
        outside.write_bytes(b"kit")
        for name in ("../kit", str(outside), "sub/../kit"):
            with self.subTest(name=name):
                for p in (self.a, self.b):
                    (p.parent / "sub").mkdir(exist_ok=True)
                    p.write_text(json.dumps({"case": "test", "files": {
                        name: hashlib.sha256(b"kit").hexdigest()}}))
                with self.assertRaisesRegex(ValueError, "invalid artifact path"):
                    check(self.a, self.b)

    def test_same_directory(self):
        with self.assertRaises(ValueError):
            check(self.a, self.a)
        other = self.a.with_name("other.json")
        other.write_bytes(self.a.read_bytes())
        with self.assertRaises(ValueError):
            check(self.a, other)

    def test_duplicate_key(self):
        self.b.write_text(self.b.read_text().replace('"kit":', '"kit": "bad", "kit":'))
        with self.assertRaises(ValueError):
            check(self.a, self.b)

    def replace_with_link(self, path, target):
        path.unlink()
        try:
            path.symlink_to(target)
        except OSError as exc:
            if getattr(exc, "winerror", None) == 1314:
                self.skipTest("Windows 未授予创建软链接权限 (WinError 1314)")
            raise

    def test_linked_manifest(self):
        self.replace_with_link(self.b, self.a)
        with self.assertRaisesRegex(ValueError, "linked manifest"):
            check(self.a, self.b)

    def test_changed(self):
        (self.b.parent / "kit").write_bytes(b"wrong")
        with self.assertRaises(ValueError):
            check(self.a, self.b)

    def test_link(self):
        self.replace_with_link(self.b.parent / "kit", self.a.parent / "kit")
        with self.assertRaises(ValueError):
            check(self.a, self.b)

    def test_source_mismatch(self):
        self.b.write_text(self.b.read_text().replace("test", "other"))
        with self.assertRaises(ValueError):
            check(self.a, self.b)
