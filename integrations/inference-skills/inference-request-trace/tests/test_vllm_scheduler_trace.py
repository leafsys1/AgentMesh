import enum
from contextlib import redirect_stderr
from io import StringIO
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
from timeline import normalize
from vllm_scheduler_trace import install, prepare, Trace


class Finish(enum.IntEnum):
    STOP = 0
    LENGTH = 1
    ABORT = 2
    ERROR = 3


class Scheduler:
    def add_request(self, request):
        return request

    def schedule(self, work):
        if work is None:
            raise LookupError("synthetic scheduler failure")
        return SimpleNamespace(num_scheduled_tokens=work)

    def update_from_output(self, scheduler_output, result):
        if result is None:
            raise LookupError("synthetic scheduler failure")
        return result


TARGET = "cmpl-T.1-0-a13b3ee5"
PEER = "cmpl-T.1-peer-0-01234567"


def request(rid):
    return SimpleNamespace(request_id=rid)


def output(rid, tokens, finish=None):
    return SimpleNamespace(request_id=rid, new_token_ids=tokens, finish_reason=finish)


def results(*entries):
    return {0: SimpleNamespace(outputs=list(entries))}


class ModeScheduler(Scheduler):
    connector = None
    ec_connector = None
    is_encoder_decoder = False
    use_v2_model_runner = False
    num_spec_tokens = 0
    num_sampled_tokens_per_step = 1

    def __init__(self, *, advance_positions=True):
        self.requests = {}
        self.advance_positions = advance_positions

    def add_request(self, request):
        self.requests[request.request_id] = request
        return request

    def schedule(self, native):
        if self.advance_positions:
            for rid, position in native.post_schedule_positions.items():
                self.requests[rid].num_computed_tokens = position
        return native


def generation_request(rid, prompt_tokens):
    return SimpleNamespace(request_id=rid, num_prompt_tokens=prompt_tokens, num_computed_tokens=0,
                           num_preemptions=0, sampling_params=object(), mm_features=[], session_id=None)


def native_batch(work, *, new=(), cached=()):
    return SimpleNamespace(
        num_scheduled_tokens=work, total_num_scheduled_tokens=sum(work.values()),
        scheduled_new_reqs=[SimpleNamespace(req_id=rid, num_computed_tokens=pos)
                            for rid, pos in new],
        scheduled_cached_reqs=SimpleNamespace(req_ids=[rid for rid, _ in cached],
                                              num_computed_tokens=[pos for _, pos in cached],
                                              resumed_req_ids=set()),
        scheduled_spec_decode_tokens={}, scheduled_encoder_inputs={}, preempted_req_ids=set(),
        post_schedule_positions={rid: pos + work[rid] for rid, pos in (*new, *cached)},
    )


