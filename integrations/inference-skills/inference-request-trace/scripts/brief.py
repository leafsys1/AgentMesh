"""Render a compact reading of normalized request events, preserving local clocks."""

from collections import Counter, defaultdict
from statistics import median

from sglang_scheduler_trace import PD_HOST_EVIDENCE
from timeline import (
    PD_CLIENT_BOUNDARIES, SCOPES, client_stream_key, custom_boundary, default_boundary, duration, event_role,
    incomplete_client_streams,
)
from vllm_step_evidence import (
    VLLM_WORKER_BOUNDARY, complete_vllm_steps, host_calls_in_order, scheduler_phases, vllm_observation,
)


FIRST = {"client.first_content": "首段正文", "client.first_reasoning": "首段推理",
         "client.first_tool_call": "首段工具调用", "client.first_native_text": "首段文本",
         "client.first_generated": "首个生成计数"}
CLIENT_COMPLETION_PHASES = {"client.total", "client.pd_fanout_total", "client.last_count_to_done"}
LOCAL = {
    "pd.prefill.bootstrap_entry_to_bootstrap_done": "从进入 bootstrap 队列到本地确认建连就绪",
    "pd.decode.bootstrap_entry_to_bootstrap_done": "从进入预分配队列到本地确认建连就绪",
    "pd.decode.bootstrap_done_to_transfer_entry": "从建连就绪到进入 KV 接收队列",
    "pd.decode.transfer_entry_to_wait_queue": "从进入 KV 接收队列到进入调度等待队列",
    "pd.decode.kv_commit_call": "在主机上提交收到的 KV 元数据",
    "queue.initial": "从进入调度等待队列到首次选中",
    "queue.reentry": "重新入队后等到选中",
}
SENDER = {
    "pd.prefill.kv_send_call": "在主机上提交 KV 发送",
    "pd.prefill.transfer_entry_to_transfer_success": "从进入发送队列到本地确认成功",
}
PREFILL_TRANSFER_TIMING = {
    "backend": "后端报告的 KV 传输时长",
    "queue_entry_to_completion": "从进入发送队列到本地完成的回退时长",
}
ROLES = {"prefill": "Prefill（处理输入）", "decode": "Decode（继续生成）"}
NATIVE = {"vllm.queue": "vLLM 报告的排队耗时", "vllm.ttft": "vLLM 报告的首 token 延迟",
          "vllm.prefill": "vLLM 报告的模型 Prefill 耗时", "vllm.decode": "vLLM 报告的模型 Decode 耗时",
          "vllm.inference": "vLLM 报告的模型推理耗时", "vllm.e2e": "vLLM 报告的端到端耗时",
          "vllm.host.internal_ttft": "请求到达该角色至产出首个 token",
          "vllm.host.internal_e2e": "请求到达该角色至本地请求完成",
          "vllm.host.queue": "请求在该角色的排队耗时",
          "vllm.host.scheduled_to_first": "该角色首次调度至首个 token",
          "vllm.host.first_to_last": "该角色首个 token 至最后一个 token",
          "vllm.host.scheduled_to_last": "该角色首次调度至最后一个 token",
          "vllm.host.mean_time_per_output_token": "该角色报告的平均输出 token 耗时"}

VLLM_INTERVALS = {
    "scheduler.select": "schedule() 主机耗时",
    "scheduler.select_to_update": "同一批次 schedule() 返回到 update_from_output() 进入",
    "scheduler.update_from_output": "update_from_output() 进入到返回（主机结果处理）",
}
VLLM_WORKER_BATCH_FIELDS = ("scheduler_step", "batch_size", "scheduled_tokens", "target_token_offset")


def groups(rows, key):
    result = defaultdict(list)
    for row in rows:
        result[key(row)].append(row)
    return result


def elapsed(ns):
    if 0 < ns < 1e6:
        return f"{ns / 1e3:.3f} µs"
    return f"{ns / 1e9:.3f} s" if ns >= 1e9 else f"{ns / 1e6:.3f} ms"


def ref(row):
    return row.get("_location", row["source"])


def refs(*rows):
    return "、".join(dict.fromkeys(ref(r) for r in rows))


