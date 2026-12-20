"""Exercise profiler attribution and parsing using self-contained exports."""

import gzip
import hashlib
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from analyse_ascend_profile import main as analyse_profile, ordinary_tree
from import_device import convert
from import_spans import records
from map_member_profile import link_activities, scheduler_membership
from profile_member import profile_member


def fixture():
    marker = dict(ph="X", cat="cpu_op", pid=47, tid=48, ts="100", dur="25", name="PD_member/decode/12/R1/TP0/step1/iter8")
    launch = dict(marker, name="aclnnRun", ts="105", dur="2")
    flow = dict(cat="async_npu", name="torch_to_npu", bp="e", id=110000)
    start = dict(flow, ph="s", pid=47, tid=48, ts="105")
    finish = dict(flow, ph="f", pid=48576, tid=204, ts="110")
    process = dict(ph="M", name="process_name", pid=48576, args={"name": "Ascend Hardware"})
    activity = dict(ph="X", name="KernelRun", pid=48576, tid=204, ts="110", dur="0.25",
                    args={"Model Id": 0, "Task Id": 520, "Physic Stream Id": 204})
    kernel = {"Device_id": "0", "Model ID": "0", "Task ID": "520", "Stream ID": "204", "Name": "KernelRun",
              "Start Time(us)": "110", "Duration(us)": "0.25"}
    return [marker, launch, start, finish, process, activity], kernel


