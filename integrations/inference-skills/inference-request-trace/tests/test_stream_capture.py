"""Check client stream boundaries against complete and interrupted wire records."""

from contextlib import redirect_stdout
from copy import deepcopy
from email.message import Message
from io import BytesIO, StringIO
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import pd_client_timeline
import pd_workload
import probe
from brief import emit_brief
from timeline import client_window, read_rows


def stream(events):
    wire = b"".join(b"data: " + (e if isinstance(e, bytes) else json.dumps(e).encode()) + b"\n\n"
                    for e in events)
    response = BytesIO(wire)
    response.headers = Message()
    response.headers["Content-Type"] = "text/event-stream"
    return response


def native(count, finish=None):
    return {"meta_info": {"id": "r", "prompt_tokens": 7, "completion_tokens": count, "finish_reason": finish}}


def native_report(events, frame_ms):
    clock = [ms * 1_000_000 for ms in (0, 1, *frame_ms, 12)]
    with patch.object(probe.request, "build_opener") as opener:
        opener.return_value.open.return_value = stream([*events, b"[DONE]"])
        with patch.object(probe.time, "perf_counter_ns", side_effect=clock):
            captured = probe.capture_sglang(None, 1, "r")
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "client.jsonl"
        with path.open("w", encoding="utf-8") as out:
            summary = probe.report(out, "r", "clock", captured)
        return summary, read_rows([path], "r")


def render_brief(rows):
    with redirect_stdout(StringIO()) as out:
        emit_brief(rows, "r")
    return out.getvalue()


