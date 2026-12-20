"""Exercise vLLM's EngineCore summary with complete and incomplete evidence."""

from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from brief import VLLM_WORKER_BOUNDARY, emit_brief
from timeline import normalize


SELECT_TO_UPDATE = "vLLM schedule return to update_from_output entry"
UPDATE = "vLLM update_from_output entry to return"
ADMISSION = "vLLM add_request return to first schedule return containing target"


def event(phase, start, end, *, batch=False, **fields):
    row = dict(collector="vllm.scheduler", role="standalone", clock="vllm.standalone.pid1.monotonic",
               phase=phase, name=phase, source="fixture.jsonl", start_ns=start * 1_000_000, end_ns=end * 1_000_000)
    row.update(dict(scope="batch", request_ids=["R1"]) if batch else dict(scope="request", request_id="R1"))
    return normalize(dict(row, **fields))


def evidence():
    rows = [
        event("scheduler.request_match", 0, 0, internal_request_id="cmpl-R1-0-abcdef01",
              external_sequence_id="cmpl-R1-0"),
        event("scheduler.admission_to_selection", 0, 3, step=1, scheduler_step=3, boundary=ADMISSION),
    ]
    for step, t, work, size, total in ((1, 1, 256, 2, 260), (2, 12, 1, 1, 1)):
        ids = dict(step=step, scheduler_step=2 * step + 1)
        shape = dict(batch=True, batch_size=size, scheduled_tokens=total,
                     target_token_offset=0 if step == 1 else 256, **ids)
        rows.extend((
            event("scheduler.select", t, t + 2, **shape),
            event("scheduler.target_work", t + 2, t + 2, scheduled_tokens=work, **ids),
            event("scheduler.select_to_update", t + 2, t + 8, boundary=SELECT_TO_UPDATE, **shape),
            event("scheduler.update_from_output", t + 8, t + 9, boundary=UPDATE, **shape),
            event("scheduler.output_progress", t + 9, t + 9, output_tokens=step, output_tokens_delta=1, **ids),
        ))
    rows.append(event("capture.status", 22, 22, reason="finished", finish_reason="length", captured_steps=2,
                      linked_results=2, pending_results=0, dropped_events=0, output_tokens=2))
    return rows


def worker(step, start, end, **fields):
    shape = dict(collector="vllm.worker", boundary=VLLM_WORKER_BOUNDARY,
                 rank=0, clock="worker.pid2", step=step, scheduler_step=2 * step + 1,
                 internal_request_id="cmpl-R1-0-abcdef01", scheduler_clock="vllm.standalone.pid1.monotonic",
                 batch_size=2 if step == 1 else 1, scheduled_tokens=260 if step == 1 else 1,
                 target_token_offset=0 if step == 1 else 256,
                 target_scheduled_tokens=256 if step == 1 else 1,
                 source=f"worker.jsonl:{step}")
    return event("worker.execute_model", start, end, batch=True, **dict(shape, **fields))


def summary(rows):
    stream = StringIO()
    with redirect_stdout(stream):
        emit_brief(rows, "R1")
    return stream.getvalue()