class DeviceEvidenceTest(unittest.TestCase):
    def assertUnmatched(self, events, kernel):
        counts, linked = link_activities(events, events[0], [(2, kernel)], "0")
        self.assertEqual(counts["verified_against_kernel_csv"], 0)
        self.assertEqual(linked, {})

    def test_direct_launch_and_device_csv(self):
        events, kernel = fixture()
        counts, linked = link_activities(events, events[0], [(5, kernel)], "0")
        self.assertEqual(linked, {5: (1, 2, 3, 110000, 5)})
        self.assertEqual(counts["unique_contained_host_launches"], 1)

    def test_incompatible_anchors_or_lanes(self):
        for index, field, value in (
            (1, "ts", "104"), (1, "dur", "25"), (2, "pid", 48), (2, "tid", 50), (3, "tid", 205),
            (3, "id2", {"local": 110000}), (5, "args", {"Model Id": 0, "Task Id": 520, "Physic Stream Id": 205}),
        ):
            with self.subTest(index=index, field=field, value=value):
                events, kernel = fixture()
                events[index][field] = value
                self.assertUnmatched(events, kernel)

    def test_nested_member_and_ambiguous_endpoints(self):
        events, kernel = fixture()
        nested = dict(events[0], ts="103", dur="6", name="PD_member/decode/12/R2/TP0/step2/iter9")
        other_start = dict(events[2], pid=99, tid=99, id=2)
        other_finish = dict(events[3], id=2)
        for extra in (
            [nested],
            [dict(events[1], name="SecondLaunch")],
            [dict(events[3], ph="t", ts="109")],
            [other_start, other_finish],
            [other_finish],
            [dict(events[4], args={"name": "Other Device"})],
        ):
            with self.subTest(extra=extra):
                self.assertUnmatched(events + extra, kernel)

    def test_csv_does_not_substitute_same_name_time_from_other_stream(self):
        for field, value in (("Stream ID", "205"), ("Task ID", "521"), ("Model ID", "1"), ("Device_id", "1")):
            with self.subTest(field=field):
                events, kernel = fixture()
                kernel[field] = value
                self.assertUnmatched(events, kernel)

    def test_communication_has_aggregate_identity(self):
        events, kernel = fixture()
        events[3]["tid"] = events[5]["tid"] = 0
        events[4]["args"]["name"] = "Communication"
        events[5]["args"] = {"model id": 0, "connection_id": 25}
        kernel.update({"Stream ID": "N/A", "Task ID": "N/A"})
        counts, linked = link_activities(events, events[0], [(2, kernel)], "0")
        self.assertEqual(counts["verified_against_kernel_csv"], 1)
        self.assertEqual(len(linked), 1)

    def test_scheduler_evidence_uses_one_clock_and_nested_intervals(self):
        host = dict(clock="scheduler-decode", role="decode", mode="decode", rank=0, step=1,
                    bootstrap_room=12, scope="batch", batch_size=2, request_ids=["R1"])
        marker = dict(host, phase="profiler.member", name=fixture()[0][0]["name"], scheduler_step=8,
                      source="profile_member.py/marker-recorded", start_ns=4, end_ns=7)
        worker = dict(host, phase="worker.forward_call", start_ns=3, end_ns=8)
        run = dict(host, phase="scheduler.run_batch", start_ns=2, end_ns=9, scheduler_step=8)
        self.assertEqual(scheduler_membership([(1, marker), (2, worker), (3, run)]), (marker, 1, 2, 3))
        for wrong in (dict(worker, clock="different"), dict(worker, start_ns=5), dict(worker, scheduler_step=99)):
            with self.subTest(worker=wrong), self.assertRaises(ValueError):
                scheduler_membership([(1, marker), (2, wrong), (3, run)])

    def test_gzip_selection_marks_batch_and_rejects_overflow(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            trace, mapping = path / "trace.json.gz", path / "map.jsonl"
            entry = dict(clock="npu", rank=0, request_ids=["R1"], source="verified", step=1,
                         match={"pid": 48576, "tid": 204, "args.Task Id": 520})
            events, _ = fixture()

            def write_inputs():
                raw = gzip.compress(json.dumps({"traceEvents": events}).encode())
                trace.write_bytes(raw)
                entry["trace_sha256"] = hashlib.sha256(raw).hexdigest()
                mapping.write_text(json.dumps(entry), encoding="utf-8")

            write_inputs()
            [row] = convert(trace, mapping, "us")
            self.assertEqual((row["scope"], row["lane"], row["end_ns"] - row["start_ns"]), ("batch", "48576/204", 250))
            events[-1].update(ts=2**64 - 1, dur=1)
            write_inputs()
            with self.assertRaisesRegex(ValueError, "X event end"):
                convert(trace, mapping, "ns")


class NativeSpanTest(unittest.TestCase):
    trace_id = "1" * 32

    @staticmethod
    def attributes(**values):
        return [{"key": key, "value": {"stringValue": value}} for key, value in values.items()]

    def span(self, number, name, parent=None, start=100, end=200, **attrs):
        return dict(traceId=self.trace_id, spanId=f"{number:016x}", parentSpanId=f"{parent:016x}" if parent else "",
                    name=name, startTimeUnixNano=str(start), endTimeUnixNano=str(end), attributes=self.attributes(**attrs))

    def resource(self, span_list, name):
        return dict(resource={"attributes": self.attributes(**{"host.name": name, "process.pid": "50"})},
                    scopeSpans=[{"spans": span_list}])

    def parse(self, document, root=None):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "otlp.json"
            path.write_text(json.dumps(document), encoding="utf-8")
            return records(path, self.trace_id, "R1", f"{root:016x}" if root else None)

    def test_stage_inheritance_stays_with_verified_producer(self):
        thread = self.span(1, "Scheduler [TP 0] (host:12345678 | pid:50)", host_id="1234567890", pid="50")
        local = self.span(2, "decode_forward", parent=1, start=120, end=180)
        remote = self.span(3, "prefill_waiting", parent=1, start=120, end=180)
        conflict = self.span(4, "chunked_prefill", parent=1, start=120, end=180, host_id="different")
        outside = self.span(5, "decode_loop", parent=1, start=90, end=210)
        rows = self.parse({"resourceSpans": [self.resource([thread, local, conflict, outside], "A"),
                                             self.resource([remote], "B")]})
        by_name = {row["name"]: row for row in rows}
        self.assertEqual(by_name["decode_forward"]["clock"], by_name["Scheduler [TP 0]"]["clock"])
        self.assertEqual(by_name["decode_forward"]["lane"], "Scheduler [TP 0]")
        for name in ("prefill_waiting", "chunked_prefill", "decode_loop"):
            self.assertNotIn("lane", by_name[name])

    def test_shared_trace_requires_root_for_distinct_rooms(self):
        first = self.span(1, "decode Req R1", rid="R1", bootstrap_room="0x1")
        second = self.span(2, "decode Req R1", rid="R1", bootstrap_room="0x2")
        doc = {"resourceSpans": [self.resource([first, second], "A")]}
        with self.assertRaisesRegex(ValueError, "Multiple native requests"):
            self.parse(doc)
        self.assertEqual(len(self.parse(doc, root=1)), 1)

    def test_jaeger_process_and_ambiguous_parent_remain_separate(self):
        def span(number, name, process, parents=(), **attrs):
            return dict(traceID=self.trace_id, spanID=f"{number:016x}", operationName=name, processID=process,
                        startTime=100, duration=50, tags=[{"key": k, "value": v} for k, v in attrs.items()],
                        references=[{"refType": "CHILD_OF", "traceID": self.trace_id, "spanID": f"{p:016x}"}
                                    for p in parents])

        thread = span(1, "Scheduler [TP 0] (host:12345678 | pid:50)", "p1", host_id="1234567890", pid=50)
        remote = span(2, "decode_forward", "p2", parents=[1])
        ambiguous = span(3, "prefill_waiting", "p1", parents=[1, 2])
        doc = {"data": [{"traceID": self.trace_id, "spans": [thread, remote, ambiguous]}]}
        rows = self.parse(doc, root=1)
        self.assertEqual([row["name"] for row in rows], ["Scheduler [TP 0]", "decode_forward"])
        self.assertNotIn("lane", rows[1])


class ProfilerGuardTest(unittest.TestCase):
    def test_failed_profiler_does_not_replace_invocation(self):
        for failed_start in (False, True):
            with self.subTest(failed_start=failed_start), tempfile.TemporaryDirectory() as directory:
                scheduler = SimpleNamespace(forward_ct=8)
                trace = SimpleNamespace(role="decode", ranks={"rank": 0}, bootstrap_room=12, rid="R1",
                                        path=Path(directory) / "trace.jsonl", add=Mock(side_effect=OSError()))
                profiler = Mock()
                if failed_start:
                    profiler.start.side_effect = RuntimeError()
                torch_npu_profiler = Mock()
                torch_npu_profiler.profile.return_value = profiler
                call = Mock(side_effect=LookupError("model"))
                modules = {"torch": Mock(), "torch_npu": SimpleNamespace(profiler=torch_npu_profiler)}
                with patch.dict(sys.modules, modules), self.assertRaisesRegex(LookupError, "model"):
                    profile_member(scheduler, trace, call, (), {}, dict(mode="decode", step=1))
                call.assert_called_once()
                profiler.stop.assert_called_once()

    def test_raw_tree_rejects_symlinks(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory)
            root, target = parent / "capture_ascend_pt", parent / "outside"
            root.mkdir()
            target.mkdir()
            (root / "data").write_bytes(b"raw")
            self.assertEqual(len(list(ordinary_tree(root))), 2)
            link = root / "link"
            try:
                link.symlink_to(target, target_is_directory=True)
            except OSError:
                if sys.platform != "win32":
                    raise
                import _winapi

                _winapi.CreateJunction(str(target), str(link))
            with self.assertRaisesRegex(ValueError, "ordinary files|reparse points"):
                list(ordinary_tree(root))

    def test_analyser_passes_copy_and_leaves_raw_untouched(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory)
            root, work = parent / "sample_ascend_pt", parent / "work"
            root.mkdir()
            (root / "data").write_bytes(b"raw")

            def analyse(profiler_path, **_):
                copy = Path(profiler_path)
                self.assertEqual(copy.parent, work)
                self.assertEqual((copy / "data").read_bytes(), b"raw")
                (copy / "data").write_bytes(b"analysis only")
                (copy / "trace_view.json").write_text("[]")
                (copy / "kernel_details.csv").write_text("Name")

            modules = {"torch_npu.profiler.profiler": SimpleNamespace(analyse=analyse)}
            with patch.object(sys, "argv", ["analyse_ascend_profile.py", str(root), "--work", str(work)]), \
                    patch.dict(sys.modules, modules), patch("builtins.print"):
                analyse_profile()
            self.assertEqual(list(root.iterdir()), [root / "data"])
            self.assertEqual((root / "data").read_bytes(), b"raw")


if __name__ == "__main__":
    unittest.main()