class TestSchedulerTrace(unittest.TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.scheduler = Scheduler()
        self.trace = Trace(self.scheduler, "T.1", "standalone", self.tmp.name)
        self.addCleanup(self.trace.shutdown)

    def read(self):
        file, = Path(self.tmp.name).glob("*.jsonl")
        data = file.read_text(encoding="utf-8")
        self.assertNotIn(PEER, data)
        self.assertNotIn("synthetic scheduler failure", data)
        return [normalize(json.loads(line)) for line in data.splitlines()]

    def test_batch_overlap_membership_identity_and_output_counts(self):
        s = self.scheduler
        s.add_request(request(PEER))
        s.schedule({PEER: 3})
        s.add_request(request(TARGET))
        first = s.schedule({PEER: 7, TARGET: 5, "unselected": 0})
        second = s.schedule({TARGET: 2})
        unrelated = s.schedule({PEER: 2})
        self.assertEqual(s.update_from_output(unrelated, results()), results())
        result = results(output(PEER, [997]))
        self.assertIs(s.update_from_output(first, result), result)
        third = s.schedule({TARGET: 1})
        # Finish can arrive while another previously scheduled target step is outstanding.
        s.update_from_output(third, results(output(TARGET, [99, 98], Finish.LENGTH)))
        self.assertFalse(self.trace.closed)
        s.update_from_output(second, results())
        rows = self.read()
        phases = lambda phase: [r for r in rows if r["phase"] == phase]
        self.assertEqual([r["step"] for r in phases("scheduler.update_from_output")], [1, 3, 2])
        self.assertEqual([r["scheduler_step"] for r in phases("scheduler.select")], [2, 3, 5])
        self.assertEqual([r["batch_size"] for r in phases("scheduler.select")], [2, 1, 1])
        self.assertEqual([r["scheduled_tokens"] for r in phases("scheduler.select")], [12, 2, 1])
        self.assertEqual([r["scheduled_tokens"] for r in phases("scheduler.target_work")], [5, 2, 1])
        self.assertEqual([r["output_tokens_delta"] for r in phases("scheduler.output_progress")], [0, 2, 0])
        self.assertEqual([r["output_tokens"] for r in phases("scheduler.output_progress")], [0, 2, 2])
        select = {r["step"]: r["end_ns"] for r in phases("scheduler.select")}
        update = {r["step"]: r["start_ns"] for r in phases("scheduler.update_from_output")}
        for row in phases("scheduler.select_to_update"):
            self.assertEqual((row["start_ns"], row["end_ns"]), (select[row["step"]], update[row["step"]]))
        status, = phases("capture.status")
        self.assertEqual((status["reason"], status["finish_reason"], status["captured_steps"],
                          status["linked_results"], status["pending_results"], status["output_tokens"]),
                         ("finished", "length", 3, 3, 0, 2))
        match, = phases("scheduler.request_match")
        self.assertEqual(match["internal_request_id"], TARGET)
        for row in rows:
            if row["scope"] == "batch":
                self.assertEqual(row["request_ids"], ["T.1"])
        self.assertNotIn("new_token_ids", str(rows))

    def test_update_failure_preserves_error_and_unrecovered_count(self):
        self.scheduler.add_request(request(TARGET))
        batch = self.scheduler.schedule({TARGET: 1})
        with self.assertRaisesRegex(LookupError, "synthetic scheduler failure"):
            self.scheduler.update_from_output(scheduler_output=batch, result=None)
        status = self.read()[-1]
        self.assertEqual((status["reason"], status["pending_results"], status["linked_results"]),
                         ("update_error", 1, 0))

    def test_failed_schedule_without_membership_never_creates_selection(self):
        self.scheduler.add_request(request(TARGET))
        with self.assertRaises(LookupError):
            self.scheduler.schedule(None)
        rows = self.read()
        self.assertEqual(rows[-1]["reason"], "schedule_error")
        self.assertFalse(any(row["phase"] == "scheduler.select" for row in rows))

    def test_abort_finish_is_not_success(self):
        self.scheduler.add_request(request(TARGET))
        batch = self.scheduler.schedule({TARGET: 1})
        self.scheduler.update_from_output(batch, results(output(TARGET, [], Finish.ABORT)))
        self.assertEqual(self.read()[-1]["reason"], "request_aborted")

    def test_duplicate_external_id_fails_capture(self):
        self.scheduler.add_request(request(TARGET))
        self.scheduler.add_request(request("cmpl-T.1-0-f0123456"))
        self.assertEqual(self.read()[-1]["reason"], "ambiguous_request_id")

    def test_incomplete_on_exit_without_terminal(self):
        self.scheduler.add_request(request(TARGET))
        self.scheduler.schedule({TARGET: 2})
        self.trace.shutdown()
        status = self.read()[-1]
        self.assertEqual((status["reason"], status["pending_results"]), ("scheduler_exit", 1))

    def test_unexpected_output_layout_does_not_replace_native_result(self):
        self.scheduler.add_request(request(TARGET))
        batch = self.scheduler.schedule({TARGET: 2})
        native = {0: SimpleNamespace(contents="private mismatch")}
        diagnostic = StringIO()
        with redirect_stderr(diagnostic):
            self.assertIs(self.scheduler.update_from_output(batch, native), native)
        self.assertTrue(self.trace.closed)
        self.assertIn("VLLM_STEP_TRACE_INCOMPLETE", diagnostic.getvalue())
        self.assertNotIn("private", diagnostic.getvalue())
        self.assertFalse(any(row["phase"] == "capture.status" for row in self.read()))

    def test_storage_failure_preserves_success_and_engine_exceptions(self):
        self.scheduler.add_request(request(TARGET))
        batch = self.scheduler.schedule({TARGET: 2})
        native = results(output(TARGET, [1], Finish.LENGTH))
        diagnostic = StringIO()
        with redirect_stderr(diagnostic), patch.object(self.trace, "flush", side_effect=OSError("private path")):
            self.assertIs(self.scheduler.update_from_output(batch, native), native)
            with self.assertRaisesRegex(LookupError, "synthetic scheduler failure"):
                self.scheduler.update_from_output(batch, None)
        self.assertNotIn("private path", diagnostic.getvalue())

    def test_storage_failure_during_native_error_does_not_mask_original(self):
        self.scheduler.add_request(request(TARGET))
        with redirect_stderr(StringIO()), patch.object(self.trace, "flush", side_effect=OSError("private path")):
            with self.assertRaisesRegex(LookupError, "synthetic scheduler failure"):
                self.scheduler.schedule(None)


class NativeBatchMode(unittest.TestCase):
    def collect(self, *batches, advance_positions=True, role="standalone"):
        with TemporaryDirectory() as tmp:
            path = Path(tmp)
            scheduler = ModeScheduler(advance_positions=advance_positions)
            trace = Trace(scheduler, "T.1", role, path)
            try:
                scheduler.add_request(generation_request(TARGET, 17))
                scheduler.add_request(generation_request(PEER, 32))
                for index, batch in enumerate(batches):
                    self.assertIs(scheduler.schedule(batch), batch)
                    finish = Finish.LENGTH if index == len(batches) - 1 else None
                    result = results(output(TARGET, [1], finish))
                    self.assertIs(scheduler.update_from_output(batch, result), result)
                file, = path.glob("vllm-*.jsonl")
                data = file.read_text(encoding="utf-8")
                self.assertNotIn(PEER, data)
                rows = [normalize(json.loads(line)) for line in data.splitlines()]
                self.assertEqual(rows[-1]["reason"], "finished")
                comparison = subprocess.run(
                    [sys.executable, "-B", str(SCRIPTS / "timeline.py"), "compare",
                     "--left", str(file), "--left-id", "T.1", "--right", str(file), "--right-id", "T.1"],
                    encoding="utf-8", env=dict(os.environ, PYTHONIOENCODING="utf-8"),
                    check=True, capture_output=True,
                ).stdout
                return rows, comparison
            finally:
                trace.shutdown()

    def test_all_scheduled_members_prove_mode_and_allow_self_comparison(self):
        rows, comparison = self.collect(
            native_batch({TARGET: 16}, new=[(TARGET, 0)]),
            native_batch({TARGET: 1, PEER: 0}, cached=[(TARGET, 16)]),  # Final prompt token.
            native_batch({TARGET: 1, PEER: 1}, cached=[(TARGET, 17)], new=[(PEER, 0)]),
            native_batch({TARGET: 1}, cached=[(TARGET, 18)]),
        )
        for step, expected in enumerate(("prefill", "prefill", "mixed", "decode"), 1):
            batch_rows = [row for row in rows if row.get("step") == step and row["scope"] == "batch"]
            self.assertEqual(len(batch_rows), 3)
            self.assertEqual({row.get("mode") for row in batch_rows}, {expected})
            self.assertTrue(any(f" · {expected} · " in line and "Δ +0.000 ms" in line
                                for line in comparison.splitlines()))

    def test_incomplete_ambiguous_and_unverified_evidence_keeps_mode_unknown(self):
        complete = native_batch({TARGET: 1}, cached=[(TARGET, 17)])
        missing_peer = native_batch({TARGET: 1, PEER: 1}, cached=[(TARGET, 17)])
        duplicate = native_batch({TARGET: 1}, new=[(TARGET, 16)], cached=[(TARGET, 16)])
        crossing = native_batch({TARGET: 2}, cached=[(TARGET, 16)])
        resumed = native_batch({TARGET: 1}, cached=[(TARGET, 17)])
        resumed.scheduled_cached_reqs.resumed_req_ids.add(TARGET)
        spec = native_batch({TARGET: 2}, cached=[(TARGET, 17)])
        spec.scheduled_spec_decode_tokens = {TARGET: [99]}
        cases = [(complete, False, "standalone"), (complete, True, "decode")]
        cases.extend((case, True, "standalone")
                     for case in (missing_peer, duplicate, crossing, resumed, spec))
        for batch, advance_positions, role in cases:
            with self.subTest(batch=batch, advance_positions=advance_positions, role=role):
                rows, comparison = self.collect(batch, advance_positions=advance_positions, role=role)
                self.assertTrue(all("mode" not in row for row in rows))
                self.assertIn("调度模式缺测", comparison)


class PrivateCore(unittest.TestCase):
    def test_two_registered_targets_write_separate_files(self):
        with TemporaryDirectory() as tmp, patch.dict(os.environ, VLLM_STEP_TRACE_RID="A,B",
                                                     VLLM_STEP_TRACE_ROLE="standalone", VLLM_STEP_TRACE_DIR=""):
            os.environ["VLLM_STEP_TRACE_DIR"] = tmp
            scheduler = Scheduler()
            install(scheduler)
            for i, rid in enumerate(("A", "B")):
                internal = f"cmpl-{rid}-0-12345678"
                scheduler.add_request(request(internal))
                batch = scheduler.schedule({internal: 1, PEER: i})
                scheduler.update_from_output(batch, results(output(internal, [1], Finish.STOP)))
            files = list(Path(tmp).glob("*.jsonl"))
            self.assertEqual(len(files), 2)
            for path in files:
                second = path.stem.endswith("-2")
                rid = "B" if second else "A"
                rows = [normalize(json.loads(line)) for line in path.read_text(encoding="utf-8").splitlines()]
                self.assertTrue(all(r.get("request_id", rid) == rid and r.get("request_ids", [rid]) == [rid]
                                    for r in rows))
                select, = [r for r in rows if r["phase"] == "scheduler.select"]
                self.assertEqual((select["step"], select["batch_size"], select["scheduler_step"]),
                                 (1, 2 if second else 1, 2 if second else 1))
                self.assertEqual(rows[-1]["reason"], "finished")
                self.assertNotIn(PEER, str(rows))

    def test_targets_are_captured_on_the_engine_core_that_receives_them(self):
        program = """\
import sys
from test_vllm_scheduler_trace import Finish, Scheduler, install, output, request, results
core = Scheduler()
install(core)
rid = 'cmpl-' + sys.argv[1] + '-0-12345678'
assert core.add_request(request(rid)).request_id == rid
batch = core.schedule({rid: 1})
result = results(output(rid, [1], Finish.STOP))
assert core.update_from_output(batch, result) is result
"""
        with TemporaryDirectory() as tmp:
            env = dict(os.environ, VLLM_STEP_TRACE_RID="A,B", VLLM_STEP_TRACE_ROLE="standalone",
                       VLLM_STEP_TRACE_DIR=tmp)
            for rid in ("A", "B"):
                subprocess.run([sys.executable, "-B", "-c", program, rid], cwd=Path(__file__).parent,
                               env=env, check=True, capture_output=True)
            completed = {}
            for path in Path(tmp).glob("*.jsonl"):
                rows = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
                if rows:
                    rid = rows[0]["request_id"]
                    self.assertNotIn(rid, completed)
                    self.assertEqual(rows[-1]["reason"], "finished")
                    completed[rid] = rows[0]["clock"]
            self.assertEqual(set(completed), {"A", "B"})
            self.assertEqual(len(set(completed.values())), 2)

    def test_reversed_local_admission_and_reuse_of_a_finished_marker(self):
        with TemporaryDirectory() as tmp:
            scheduler = Scheduler()
            trace = Trace(scheduler, "A", "standalone", tmp, remaining=["B"])
            try:
                for rid in ("B", "B", "A"):
                    internal = f"cmpl-{rid}-0-12345678"
                    scheduler.add_request(request(internal))
                    batch = scheduler.schedule({internal: 1})
                    scheduler.update_from_output(batch, results(output(internal, [1], Finish.STOP)))
                files = sorted(Path(tmp).glob("*.jsonl"), key=lambda path: path.stem.endswith("-2"))
                captures = [[json.loads(line) for line in file.read_text(encoding="utf-8").splitlines()]
                            for file in files]
                self.assertEqual(len(captures), 2)
                self.assertEqual([rows[0]["request_id"] for rows in captures], ["B", "A"])
                self.assertTrue(all(rows[-1]["reason"] == "finished" for rows in captures))
            finally:
                trace.shutdown()

    def test_overlapping_registered_targets_are_incomplete(self):
        with TemporaryDirectory() as tmp:
            scheduler = Scheduler()
            Trace(scheduler, "A", "standalone", tmp, remaining=["B"])
            scheduler.add_request(request("cmpl-A-0-12345678"))
            scheduler.add_request(request("cmpl-B-0-12345678"))
            only, = Path(tmp).glob("*.jsonl")
            rows = [json.loads(line) for line in only.read_text(encoding="utf-8").splitlines()]
            self.assertEqual(rows[-1]["reason"], "targets_out_of_order")
            self.assertNotIn("cmpl-B", str(rows))
            with self.assertRaises(ValueError):
                Trace(scheduler, "A", "standalone", tmp, remaining=["A"])

    def test_child_process_installs_selected_scheduler_only_when_enabled(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            original, patched = root / "original.py", root / "private_core.py"
            original.write_text(
                "class Backend:\n"
                "    def schedule(self): pass\n"
                "    def update_from_output(self): pass\n"
                "    def add_request(self): pass\n"
                "class EngineCore:\n"
                "    def __init__(self):\n"
                "        self.scheduler: Backend = Backend()\n"
                "class EngineCoreProc(EngineCore): pass\n"
                "if __name__ == '__main__': EngineCoreProc()\n", encoding="utf-8")
            prepare(original, patched)
            with self.assertRaises(FileExistsError):
                prepare(original, patched)
            with self.assertRaises(ValueError):
                prepare(patched, root / "second.py")
            env = dict(os.environ, PYTHONPATH=str(SCRIPTS))
            env.pop("VLLM_STEP_TRACE_RID", None)
            off = subprocess.run([sys.executable, str(patched)], env=env, capture_output=True,
                                 text=True, check=True)
            self.assertEqual(off.stdout, "")
            self.assertFalse(list(root.glob("*.jsonl")))
            env.update(VLLM_STEP_TRACE_RID="T", VLLM_STEP_TRACE_ROLE="standalone", VLLM_STEP_TRACE_DIR=temp)
            on = subprocess.run([sys.executable, str(patched)], env=env, capture_output=True,
                                text=True, check=True)
            self.assertIn("VLLM_STEP_TRACE_READY", on.stdout)
            blank, = root.glob("vllm-standalone-*.jsonl")
            self.assertEqual(blank.read_text(encoding="utf-8"), "")


if __name__ == "__main__":
    unittest.main()
