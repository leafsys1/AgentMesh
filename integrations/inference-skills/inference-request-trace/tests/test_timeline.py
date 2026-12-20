"""Regression tests for request attribution, comparison and evidence coverage."""

import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from brief import complete_host_capture, emit_brief
from timeline import client_window, emit_comparison, emit_timeline, normalize, read_rows


def event(phase, *, batch=False, **fields):
    row = dict(clock="mono", name=phase, phase=phase, source="capture:7", start_ns=0, end_ns=1000000)
    if batch:
        row.update(scope="batch", request_ids=["R1"], step=1, batch_size=1, mode="decode")
    else:
        row.update(scope="request", request_id="R1")
    return normalize({**row, **fields})


def output(fn, *args):
    stream = io.StringIO()
    with redirect_stdout(stream):
        fn(*args)
    return stream.getvalue()


def client_chunk(milliseconds, count=None, **fields):
    if count is not None:
        fields["output_tokens"] = count
    time = milliseconds * 1_000_000
    return event("client.chunk", start_ns=time, end_ns=time, **fields)


class ClientWindowTest(unittest.TestCase):
    def test_arrival_and_drain_are_different_requests(self):
        rows = [event("client.total", end_ns=16),
                event("client.first_content", end_ns=11),
                event("client.total", request_id="R2", start_ns=6, end_ns=10),
                event("client.total", request_id="R3", start_ns=10, end_ns=14)]
        data = client_window(reversed(rows), expected=3, at_ns=10, first_phase="client.first_content")
        self.assertEqual((data["wall_ns"], data["issue_span_ns"], data["drain_ns"]), (16, 10, 6))
        self.assertEqual(data["last_issued"], ["R3"])
        self.assertEqual(data["last_finished"], ["R1"])
        self.assertEqual(data["mean_inflight"], 1.5)
        self.assertIsNone(data["mean_after_first"])
        self.assertEqual(data["issue_rate_rps"], 2e8)
        self.assertEqual(data["snapshot"], dict(offset_ns=10, not_issued=0, pending=2, completed=1,
                                               waiting_first=1, first_unknown=1))
        self.assertEqual(client_window(rows, at_ns=5)["snapshot"]["not_issued"], 2)
        self.assertEqual(client_window(rows, at_ns=16)["snapshot"]["pending"], 0)

    def test_shorter_wait_can_hide_more_concurrent_output(self):
        def run(second_start, wait):
            rows = []
            for rid, start in (("a", 0), ("b", second_start)):
                rows.append(event("client.total", request_id=rid, start_ns=start, end_ns=10,
                                  boundary="submit to last output"))
                rows.append(event("client.first_effective", request_id=rid, start_ns=start,
                                  end_ns=start + wait, boundary="submit to first output"))
            return client_window(rows, first_phase="client.first_effective")
        before, after = run(1, 6), run(2, 3)
        self.assertGreater(before["mean_inflight"], after["mean_inflight"])
        self.assertEqual((before["mean_after_first"], after["mean_after_first"]), (0.7, 1.2))

    def test_tied_dispatch_and_zero_wall(self):
        rows = [event("client.total", end_ns=0, request_id=rid) for rid in ("A", "B")]
        data = client_window(rows)
        self.assertIsNone(data["issue_rate_rps"])
        self.assertIsNone(data["mean_inflight"])
        self.assertEqual(data["last_finished"], ["A", "B"])
        self.assertIsNone(client_window(rows[:1])["expected"])

    def test_reject_mixed_or_incomplete_captures(self):
        row = event("client.total")
        second = dict(row, request_id="R2")
        for other in (row, dict(second, role="decode"), dict(second, clock="other"),
                      dict(second, boundary="different"), dict(second, lane="other"),
                      dict(second, stream_complete=False), event("client.incomplete"),
                      event("client.headers", request_id="R2"),
                      event("client.first_response_frame", start_ns=1),
                      event("client.first_response_frame", end_ns=2000000)):
            with self.subTest(other=other), self.assertRaises(ValueError):
                client_window([row, other])
        with self.assertRaises(ValueError):
            client_window([row], expected=2)
        with self.assertRaises(ValueError):
            client_window([row], at_ns=-1)
        with self.assertRaises(ValueError):
            client_window([dict(row, bootstrap_room=1), event("client.chunk", bootstrap_room=2)])

    def test_measured_pd_wave_uses_first_dispatch_only(self):
        from pd_client_timeline import decode_events
        role = dict(ok=True, finish="length", dispatch_ns=3, headers_ns=4, done_ns=8,
                    first_count=2, first_count_ns=6, last_count_ns=6, completion_tokens=2,
                    frames=[dict(at_ns=6, completion_tokens=2)])
        record = dict(phase="measured", wave=0, client_concurrency=2, slot=0, ok=True, room=7, rid="r",
                      capture_id="one",
                      decode=role, prefill=dict(role, dispatch_ns=1))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "capture.jsonl"
            def save(*rows):
                path.write_text("\n".join(map(json.dumps, rows)))
            save(record, dict(record, slot=1, rid="second", room=8), dict(record, phase="matched_warmup"),
                 dict(record, phase="warmup"), dict(record, wave=1))
            data = client_window(decode_events(path, wave=0), pd_fanout=True, expected=2, at_ns=4)
            self.assertEqual(data["wall_ns"], 7)
            self.assertEqual(data["snapshot"]["waiting_first"], 2)
            self.assertEqual(client_window(decode_events(path, wave=0))["wall_ns"], 5)
            with self.assertRaises(ValueError):
                list(decode_events(path, wave=2))
            save(record, dict(record, slot=1, room=8))
            with self.assertRaises(ValueError):
                list(decode_events(path, wave=0))
            save(record, dict(record, slot=1, room=8, rid="failed", ok=False))
            with self.assertRaises(ValueError):
                list(decode_events(path, wave=0))

    def test_pd_wave_requires_the_declared_slots_even_without_expected(self):
        from pd_client_timeline import decode_events
        role = dict(ok=True, finish="length", dispatch_ns=0, headers_ns=1, done_ns=10,
                    first_count=1, first_count_ns=2, last_count_ns=4, completion_tokens=2,
                    frames=[dict(at_ns=2, completion_tokens=1), dict(at_ns=4, completion_tokens=2)])
        fast = dict(phase="measured", wave=0, client_concurrency=2, slot=0, ok=True,
                    room=7, rid="fast", capture_id="one", decode=role, prefill=role)
        slow = dict(fast, slot=1, room=8, rid="slow", decode=dict(role, done_ns=100))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "capture.jsonl"
            def window(rows, expected=None):
                path.write_text("\n".join(map(json.dumps, rows)))
                return client_window(decode_events(path, wave=0), pd_fanout=True, expected=expected)
            self.assertEqual(window([slow, fast])["wall_ns"], 100)
            with self.assertRaisesRegex(ValueError, "Incomplete wave"):
                window([fast])
            for change in [dict(slot=0), dict(slot=2), dict(slot=True), dict(client_concurrency=3),
                           dict(client_concurrency=None)]:
                with self.subTest(change=change), self.assertRaises(ValueError):
                    window([fast, dict(slow, **change)], expected=2)
            self.assertEqual(window([fast, dict(slow, decode=role)])["mean_after_first"], 1.6)

    def test_pd_wave_rejects_spliced_captures_with_complete_slots(self):
        from pd_client_timeline import decode_events
        role = dict(ok=True, finish="length", dispatch_ns=0, headers_ns=1, done_ns=10,
                    first_count=1, first_count_ns=2, last_count_ns=2, completion_tokens=1,
                    frames=[dict(at_ns=2, completion_tokens=1)])
        a = dict(phase="measured", wave=0, client_concurrency=2, slot=0, room=7,
                 rid="a", ok=True, decode=role, prefill=role)
        b = dict(a, slot=1, rid="b", room=8)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "capture.jsonl"
            def window(*rows):
                path.write_text("\n".join(map(json.dumps, rows)))
                return client_window(decode_events(path, wave=0), expected=2, pd_fanout=True)
            with self.assertRaisesRegex(ValueError, "room - slot"):
                window(a, dict(b, room=1008))
            with self.assertLogs("pd_client_timeline", level="WARNING") as logs:
                self.assertEqual(window(b, a)["wall_ns"], 10)
            self.assertIn("without capture_id", logs.output[0])
            tagged = dict(a, capture_id="one")
            self.assertEqual(window(dict(b, capture_id="one"), tagged)["wall_ns"], 10)
            for other in (dict(b, capture_id="two"), b, dict(b, capture_id="")):
                with self.subTest(other=other.get("capture_id")), self.assertRaisesRegex(ValueError, "capture_id"):
                    window(tagged, other)
            with self.assertRaisesRegex(ValueError, "capture_id"):
                window(b, tagged)

    def test_decode_boundaries_and_legacy_room(self):
        fields = dict(bootstrap_room=8, source="pd:1 decode")
        rows = [event("client.total", **fields), event("client.first_generated", **fields)]
        result = client_window(rows, first_phase="client.first_generated")
        self.assertEqual(result["role"], "decode")
        self.assertIn("Decode", result["boundaries"]["client.total"])
        self.assertEqual(result["first_observed"], 1)


