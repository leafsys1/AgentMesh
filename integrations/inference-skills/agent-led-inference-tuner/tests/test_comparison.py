"""Offline checks for layout, producer evidence and comparison decisions."""

import asyncio
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from agent_tuner import cli, collection, evaluation, evidence, measurement
from agent_tuner.candidate_identity import RECEIPT, implementation_use, witness
from agent_tuner.core import CoreError, digest
from agent_tuner.evidence import file_digest
from agent_tuner.layout import validate_layout
from agent_tuner.measurement import summarize
from agent_tuner.source_snapshot import capture_source


class ResolutionTest(unittest.TestCase):
    def test_limits_and_ties(self):
        for a, b, alpha, expected in [(2, 2, .1, False), (2, 3, .1, True),
                                       (3, 3, .05, True), (3, 3, .01, False)]:
            args = cli.build_parser().parse_args(["permutation-resolution", "--alpha", str(alpha),
                                                  "--baseline-count", str(a), "--candidate-count", str(b)])
            plan = cli.execute(args)
            self.assertEqual(plan["alpha_reachable"], expected)
            best = evaluation.permutation_test([1] * a, [0] * b, "minimize")
            self.assertEqual(best["p_value"], plan["minimum_attainable_p"])
        self.assertEqual(evaluation.permutation_test([0]*3, [0]*3, "maximize")["p_value"], 1)

    def test_invalid_design(self):
        for args in [(1, 2, .1), (8, 9, .05), (2, 2, 0), (3, 4, .11), (True, 3, .05)]:
            with self.assertRaises(CoreError):
                evaluation.permutation_resolution(*args)

    def test_latency_coverage_and_denominator(self):
        good = dict(phase="measurement", status="success", started_epoch=10, finished_epoch=13,
                    latency_seconds=3, ttft_seconds=1, output_tokens=3)
        metrics = summarize([good, dict(good, output_tokens=1), dict(good, output_tokens=None)])
        self.assertEqual(metrics["tpot_avg_ms"]["value"], 1000)
        self.assertEqual(metrics["tpot_avg_ms"]["expected_sample_count"], 2)
        self.assertIsNone(evaluation.metric_value(metrics, "tpot_avg_ms"))
        self.assertIsNone(evaluation.metric_value(metrics, "itl_avg_ms"))


