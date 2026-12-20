"""Offline upgrade checks for comparisons issued before timing was bound."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from agent_tuner import evaluation, evidence, measurement
from agent_tuner.core import CoreError, Store, atomic_json, digest, load_json


def legacy_digest(ev):
    # Frozen decision fields in f048b30, independent of the reader being tested.
    return digest({key: ev.get(key) for key in (
        "experiment_id", "request_digest", "goal_digest", "evidence_refs", "review_ref",
        "sample_checks", "validity", "output_requirements", "metrics", "diagnostic", "target")})


def prepare_runs(root, baseline, candidate):
    store = Store.create(root, dict(schema=1, task_id="history", test_only=True,
                                    scope_source=dict(reference="synthetic offline test")))
    registry = store._registry()
    ids = [f"exp-{i:024x}" for i in range(6)]
    spec = dict(metric="tpot_avg_ms", unit="ms", statistic="avg", direction="minimize",
                baseline=ids[:3], candidate=ids[3:], objective={}, alpha=.05,
                comparability_evidence=[], allowed_configuration_changes=["variant"])
    for i, eid in enumerate(ids):
        is_candidate = i >= 3
        boundary = candidate if is_candidate else baseline
        member = dict(id="client", node="local", container="bench", channel="local")
        request = dict(schema=1, execution_api=2, request_id=eid, scope_digest=store.scope_digest,
                       config=dict(measurement=member, params=dict(variant=int(is_candidate))),
                       protocol=dict(kind="benchmark", timing_boundary=boundary,
                                     requests=[dict(id="r", prompt="x", max_tokens=3)]))
        binding = dict(experiment_id=eid, request_digest=digest(request), operation_id=eid + "-op")
        manifest = dict(binding, participant_id="client", group_id="client-measurement",
                        role="measurement", node="local", container="bench")
        client = dict(operation_id=binding["operation_id"], submitted_intent_at=1, channel="local",
                      manifest=manifest, manifest_digest=digest(manifest))
        record = dict(binding, schema=1, scope_digest=store.scope_digest, request=request,
                      participants=dict(client=client))
        registry["requests"][eid] = dict(experiment_id=eid, request_digest=digest(request))
        base = store.path(eid)
        (base / "raw").mkdir(parents=True)
        atomic_json(base / "record.json", record)
        atomic_json(base / "request.json", request)
        latency = .05 if is_candidate else .06
        row = dict(binding, phase="measurement", status="success", started_epoch=0,
                   finished_epoch=latency, latency_seconds=latency, ttft_seconds=.01,
                   output_tokens=3, request_id="r", timing_boundary=boundary, nonempty=True)
        (base / "raw/requests.jsonl").write_text(json.dumps(row) + "\n")
        report = dict(binding, metric_schema=2, metrics=measurement.summarize([row], schema=2))
        # Only the mixed-boundary fixture omits the candidate header.
        if not is_candidate or baseline == candidate:
            report["timing_boundary"] = boundary
        atomic_json(base / "measurement-result.json", report)
        note = base / "raw/test.txt"
        note.write_text("synthetic offline comparison")
        spec["comparability_evidence"].append(dict(experiment_id=eid, path="raw/test.txt",
                                                   sha256=evidence.file_digest(note)))
    atomic_json(root / "registry.json", registry)
    return spec


class TimingHistoryTest(unittest.TestCase):
    def history(self, baseline="client_complete", candidate="wire"):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        spec = prepare_runs(root, baseline, candidate)
        # Reproduce the old writer without requiring a Git checkout or a network.
        def old_boundary(protocol, report, rows, schema):
            return report.get("timing_boundary", "client_complete")

        with patch.object(evaluation, "_timing_boundary", old_boundary), \
             patch.object(evaluation, "decision_digest", legacy_digest):
            comparison = evaluation._compare_results(root, spec, implementation={})
        self.assertTrue(comparison["eligible_confirmed_best"])
        claim = dict(experiment_id=spec["candidate"][0], comparison_id=comparison["comparison_id"],
                     goal_digest=comparison["goal_digest"])
        atomic_json(root / "knowledge-index.json", dict(version=1, history=[], confirmed_best=claim))
        return root, spec, claim

    def test_read_and_reuse_reject_old_mixed_comparison_before_reevaluation(self):
        root, _, claim = self.history()
        index = evidence.read_index(root)
        self.assertIsNone(index["confirmed_best"])
        self.assertIn("timing boundary", index["validation_issues"][0]["fact"])
        self.assertEqual(evidence.read_index(root)["version"], index["version"])
        with self.assertRaisesRegex(CoreError, "timing boundary"):
            evidence.update_index(root, index["version"], {"confirmed_best": claim})

    def test_reevaluation_withdraws_best_even_when_another_repeat_changed(self):
        root, spec, claim = self.history()
        ev = evaluation._evaluate_result(root, spec["candidate"][1], objective={}, implementation={})
        self.assertEqual(ev["timing_boundary"], "wire")
        self.assertTrue(ev["previous_evaluation"]["decision_changed"])
        # Check the publication itself, before read_index can reconcile it.
        index = load_json(root / "knowledge-index.json")
        self.assertIsNone(index["confirmed_best"])
        self.assertEqual(index["latest_conclusion_revision"]["affected"]["confirmed_best"], claim)
        with self.assertRaisesRegex(CoreError, "Actual timing boundaries differ"):
            evaluation._compare_results(root, spec, implementation={})
        with self.assertRaisesRegex(CoreError, "timing boundary"):
            evidence.update_index(root, evidence.read_index(root)["version"], {"confirmed_best": claim})

    def test_same_boundary_legacy_comparison_survives_new_digest(self):
        for boundary in ("wire", "client_complete"):
            with self.subTest(boundary=boundary):
                root, _, claim = self.history(boundary, boundary)
                self.assertEqual(evidence.read_index(root)["confirmed_best"], claim)
                ev = evaluation._evaluate_result(root, claim["experiment_id"], objective={}, implementation={})
                self.assertFalse(ev["previous_evaluation"]["decision_changed"])
                index = evidence.read_index(root)
                self.assertEqual(index["confirmed_best"], claim)
                saved = evidence.update_index(root, index["version"], {"confirmed_best": claim})
                self.assertEqual(saved["confirmed_best"], claim)

    def test_new_comparison_cannot_substitute_a_legacy_digest(self):
        root, spec, _ = self.history("wire", "wire")
        current = evaluation._compare_results(root, spec, implementation={})
        evidence._check_comparison_current(root, current)
        binding = current["evaluation_bindings"][0]
        old_digest = legacy_digest(load_json(Path(binding["path"])))
        self.assertNotEqual(binding["decision_digest"], old_digest)
        binding["decision_digest"] = old_digest
        with self.assertRaisesRegex(CoreError, "decision digest"):
            evidence._check_comparison_current(root, current)