class VllmBriefTest(unittest.TestCase):
    def test_reports_observed_work_and_exact_host_boundaries_once(self):
        report = summary(evidence())
        self.assertIn("本次实际记录的 2 个 EngineCore 调度/回收闭合", report)
        self.assertIn("有 2 次回收的输出 ID 数增长，最终累计 2 个", report)
        self.assertIn("入队回调 add_request() 返回到首次选中目标的 schedule() 返回用时 3.000 ms", report)
        self.assertIn("schedule() 主机耗时，首步 2.000 ms，后续 1 次中位数 2.000 ms", report)
        self.assertIn("派发、推理和等待", report)
        self.assertIn("主机结果处理", report)
        self.assertIn("| 1 | 3 | 2 | 256 | 260 | 2.000 ms | 6.000 ms | 1.000 ms | 1 |", report)
        self.assertIn("此角色缺少 worker 调用的 TP rank 记录", report)
        self.assertIn("缺少与这条请求关联的设备执行区间", report)
        self.assertNotIn("extend", report)
        self.assertNotIn("记录中明确指定的测量边界", report)

    def test_status_needs_all_observed_steps_and_a_unique_match(self):
        rows = evidence()
        for phase in ("scheduler.request_match", "scheduler.admission_to_selection", "capture.status",
                      "scheduler.select", "scheduler.target_work", "scheduler.select_to_update",
                      "scheduler.update_from_output", "scheduler.output_progress"):
            with self.subTest(phase=phase):
                i = next(i for i, row in enumerate(rows) if row["phase"] == phase)
                report = summary(rows[:i] + rows[i + 1:])
                self.assertIn("闭合尚未证实", report)
                self.assertNotIn("本次实际记录的", report)
        self.assertNotIn("本次实际记录的", summary(rows + [rows[-1]]))

    def test_unmatched_work_output_or_boundaries_cannot_close(self):
        cases = (
            ("scheduler.request_match", dict(internal_request_id="cmpl-other-0")),
            ("scheduler.select", dict(batch_size=1)),
            ("scheduler.target_work", dict(scheduled_tokens=261)),
            ("scheduler.select_to_update", dict(scheduler_step=4)),
            ("scheduler.select_to_update", dict(target_token_offset=128)),
            ("scheduler.select_to_update", dict(end_ns=8_000_000)),
            ("scheduler.update_from_output", dict(boundary="Other operating boundary")),
            ("scheduler.output_progress", dict(output_tokens_delta=2)),
            ("capture.status", dict(output_tokens=3)),
            ("capture.status", dict(finish_reason="abort")),
            ("capture.status", dict(pending_results=1)),
        )
        for phase, fields in cases:
            with self.subTest(phase=phase, fields=fields):
                rows = evidence()
                row = next(r for r in rows if r["phase"] == phase)
                row.update(fields)
                report = summary(rows)
                self.assertNotIn("本次实际记录的", report)
                if "boundary" in fields:
                    self.assertIn("Other operating boundary", report)
                    self.assertIn("记录中明确指定的测量边界", report)
                    self.assertNotIn(SELECT_TO_UPDATE, report)

    def test_waiting_batches_can_overlap_but_scheduler_calls_cannot(self):
        rows = evidence()
        second = {r["phase"]: r for r in rows if r.get("step") == 2}
        second["scheduler.select"].update(start_ns=4_000_000, end_ns=6_000_000)
        second["scheduler.target_work"].update(start_ns=6_000_000, end_ns=6_000_000)
        second["scheduler.select_to_update"]["start_ns"] = 6_000_000
        report = summary(rows)
        self.assertIn("2 个 EngineCore 调度/回收闭合", report)
        self.assertIn("相邻目标轮次有 1 对选中返回至回收进入的区间重叠", report)

        rows = evidence()
        next(r for r in rows if r["phase"] == "scheduler.select" and r["step"] == 2)["start_ns"] = 9_500_000
        self.assertIn("闭合尚未证实", summary(rows))

    def test_reports_worker_host_per_rank_clock_and_lane_with_sources(self):
        rows = evidence() + [worker(2, 24, 29), worker(1, 10, 16),
                             worker(2, 15, 17, rank=1, clock="worker.pid3", lane="stream")]
        report = summary(rows)
        self.assertIn("整个 `NPUWorker.execute_model()` 主机调用", report)
        self.assertIn("rank 0 / worker.pid2，与调度对应的轮次 2/2，首步 6.000 ms，后续 1 次中位数 5.000 ms。"
                      "（worker.jsonl:1、worker.jsonl:2）", report)
        self.assertIn("rank 1 / worker.pid3 / stream，与调度对应的轮次 1/2，后续 1 次中位数 2.000 ms", report)
        self.assertIn("已观测的 rank 清单可与服务启动配置核对", report)
        self.assertNotIn("此角色缺少 worker 调用", report)
        self.assertNotIn("记录中明确指定的测量边界", report)

    def test_missing_identity_or_other_role_cannot_complete_worker_coverage(self):
        without_rank, without_step = worker(1, 0, 1), worker(2, 5, 9)
        del without_rank["rank"]
        del without_step["step"]
        without_step["batch"] = "unmapped"
        rows = evidence() + [without_rank, without_step, worker(1, 10, 16, role="decode")]
        report = summary(rows)
        self.assertIn("2 条观测缺少可核对的 rank、step 或目标成员", report)
        self.assertIn("缺少同角色、带目标 token 偏移的唯一完整 EngineCore 轮次清单", report)
        self.assertIn("记录到 1 个单独标识的轮次，首步 6.000 ms", report)
        self.assertNotIn("与调度对应的轮次", report)

    def test_wrong_offset_or_duplicate_worker_step_is_not_linked(self):
        rows = evidence() + [worker(1, 0, 1, target_token_offset=1), worker(2, 5, 7), worker(2, 9, 12)]
        report = summary(rows)
        self.assertIn("与调度对应的轮次 0/2，3 条记录的轮次对应待核对", report)

    def test_worker_match_requires_native_identity_and_engine_lane(self):
        for field, value in (("internal_request_id", None), ("internal_request_id", "cmpl-R1-0-12345678"),
                             ("scheduler_clock", "vllm.standalone.pid20.monotonic")):
            with self.subTest(field=field, value=value):
                rows = [worker(1, 0, 1), worker(2, 5, 7)]
                for row in rows:
                    if value is None:
                        del row[field]
                    else:
                        row[field] = value
                report = summary(evidence() + rows)
                self.assertIn("与调度对应的轮次 0/2", report)
                self.assertIn("本地调用用时", report)

    def test_repeated_native_offset_and_work_cannot_match_worker(self):
        rows = evidence()
        for row in rows:
            if row.get("step") == 2 and row["scope"] == "batch":
                row.update(target_token_offset=0, batch_size=2, scheduled_tokens=260)
            if row.get("step") == 2 and row["phase"] == "scheduler.target_work":
                row["scheduled_tokens"] = 256
        report = summary(rows + [worker(1, 0, 1), worker(2, 5, 7, target_token_offset=0,
                                                       target_scheduled_tokens=256, batch_size=2,
                                                       scheduled_tokens=260)])
        self.assertIn("2 个 EngineCore 调度/回收闭合", report)
        self.assertIn("目标 token 偏移和调度量有重复，无法唯一关联 worker 调用", report)
        self.assertNotIn("与调度对应的轮次", report)

    def test_worker_calls_must_be_ordered_on_one_local_lane_per_rank(self):
        for rows, label in (
            ([worker(1, 0, 4), worker(2, 3, 7)], "同一 worker 的调用时间重叠或轮次倒序"),
            ([worker(1, 0, 4), worker(2, 5, 7), worker(1, 0, 4, clock="worker.pid9")],
             "同 rank 有多个记录来源"),
        ):
            with self.subTest(label=label):
                report = summary(evidence() + rows)
                self.assertIn(label, report)
                self.assertIn("与调度对应的轮次 0/2", report)
                self.assertNotIn("与调度对应的轮次 2/2", report)

    def test_other_worker_semantics_use_generic_boundary(self):
        wrong_scope = worker(1, 0, 1)
        wrong_scope.update(scope="request", request_id="R1")
        del wrong_scope["request_ids"]
        for row in (worker(1, 0, 1, collector="unknown.worker"),
                    worker(1, 0, 1, boundary="Separate user-defined wall time"), wrong_scope):
            with self.subTest(row=row):
                report = summary(evidence() + [row])
                self.assertIn("记录中明确指定的测量边界", report)
                self.assertNotIn("### vLLM Ascend worker", report)


if __name__ == "__main__":
    unittest.main()