class StreamCaptureTest(unittest.TestCase):
    def test_first_response_frame_is_independent_of_output_window(self):
        role = {"choices": [{"delta": {"role": "assistant"}}]}
        text = {"choices": [{"delta": {"content": "x"}, "finish_reason": "stop"}]}
        usage = {"choices": [], "usage": {"completion_tokens": 1}}
        with patch.object(probe.request, "build_opener") as opener:
            opener.return_value.open.return_value = stream([{}, role, text, usage, b"[DONE]"])
            with patch.object(probe.time, "perf_counter_ns", side_effect=range(7)):
                captured = probe.capture(None, 1, "r", 1)
        out = StringIO()
        summary = probe.report(out, "r", "clock", captured)
        rows = [json.loads(line) for line in out.getvalue().splitlines()]
        phases = {r["phase"]: r for r in rows}
        # Dispatch=0, headers=1, unrecognized JSON=2, role=3, text=4, usage=5, DONE=6.
        self.assertEqual([r["start_ns"] for r in rows if r["phase"] == "client.chunk"], [3, 4, 5])
        self.assertEqual(phases["client.first_response_frame"]["end_ns"], 3)
        self.assertEqual(phases["client.first_content"]["end_ns"], 4)
        self.assertEqual((phases["client.stream"]["start_ns"], phases["client.stream"]["end_ns"]), (4, 4))
        self.assertEqual(summary["output_bearing_chunks"], 1)
        self.assertEqual(summary["first_delta_ms"], {"content": 4 / 1e6})

    def test_only_the_choices_boundary_changes_when_role_and_usage_swap(self):
        role = {"choices": [{"delta": {"role": "assistant"}}]}
        usage = {"choices": [], "usage": {"prompt_tokens": 2}}
        text = {"choices": [{"delta": {"content": "x"}, "finish_reason": "stop"}]}
        times_ns = [t * 1_000_000 for t in (0, 1, 5, 8, 12, 13)]
        for prefix, expected_ms in (([usage, role], 8), ([role, usage], 5)):
            with self.subTest(prefix=prefix), patch.object(probe.request, "build_opener") as opener:
                opener.return_value.open.return_value = stream([*prefix, text, b"[DONE]"])
                with patch.object(probe.time, "perf_counter_ns", side_effect=times_ns):
                    captured = probe.capture(None, 1, "r", 1)
                out = StringIO()
                summary = probe.report(out, "r", "clock", captured)
                rows = [json.loads(line) for line in out.getvalue().splitlines()]
                choices, = [row for row in rows if row["phase"] == "client.first_nonempty_choices"]
                self.assertEqual((choices["start_ns"], choices["end_ns"]), (0, expected_ms * 1_000_000))
                self.assertEqual(summary["first_nonempty_choices_ms"], expected_ms)
                self.assertEqual(next(r["end_ns"] for r in rows if r["phase"] == "client.first_response_frame"),
                                 5_000_000)
                self.assertEqual(summary["first_delta_ms"], {"content": 12})
                self.assertEqual(summary["output_bearing_chunks"], 1)

    def test_completed_stream_without_output_has_no_output_markers(self):
        terminal = {"choices": [{"finish_reason": "stop"}]}
        for capture, events, expected_choices in (
            (lambda: probe.capture(None, 1, "r", 1), [terminal], True),
            (lambda: probe.capture_sglang(None, 1, "r"), [native(0), native(0, "stop")], False),
        ):
            with self.subTest(events=events), patch.object(probe.request, "build_opener") as opener:
                opener.return_value.open.return_value = stream([*events, b"[DONE]"])
                out = StringIO()
                summary = probe.report(out, "r", "clock", capture())
                phases = [json.loads(line)["phase"] for line in out.getvalue().splitlines()]
                expected = ["client.total", "client.headers", "client.first_response_frame"] + ["client.chunk"] * len(events)
                if expected_choices:
                    expected.append("client.first_nonempty_choices")
                self.assertCountEqual(phases, expected)
                self.assertEqual("first_nonempty_choices_ms" in summary, expected_choices)
                self.assertEqual(summary["output_bearing_chunks"], 0)
                self.assertEqual(summary["first_delta_ms"], {})

    def test_openai_exact_choice_set_and_separate_metrics(self):
        events = [{"choices": [{"index": i, "text": "x", "finish_reason": "stop"}]} for i in (1, 0)]
        with patch.object(probe.request, "build_opener") as opener:
            opener.return_value.open.return_value = stream([*events, {"metrics": {"queue_time_ms": 2}}, b"[DONE]"])
            captured = probe.capture(None, 1, "r", 2)
            self.assertEqual(captured[6], {"queue_time_ms": 2})
            self.assertEqual(set(captured[4]), {0, 1})
            for malformed in ([events[0]], [*events, events[0]], [events[1]]):
                opener.return_value.open.return_value = stream([*malformed, b"[DONE]"])
                with self.assertRaises(probe.ProbeError):
                    probe.capture(None, 1, "r", 2)
            opener.return_value.open.return_value = stream([events[0], b"[DONE]"])
            with self.assertRaises(probe.ProbeError):
                probe.capture(None, 1, "r", 1)

    def test_openai_retains_opaque_ids_and_exact_correlation_echoes(self):
        rid = "trace-example-1"
        choice = {"index": 0, "text": "x", "finish_reason": "length"}
        cases = (
            ("cmpl-" + rid, rid, {"cmpl-" + rid, rid}),
            (rid, "chatcmpl-" + rid, {rid, "chatcmpl-" + rid}),
            ("unrecognized-" + rid, "cmpl-" + rid + "-suffix", set()),
            ("cmpl-other-request", "req-" + "a" * 32, {"req-" + "a" * 32}),
        )
        with patch.object(probe.request, "build_opener") as opener:
            for header_id, body_id, expected in cases:
                with self.subTest(header_id=header_id, body_id=body_id):
                    response = stream([{"id": body_id, "choices": [choice]}, b"[DONE]"])
                    response.headers["X-Request-Id"] = header_id
                    opener.return_value.open.return_value = response
                    captured = probe.capture(None, 1, rid, 1)
                    self.assertEqual(captured[7], expected)

    def test_native_coalesced_counts_decrease_and_truncation(self):
        with patch.object(probe.request, "build_opener") as opener:
            frames = [native(2), native(4, "length")]
            opener.return_value.open.return_value = stream([*frames, b"[DONE]"])
            captured = probe.capture_sglang(None, 1, "r")
            out = StringIO()
            probe.report(out, "r", "sample-clock", captured)
            rows = [json.loads(line) for line in out.getvalue().splitlines()]
            self.assertEqual([r["output_tokens_delta"] for r in rows if r["phase"] == "client.chunk"], [2, 2])
            self.assertEqual({r["clock"] for r in rows}, {"client.sample-clock.monotonic"})
            for bad in (frames, [native(2), native(1, "length"), b"[DONE]"],
                        [native(2, "stop"), native(3, "length"), b"[DONE]"]):
                opener.return_value.open.return_value = stream(bad)
                with self.assertRaises(probe.ProbeError):
                    probe.capture_sglang(None, 1, "r")

    def test_native_report_preserves_intervening_frames_for_brief(self):
        for middle in (native(1), {"meta_info": {"id": "r"}}):
            with self.subTest(middle=middle):
                summary, rows = native_report([native(1), middle, native(2, "length")], [5, 8, 11])
                total, = [row for row in rows if row["phase"] == "client.total"]
                self.assertEqual(total["attributable_frame_count"], 3)
                chunks = [row for row in rows if row["phase"] == "client.chunk"]
                self.assertEqual([row["start_ns"] for row in chunks], [5_000_000, 8_000_000, 11_000_000])
                self.assertEqual(chunks[1].get("output_tokens"), middle["meta_info"].get("completion_tokens"))
                self.assertEqual(summary["output_bearing_chunks"], 2)
                window, = [row for row in rows if row["phase"] == "client.stream"]
                self.assertEqual((window["start_ns"], window["end_ns"]), (5_000_000, 11_000_000))
                report = render_brief(rows)
                self.assertIn("折算为 6.000 ms/token", report)
                self.assertNotIn("单 token 收包间隔平均", report)

    def test_legacy_native_report_with_filtered_middle_frame_uses_estimate(self):
        # Actual e64c179 export of counts 1, 1, 2 at 5, 8, 11 ms.
        path = Path(__file__).parent / "fixtures/probe-e64c179-native-1-1-2.jsonl"
        rows = read_rows([path], "r")
        self.assertEqual([r["output_tokens"] for r in rows if r["phase"] == "client.chunk"], [1, 2])
        report = render_brief(rows)
        self.assertIn("折算为 6.000 ms/token", report)
        self.assertNotIn("单 token 收包间隔平均", report)

    def test_complete_native_report_with_adjacent_growth_measures_interval(self):
        _, rows = native_report([native(1), native(2, "length")], [5, 11])
        total, = [row for row in rows if row["phase"] == "client.total"]
        self.assertEqual(total["attributable_frame_count"], 2)
        report = render_brief(rows)
        self.assertIn("1 次单 token 收包间隔平均 6.000 ms", report)
        self.assertNotIn("折算为", report)

    def test_frame_count_mismatch_prevents_exact_interval(self):
        _, rows = native_report([native(1), native(1), native(2, "length")], [5, 8, 11])
        rows = [r for r in rows if not (r["phase"] == "client.chunk" and r["start_ns"] == 8_000_000)]
        report = render_brief(rows)
        self.assertIn("折算为 6.000 ms/token", report)
        self.assertNotIn("单 token 收包间隔平均", report)

    def test_pd_client_validates_role_evidence(self):
        role = dict(ok=True, finish="length", dispatch_ns=1, headers_ns=2, done_ns=5,
                    first_count=2, first_count_ns=3, last_count_ns=4, completion_tokens=4,
                    frames=[{"at_ns": 3, "completion_tokens": 2}, {"at_ns": 4, "completion_tokens": 4}])
        record = dict(ok=True, room=7, rid="r", decode=role, prefill=role)
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "capture.jsonl"
            path.write_text(json.dumps(record))
            rows = list(pd_client_timeline.decode_events(path, "r"))
            self.assertTrue(all(r["role"] == "decode" and r["boundary"] for r in rows))
            self.assertEqual([r["output_tokens_delta"] for r in rows if r["phase"] == "client.chunk"], [2, 2])
            path.write_text(json.dumps(dict(record, requested_output_tokens=4)))
            legacy_rows = list(pd_client_timeline.decode_events(path, "r"))
            self.assertEqual([r["output_tokens_delta"] for r in legacy_rows if r["phase"] == "client.chunk"], [2, 2])
            path.write_text(json.dumps(dict(record, requested_output_tokens=16)))
            with self.assertRaisesRegex(ValueError, "requested output length"):
                list(pd_client_timeline.decode_events(path, "r"))
            for side, changes in (("decode", {"last_count_ns": 3}), ("prefill", {"ok": False}),
                                  ("decode", {"done_ns": 2}), ("decode", {"frames": role["frames"][:1]})):
                invalid = deepcopy(record)
                invalid[side] = dict(role, **changes)
                path.write_text(json.dumps(invalid))
                with self.assertRaises(ValueError):
                    list(pd_client_timeline.decode_events(path, "r"))

    def capture_pd_wave(self, folder, decode_frames, *, strict=False):
        spec = folder / "request.json"
        path = folder / "capture.jsonl"
        spec.write_text(json.dumps({"text": "prompt", "sampling_params": {"max_new_tokens": 16}}), encoding="utf-8")
        argv = ["pd_workload.py", "--prefill", "http://prefill/generate", "--decode", "http://decode/generate",
                "--bootstrap-host", "prefill", "--bootstrap-port", "30000", "--room-base", "7",
                "--trace-room", "7", "--target-rid", "r", "--server-mode", "instrumented",
                "--request", str(spec), "--out", str(path)]
        if strict:
            argv.append("--require-exact-output-tokens")

        def open_stream(req, timeout):
            self.assertNotIn("capture_id", json.loads(req.data))
            prefill_frames = [native(1, {"type": "length", "length": 1}), b"[DONE]"]
            return stream(decode_frames if req.host == "decode" else prefill_frames)

        stdout = StringIO()
        with (patch.object(sys, "argv", argv), patch.object(pd_workload.request, "build_opener") as opener,
              redirect_stdout(stdout)):
            opener.return_value.open.side_effect = open_stream
            status = pd_workload.main()
        return status, path, json.loads(path.read_text(encoding="utf-8")), json.loads(stdout.getvalue())

    def test_reusing_the_same_room_in_a_new_capture_changes_only_local_identity(self):
        frames = [native(1, {"type": "stop", "matched": 42}), b"[DONE]"]
        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as second:
            runs = [self.capture_pd_wave(Path(folder), frames) for folder in (first, second)]
            for status, _, record, wave in runs:
                self.assertEqual(status, 0)
                self.assertEqual(record["capture_id"], wave["capture_id"])
            left, right = (run[2] for run in runs)
            self.assertNotEqual(left["capture_id"], right["capture_id"])
            for key in ("room", "rid", "input_sha256", "request_sha256_without_routing"):
                self.assertEqual(left[key], right[key])

    def test_wave_matches_capture_clock_without_chunks_and_still_validates_frames(self):
        frames = [native(1), native(3, {"type": "stop", "matched": 42}), b"[DONE]"]
        with tempfile.TemporaryDirectory() as folder:
            _, path, record, wave = self.capture_pd_wave(Path(folder), frames)
            detail = list(pd_client_timeline.decode_events(path, "r"))
            summary = list(pd_client_timeline.decode_events(path, wave=0))
            self.assertEqual({r["clock"] for r in detail}, {r["clock"] for r in summary})
            self.assertTrue(any(r["phase"] == "client.chunk" for r in detail))
            self.assertFalse(any(r["phase"] == "client.chunk" for r in summary))
            self.assertEqual(client_window(summary, pd_fanout=True)["wall_ns"] / 1e9,
                             wave["dispatch_to_last_decode_s"])
            record["decode"]["frames"][0]["at_ns"] = record["decode"]["done_ns"] + 1
            path.write_text(json.dumps(record))
            with self.assertRaisesRegex(ValueError, "Invalid ordering"):
                list(pd_client_timeline.decode_events(path, wave=0))

    def test_pd_short_stop_is_successful_and_measured_by_actual_output(self):
        frames = [native(1), native(3, {"type": "stop", "matched": 42}), b"[DONE]"]
        with tempfile.TemporaryDirectory() as folder:
            status, path, record, wave = self.capture_pd_wave(Path(folder), frames)
            self.assertEqual(status, 0)
            self.assertTrue(record["ok"])
            self.assertFalse(record["require_exact_output_tokens"])
            self.assertFalse(record["output_length_matches_request"])
            self.assertEqual((wave["ok"], wave["accepted"]), (1, 1))
            self.assertAlmostEqual(wave["successful_output_tok_s"] * wave["dispatch_to_last_decode_s"], 3)
            decode = record["decode"]
            self.assertEqual(record["client_count_tpot_ms"],
                             (decode["last_count_ns"] - decode["first_count_ns"]) / 1e6 / 2)
            chunks = [row for row in pd_client_timeline.decode_events(path, "r") if row["phase"] == "client.chunk"]
            self.assertEqual([row["output_tokens_delta"] for row in chunks], [1, 2])
            record["output_length_matches_request"] = True
            path.write_text(json.dumps(record))
            with self.assertRaises(ValueError):
                list(pd_client_timeline.decode_events(path, "r"))

    def test_tail_is_observable_even_without_a_single_token_first_count(self):
        for first in (1, 2):
            frames = [native(first), native(3, {"type": "stop", "matched": 42}), b"[DONE]"]
            with self.subTest(first=first), tempfile.TemporaryDirectory() as folder:
                _, path, record, _ = self.capture_pd_wave(Path(folder), frames)
                self.assertEqual("client_count_tpot_ms" in record, first == 1)
                decode = record["decode"]
                self.assertEqual(record["client_last_count_to_done_ms"],
                                 (decode["done_ns"] - decode["last_count_ns"]) / 1e6)
                # Reconstruct a legacy capture from frames, including an unchanged terminal count.
                record.pop("client_last_count_to_done_ms")
                role = dict(decode, dispatch_ns=0, headers_ns=1, first_count_ns=10, last_count_ns=30,
                            done_ns=50, frames=[dict(at_ns=10, completion_tokens=first),
                                                dict(at_ns=30, completion_tokens=3),
                                                dict(at_ns=40, completion_tokens=3)])
                path.write_text(json.dumps(dict(record, decode=role)))
                detail = list(pd_client_timeline.decode_events(path, "r"))
                tail, = [r for r in detail if r["phase"] == "client.last_count_to_done"]
                self.assertEqual((tail["start_ns"], tail["end_ns"]), (30, 50))
                self.assertIn("末次生成计数增长", render_brief(detail))
                self.assertNotIn("client.last_count_to_done",
                                 [r["phase"] for r in pd_client_timeline.decode_events(path, wave=0)])

    def test_pd_strict_wave_rejects_only_length_mismatch(self):
        for count, expected_status in ((3, 1), (16, 0)):
            with self.subTest(count=count), tempfile.TemporaryDirectory() as folder:
                frames = [native(1), native(count, {"type": "stop"}), b"[DONE]"]
                status, path, record, wave = self.capture_pd_wave(Path(folder), frames, strict=True)
                self.assertEqual(status, expected_status)
                self.assertTrue(record["ok"])
                self.assertTrue(record["require_exact_output_tokens"])
                self.assertEqual(record["output_length_matches_request"], count == 16)
                self.assertEqual((wave["ok"], wave["accepted"]), (1, int(count == 16)))
                measured = wave["successful_output_tok_s"] * wave["dispatch_to_last_decode_s"]
                self.assertAlmostEqual(measured, 16 if count == 16 else 0)
                if count == 16:
                    self.assertTrue(list(pd_client_timeline.decode_events(path, "r")))
                    del record["require_exact_output_tokens"]
                    path.write_text(json.dumps(record))
                    with self.assertRaisesRegex(ValueError, "Invalid Decode output length evidence"):
                        list(pd_client_timeline.decode_events(path, "r"))
                else:
                    with self.assertRaisesRegex(ValueError, "required output length"):
                        list(pd_client_timeline.decode_events(path, "r"))

    def test_pd_maximum_mode_checks_actual_output_and_completion_evidence(self):
        for count, finish, end, expected_status in (
            (3, "length", b"[DONE]", 0),
            (3, {"type": "length", "length": 3}, b"[DONE]", 0),
            (3, {"type": "length", "length": 16}, b"[DONE]", 1),
            (17, "stop", b"[DONE]", 1),
            (None, "stop", b"[DONE]", 1),
            (3, "stop", None, 1),
        ):
            with self.subTest(count=count, finish=finish, end=end), tempfile.TemporaryDirectory() as folder:
                terminal = native(count, finish)
                if count is None:
                    del terminal["meta_info"]["completion_tokens"]
                frames = [native(1), terminal]
                if end is not None:
                    frames.append(end)
                status, path, record, _ = self.capture_pd_wave(Path(folder), frames)
                self.assertEqual(status, expected_status)
                if expected_status == 0:
                    self.assertTrue(list(pd_client_timeline.decode_events(path, "r")))
                else:
                    self.assertFalse(record["ok"])
                    record["ok"] = True
                    path.write_text(json.dumps(record))
                    with self.assertRaises(ValueError):
                        list(pd_client_timeline.decode_events(path, "r"))

    def test_pd_accepts_finish_only_frame_when_prior_count_reaches_known_limit(self):
        for count, finish, strict in ((16, "length", True), (3, {"type": "length", "length": 3}, False)):
            with self.subTest(count=count, strict=strict), tempfile.TemporaryDirectory() as folder:
                terminal = {"meta_info": {"id": "r", "finish_reason": finish}}
                frames = [native(count), terminal, b"[DONE]"]
                status, path, record, wave = self.capture_pd_wave(Path(folder), frames, strict=strict)
                self.assertEqual(status, 0)
                self.assertTrue(record["ok"])
                self.assertEqual(wave["accepted"], 1)
                chunks = [row for row in pd_client_timeline.decode_events(path, "r") if row["phase"] == "client.chunk"]
                self.assertEqual([row.get("output_tokens") for row in chunks], [count, None])

    def test_pd_post_truncated_frame_and_invalid_count(self):
        from threading import Barrier
        with patch.object(pd_workload.request, "build_opener") as opener:
            for events in ([native(1, "length")], [native(True, "length"), b"[DONE]"]):
                opener.return_value.open.return_value = stream(events)
                result = pd_workload.role_post("http://localhost/generate", b"{}", "r", Barrier(1), 1)
                self.assertFalse(result["ok"])


if __name__ == "__main__":
    unittest.main()
