"""Check that durations only come from the confirmed request's label set."""

from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
from import_vllm_metrics import GAUGES, OUTCOMES, PHASES, TOKENS, TPOT, records
from timeline import read_rows


ENGINE = 'engine="0",model_name="test-model"'
OUTCOME = ENGINE + ',finished_reason="length"'


def fixture(done=False):
    values = {(name, ENGINE): 0 for name in GAUGES}
    for reason in ("length", "abort", "error"):
        label = ENGINE + f',finished_reason="{reason}"'
        values[OUTCOMES, label] = 10 + done if reason == "length" else 0
    for name, delta in [(TOKENS[0], 256), (TOKENS[1], 16)] + [
        (name, 0.125) for name in (*PHASES, TPOT)
    ]:
        values[name + "_count", ENGINE] = 10 + done
        values[name + "_sum", ENGINE] = 100 + delta * done
    return values


def write(path, values):
    path.write_text(
        "# Generated test snapshot\n" + "".join(
            f"vllm:{name}{{{labels}}} {value}\n" for (name, labels), value in values.items()
        ),
        encoding="utf-8",
    )


class VllmMetricsImportTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.before_path = Path(folder.name) / "before.prom"
        self.after_path = Path(folder.name) / "after.prom"
        self.before = fixture()
        self.after = fixture(done=True)

    def collect(self, output_tokens=16):
        write(self.before_path, self.before)
        write(self.after_path, self.after)
        return list(records(self.before_path, self.after_path, "R1", "decode", "test-model", 256, output_tokens))

    def test_cli_keeps_durations_and_roles_and_accepts_reordered_labels(self):
        self.after = {(name, ",".join(reversed(labels.split(",")))): value
                      for (name, labels), value in self.after.items()}
        for metric, label in self.before.copy():
            # A different model may increment, while another engine of the
            # same model may be present but must stay idle and unchanged.
            other_model = label.replace('"test-model"', '"test-model-canary"')
            other_engine = label.replace('engine="0"', 'engine="1"')
            self.before[metric, other_model] = 10
            self.after[metric, other_model] = 11
            self.before[metric, other_engine] = self.after[metric, other_engine] = self.before[metric, label]
        write(self.before_path, self.before)
        write(self.after_path, self.after)
        output = self.before_path.with_name("host.jsonl")
        subprocess.run([
            sys.executable, str(SCRIPTS / "import_vllm_metrics.py"), str(self.before_path), str(self.after_path),
            "--request-id", "R1", "--role", "prefill", "--model", "test-model",
            "--input-tokens", "256", "--output-tokens", "16", "-o", str(output),
        ], check=True)
        rows = read_rows([output], "R1")
        self.assertEqual(len(rows), 7)
        self.assertEqual({row["role"] for row in rows}, {"prefill"})
        self.assertEqual({row["duration_ns"] for row in rows}, {125_000_000})
        self.assertTrue(all("start_ns" not in row and "end_ns" not in row for row in rows))
        self.assertIn("vllm.host.scheduled_to_first", {row["phase"] for row in rows})
        self.assertRegex(rows[0]["source"], r"before before\.prom:\d+,\d+ -> after after\.prom:\d+,\d+")

    def test_single_output_token_omits_tpot(self):
        generation_sum = (TOKENS[1] + "_sum", ENGINE)
        tpot_count = (TPOT + "_count", ENGINE)
        tpot_sum = (TPOT + "_sum", ENGINE)
        self.after[generation_sum] = self.before[generation_sum] + 1
        self.after[tpot_sum] = self.before[tpot_sum]
        for increment in (1, 0):
            with self.subTest(tpot_count_increase=increment):
                self.after[tpot_count] = self.before[tpot_count] + increment
                rows = self.collect(output_tokens=1)
                self.assertEqual([row["phase"] for row in rows],
                                 ["vllm.host." + phase for phase in PHASES.values()])

    def test_busy_abort_error_and_unknown_outcomes_are_rejected(self):
        cases = (
            ((GAUGES[1], ENGINE), 1, "not idle"),
            ((OUTCOMES, ENGINE + ',finished_reason="abort"'), 1, "Abort or error"),
            ((OUTCOMES, ENGINE + ',finished_reason="error"'), 1, "Abort or error"),
            ((OUTCOMES, OUTCOME), 12, "exactly one successful request"),
        )
        for key, value, message in cases:
            with self.subTest(key=key):
                self.after = fixture(done=True)
                self.after[key] = value
                with self.assertRaisesRegex(ValueError, message):
                    self.collect()
        unknown = (OUTCOMES, ENGINE + ',finished_reason="unknown"')
        self.before[unknown] = self.after[unknown] = 0
        with self.assertRaisesRegex(ValueError, "unknown finished_reason"):
            self.collect()

    def test_missing_reset_duplicate_and_multiple_histogram_counts_are_rejected(self):
        timing = next(iter(PHASES))
        count, total = (timing + "_count", ENGINE), (timing + "_sum", ENGINE)
        del self.after[total]
        with self.assertRaisesRegex(ValueError, "Missing"):
            self.collect()
        self.after = fixture(done=True)
        self.after[count] = 9
        with self.assertRaisesRegex(ValueError, "reset"):
            self.collect()
        self.after[count] = 12
        with self.assertRaisesRegex(ValueError, "exactly one observation"):
            self.collect()
        self.after[count] = 11
        self.after[count[0], ",".join(reversed(ENGINE.split(",")))] = 11
        with self.assertRaisesRegex(ValueError, "duplicate metric series"):
            self.collect()

    def test_sums_and_counts_cannot_borrow_other_engine_or_labels(self):
        timing = next(iter(PHASES))
        total = timing + "_sum"
        for wrong in (ENGINE.replace('engine="0"', 'engine="1"'), ENGINE + ',extra="value"'):
            with self.subTest(label=wrong):
                self.before = fixture()
                self.after = fixture(done=True)
                for snapshot in (self.before, self.after):
                    snapshot[total, wrong] = snapshot.pop((total, ENGINE))
                with self.assertRaisesRegex(ValueError, "count/sum labels"):
                    self.collect()
        self.before = fixture()
        self.after = fixture(done=True)
        self.after[TOKENS[1] + "_sum", ENGINE] = 115
        with self.assertRaisesRegex(ValueError, "expected 16 tokens"):
            self.collect()


if __name__ == "__main__":
    unittest.main()