class MetricBoundaryTest(unittest.TestCase):
    @staticmethod
    def row(start, end, **overrides):
        return dict(dict(phase="measurement", status="success", started_epoch=start, finished_epoch=end,
                         latency_seconds=end-start, ttft_seconds=0, output_tokens=3,
                         timing_boundary="wire", nonempty=True), **overrides)

    def test_half_open_peak_and_unchanged_other_metrics(self):
        for spans, peak in [([(0, 1), (1, 2)], 1), ([(0, 2), (1, 3)], 2),
                            ([(1, 1)], 0), ([(0, 1), (0, 1), (1, 1), (1, 3), (1, 2)], 2)]:
            rows = [self.row(a, b) for a, b in spans] + [self.row(0, 4, phase="warmup")]
            current, old = summarize(rows), summarize(rows, schema=2)
            self.assertEqual(current.pop("observed_peak_concurrency")["value"], peak)
            old.pop("observed_peak_concurrency")
            self.assertEqual(current, old)
        rows = [self.row(0, 2), self.row(1, 3, status="failed")]
        self.assertEqual(summarize(rows)["observed_peak_concurrency"]["value"], 2)

    def replay_fixture(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(temp.name)
        (base / "raw").mkdir()
        binding = dict(experiment_id="exp", request_digest="digest", operation_id="op")
        member = dict(id="client", node="node", container="bench", channel="local")
        manifest = dict(binding, participant_id="client", group_id="client-measurement",
                        role="measurement", node="node", container="bench")
        record = dict(request_digest="digest", request=dict(execution_api=2, config=dict(measurement=member),
                      protocol=dict(requests=[dict(id="a"), dict(id="b")])), participants=dict(client=dict(
                      operation_id="op", submitted_intent_at=1, channel="local", manifest=manifest,
                      manifest_digest=digest(manifest))))
        rows = [self.row(i, i+1, request_id=rid, **binding) for i, rid in enumerate("ab")]

        def replay(schema, metrics, header="wire"):
            result = dict(binding, metrics=metrics)
            if header is not None:
                result["timing_boundary"] = header
            if schema is not None:
                result["metric_schema"] = schema
            (base / "measurement-result.json").write_text(json.dumps(result))
            (base / "raw/requests.jsonl").write_text("".join(json.dumps(r)+"\n" for r in rows))
            return evaluation._measurement_facts(base, record, "exp", "raw/requests.jsonl")[3:]

        return record["request"]["protocol"], rows, replay

    def test_replay_uses_saved_schema_and_rejects_changed_reports(self):
        _, rows, replay = self.replay_fixture()
        for schema in (None, 1, 2, 3):
            metrics, checks = replay(schema, summarize(rows, schema=schema or 1))
            self.assertEqual(checks["status"], "complete")
            self.assertEqual(metrics["observed_peak_concurrency"]["value"], 1 if schema == 3 else 2)
            self.assertEqual(checks["half_open_peak"], 1)
            self.assertIn("tpot_avg_ms", metrics)
        self.assertEqual(replay(2, summarize(rows))[1]["status"], "invalid")
        self.assertEqual(replay(3, summarize(rows, schema=2))[1]["status"], "invalid")
        with self.assertRaises(CoreError):
            replay(4, summarize(rows))
        with self.assertRaisesRegex(CoreError, "timing boundary"):
            replay(3, summarize(rows), header=None)
        rows[-1]["timing_boundary"] = "client_complete"
        with self.assertRaisesRegex(CoreError, "timing boundary"):
            replay(3, summarize(rows))
        del rows[-1]["timing_boundary"]
        with self.assertRaisesRegex(CoreError, "timing boundary"):
            replay(3, summarize(rows))
        self.assertEqual(replay(2, summarize(rows, schema=2))[1]["status"], "complete")

    def test_legacy_boundary_conflicts_block_formal_evaluation(self):
        protocol, rows, replay = self.replay_fixture()
        for schema in (None, 1, 2):
            with self.subTest(schema=schema):
                protocol["timing_boundary"] = "client_complete"
                for row in rows:
                    row.update(timing_boundary="client_complete", finished_epoch=row["started_epoch"] + .06,
                               latency_seconds=.06, ttft_seconds=.01)
                metrics = summarize(rows, schema=schema or 1)
                actual, checks = replay(schema, metrics, header="client_complete")
                self.assertEqual(checks["status"], "complete")
                self.assertAlmostEqual(actual["tpot_avg_ms"]["value"], 25)
                # Changing only the header must not make these rows comparable to wire runs.
                with self.assertRaisesRegex(CoreError, "timing boundary"):
                    replay(schema, metrics, header="wire")
                del protocol["timing_boundary"]
                with self.assertRaisesRegex(CoreError, "timing boundary"):
                    replay(schema, metrics, header="wire")
                rows[-1]["timing_boundary"] = "wire"
                with self.assertRaisesRegex(CoreError, "timing boundary"):
                    replay(schema, metrics, header=None)

    def test_legacy_missing_boundaries_preserve_available_evidence(self):
        protocol, rows, replay = self.replay_fixture()
        for row in rows:
            del row["timing_boundary"]
        for schema in (None, 1, 2):
            with self.subTest(schema=schema):
                metrics = summarize(rows, schema=schema or 1)
                self.assertEqual(replay(schema, metrics, header=None)[1]["timing_boundary"], "client_complete")
                self.assertEqual(replay(schema, metrics)[1]["timing_boundary"], "wire")
                rows[0]["timing_boundary"] = "wire"
                self.assertEqual(replay(schema, metrics, header=None)[1]["timing_boundary"], "wire")
                del rows[0]["timing_boundary"]
                protocol["timing_boundary"] = "client_complete"
                with self.assertRaisesRegex(CoreError, "timing boundary"):
                    replay(schema, metrics, header="wire")
                del protocol["timing_boundary"]

    def send_stream(self, boundary, *, done=True, cleanup=0):
        clock = SimpleNamespace(now=0)
        clock.time = clock.perf_counter = lambda: clock.now

        async def lines():
            for ms, event in [(5, {"choices": [{"delta": {"role": "assistant"}}]}),
                              (10, {"choices": [{"delta": {"reasoning_content": "a"}}]}),
                              (30, {"choices": [{"delta": {"content": "b"}}]}),
                              (40, {"choices": [{"finish_reason": "stop"}], "usage": {"completion_tokens": 3}})]:
                clock.now = ms / 1000
                yield json.dumps(event).encode()
            clock.now = .05
            if done:
                yield b"data: [DONE]"

        class Client:
            def __init__(self, **kwargs):
                self.url, self.headers = "mock", {}

            async def generate(self, prompt, count, output, session):
                async def close(*args):
                    clock.now += cleanup
                    return False

                response = AsyncMock()
                response.__aexit__.side_effect = close
                response.__aenter__.return_value = SimpleNamespace(status=200, content=lines())
                self.session = SimpleNamespace(post=lambda *a, **kw: response)
                await self.stream_infer({}, output)
                clock.now += .01

            async def parse_stream_response(self, event, output):
                pass

        def output(**kwargs):
            return SimpleNamespace(content="b", record_time_point=AsyncMock(), error_info="", to_dict=dict)

        with tempfile.TemporaryDirectory() as tmp, patch.object(measurement, "time", clock):
            clock.now = 0
            (Path(tmp)/"raw/responses").mkdir(parents=True)
            context = dict(exp=Path(tmp), model="model", endpoint="mock", exact=3, experiment_id="e",
                           protocol=dict(timing_boundary=boundary), request_digest="digest")
            row = asyncio.run(measurement._send(dict(id="r", prompt="x", max_tokens=3), "measurement",
                                               context, measurement._model_class(Client), output, None))
            self.assertEqual(row["status"], "success", row["error"])
            return row

    def test_wire_diagnostics_do_not_redefine_tpot(self):
        for boundary, expected in (("wire", 20), ("client_complete", 25)):
            row = self.send_stream(boundary)
            self.assertAlmostEqual(row["ttft_seconds"], .01)
            obs = row["stream_diagnostics"]
            self.assertAlmostEqual(obs["first_data_event_seconds"], .005)
            self.assertAlmostEqual(obs["content_span_seconds"], .02)
            self.assertAlmostEqual(obs["last_content_to_stream_end_seconds"], .02)
            self.assertAlmostEqual(summarize([row])["tpot_avg_ms"]["value"], expected)
            self.assertEqual(set(summarize([row])), set(measurement.builtin_metric_contracts()))

    def test_stream_end_excludes_response_cleanup_for_done_and_eof(self):
        for done in (True, False):
            for boundary, expected in (("wire", 27.5), ("client_complete", 32.5)):
                with self.subTest(done=done, boundary=boundary):
                    row = self.send_stream(boundary, done=done, cleanup=.015)
                    self.assertAlmostEqual(row["stream_diagnostics"]["last_content_to_stream_end_seconds"], .02)
                    self.assertAlmostEqual(row["wire_read_finished_epoch"], .065)
                    self.assertAlmostEqual(summarize([row])["tpot_avg_ms"]["value"], expected)


class ProducerTest(unittest.TestCase):
    def test_code_comparison_requires_a_bound_producer(self):
        examples = Path(__file__).resolve().parents[1] / "examples"
        task = json.loads((examples / "task.json").read_text())
        config = json.loads((examples / "request.json").read_text())["config"]
        config["implementation_comparison"] = True
        with self.assertRaises(CoreError):
            validate_layout(task, config)
        member = config["service_groups"][0]["participants"][0]
        member["implementation_files"] = {"module": {"path": "/opt/module.py", "sha256": "sha256:" + "a"*64}}
        validate_layout(task, config)

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.records = {}
        self.store = SimpleNamespace(read=self.records.__getitem__, path=lambda eid: self.root / eid)
        self.spec = dict(metric="rate", unit="requests/s", statistic="rate", direction="maximize",
                         baseline=["a1", "a2", "a3"], candidate=["b1", "b2", "b3"],
                         objective={}, alpha=.05, comparability_evidence=[],
                         allowed_configuration_paths=["/service_groups/0/participants/0/implementation_files/module"])
        for eid in self.spec["baseline"] + self.spec["candidate"]:
            self.add_run(eid)

    def add_run(self, eid):
        base = self.root / eid
        folder = base / "raw/participants/worker"
        folder.mkdir(parents=True)
        module = base / "module.py"
        module.write_text(eid[0])
        member = dict(id="worker", node="node", container="service", channel="worker",
                      implementation_files={"module": dict(path=str(module), sha256=file_digest(module))})
        config = dict(implementation_comparison=True,
                      service_groups=[dict(id="group", role="joint", participants=[member])])
        request = dict(config=config, protocol={})
        manifest = dict(member, operation_id=eid, request_digest=digest(request), experiment_id=eid,
                        participant_id="worker", group_id="group", role="joint")
        witness(manifest, folder)
        log = folder / "trace"
        log.write_text("projection 2/4; sparse 0/4")
        sources = {p.relative_to(base).as_posix(): dict(operation_id=eid, participant_id="worker",
                   materialized=True, remote_relative=p.name, sha256=file_digest(p)) for p in folder.iterdir()}
        self.records[eid] = dict(experiment_id=eid, request=request, request_digest=digest(request),
                                 artifact_sources=sources, participants={
            "worker": dict(operation_id=eid, manifest=manifest, manifest_digest=digest(manifest),
                           submitted_intent_at=1, channel="worker", observation=dict(
                               binding=dict(node="node", container="service", container_identity="original"),
                               operation_path="/tmp/operations/" + hashlib.sha256(eid.encode()).hexdigest()))})
        self.spec["comparability_evidence"].append(dict(experiment_id=eid, operation_id=eid,
            implementation_participant="worker", path=log.relative_to(base).as_posix(), sha256=file_digest(log)))

    def compare(self, status="met", *, legacy_peak=1, schema=3):
        def result(root, eid, **kwargs):
            candidate = eid.startswith("b")
            rate = dict(value=2 if candidate else 1, unit="requests/s", statistic="rate")
            peak = dict(value=1 if candidate else legacy_peak, unit="requests", statistic="maximum")
            return dict(experiment_id=eid, evaluation_path=str(root / eid / "module.py"), diagnostic=False,
                        validity="valid", output_requirements="met", target=dict(status=status),
                        goal_digest=digest(self.spec["objective"]), decision_digest="example",
                        metric_checks=dict(reported_schema=schema if candidate else 2, half_open_peak=1),
                        metrics={"rate": rate, "observed_peak_concurrency": peak})
        with patch("agent_tuner.evaluation.Store", return_value=self.store), \
             patch("agent_tuner.evidence.Store", return_value=self.store), \
             patch("agent_tuner.evaluation._evaluate_result", side_effect=result):
            return evaluation._compare_results(self.root, self.spec, implementation={})

    def test_mixed_schema_only_blocks_an_incompatible_peak_decision(self):
        self.assertTrue(self.compare(legacy_peak=2)["eligible_confirmed_best"])
        self.spec["objective"] = dict(constraints=[dict(metric="observed_peak_concurrency",
                                                       op="<=", value=2)])
        with self.assertRaisesRegex(CoreError, "half-open"):
            self.compare(legacy_peak=2)
        self.spec.update(objective={}, metric="observed_peak_concurrency", unit="requests",
                         statistic="maximum", direction="minimize")
        with self.assertRaisesRegex(CoreError, "half-open"):
            self.compare(legacy_peak=2)
        self.assertEqual(self.compare()["calculation"]["mean_difference_in_direction"], 0)
        self.assertTrue(self.compare(legacy_peak=2, schema=2)["improvement_confirmed"])

    def test_actual_receipts_and_promotion_gate(self):
        result = self.compare()
        self.assertTrue(result["eligible_confirmed_best"])
        use = result["implementation_use"]
        self.assertEqual(use["scope"], "participant_artifacts_only")
        self.assertEqual(len(use["bound_references"]), 6)
        self.assertEqual(use["bound_references"][-1]["paths"], ["raw/participants/worker/trace"])
        self.assertFalse(self.compare("unmet")["eligible_confirmed_best"])
        self.spec["comparability_evidence"].pop()
        result = self.compare()
        self.assertTrue(result["improvement_confirmed"])
        self.assertFalse(result["eligible_confirmed_best"])
        self.assertEqual(result["implementation_use"]["missing"][0]["experiment_id"], "b3")
        self.assertEqual(result["promotion_experiment_ids"], [])
        self.spec["method"] = {"kind": "screening"}
        self.assertFalse(self.compare()["improvement_confirmed"])

    def test_unrelated_operation_or_identity_receipt_is_not_runtime_evidence(self):
        ref = self.spec["comparability_evidence"][-1]
        ref["operation_id"] = "wrong"
        self.assertTrue(implementation_use(self.store, self.spec)["missing"])
        ref.update(operation_id="b3", path="raw/participants/worker/" + RECEIPT)
        ref["sha256"] = file_digest(self.root / "b3" / ref["path"])
        self.assertTrue(implementation_use(self.store, self.spec)["missing"])

    def test_index_rechecks_producer_after_comparison(self):
        result = self.compare()
        claim = dict(experiment_id="b1", comparison_id=result["comparison_id"], goal_digest=digest({}))
        self.records["b3"]["participants"]["worker"]["operation_id"] = "unrelated-launch"
        with patch("agent_tuner.evidence.Store", return_value=self.store), \
             patch("agent_tuner.evidence._check_comparison_current"), \
             self.assertRaisesRegex(CoreError, "loading or dispatch evidence"):
            evidence._validate_best_claim(self.root, claim)

    def test_verified_collection_is_equivalent_and_invalid_batch_cannot_leak(self):
        direct = self.compare()
        ref = self.spec["comparability_evidence"][-1]
        eid = ref["experiment_id"]
        record, base = self.records[eid], self.store.path(eid)
        source = collection._source(collection._expected(record, "worker"), "trace")
        trace = base / ref["path"]
        folder = base / "collections" / "c1"
        copy = folder / "artifacts/worker/trace"
        copy.parent.mkdir(parents=True)
        copy.write_bytes(trace.read_bytes())
        ref["path"] = copy.relative_to(base).as_posix()
        entry = dict(source, collection_id="c1", remote_relative="trace", materialized=True,
                     sha256=ref["sha256"], bytes=copy.stat().st_size, request_digest=record["request_digest"],
                     manifest_digest=record["participants"]["worker"]["manifest_digest"])
        manifest = dict(schema=1, collection_id="c1", experiment_id=eid, request_digest=record["request_digest"],
                        implementation=capture_source(base / "collection-sources"), materializations={ref["path"]: entry})
        path = folder / "manifest.json"
        path.write_text(json.dumps(manifest))
        # An unrelated invalid collection must not invalidate this one.
        other = folder.parent / "other"
        other.mkdir()
        (other / "manifest.json").write_text("{}")
        collected = self.compare()
        self.assertTrue(collected["eligible_confirmed_best"])
        self.assertEqual(collected["promotion_experiment_ids"], direct["promotion_experiment_ids"])
        bound = collected["implementation_use"]["bound_references"]
        self.assertEqual(len(bound), 6)
        self.assertEqual(bound[-1]["paths"], [ref["path"]])

        # A later inventory failure in this same batch must invalidate even an intact earlier file.
        manifest["participants"] = {"worker": {"status": "indexed", "manifest_digest": "wrong"}}
        path.write_text(json.dumps(manifest))
        self.assertNotIn(ref["path"], collection.collection_sources(base, record)[0])
        invalid = self.compare()
        self.assertFalse(invalid["eligible_confirmed_best"])
        self.assertEqual(invalid["implementation_use"]["missing"], [dict(experiment_id=eid, participant_id="worker")])
        claim = dict(experiment_id=eid, comparison_id=collected["comparison_id"], goal_digest=digest({}))
        with patch("agent_tuner.evidence.Store", return_value=self.store), \
             patch("agent_tuner.evidence._check_comparison_current"), \
             self.assertRaisesRegex(CoreError, "loading or dispatch evidence"):
            evidence._validate_best_claim(self.root, claim)

    def test_changed_original_is_rejected(self):
        ref = self.spec["comparability_evidence"][0]
        (self.root / "a1" / ref["path"]).write_text("changed")
        with self.assertRaises(CoreError):
            self.compare()

    def test_one_worker_cannot_cover_another(self):
        record = self.records["b3"]
        config = record["request"]["config"]
        config["service_groups"][0]["participants"].append(dict(id="peer", implementation_env=["PYTHONPATH"]))
        record["participants"]["peer"] = dict(operation_id="b3")
        self.assertEqual(implementation_use(self.store, self.spec)["missing"],
                         [dict(experiment_id="b3", participant_id="peer")])

    def test_insufficient_resolution_keeps_descriptive_difference(self):
        self.spec.update(baseline=["a1", "a2"], candidate=["b1", "b2"])
        result = self.compare()
        self.assertFalse(result["calculation"]["alpha_reachable"])
        self.assertEqual(result["calculation"]["mean_difference_in_direction"], 1)
        self.assertFalse(result["eligible_confirmed_best"])
