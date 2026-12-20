"""Exercise batch selection and result linkage without a framework installation."""
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import sglang_scheduler_trace as adapter
from timeline import emit_comparison, read_rows


class Request:
    def __init__(self, rid, room):
        self.rid = rid
        self.bootstrap_room = room
        self.time_stats = SimpleNamespace()
        self.output_ids = []

    def finished(self):
        return bool(self.output_ids)


class Scheduler:
    def __init__(self):
        self.disaggregation_mode = SimpleNamespace(name="DECODE")
        self.work = 0

    def _add_request_to_queue(self, req):
        pass

    def get_next_disagg_decode_batch_to_run(self, batch):
        return batch

    def run_batch(self, batch):
        def execute():
            self.work += 1
            return object()
        return adapter.worker(self, "forward_batch_generation", execute)()

    def process_batch_result(self, batch, result):
        for req in batch.reqs:
            req.output_ids.append(1)


class TargetsTest(unittest.TestCase):
    def test_selection_reports_work_from_the_returned_plan(self):
        class Mixed(Scheduler):
            def __init__(self):
                self.work = 0

            def get_next_batch_to_run(self, batch):
                return SimpleNamespace(batch_to_run=batch)

        for scenario in ("same", "mutated", "aggregate_only", "unknown"):
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as directory:
                class Local(Mixed):
                    pass
                env = {adapter.RID_ENV: "a", adapter.DIR_ENV: directory}
                with patch.dict(os.environ, env, clear=True):
                    adapter.install(Local)
                    scheduler = Local()
                target, peer = Request("a", 1), Request("b", 2)
                adapter.queue(scheduler, target, False)
                batch = SimpleNamespace(reqs=[target, peer], extend_lens=[3, 5], extend_num_tokens=8,
                                        forward_mode=SimpleNamespace(name="EXTEND"))
                if scenario == "aggregate_only":
                    del batch.extend_lens
                if scenario == "unknown":
                    batch.extend_lens.pop()
                scheduler.get_next_batch_to_run(batch)
                if scenario == "unknown":
                    batch.extend_lens.append(5)
                if scenario == "mutated":
                    peer2 = Request("c", 3)
                    batch.reqs.append(peer2)
                    batch.forward_mode.name = "MIXED"
                    batch.decoding_reqs = [peer2]
                    batch.extend_lens[:] = [4, 6, 1]
                    batch.extend_num_tokens = 11
                result = scheduler.run_batch(batch)
                scheduler.process_batch_result(batch, result)
                path = target.time_stats._scoped_request_trace.path
                deadline = time.monotonic() + 3
                while not path.exists() and time.monotonic() < deadline:
                    time.sleep(.002)
                rows = read_rows([path], "a")
                phases = {r["phase"]: r for r in rows}
                selection = phases["scheduler.select"]
                self.assertEqual((selection["batch_size"], selection["mode"]), (2, "prefill"))
                self.assertEqual(selection.get("scheduled_tokens"), None if scenario == "unknown" else 8)
                self.assertEqual(phases["queue.initial"]["batch_size"], 2)
                self.assertNotIn("scheduled_tokens", phases["queue.initial"])
                executed = (3, "mixed", 11) if scenario == "mutated" else (2, "prefill", 8)
                for phase in ("worker.forward_call", "scheduler.dispatch_gap", "scheduler.run_batch",
                              "scheduler.result_wait", "scheduler.process_batch_result"):
                    self.assertEqual(tuple(phases[phase][field] for field in ("batch_size", "mode", "scheduled_tokens")),
                                     executed)
                if scenario == "aggregate_only":
                    self.assertNotIn("scheduler.target_work", phases)
                else:
                    self.assertEqual(phases["scheduler.target_work"]["scheduled_tokens"],
                                     4 if scenario == "mutated" else 3)
                report = io.StringIO()
                with redirect_stdout(report):
                    emit_comparison(rows, rows)
                selection_report = next(line for line in report.getvalue().splitlines()
                                        if "scheduler.select" in line)
                self.assertIn("整批调度 token 数缺测" if scenario == "unknown" else "Δ +0.000", selection_report)

    def test_mixed_abort_and_missing_result_membership(self):
        class Mixed(Scheduler):
            def __init__(self):
                self.work = 0

            def get_next_batch_to_run(self, batch):
                return batch

            def process_batch_result(self, batch, result):
                super().process_batch_result(batch, result)
                for req in batch.reqs:
                    req.finished_reason = type("FINISH_ABORT", (), {})()

        for mismatched in (False, True):
            with self.subTest(mismatched=mismatched), tempfile.TemporaryDirectory() as directory:
                class Local(Mixed):
                    pass
                env = {adapter.RID_ENV: "a", adapter.DIR_ENV: directory}
                with patch.dict(os.environ, env, clear=True):
                    adapter.install(Local)
                    scheduler = Local()
                target, other = Request("a", 1), Request("b", 2)
                adapter.queue(scheduler, target, False)
                batch = SimpleNamespace(reqs=[other, target], decoding_reqs=[target], extend_lens=[3, 1],
                                        extend_num_tokens=4, forward_mode=SimpleNamespace(name="MIXED"))
                scheduler.get_next_batch_to_run(batch)
                result = scheduler.run_batch(batch)
                if mismatched:
                    batch = SimpleNamespace(reqs=[other])
                scheduler.process_batch_result(batch, result)
                self.assertEqual(scheduler.work, 1)
                path = target.time_stats._scoped_request_trace.path
                deadline = time.monotonic() + 3
                while not path.exists() and time.monotonic() < deadline:
                    time.sleep(.002)
                rows = [json.loads(line) for line in path.read_text().splitlines()]
                self.assertFalse(any(r["phase"] == "scheduler.target_work" for r in rows))
                self.assertIn("incomplete", rows[-1]["name"])
                self.assertEqual(rows[-1]["linked_results"], 0 if mismatched else 1)
                if mismatched:
                    self.assertFalse(any(r["phase"] == "scheduler.process_batch_result" for r in rows))
                else:
                    self.assertIn("abort", rows[-1]["name"])

    def test_overlap_collision_and_retirement(self):
        with tempfile.TemporaryDirectory() as directory:
            env = {adapter.TARGETS_ENV: "101=a,102=b,103=c", adapter.ROLE_ENV: "decode",
                   adapter.DIR_ENV: directory}
            class Local(Scheduler):
                pass
            with patch.dict(os.environ, env, clear=True), patch.object(adapter, "install_pd_markers"):
                adapter.install(Local)
                scheduler = Local()
            a, b, c = (Request("a", 101), Request("b", 102), Request("c", 103))
            distractors = [Request("other-private-id", 101), Request("a", 999)]
            duplicate = Request("a", 101)
            for req in [*distractors, a, duplicate, b]:
                scheduler._add_request_to_queue(req)
            for req in [*distractors, duplicate]:
                self.assertFalse(hasattr(req.time_stats, "_scoped_request_trace"))
            registry = scheduler._scoped_request_registry
            self.assertEqual(len(registry.active), 2)

            def dispatch(members):
                batch = SimpleNamespace(reqs=members, forward_mode=SimpleNamespace(name="DECODE"))
                scheduler.get_next_disagg_decode_batch_to_run(batch)
                return batch, scheduler.run_batch(batch)

            shared, shared_result = dispatch([a, b, duplicate, *distractors])
            second, second_result = dispatch([b, duplicate])
            scheduler.process_batch_result(shared, shared_result)
            self.assertEqual(registry.active, (b.time_stats._scoped_request_trace,))
            scheduler._add_request_to_queue(duplicate)
            self.assertFalse(hasattr(duplicate.time_stats, "_scoped_request_trace"))
            scheduler.process_batch_result(second, second_result)
            self.assertEqual(registry.active, ())
            scheduler._add_request_to_queue(c)
            scheduler.process_batch_result(*dispatch([c]))
            self.assertEqual(registry.active, ())
            self.assertEqual(registry.pending, {})
            self.assertEqual(scheduler.work, 3)

            for slot, (req, expected) in enumerate([(a, 1), (b, 2), (c, 1)], 1):
                trace = req.time_stats._scoped_request_trace
                self.assertEqual(trace.path.name, f"scheduler-decode-{os.getpid()}-s{slot}.jsonl")
                deadline = time.monotonic() + 3
                while (not trace.path.exists() or trace.rows) and time.monotonic() < deadline:
                    time.sleep(.002)
                self.assertEqual(trace.rows, [])
                self.assertEqual(trace.inflight, {})
                raw = trace.path.read_text(encoding="utf-8")
                self.assertNotIn("other-private-id", raw)
                rows = [json.loads(line) for line in raw.splitlines()]
                self.assertTrue(all(row["bootstrap_room"] == req.bootstrap_room for row in rows))
                self.assertTrue(all(row.get("request_ids", [row.get("request_id")]) == [req.rid] for row in rows))
                self.assertEqual(rows[-1]["phase"], "capture.status")
                self.assertEqual(rows[-1]["captured_steps"], expected)
                self.assertEqual(rows[-1]["linked_results"], expected)
                self.assertEqual(rows[-1]["pending_results"], 0)
                self.assertEqual(len([r for r in rows if r["phase"] == "worker.forward_call"]), expected)
                self.assertIn("host capture incomplete", rows[-1]["name"])  # native role markers absent

    def test_configuration(self):
        for bad in ("", "1=a,1=b", "1=a,2=a", "1=a,01=b", "-1=a", "2=a/b", "9223372036854775808=x",
                    ",".join(f"{i}=r{i}" for i in range(65))):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                adapter.parse_targets(bad)
        with patch.dict(os.environ, {}, clear=True):
            adapter.install(Scheduler)
        self.assertFalse(hasattr(Scheduler(), "_scoped_request_registry"))


if __name__ == "__main__":
    unittest.main()