def span(values):
    low, high = min(values), max(values)
    return str(low) if low == high else f"{low}–{high}"


def durations(rows):
    values = [duration(row) for row in rows]
    return elapsed(values[0]) if len(values) == 1 else (
        f"{len(values)} 次，单次 {elapsed(min(values))} 至 {elapsed(max(values))}")


def client_growth_report(frames, *, allow_exact, choice=None):
    prefix = "" if choice is None else f"choice {choice} 的"
    timed = sorted((r for r in frames if "start_ns" in r), key=lambda r: r["start_ns"])
    increases = []
    previous = 0
    for position, frame in enumerate(timed):
        if "output_tokens" not in frame:
            continue
        count = frame["output_tokens"]
        delta = count - previous
        if delta < 0 or frame.get("output_tokens_delta", delta) != delta:
            print(f"- {prefix}客户端输出计数回退或与增量不符，无法重建连续 token 收包间隔。（{ref(frame)}）")
            return False
        if delta > 0:
            increases.append((position, frame, delta))
        previous = count
    if not increases:
        return False

    first_position, first, _ = increases[0]
    last_position, last, _ = increases[-1]
    first_count, last_count = first["output_tokens"], last["output_tokens"]
    message = f"{prefix}首个计数增长帧已累计 {first_count} 个 token"
    if first_count > 1:
        message += "，单独收到第 1 个 token 的时刻缺测"
    if len(increases) > 1:
        interval = last["start_ns"] - first["start_ns"]
        gaps = len(increases) - 1
        message += f"。末次增长帧累计 {last_count} 个，两帧之间经过 {elapsed(interval)}"
        if (allow_exact and len(timed) == len(frames) and gaps == last_position - first_position
                and all(delta == 1 and frame["start_ns"] > prev["start_ns"]
                        for (_, prev, _), (_, frame, delta) in zip(increases, increases[1:]))):
            message += f"，其间 {gaps} 次单 token 收包间隔平均 {elapsed(interval / gaps)}"
        else:
            message += (f"，按累计第 {first_count} 至第 {last_count} 个 token 的客户端收包时间折算为 "
                        f"{elapsed(interval / (last_count - first_count))}/token")
    print(f"- {message}。（{refs(first, last)}）")
    return True


def client_chunk_report(chunks, rows):
    counted = [r for r in chunks if "output_tokens" in r or "output_tokens_delta" in r]
    if not counted:
        return False
    incomplete = next((r for r in counted if "start_ns" not in r or "output_tokens" not in r), None)
    if incomplete:
        print(f"- 客户端计数帧缺少累计计数或到达时刻，无法重建 token 收包间隔。（{ref(incomplete)}）")
        return False
    # Older successful probe exports dropped chunks without output; interruption exports kept the observed prefix.
    allow_exact = True
    if any(r["source"] == "probe.py" and r.get("stream_complete") is not False for r in chunks):
        expected = [r.get("attributable_frame_count") for r in rows
                    if r["phase"] == "client.total" and r["source"] == "probe.py"]
        allow_exact = expected == [len(chunks)] and all(r["source"] == "probe.py" for r in chunks)
    choice_counts = [r["choice_count"] for r in rows if "choice_count" in r]
    if all(type(n) is int and n == 1 for n in choice_counts) and not any("choice_index" in r for r in counted):
        return client_growth_report(chunks, allow_exact=allow_exact)
    choices = [r.get("choice_index") for r in counted]
    if (any(type(n) is not int or n < 1 for n in choice_counts)
            or len(set(choice_counts)) > 1
            or any(type(i) is not int or i < 0 or (choice_counts and i >= choice_counts[0]) for i in choices)):
        print(f"- 客户端输出计数无法归到各条 choice 序列，无法重建 token 收包间隔。（{refs(counted[0], counted[-1])}）")
        return False
    has_growth = False
    for choice in sorted(set(choices)):
        frames = [r for r in chunks if r.get("choice_index") in (None, choice)]
        if client_growth_report(frames, allow_exact=allow_exact, choice=choice):
            has_growth = True
    return has_growth


