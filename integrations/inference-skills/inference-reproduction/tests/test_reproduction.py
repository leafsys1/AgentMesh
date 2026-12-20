"""Synthetic offline receipts only. No model, container or network."""
import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

entry = Path(__file__).resolve().parents[1] / "scripts/check_reproduction.py"
spec = importlib.util.spec_from_file_location("checker", entry)
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)


def write(p, data):
    p.write_text(json.dumps(data), encoding="utf-8")


def fixture(root, run, mode="seeded"):
    dest = root / run
    dest.mkdir()
    files = {}
    for name in checker.INPUTS + checker.RECORDS + ("seed",):
        p = dest / name
        if name == "criteria":
            write(p, {"32K": {"requests": 32, "absolute_tolerance": {"tps": 2, "ttft_ms": 1}}})
        elif name == "initial_state":
            write(p, {"mode": mode, "assets": [] if mode == "empty" else ["seed"],
                      "procedure": "load before warmup"})
        else:
            p.write_text(name + (run if name in checker.RECORDS else ""))
        files[name] = {"path": name, "sha256": checker.sha(p)}
    out = dest / "manifest.json"
    write(out, {"schema": 1, "run_id": run, "implementation": "a" * 40, "files": files,
                "points": {"32K": {"successful": 32, "failed": 0, "quality_passed": True,
                                   "metrics": {"tps": 100, "ttft_ms": 45}}}})
    return out


class ReproductionTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.a = fixture(self.root, "original")
        self.b = fixture(self.root, "repeat")

    def assert_cli(self, code, status):
        result = subprocess.run([sys.executable, "-X", "utf8", "-B", entry, self.a, "--replay", self.b],
                                capture_output=True, text=True, encoding="utf-8")
        self.assertEqual(result.returncode, code, result.stdout + result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report["status"], status)
        return report

    def add_file(self, manifest, name, content, **fields):
        obj = json.loads(manifest.read_bytes())
        path = manifest.parent / name
        path.write_bytes(content)
        obj["files"][name] = dict(path=name, sha256=checker.sha(path), **fields)
        write(manifest, obj)

    def test_omitted_build_inputs(self):
        for name in ("patch", "binary"):
            self.add_file(self.a, name, name.encode())
        self.assert_cli(2, "incomplete_or_mismatch")
        self.add_file(self.b, "patch", b"patch")
        self.assert_cli(2, "incomplete_or_mismatch")
        self.add_file(self.b, "binary", b"binary", kind="record")
        self.assert_cli(2, "incomplete_or_mismatch")
        self.add_file(self.b, "binary", b"other")
        self.assert_cli(2, "incomplete_or_mismatch")
        self.add_file(self.b, "binary", b"binary")
        self.assert_cli(0, "summary_within_tolerance")

    def test_per_run_records_may_differ(self):
        self.add_file(self.a, "log", b"run1", kind="record")
        self.add_file(self.b, "log", b"run2", kind="record")
        self.add_file(self.b, "diagnostics", b"repeat only", kind="record")
        self.assertEqual(checker.compare(self.a, self.b), [])

    def test_seed_cannot_be_marked_as_record(self):
        self.add_file(self.a, "seed", b"seed", kind="record")
        with self.assertRaises(ValueError):
            checker.check(self.a)

    def test_reused_quality_receipt(self):
        self.add_file(self.b, "quality", (self.a.parent / "quality").read_bytes())
        self.assert_cli(2, "incomplete_or_mismatch")

    def test_reused_receipts_across_fields(self):
        for target, source in (("requests", "official"), ("official", "quality"),
                               ("quality", "requests")):
            self.add_file(self.b, target, (self.a.parent / source).read_bytes())
        self.assert_cli(2, "incomplete_or_mismatch")

    def test_single_cross_field_reuse(self):
        self.add_file(self.b, "quality", (self.a.parent / "official").read_bytes())
        self.assert_cli(2, "incomplete_or_mismatch")

    def test_combined_report_for_one_run(self):
        self.add_file(self.b, "official", b'{"run_id":"repeat","quality_passed":true,"successful":32}')
        obj = checker.load(self.b)
        obj["files"]["quality"] = obj["files"]["official"]
        (self.b.parent / "quality").unlink()
        write(self.b, obj)
        self.assert_cli(0, "summary_within_tolerance")

    def test_decimal_boundary(self):
        for manifest in (self.a, self.b):
            rule = checker.load(manifest.parent / "criteria")
            rule["32K"]["absolute_tolerance"]["ttft_ms"] = 0.1
            self.add_file(manifest, "criteria", json.dumps(rule).encode())
        obj = checker.load(self.a)
        obj["points"]["32K"]["metrics"]["ttft_ms"] = 7000
        write(self.a, obj)
        template = self.b.read_text(encoding="utf-8")
        for value, code in (("7000.1", 0), ("6999.9", 0), ("7000.11", 1),
                            ("7000.10000000000000000000000000001", 1)):
            with self.subTest(value=value):
                self.b.write_text(template.replace('"ttft_ms": 45', '"ttft_ms": ' + value),
                                  encoding="utf-8")
                report = self.assert_cli(code, "outside_tolerance" if code else "summary_within_tolerance")
                if code:
                    self.assertEqual(str(report["differences"][0]["replay"]), value)

    def test_match_and_boundary(self):
        obj = checker.load(self.b)
        obj["points"]["32K"]["metrics"]["tps"] = 98
        write(self.b, obj)
        self.assertEqual(checker.compare(self.a, self.b), [])

    def test_regression(self):
        obj = checker.load(self.b)
        obj["points"]["32K"]["metrics"]["ttft_ms"] = 50
        write(self.b, obj)
        self.assertEqual(checker.compare(self.a, self.b)[0]["metric"], "ttft_ms")

    def test_drift(self):
        for key in checker.INPUTS[:-1] + ("seed",):
            if key == "initial_state":
                continue
            with self.subTest(key=key):
                b = fixture(self.root, "changed-" + key)
                obj = checker.load(b)
                p = b.parent / key
                p.write_text("other")
                obj["files"][key]["sha256"] = checker.sha(p)
                write(b, obj)
                with self.assertRaises(ValueError):
                    checker.compare(self.a, b)

    def test_cold(self):
        with self.assertRaises(ValueError):
            checker.compare(self.a, fixture(self.root, "cold", "empty"))

    def test_missing_or_corrupt(self):
        p = self.b.parent / "seed"
        p.write_bytes(b"xxxx")
        with self.assertRaises(ValueError):
            checker.check(self.b)
        p.unlink()
        with self.assertRaises(ValueError):
            checker.check(self.b)

    def test_digest_without_seed(self):
        obj = checker.load(self.b)
        del obj["files"]["seed"]
        write(self.b, obj)
        with self.assertRaises(ValueError):
            checker.check(self.b)

    def test_unchanged_run_or_raw_evidence(self):
        with self.assertRaises(ValueError):
            checker.compare(self.a, self.a)
        obj = checker.load(self.b)
        p = self.b.parent / "official"
        p.write_bytes((self.a.parent / "official").read_bytes())
        obj["files"]["official"]["sha256"] = checker.sha(p)
        write(self.b, obj)
        with self.assertRaises(ValueError):
            checker.compare(self.a, self.b)

    def test_eligibility(self):
        for key, value in [("failed", 1), ("successful", 16), ("quality_passed", False),
                           ("metrics", {}), ("metrics", {"tps": 100, "ttft_ms": float("nan")})]:
            with self.subTest(key=key):
                obj = checker.load(self.a)
                obj["points"]["32K"][key] = value
                write(self.b, obj)
                with self.assertRaises(ValueError):
                    checker.check(self.b)

    def test_outside_path(self):
        obj = checker.load(self.b)
        obj["files"]["model"]["path"] = "../original/model"
        write(self.b, obj)
        with self.assertRaises(ValueError):
            checker.check(self.b)

    def test_changed_tolerance(self):
        obj = checker.load(self.b)
        p = self.b.parent / "criteria"
        rules = checker.load(p)
        rules["32K"]["absolute_tolerance"]["tps"] = 100
        write(p, rules)
        obj["files"]["criteria"]["sha256"] = checker.sha(p)
        write(self.b, obj)
        with self.assertRaises(ValueError):
            checker.compare(self.a, self.b)
