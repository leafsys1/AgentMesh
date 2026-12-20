import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace as NS
import unittest
from unittest.mock import patch

from test_vllm_scheduler_trace import Finish, output, request, results, Scheduler, TARGET, PEER, Trace
import vllm_worker_trace as worker_trace


def batch(offset, work, peer_work, first):
    new = [NS(req_id=TARGET, num_computed_tokens=offset)] if first else []
    cached = NS(req_ids=[] if first else [TARGET], num_computed_tokens=[] if first else [offset])
    return NS(num_scheduled_tokens={TARGET: work, PEER: peer_work}, scheduled_new_reqs=new,
              scheduled_cached_reqs=cached)


def batches():
    return batch(0, 3, 2, True), batch(3, 1, 0, False)


class NativeScheduler(Scheduler):
    def schedule(self, native):
        return native


class NPUWorker:
    def execute_model(self, scheduler_output):
        return scheduler_output


def emit_worker(rank):
    # Model the plugin's original method name while preserving a real Python function body.
    NPUWorker.execute_model.__module__ = "vllm_ascend.worker.worker"
    worker_trace.install(NPUWorker)
    worker = NPUWorker()
    worker.rank = rank
    peer_only = NS(num_scheduled_tokens={PEER: 4})
    assert worker.execute_model(peer_only) is peer_only
    for native in batches():
        assert worker.execute_model(native) is native


class WorkerMapping(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = TemporaryDirectory()
        cls.addClassCleanup(cls.temp.cleanup)
        root = Path(cls.temp.name)
        env = dict(VLLM_STEP_TRACE_RID="T.1", VLLM_STEP_TRACE_WORKER="1",
                   VLLM_STEP_TRACE_DIR=cls.temp.name, VLLM_STEP_TRACE_ROLE="standalone")
        scheduler = NativeScheduler()
        with patch.dict(os.environ, env):
            Trace(scheduler, "T.1", "standalone", cls.temp.name)
        scheduler.add_request(request(TARGET))
        for index, native in enumerate(batches()):
            scheduler.schedule(native)
            finish = Finish.LENGTH if index else None
            scheduler.update_from_output(native, results(output(TARGET, [9009], finish)))
        cls.scheduler, = root.glob("vllm-*.jsonl")
        for rank in (0, 1):
            call = "import sys; from test_vllm_worker_trace import emit_worker; emit_worker(int(sys.argv[1]))"
            subprocess.run([sys.executable, "-B", "-c", call, str(rank)], cwd=Path(__file__).parent,
                           env=dict(os.environ, **env), check=True, capture_output=True)
        cls.raw = sorted(root.glob("worker-*.raw.jsonl"))

    def test_round_trip_links_across_processes_without_shared_clock(self):
        mapped = worker_trace.map_rows(self.scheduler, self.raw, "T.1", [0, 1])
        self.assertEqual({(r["rank"], r["step"]) for r in mapped}, {(0, 1), (0, 2), (1, 1), (1, 2)})
        self.assertEqual(len({r["clock"] for r in mapped}), 2)
        self.assertTrue(all(r["collector"] == "vllm.worker" and "raw.jsonl:" in r["source"] for r in mapped))
        match = json.loads(self.scheduler.read_text(encoding="utf-8").splitlines()[0])
        self.assertTrue(all(r["internal_request_id"] == TARGET and r["scheduler_clock"] == match["clock"]
                            for r in mapped))
        self.assertTrue(all(r["target_token_offset"] == (0 if r["step"] == 1 else 3) for r in mapped))
        for path in self.raw:
            text = path.read_text(encoding="utf-8")
            self.assertNotIn(PEER, text)
            self.assertNotIn("new_token_ids", text)

    def test_missing_extra_or_mismatched_worker_data_is_rejected(self):
        first = [json.loads(line) for line in self.raw[0].read_text(encoding="utf-8").splitlines()]
        cases = [first[:1], first + [first[0]], [dict(first[0], rank=1), first[1]]]
        for field, value in (("target_token_offset", 5), ("target_scheduled_tokens", 99),
                             ("batch_size", 1), ("scheduled_tokens", 9), ("source", "unrecognized"),
                             ("internal_request_id", PEER), ("end_ns", 0)):
            cases.append([dict(first[0], **{field: value}), first[1]])
        with TemporaryDirectory() as temp:
            path = Path(temp) / "modified.raw.jsonl"
            for rows in cases:
                with self.subTest(rows=rows):
                    path.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
                    with self.assertRaises(ValueError):
                        worker_trace.map_rows(self.scheduler, [path, self.raw[1]], "T.1", [0, 1])
        with self.assertRaises(ValueError):
            worker_trace.map_rows(self.scheduler, self.raw[:1], "T.1", [0, 1])

    def test_overlapping_or_reversed_local_calls_fail_mapping(self):
        first, second = [json.loads(line) for line in self.raw[0].read_text(encoding="utf-8").splitlines()]
        first.update(start_ns=10, end_ns=20)
        with TemporaryDirectory() as temp:
            path = Path(temp) / "incorrect-times.raw.jsonl"
            for altered in (
                dict(second, start_ns=15, end_ns=25),
                dict(second, start_ns=0, end_ns=1),
            ):
                with self.subTest(altered=altered):
                    path.write_text("".join(json.dumps(r) + "\n" for r in (first, altered)), encoding="utf-8")
                    with self.assertRaisesRegex(ValueError, "overlap or are out of order"):
                        worker_trace.map_rows(self.scheduler, [path, self.raw[1]], "T.1", [0, 1])

    def test_duplicate_scheduler_recompute_key_has_no_mapping(self):
        rows = [json.loads(line) for line in self.scheduler.read_text(encoding="utf-8").splitlines()]
        for row in rows:
            if row.get("step") == 2:
                if row["scope"] == "batch":
                    row.update(target_token_offset=0, batch_size=2, scheduled_tokens=5)
                if row["phase"] == "scheduler.target_work":
                    row["scheduled_tokens"] = 3
        with TemporaryDirectory() as temp:
            path = Path(temp) / "recomputed.jsonl"
            path.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "reused"):
                worker_trace.map_rows(path, self.raw, "T.1", [0, 1])

    def test_ambiguous_or_missing_offset_fails(self):
        native = batch(0, 3, 0, True)
        native.scheduled_cached_reqs = NS(req_ids=[TARGET], num_computed_tokens=[0])
        with self.assertRaises(ValueError):
            worker_trace.token_offset(native, TARGET)
        native.scheduled_cached_reqs = NS(req_ids=[TARGET], num_computed_tokens=[])
        with self.assertRaises(ValueError):
            worker_trace.token_offset(native, TARGET)

    def test_disabled_worker_returns_original_method(self):
        class Backend:
            pass
        Backend.execute_model = NPUWorker.execute_model
        original = Backend.execute_model
        with patch.dict(os.environ, VLLM_STEP_TRACE_WORKER="0"):
            worker_trace.install(Backend)
        self.assertIs(Backend.execute_model, original)