def client_report(rows, incomplete=None):
    origin = "发起 Decode HTTP 请求" if event_role(rows[0]) == "decode" else "发起请求"
    if incomplete:
        reason = f"（{incomplete['reason']}）" if "reason" in incomplete else ""
        print(f"- SSE 流未完成{reason}。以下为中断前收到的帧，客户端完成时刻缺测。（{ref(incomplete)}）")
        rows = [r for r in rows if r["phase"] not in CLIENT_COMPLETION_PHASES]
    available = {r["phase"] for r in rows}
    rows = [r for r in rows if not custom_boundary(r)]
    by_phase = groups(rows, lambda row: row["phase"])
    for phase, label in (("client.first_response_frame", "首个可归属的 SSE 数据帧"),
                         ("client.first_nonempty_choices", "首个含非空 OpenAI choices 数组的 SSE 数据帧")):
        frames = by_phase[phase]
        if frames:
            print(f"- 从{origin}到{label}为 {durations(frames)}。（{ref(frames[0])}）")
    # Explicit first markers exclude role-only, usage-only and empty chunks.
    first = sorted((r for r in rows if r["phase"] in FIRST), key=duration)
    if first:
        markers = groups(first, duration)
        print(f"- 从{origin}起，" + "，".join(f"{elapsed(t)} 收到" + "和".join(
              FIRST[r["phase"]] for r in events) for t, events in markers.items()) + f"。（{refs(*first)}）")
    elif not available.intersection(FIRST):
        print("- 首个有效输出帧的时间缺测。")
    total = by_phase["client.total"]
    if total:
        print(f"- 从{origin}到 SSE 完成标记 [DONE] 为 {durations(total)}。（{ref(total[0])}）")
    elif not incomplete and "client.total" not in available:
        print("- 客户端完成时刻缺测。")
    fanout = {"client.pd_fanout_first_generated": "Decode 首次报告生成计数",
              "client.pd_fanout_first_text": "Decode 首段非空文本",
              "client.pd_fanout_total": "Decode 流的 [DONE]"}
    for phase, end in fanout.items():
        if by_phase[phase]:
            print(f"- 从 P/D 两路最早派发到 {end}，用时 {durations(by_phase[phase])}。（{ref(by_phase[phase][0])}）")
    if not client_chunk_report(by_phase["client.chunk"], rows) and by_phase["client.stream"]:
        stream = by_phase["client.stream"]
        label = "首末计数增长帧" if default_boundary(stream[0]) == PD_CLIENT_BOUNDARIES["client.stream"] else "首末输出块"
        print(f"- {label}相隔 {durations(stream)}。（{ref(stream[0])}）")
    tail = by_phase["client.last_count_to_done"]
    if tail:
        print(f"- 从末次生成计数增长到 Decode [DONE] 为 {durations(tail)}。（{ref(tail[0])}）")
    history = by_phase["client.historical_output_window"]
    if history:
        print(f"- 从首个结果到归档中最后一个可重建的客户端输出点相隔 {durations(history)}。（{ref(history[0])}）")


def step_id(row):
    return row.get("step", row.get("batch"))


def selected_steps(rows):
    return {r["step"] for r in rows if r["phase"] == "scheduler.select" and "step" in r}


def report_intervals(phases, labels):
    for phase, label in labels.items():
        found = [r for r in phases[phase] if r["scope"] == "request"]
        if found:
            cycles = [r["unselected_cycles"] for r in found if "unselected_cycles" in r]
            waits = f"，观测到未选中 {span(cycles)} 轮" if cycles else ""
            print(f"- {label}，用时 {durations(found)}{waits}。（{ref(found[0])}）")