class TimelineTest(unittest.TestCase):
    def test_truncated_or_conflicting_host_records(self):
        status = event("capture.status", name="target finished; host capture closed",
                       captured_steps=1, linked_results=1, dropped_events=0, pending_results=0,
                       missing_selection_steps=0, missing_worker_steps=0)
        host = [event(phase, batch=True) for phase in (
            "scheduler.select", "scheduler.run_batch", "worker.forward_call", "scheduler.process_batch_result")]
        self.assertTrue(complete_host_capture(host + [status]))
        for i in range(len(host)):
            self.assertFalse(complete_host_capture(host[:i] + host[i+1:] + [status]))
        self.assertFalse(complete_host_capture(host + [status, status]))
        self.assertFalse(complete_host_capture([status]))
        self.assertFalse(complete_host_capture(host + [dict(status, role="decode", missing_role_events=[],
                                                           worker_forward_observed=True)]))

    def test_compare_keeps_batch_size_and_work_separate(self):
        a = event("scheduler.select", batch=True, scheduled_tokens=16)
        for b in (dict(a, batch_size=2), dict(a, scheduled_tokens=32)):
            result = output(emit_comparison, [a], [b])
            self.assertIn("没有可直接计算差值", result)
        self.assertIn("Δ +0.000", output(emit_comparison, [a], [a]))
        unclassified = dict(a, scheduled_tokens=1)
        del unclassified["mode"]
        result = output(emit_comparison, [unclassified], [dict(unclassified, end_ns=2_000_000)])
        self.assertIn("A 1.000 (n=1)  B 2.000 (n=1)", result)
        self.assertIn("—（调度模式缺测）", result)
        self.assertIn("没有可直接计算差值", result)
        del a["batch_size"]
        self.assertIn("批大小缺测", output(emit_comparison, [a], [a]))
        self.assertIn("没有可直接计算差值", output(emit_comparison, [a], [a]))
        for mode in ("prefill", "mixed", "decode"):
            batch = event("scheduler.select", batch=True, mode=mode)
            result = output(emit_comparison, [batch], [batch])
            if mode == "decode":
                self.assertIn("仅同批大小的阶段耗时", result)
                self.assertIn("Δ +0.000", result)
            else:
                self.assertIn("没有可直接计算差值", result)

    def test_legacy_pd_decode_and_mixed_clocks(self):
        pd = event("client.total", bootstrap_room=100, source="c1-client.jsonl:2 decode")
        single_post = event("client.total", source="probe.py")
        self.assertIn("没有可直接计算差值", output(emit_comparison, [pd], [single_post]))
        self.assertIn("发起 Decode HTTP 请求", output(emit_brief, [pd], "R1"))
        current = dict(pd, role="decode", boundary="Decode HTTP dispatch to SSE [DONE]")
        fanout = dict(pd, phase="client.pd_fanout_total", role="decode",
                      boundary="First P/D dispatch to Decode SSE [DONE]")
        current_report = output(emit_brief, [current, fanout], "R1")
        self.assertIn("从发起 Decode HTTP 请求到 SSE 完成标记", current_report)
        self.assertIn("从 P/D 两路最早派发到 Decode 流", current_report)
        self.assertIn("Δ +0.000", output(emit_comparison, [current], [pd]))
        mixed = [single_post, dict(single_post, clock="another-clock")]
        comparison = output(emit_comparison, mixed, mixed)
        self.assertIn("2 个时钟", comparison)
        self.assertIn("没有可直接计算差值", comparison)

    def test_explicit_boundary_wins_over_builtin_in_all_views(self):
        overridden = event("client.total", boundary="proxy enter to EOF", source="probe.py")
        for func in (emit_brief, emit_timeline):
            result = output(func, [overridden], "R1")
            self.assertIn("proxy enter to EOF", result)
            self.assertNotIn("[DONE]", result)
        comparison = output(emit_comparison, [overridden], [event("client.total")])
        self.assertIn("没有可直接计算差值", comparison)

    def test_incomplete_sse_reports_observed_prefix_and_failure(self):
        status = event("client.incomplete", start_ns=7_000_000, end_ns=7_000_000,
                       first_frame_ns=1_000_000, last_frame_ns=3_000_000, reason="missing_done",
                       stream_complete=False, _location="partial.jsonl:4")
        first = event("client.first_content", end_ns=1_000_000)
        custom_total = event("client.total", boundary="custom client completion")
        rows = [status, first, client_chunk(1, 1), client_chunk(3, 2), custom_total]
        brief = output(emit_brief, rows, "R1")
        self.assertIn("SSE 流未完成", brief)
        self.assertIn("missing_done", brief)
        self.assertIn("partial.jsonl:4", brief)
        self.assertIn("1.000 ms 收到首段正文", brief)
        self.assertIn("1 次单 token 收包间隔平均 2.000 ms", brief)
        self.assertNotIn("custom client completion", brief)
        timeline = output(emit_timeline, rows, "R1")
        status_line = next(line for line in timeline.splitlines() if "client.incomplete" in line)
        self.assertIn("+7.000", status_line)
        self.assertIn("reason=missing_done", status_line)
        self.assertIn("last_frame_ns=3000000", status_line)
        for line in timeline.splitlines():
            if "client.chunk" in line:
                self.assertIn("SSE 流未完成", line)

    def test_incomplete_sse_is_not_compared_as_successful(self):
        observed = event("client.first_content", end_ns=2_000_000)
        complete = event("client.first_content", end_ns=3_000_000)
        marker = event("client.incomplete", reason="missing_done")
        for partial in ([observed, marker], [dict(observed, stream_complete=False)]):
            with self.subTest(partial=partial):
                result = output(emit_comparison, partial, [complete])
                self.assertIn("A 的 SSE 流未完成", result)
                self.assertIn("A —  B 3.000 (n=1)  Δ —", result)
                self.assertIn("没有可直接计算差值", result)
                both = output(emit_comparison, partial, partial)
                self.assertIn("B 的 SSE 流未完成", both)
                self.assertNotIn("client.first_content", both)

    def test_incomplete_sse_preserves_other_client_streams_and_scheduler(self):
        marker = event("client.incomplete", reason="missing_done")
        partial = event("client.first_content", end_ns=2_000_000)
        valid = event("client.first_content", end_ns=3_000_000)
        scheduler = event("scheduler.select", batch=True)
        for identity in (dict(clock="other"), dict(role="decode"), dict(lane="other")):
            with self.subTest(identity=identity):
                other = dict(valid, **identity)
                result = output(emit_comparison, [marker, partial, other, scheduler],
                                [dict(other, end_ns=4_000_000), scheduler])
                self.assertIn("A 3.000 (n=1)  B 4.000 (n=1)  Δ -1.000", result)
                self.assertIn("A 1.000 (n=1)  B 1.000 (n=1)  Δ +0.000", result)

    def test_batch_client_metric_is_not_individual_latency(self):
        result = output(emit_brief, [event("client.total", batch=True)], "R1")
        self.assertIn("所在批次", result)
        self.assertNotIn("从发起请求到 SSE", result)

    def test_multiple_batches_per_step_and_device_clocks_remain_visible(self):
        a = event("scheduler.select", batch=True, batch_size=2)
        host = [dict(a, batch=b) for b in ("a", "b")]
        device = [dict(r, phase="device.activity", clock=c) for r in host for c in ("npu0", "npu1")]
        result = output(emit_brief, host + device, "R1")
        self.assertIn("明确 step 的选中轮数为 1", result)
        self.assertIn("2 条 decode", result)
        self.assertIn("有 4 条与此请求关联的设备记录，覆盖 2 个设备时钟", result)
        self.assertEqual(result.count("有 2 组 step / batch 标记"), 2)

    def test_service_metrics_for_both_roles_are_retained(self):
        rows = [event(phase, role=role, clock=role + ".clock") for role in ("prefill", "decode")
                for phase in ("vllm.queue", "vllm.ttft", "vllm.decode", "vllm.prefill",
                              "vllm.inference", "vllm.e2e")]
        result = output(emit_brief, rows, "R1")
        self.assertEqual(result.count("prefill / prefill.clock"), 6)
        self.assertEqual(result.count("decode / decode.clock"), 6)

    def test_prefill_transfer_metrics_from_other_ranks_remain_visible(self):
        selection = event("scheduler.select", batch=True, role="prefill", rank=0)
        host_wait = event("pd.prefill.transfer_entry_to_transfer_success", role="prefill", rank=0)
        metric = dict(phase="pd.prefill.reported_transfer", name="Prefill sender native transfer metric",
                      scope="request", request_id="R1", role="prefill", rank=1, clock="sender.1",
                      source="SchedulerReqTimeStats.compute_and_observe_kv_transfer_metrics")
        backend = normalize(dict(metric, timing_source="backend", duration_ns=12_340_000,
                                 transfer_total_bytes=1_048_576, _location="scheduler-1.jsonl:6"))
        fallback = normalize(dict(metric, timing_source="queue_entry_to_completion", duration_ns=21_250_000,
                                  transfer_total_bytes=2_097_152, _location="scheduler-1.jsonl:7"))
        missing_bytes = normalize(dict(metric, timing_source="queue_entry_to_completion", duration_ns=31_250_000))
        rows = [selection, host_wait, backend, fallback, missing_bytes]
        report = output(emit_brief, rows, "R1")
        backend_line = next(line for line in report.splitlines() if "12.340 ms" in line)
        for expected in ("后端报告的 KV 传输时长", "1048576 字节", "rank 1", "sender.1", "scheduler-1.jsonl:6"):
            self.assertIn(expected, backend_line)
        fallback_line = next(line for line in report.splitlines() if "21.250 ms" in line)
        for expected in ("从进入发送队列到本地完成的回退时长", "2097152 字节", "scheduler-1.jsonl:7"):
            self.assertIn(expected, fallback_line)
        missing_line = next(line for line in report.splitlines() if "31.250 ms" in line)
        self.assertIn(metric["source"], missing_line)
        self.assertNotIn("字节", missing_line)
        self.assertIn("从进入发送队列到本地确认成功", report)
        timeline = output(emit_timeline, rows, "R1")
        self.assertIn("timing_source=backend", timeline)
        self.assertIn("timing_source=queue_entry_to_completion", timeline)

    def test_cumulative_counts_with_optional_deltas(self):
        for explicit in (False, True):
            with self.subTest(explicit=explicit):
                rows = [client_chunk(count * 30, count, **(
                    {"output_tokens_delta": 1} if explicit and count % 2 else {}))
                    for count in range(1, 17)]
                report = output(emit_brief, list(reversed(rows)), "R1")
                self.assertIn("15 次单 token 收包间隔平均 30.000 ms", report)
        rows = [client_chunk(count * 30, count, output_tokens_delta=2 if count == 2 else 1)
                for count in range(2, 17)]
        report = output(emit_brief, rows, "R1")
        self.assertIn("单独收到第 1 个 token 的时刻缺测", report)
        self.assertIn("14 次单 token 收包间隔平均 30.000 ms", report)

    def test_client_rejects_inconsistent_counts_before_reporting_intervals(self):
        for bad in (client_chunk(3, 0), client_chunk(3, 3, output_tokens_delta=2),
                    client_chunk(3, output_tokens_delta=1)):
            with self.subTest(bad=bad):
                result = output(emit_brief, [client_chunk(1, 1), client_chunk(2, 2), bad], "R1")
                self.assertIn("无法重建", result)
                self.assertNotIn("收包间隔平均", result)
                self.assertNotIn("/token", result)

    def test_client_uses_aggregate_for_nonconsecutive_single_token_frames(self):
        examples = ((client_chunk(3), 2, "6.000 ms"), (client_chunk(3, 1, output_tokens_delta=0), 2, "6.000 ms"),
                    (client_chunk(3, 3), 4, "2.000 ms"))
        for middle, last_count, mean in examples:
            with self.subTest(middle=middle):
                result = output(emit_brief, [client_chunk(1, 1), middle, client_chunk(7, last_count)], "R1")
                self.assertIn(f"客户端收包时间折算为 {mean}/token", result)
                self.assertNotIn("单 token 收包间隔", result)

    def test_client_keeps_intervals_within_each_lane_and_choice(self):
        separate = output(emit_brief, [client_chunk(1, 1), client_chunk(3, 1, lane="other")], "R1")
        self.assertEqual(separate.count("首个计数增长帧已累计"), 2)
        self.assertNotIn("两帧之间", separate)
        total = event("client.total", choice_count=2)
        mixed = output(emit_brief, [total, client_chunk(1, 1), client_chunk(2, 2)], "R1")
        self.assertIn("无法归到各条 choice 序列", mixed)
        self.assertNotIn("收包间隔平均", mixed)
        rows = [total, client_chunk(1, 1, choice_index=0), client_chunk(2, 1, choice_index=1),
                client_chunk(4, 2, choice_index=1), client_chunk(5, 2, choice_index=0)]
        split = output(emit_brief, rows, "R1")
        self.assertIn("choice 0 的首个计数增长帧", split)
        self.assertIn("choice 1 的首个计数增长帧", split)
        self.assertIn("1 次单 token 收包间隔平均 4.000 ms", split)
        self.assertIn("1 次单 token 收包间隔平均 2.000 ms", split)

    def test_duration_only_workers_have_no_chronology(self):
        worker = event("worker.forward_call", batch=True)
        del worker["start_ns"], worker["end_ns"]
        worker["duration_ns"] = 1000
        result = output(emit_brief, [worker, worker], "R1")
        self.assertIn("先后顺序缺测", result)
        self.assertNotIn("首个有记录的 worker", result)

    def test_paths_and_room_identity_checked_before_any_view(self):
        with tempfile.TemporaryDirectory() as folder:
            p = Path(folder) / "raw.jsonl"
            records = [event("client.total", bootstrap_room=r) for r in (24, 25)]
            p.write_text("".join(json.dumps(r) + "\n" for r in records), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "多个 bootstrap room"):
                read_rows([p], "R1")
            with self.assertRaisesRegex(ValueError, "重复指定"):
                read_rows([p, p], "R1")
            records[1]["scope"] = "trace"
            p.write_text("".join(json.dumps(r) + "\n" for r in records), encoding="utf-8")
            self.assertEqual(len(read_rows([p], "R1")), 2)


if __name__ == "__main__":
    unittest.main()