def local_report(rows, rid):
    phases = groups(rows, lambda row: row["phase"])
    report_intervals(phases, LOCAL)
    imported = [r for r in phases["pd.decode.imported_output"] if r["scope"] == "request"]
    if imported and "output_tokens" in imported[0]:
        print(f"- KV 元数据提交完成时，序列已带入 {imported[0]['output_tokens']} 个输出 ID。（{ref(imported[0])}）")
    selections = phases["scheduler.select"]
    if selections:
        modes = Counter(str(r.get("mode", "未标模式")) for r in selections)
        batches = Counter(r.get("batch_size", "未知") for r in selections)
        shape = "、".join(f"批大小 {size} 的有 {n} 条" for size, n in batches.items())
        mix = "、".join(f"{n} 条 {mode}" for mode, n in modes.items())
        work = [r for r in phases["scheduler.target_work"] if "scheduled_tokens" in r and r["scope"] == "request"]
        keys = {(r.get("step"), r.get("batch")) for r in work}
        target = ""
        if work and (None, None) not in keys and len(keys) == len(work):
            target = f"。记录到本请求的 extend 调度工作量合计 {sum(r['scheduled_tokens'] for r in work)} token"
        elif work:
            target = f"。有 {len(work)} 条本请求工作量记录，批次归属重复或缺测"
        print(f"- 调度器选中本请求的记录共 {mix}，{shape}{target}。（{refs(selections[0], *work[:1])}）")
        shared = next((r for r in selections if r.get("batch_size", 0) > 1 or len(r.get("request_ids", [])) > 1), None)
        if shared:
            peers = [peer for peer in shared.get("request_ids", []) if peer != rid]
            names = "另有已知成员 " + "、".join(peers[:3]) if peers else "其余成员的标记未导出"
            tag = "，".join(f"{key}={shared[key]}" for key in ("step", "batch") if key in shared)
            print(f"- 例如 {tag} 与其他请求合批，{names}。该批前向耗时由整批共享。（{ref(shared)}）")
    workers = phases["worker.forward_call"]
    if workers and all("start_ns" in r for r in workers):
        workers = sorted(workers, key=lambda r: r["start_ns"])
        w = workers[0]
        msg = f"首个有记录的 worker 前向调用用时 {elapsed(duration(w))}"
        if len(workers) > 1:
            msg += (f"，其后 {len(workers) - 1} 次的中位数为 "
                    f"{elapsed(median(duration(r) for r in workers[1:]))}")
        print(f"- {msg}。两端均在主机线程上取时。（{ref(w)}）")
    elif workers:
        print(f"- worker 主机前向调用用时 {durations(workers)}，调用的先后顺序缺测。（{ref(workers[0])}）")
    elif phases["pd.decode.quick_finish"]:
        print(f"- Decode 进入原生 quick finish 路径，未观测到 worker 前向。（{ref(phases['pd.decode.quick_finish'][0])}）")
    elif selections:
        print("- 缺少已选批次的 worker 前向调用耗时。")
    if not workers and phases["scheduler.run_batch"]:
        calls = phases["scheduler.run_batch"]
        print(f"- 主机 run_batch 调用共 {durations(calls)}。（{ref(calls[0])}）")
    updates = [r for r in phases["scheduler.output_progress"] if "output_tokens" in r and r["scope"] == "request"]
    if updates and all("start_ns" in r for r in updates):
        updates.sort(key=lambda r: r["start_ns"])
        counts = f"首次观测到批次回收后输出数变化时，序列累计 {updates[0]['output_tokens']} 个输出 ID"
        if len(updates) > 1:
            counts += f"，最后一次回收时累计 {updates[-1]['output_tokens']} 个"
        print(f"- {counts}。（{refs(updates[0], updates[-1])}）")
    report_intervals(phases, SENDER)


def rank_name(row):
    parts = [f"{k} {row[k]}" for k in ("rank", "dp_rank", "pp_rank") if k in row]
    return " / ".join(parts) or row["clock"]


def is_prefill_transfer_metric(row):
    return (row["phase"] == "pd.prefill.reported_transfer" and row["scope"] == "request"
            and "duration_ns" in row)


def prefill_transfer_report(rows):
    print("\n### Prefill KV 原生计时\n")
    for row in rows:
        source = row.get("timing_source")
        basis = PREFILL_TRANSFER_TIMING.get(source) if isinstance(source, str) else None
        label = basis or "原生报告的 KV 时长，计时口径未确认"
        if "boundary" in row:
            label = f"{row['boundary']}（{label}）"
        total = row.get("transfer_total_bytes")
        size = f"，报告总量 {total} 字节" if type(total) is int and total >= 0 else ""
        location = " / ".join(dict.fromkeys((rank_name(row), row["clock"])))
        print(f"- {label} {elapsed(duration(row))}{size}。（{location}，{ref(row)}）")


def complete_host_capture(events):
    phases = groups(events, lambda r: r["phase"])
    statuses = phases["capture.status"]
    if len(statuses) != 1:
        return False
    status = statuses[0]
    counters = ("dropped_events", "pending_results", "missing_selection_steps", "missing_worker_steps")
    if (not status["name"].endswith("host capture closed") or status["scope"] != "request"
            or any(status.get(k) != 0 for k in counters)):
        return False
    captured = status.get("captured_steps")
    runs = phases["scheduler.run_batch"]
    if not runs or captured != len(runs) or status.get("linked_results") != captured:
        return False
    expected = set(range(1, len(runs) + 1))
    for phase in ("scheduler.select", "scheduler.run_batch", "scheduler.process_batch_result"):
        records = phases[phase]
        if (len(records) != captured or {r.get("step") for r in records if r["scope"] == "batch"} != expected):
            return False
    worker_steps = {r.get("step") for r in phases["worker.forward_call"] if r["scope"] == "batch"}
    if not {r["step"] for r in runs if r.get("mode") != "prebuilt"} <= worker_steps <= expected:
        return False
    role = status.get("role")
    if role in PD_HOST_EVIDENCE:
        return (status.get("missing_role_events") == [] and status.get("worker_forward_observed") is True
                and bool(worker_steps)
                and all(any(r["scope"] == "request" for r in phases[f"pd.{role}.{marker}"])
                        for marker in PD_HOST_EVIDENCE[role]))
    return True


def host_report(role, rows, rid):
    lanes = groups(rows, lambda r: (r["clock"], rank_name(r)))
    # Pick a single example process with recorded selections. Print its identity.
    rep = min(lanes.values(), key=lambda events: (not selected_steps(events),
              str(events[0].get("rank", "")), events[0]["clock"]))
    ranks = sorted({str(r["rank"]) for r in rows if "rank" in r}, key=lambda v: (len(v), v))
    print(f"\n### {ROLES.get(role, role)}\n")
    cover = f"共采到 {len(lanes)} 组独立的主机记录"
    if ranks:
        rank_text = "、".join(ranks)
        if len(ranks) > 2 and all(v.isascii() and v.isdigit() for v in ranks) and int(ranks[-1]) - int(ranks[0]) == len(ranks) - 1:
            rank_text = f"{ranks[0]}–{ranks[-1]}"
        cover += "，覆盖 rank " + rank_text
    step_counts = [len(selected_steps(events)) for events in lanes.values()]
    if any(step_counts):
        cover += f"，每组有明确 step 的选中轮数为 {span(step_counts)}"
    print(f"{cover}。以下按 {rank_name(rep[0])}（{rep[0]['clock']}）的记录解读。\n")
    local_report([r for r in rep if not custom_boundary(r)], rid)
    statuses = [r for r in rows if r["phase"] == "capture.status"]
    if statuses:
        incomplete = [events for events in lanes.values() if not complete_host_capture(events)]
        print(f"- 本次传入的 {len(lanes) - len(incomplete)}/{len(lanes)} 组本地主机记录通过完整性检查"
              f"（终态计数与输入中的选中、执行及回收明细交叉核对）。"
              f"部署应有的 rank 总数需与启动清单核对。终态示例见 {ref(statuses[0])}。")
        if incomplete:
            names = "、".join(f"{rank_name(events[0])}（{events[0]['clock']}）" for events in incomplete)
            print(f"- 完整性尚未证实的本地记录为 {names}。")
    else:
        print("- 缺少采集终态，逐轮记录的完整性待核实。")


def vllm_host_report(rows, rid, worker_roles):
    lanes = groups(rows, lambda r: (event_role(r), r["clock"]))
    engine_steps = defaultdict(list)
    for (role, clock), events in lanes.items():
        phases = scheduler_phases(events)
        if not phases:
            continue
        print(f"\n### vLLM EngineCore（{ROLES.get(role, role or '角色未知')}，{clock}）\n")
        admissions = phases["scheduler.admission_to_selection"]
        if len(admissions) == 1:
            admission = admissions[0]
            print(f"- 入队回调 add_request() 返回到首次选中目标的 schedule() 返回用时 "
                  f"{elapsed(duration(admission))}。（{ref(admission)}）")
        for phase, label in VLLM_INTERVALS.items():
            intervals = sorted(phases[phase], key=lambda r: (
                r["step"] if type(r.get("step")) is int else float("inf"), r["start_ns"]))
            if intervals:
                first, *later = intervals
                initial = "首步" if first.get("step") == 1 else "首个有记录的批次"
                rest = (f"，后续 {len(later)} 次中位数 {elapsed(median(map(duration, later)))}" if later else "")
                print(f"- {label}，{initial} {elapsed(duration(first))}{rest}。（{ref(first)}）")
        if phases["scheduler.select_to_update"]:
            print("- 从选中返回到回收进入的区间包含派发、推理和等待。")
        linked = complete_vllm_steps(phases, rid)
        match = phases["scheduler.request_match"][0] if linked else None
        engine_steps[role].append((linked, match))
        if linked:
            status = phases["capture.status"][0]
            grows = sum(progress["output_tokens_delta"] > 0 for *_, progress in linked)
            print(f"- 本次实际记录的 {len(linked)} 个 EngineCore 调度/回收闭合。"
                  f"有 {grows} 次回收的输出 ID 数增长，最终累计 {status['output_tokens']} 个。"
                  f"（{refs(match, status)}）")
            dispatches = [dispatch for _, dispatch, *_ in linked]
            overlaps = sum(right["start_ns"] < min(left["end_ns"], right["end_ns"])
                           for left, right in zip(dispatches, dispatches[1:]))
            if overlaps:
                print(f"- 相邻目标轮次有 {overlaps} 对选中返回至回收进入的区间重叠，"
                      "相加会重复计时。")
            print("\n| 目标轮次 | 调度序号 | 批大小 | 目标 token | 整批 token | 调度 | 选中至回收 | 回收处理 | 新增输出 ID |")
            print("| --- | --- | --- | --- | --- | --- | --- | --- | --- |")
            for select, dispatch, update, work, progress in linked:
                print(f"| {select['step']} | {select['scheduler_step']} | {select['batch_size']} | "
                      f"{work['scheduled_tokens']} | {select['scheduled_tokens']} | {elapsed(duration(select))} | "
                      f"{elapsed(duration(dispatch))} | {elapsed(duration(update))} | "
                      f"{progress['output_tokens_delta']} |")
            print()
        else:
            print("- 终态与逐轮明细的闭合尚未证实。")
        if role in worker_roles:
            print("- 该采集点位于 EngineCore 主机。同角色的 worker 观测按 rank 和本地时钟另列。")
        else:
            print("- 该采集点位于 EngineCore 主机。此角色缺少 worker 调用的 TP rank 记录。")
    return engine_steps


def vllm_worker_observation(row):
    return (row.get("collector") == "vllm.worker" and row["phase"] == "worker.execute_model"
            and row.get("boundary") == VLLM_WORKER_BOUNDARY and row["scope"] == "batch"
            and row.get("role") in ("standalone", "prefill", "decode")
            and "start_ns" in row and "end_ns" in row)


def vllm_worker_batch(row, target_tokens):
    values = (*(row.get(field) for field in VLLM_WORKER_BATCH_FIELDS), target_tokens)
    return values if all(type(value) is int for value in values) else None


def vllm_worker_report(rows, engine_steps, rid):
    for role, events in groups(rows, event_role).items():
        print(f"\n### vLLM Ascend worker（{ROLES.get(role, role)}）\n")
        print("每条区间覆盖所在批次的整个 `NPUWorker.execute_model()` 主机调用。"
              "各 rank 的本地时钟与 EngineCore 的区间分别展示，区间可能重叠。\n")
        candidates = engine_steps.get(role, ())
        linked, match = candidates[0] if len(candidates) == 1 else (None, None)
        expected = {select["step"]: vllm_worker_batch(select, work["scheduled_tokens"])
                    for select, _, _, work, _ in linked or ()
                    if type(select.get("target_token_offset")) is int and select["target_token_offset"] >= 0}
        if not linked or len(expected) != len(linked):
            expected = {}
            print("- 缺少同角色、带目标 token 偏移的唯一完整 EngineCore 轮次清单。")
        elif len({(select["target_token_offset"], work["scheduled_tokens"])
                  for select, _, _, work, _ in linked}) != len(linked):
            expected = {}
            print("- 目标 token 偏移和调度量有重复，无法唯一关联 worker 调用。")
        by_identity = groups(events, lambda r: type(r.get("rank")) is int and r["rank"] >= 0
                             and type(r.get("step")) is int and r["step"] > 0 and rid in r["request_ids"])
        if by_identity[False]:
            print(f"- {len(by_identity[False])} 条观测缺少可核对的 rank、step 或目标成员。"
                  f"（{ref(by_identity[False][0])}）")
        lanes = groups(by_identity[True], lambda r: (r["rank"], r["clock"], str(r.get("lane", ""))))
        lanes_per_rank = Counter(rank for rank, _, _ in lanes)
        for (rank, clock, lane), records in sorted(lanes.items()):
            location = " / ".join(str(v) for v in (f"rank {rank}", clock, lane) if v != "")
            unique = {step: group[0] for step, group in groups(records, lambda r: r["step"]).items()
                      if len(group) == 1}
            timing = []
            if expected:
                observed = {step: row for step, row in unique.items() if step in expected and
                            row.get("internal_request_id") == match["internal_request_id"] and
                            row.get("scheduler_clock") == match["clock"] and
                            vllm_worker_batch(row, row.get("target_scheduled_tokens")) == expected[step]}
                if lanes_per_rank[rank] > 1:
                    observed = {}
                    timing.append("同 rank 有多个记录来源")
                elif not host_calls_in_order([observed[step] for step in sorted(observed)]):
                    observed = {}
                    timing.append("同一 worker 的调用时间重叠或轮次倒序")
                coverage = f"与调度对应的轮次 {len(observed)}/{len(expected)}"
            else:
                observed = unique
                coverage = f"记录到 {len(observed)} 个单独标识的轮次"
            first = observed.get(1)
            later = [observed[step] for step in sorted(observed) if step > 1]
            if first:
                timing.append(f"首步 {elapsed(duration(first))}")
            if later:
                timing.append(f"后续 {len(later)} 次中位数 {elapsed(median(map(duration, later)))}")
            if len(records) > len(observed):
                timing.append(f"{len(records) - len(observed)} 条记录的轮次对应待核对")
            if expected and not observed:
                timing.append(f"本地调用用时 {durations(records)}")
            anchors = [r for r in (first, *later[:1], *later[-1:]) if r] or records[:1]
            details = "，".join((coverage, *timing))
            print(f"- {location}，{details}。（{refs(*anchors)}）")
        if lanes:
            print("- 已观测的 rank 清单可与服务启动配置核对。")


def emit_brief(rows, rid):
    print(f"## 请求 `{rid}`\n")
    attributed = [r for r in rows if r["scope"] != "trace"]
    incomplete = incomplete_client_streams(attributed)
    transfers = [r for r in attributed if is_prefill_transfer_metric(r)]
    overridden = [r for r in attributed if custom_boundary(r) and not vllm_observation(r)
                  and not vllm_worker_observation(r) and not is_prefill_transfer_metric(r)
                  and not (r["phase"] in CLIENT_COMPLETION_PHASES and client_stream_key(r) in incomplete)]
    usual = [r for r in attributed if not custom_boundary(r)]
    clients = [r for r in attributed if r["scope"] == "request" and r["phase"].startswith("client.")]
    client_lanes = groups(clients, client_stream_key)
    for key, events in client_lanes.items():
        _, clock, role, lane = key
        label = " / ".join(str(x) for x in (role, clock, lane) if x != "")
        print(f"### 客户端{f'（{label}）' if role or len(client_lanes) > 1 else ''}\n")
        client_report(events, incomplete.get(key))
    if not clients:
        print("客户端首个输出与请求完成耗时缺测。")
    hosts = [r for r in attributed if r["phase"].startswith(("scheduler.", "worker.", "queue.", "pd."))
             or r["phase"] == "capture.status"]
    vllm_hosts = [r for r in hosts if r.get("collector") == "vllm.scheduler"]
    vllm_workers = [r for r in hosts if vllm_worker_observation(r)]
    hosts = [r for r in hosts if r.get("collector") != "vllm.scheduler" and not vllm_worker_observation(r)]
    by_role = groups(hosts, lambda r: r.get("role", "调度与执行"))
    for role in sorted(by_role, key=lambda v: ({"prefill": 0, "decode": 1}.get(v, 2), v)):
        host_report(role, by_role[role], rid)
    if transfers:
        prefill_transfer_report(transfers)
    engine_steps = vllm_host_report(vllm_hosts, rid, {event_role(r) for r in vllm_workers})
    vllm_worker_report(vllm_workers, engine_steps, rid)
    devices = [r for r in attributed if r["phase"].startswith("device.")]
    other = [r for r in usual if (r["phase"].startswith("client.") and r["scope"] != "request")
             or (not r["phase"].startswith(("client.", "scheduler.", "worker.", "queue.", "pd.", "device."))
                 and r["phase"] != "capture.status")]
    if overridden:
        print("\n### 记录中明确指定的测量边界\n")
        for (phase, boundary, scope, clock, role, rank), observations in groups(overridden, lambda r: (
                r["phase"], r["boundary"], r["scope"], r["clock"], event_role(r), rank_name(r))).items():
            location = " / ".join(dict.fromkeys(v for v in (role, rank, clock) if v))
            print(f"- {boundary}（{phase}，{SCOPES[scope]}，{location}）用时 {durations(observations)}。"
                  f"见 {ref(observations[0])}。")
    if other:
        print("\n### 其他已关联的观测\n")
        for (phase, name, scope, role, rank, clock), observations in groups(other, lambda r: (
                r["phase"], r["name"], r["scope"], event_role(r), rank_name(r), r["clock"])).items():
            name = NATIVE.get(phase, name)
            intervals = [r for r in observations if "duration_ns" in r or duration(r)]
            sample = f"，单条示例 {elapsed(duration(intervals[0]))}" if intervals else ""
            location = " / ".join(dict.fromkeys(v for v in (role, rank, clock) if v))
            print(f"- {name}（{phase}，{SCOPES[scope]}，{location}）共 {len(observations)} 条{sample}。"
                  f"见 {ref((intervals or observations)[0])}。")
    print("\n### 证据边界\n")
    if not any(r["phase"] == "scheduler.select" for r in hosts + [r for r in vllm_hosts if vllm_observation(r)]):
        print("- 缺少逐轮选中目标请求的调度记录。")
    if any(r["phase"].startswith("pd.") for r in hosts):
        print("- P、D 各取本机时钟。两端队列区间包含等待和本地处理，单凭这些区间无法分离链路传输时间。")
    if devices:
        print(f"- 有 {len(devices)} 条与此请求关联的设备记录，覆盖 {len({r['clock'] for r in devices})} 个设备时钟。")
        for (clock, role, rank, scope), observations in groups(devices, lambda r: (
                r["clock"], event_role(r), rank_name(r), r["scope"])).items():
            sample = observations[0]
            location = " / ".join(dict.fromkeys(v for v in (role, rank, clock) if v))
            batches = {(r.get("step"), r.get("batch")) for r in observations if step_id(r) is not None}
            work = f"，有 {len(batches)} 组 step / batch 标记" if batches else ""
            tag = "，".join(f"{key}={sample[key]}" for key in ("step", "batch") if key in sample)
            print(f"- {location} 的{SCOPES[scope]}设备记录共 {len(observations)} 条{work}。"
                  f"示例 {tag} {sample.get('boundary') or sample['name']} 用时 {elapsed(duration(sample))}。"
                  f"（{ref(sample)}）")
    else:
        print("- 缺少与这条请求关联的设备执行区间。")
    shared_trace = len(rows) - len(attributed)
    if shared_trace:
        print(f"- 另有 {shared_trace} 条同 trace 事件，其请求归属待证。")
    print(f"- 同一组文件运行 `timeline.py show` 可查看全部 {len(rows)} 条事件的时钟、轮次与原始来源。")
