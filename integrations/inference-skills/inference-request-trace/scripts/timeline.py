"""Inspect a client window, one request, or a pair of corresponding observations."""

import argparse
import json
import statistics
from collections import Counter, defaultdict
from pathlib import Path


SCOPES = {"request": "请求", "batch": "所在批次", "trace": "同 trace，归属待证"}

# These keys have fixed boundaries in the bundled probe or the event contract.
# Other adapters can opt into comparison by supplying an identical boundary.
BOUNDARIES = {
    "client.total": "客户端发起 HTTP → 读到 SSE [DONE]",
    "client.headers": "客户端发起 HTTP → 读到响应头",
    "client.first_response_frame": "客户端发起 HTTP → 读到首个可归属的 SSE 数据帧",
    "client.first_nonempty_choices": "客户端发起 HTTP → 读到首个含非空 OpenAI choices 数组的 SSE 数据帧",
    "client.first_content": "客户端发起 HTTP → 读到首个非空正文块",
    "client.first_reasoning": "客户端发起 HTTP → 读到首个非空推理块",
    "client.first_tool_call": "客户端发起 HTTP → 读到首个工具调用增量",
    "client.first_generated": "客户端发起 HTTP → SSE 计数首次报告生成 token",
    "client.first_native_text": "客户端发起 HTTP → 读到首个非空原生 text 变化",
    "client.stream": "客户端读到首个 → 最后一个含输出的 SSE 块",
    "queue.initial": "初次进入调度等待队列 → 第一次被选中",
    "scheduler.select": "一次调度函数进入 → 返回批次决策（主机）",
    "device.forward": "该步设备端 forward 开始 → 最后一个依赖完成",
}

PD_CLIENT_BOUNDARIES = {
    "client.total": "Decode HTTP dispatch to SSE [DONE]",
    "client.headers": "Decode HTTP dispatch to response headers",
    "client.first_native_text": "Decode HTTP dispatch to first nonempty text",
    "client.first_generated": "Decode HTTP dispatch to first reported token count",
    "client.pd_fanout_total": "First P/D dispatch to Decode SSE [DONE]",
    "client.pd_fanout_first_text": "First P/D dispatch to Decode first nonempty text",
    "client.pd_fanout_first_generated": "First P/D dispatch to Decode first reported token count",
    "client.stream": "First to last native SSE frame with an increase in cumulative completion tokens",
    "client.last_count_to_done": "Last increasing completion count to Decode SSE [DONE]",
    "client.chunk": "Decode native SSE frame",
}


def label(value, field):
    if not isinstance(value, str) or not value.strip() or not value.isprintable():
        raise ValueError(f"{field} 应为可打印的非空字符串")
    return value


def integer(value, field):
    if type(value) is not int or value < 0:
        raise ValueError(f"{field} 应为非负整数")
    return value


def normalize(row):
    if not isinstance(row, dict):
        raise ValueError("需要 JSON 对象")
    for field in ("clock", "phase", "name", "scope", "source"):
        label(row.get(field), field)
    scope = row["scope"]
    if scope not in SCOPES:
        raise ValueError(f"未知 scope {scope}")
    if scope == "batch":
        ids = row.get("request_ids")
        if not isinstance(ids, list) or not ids:
            raise ValueError("batch 行需要由成员证据得出的 request_ids")
        for member in ids:
            label(member, "request_ids[]")
        if len(set(ids)) != len(ids) or "request_id" in row:
            raise ValueError("batch 行的成员标记应唯一，使用 request_ids")
        if "batch" not in row and "step" not in row:
            raise ValueError("batch 行需要 batch 或 step 标记")
        if "batch_size" in row and integer(row["batch_size"], "batch_size") < len(ids):
            raise ValueError("batch_size 少于列出的请求成员数")
    else:
        label(row.get("request_id"), "request_id")
        if "request_ids" in row:
            raise ValueError("request / trace 行使用单个 request_id")
    if row.get("bootstrap_room") is None:
        row.pop("bootstrap_room", None)
    for field in ("step", "batch", "rank", "dp_rank", "pp_rank", "bootstrap_room", "lane", "mode", "reason"):
        if field in row and type(row[field]) is not int:
            label(row[field], field)
    if "role" in row:
        label(row["role"], "role")
    for field in ("batch_size", "scheduled_tokens", "accepted_tokens", "output_tokens", "interval_index",
                  "dropped_events", "pending_results", "captured_steps", "linked_results",
                  "missing_selection_steps", "missing_worker_steps", "unselected_cycles",
                  "first_frame_ns", "last_frame_ns", "attributable_frame_count"):
        if field in row:
            integer(row[field], field)
    if "output_tokens_delta" in row and type(row["output_tokens_delta"]) is not int:
        raise ValueError("output_tokens_delta 应为整数")
    if "stream_complete" in row and type(row["stream_complete"]) is not bool:
        raise ValueError("stream_complete 应为布尔值")
    if "boundary" in row:
        label(row["boundary"], "boundary")
    if "duration_ns" in row:
        if "start_ns" in row or "end_ns" in row:
            raise ValueError("仅时长行与起止区间需要分开记录")
        integer(row["duration_ns"], "duration_ns")
    else:
        start = integer(row.get("start_ns"), "start_ns")
        end = integer(row.get("end_ns"), "end_ns")
        if end < start:
            raise ValueError("end_ns 早于 start_ns")
    return row


def iter_rows(files):
    paths = [Path(path).resolve() for path in files]
    if len(paths) != len(set(paths)):
        raise ValueError("同一个输入文件被重复指定，会重复计入观测")
    counts = Counter(p.name for p in paths)
    for path in paths:
        display = path.name if counts[path.name] == 1 else str(path)
        with path.open(encoding="utf-8-sig") as stream:
            for line_num, line in enumerate(stream, 1):
                if not line.strip():
                    continue
                try:
                    row = normalize(json.loads(line))
                except ValueError as exc:
                    raise ValueError(f"{path}:{line_num}  {exc}") from exc
                row["_location"] = f"{display}:{line_num}"
                yield row


def read_rows(files, request_id):
    result = []
    for row in iter_rows(files):
        ids = row["request_ids"] if row["scope"] == "batch" else (row["request_id"],)
        if request_id in ids:
            result.append(row)
    if not result:
        raise ValueError(f"没有与请求 {request_id} 关联的事件")
    rooms = {str(r["bootstrap_room"]) for r in result if r["scope"] != "trace" and "bootstrap_room" in r}
    if len(rooms) > 1:
        raise ValueError("目标 RID 出现多个 bootstrap room，请按实验和 room 分开输入")
    return result


def duration(row):
    if "duration_ns" in row:
        return row["duration_ns"]
    return row["end_ns"] - row["start_ns"]


def event_role(row):
    if "role" in row:
        return row["role"]
    # Older P/D client exports identify the consumer endpoint in the source.
    if row["phase"].startswith("client.") and "bootstrap_room" in row and row["source"].endswith(" decode"):
        return "decode"
    return ""


def client_stream_key(row):
    if row["scope"] == "request" and row["phase"].startswith("client."):
        return row["request_id"], row["clock"], event_role(row), row.get("lane", "")
    return None


def incomplete_client_streams(rows):
    incomplete = {}
    for row in rows:
        if row["phase"] == "client.incomplete" or row.get("stream_complete") is False:
            key = client_stream_key(row)
            if key is not None and (key not in incomplete or row["phase"] == "client.incomplete"):
                incomplete[key] = row
    return incomplete


def default_boundary(row):
    if (event_role(row) == "decode" and "bootstrap_room" in row and row["source"].endswith(" decode")
            and row["phase"] in PD_CLIENT_BOUNDARIES):
        return PD_CLIENT_BOUNDARIES[row["phase"]]
    return BOUNDARIES.get(row["phase"])


def custom_boundary(row):
    return "boundary" in row and row["boundary"] != default_boundary(row)


def details(row, incomplete=False):
    parts = [SCOPES[row["scope"]]]
    if incomplete:
        parts.append("SSE 流未完成")
    for field in ("batch", "step", "interval_index", "mode", "batch_size", "scheduled_tokens",
                  "accepted_tokens", "output_tokens", "output_tokens_delta", "graph_flag", "scheduler_step", "prior_result_step",
                  "rank", "dp_rank", "pp_rank", "role", "bootstrap_room", "last_chunk", "first_frame_ns",
                  "last_frame_ns", "attributable_frame_count", "timing_source",
                  "transfer_total_bytes", "lane", "reason", "unselected_cycles", "dropped_events",
                  "pending_results", "captured_steps", "linked_results", "missing_selection_steps", "missing_worker_steps",
                  "missing_role_events", "worker_forward_observed"):
        if field in row:
            parts.append(f"{field}={row[field]}")
    return " · ".join(parts)


def emit_timeline(rows, request_id):
    print(f"请求 {request_id}  |  {len(rows)} 条记录，时间单位 ms")
    incomplete = incomplete_client_streams(rows)
    lanes = defaultdict(list)
    measurements = []
    for row in rows:
        if "start_ns" in row:
            lanes[row["clock"]].append(row)
        else:
            measurements.append(row)
    for clock, events in lanes.items():
        events.sort(key=lambda row: (row["start_ns"], -row["end_ns"]))
        origin = events[0]["start_ns"]
        print(f"\n{clock}  |  +0 为该时钟最早的相关采样点")
        for row in events:
            start = (row["start_ns"] - origin) / 1e6
            end = (row["end_ns"] - origin) / 1e6
            name = row.get("boundary") or (BOUNDARIES.get(row["phase"], row["name"])
                                           if row["source"] == "probe.py" else row["name"])
            description = details(row, client_stream_key(row) in incomplete)
            print(f"  +{start:.3f} → +{end:.3f}  {duration(row) / 1e6:.3f} ms"
                  f"  {name}  [{description}]  {row.get('_location', '')} {row['source']}")
    if measurements:
        print("\n只有时长的观测  |  时间线位置未知")
        for row in measurements:
            description = details(row, client_stream_key(row) in incomplete)
            print(f"  {duration(row) / 1e6:.3f} ms  {row.get('boundary') or row['name']}"
                  f"  [{description} · {row['clock']}]  {row.get('_location', '')} {row['source']}")


def comparable_groups(rows, incomplete=None):
    if incomplete is None:
        incomplete = incomplete_client_streams(rows)
    groups = defaultdict(list)
    for row in rows:
        phase = row["phase"]
        boundary = row.get("boundary") or default_boundary(row)
        if not boundary or row["scope"] == "trace" or phase in ("native.span", "client.chunk"):
            continue
        if client_stream_key(row) in incomplete:
            continue
        dimensions = ("rank", "dp_rank", "pp_rank")
        work = tuple(str(row.get(field, "?")) for field in ("batch_size", "scheduled_tokens")
                     if row["scope"] == "batch")
        key = (phase, boundary, row["scope"], *(str(row.get(field, "")) for field in dimensions),
               event_role(row), str(row.get("lane", "")), str(row.get("mode", "")), work)
        groups[key].append(row)
    return groups


def value_text(value, rows):
    return "—" if value is None else f"{value:.3f} (n={len(rows)})"


def emit_comparison(left, right):
    incomplete_left = incomplete_client_streams(left)
    incomplete_right = incomplete_client_streams(right)
    a, b = comparable_groups(left, incomplete_left), comparable_groups(right, incomplete_right)
    print("A 为目标框架，B 为参考框架。显示所选请求内各阶段的单次时长中位数，Δ = A − B。")
    print("批区间按调度模式、批大小和整批调度 token 数分组，? 表示未记录。模式或批大小缺测时仅展示观测值。"
          "两侧均缺少 token 数时，工作量是否相等仍需核对。")
    for side, incomplete in (("A", incomplete_left), ("B", incomplete_right)):
        for (_, clock, role, lane), row in incomplete.items():
            location = " / ".join(str(value) for value in (role, clock, lane) if value != "")
            print(f"{side} 的 SSE 流未完成。该流的客户端时长仅供单侧诊断。"
                  f"（{location}，{row.get('_location', row['source'])}）")
    count = 0
    for key in sorted(a.keys() | b.keys()):
        phase, boundary, scope, rank, dp_rank, pp_rank, role, lane, mode, work = key
        values = []
        for rows in (a.get(key, []), b.get(key, [])):
            if not rows or len({r["clock"] for r in rows}) != 1:
                values.append(None)
            else:
                values.append(statistics.median(duration(r) for r in rows) / 1e6)
        left_ms, right_ms = values
        delta = "—"
        if left_ms is not None and right_ms is not None:
            if work and work[0] == "?":
                delta = "—（批大小缺测）"
            elif work and mode.casefold() in ("", "unknown", "?"):
                delta = "—（调度模式缺测）"
            elif work and work[1] == "?" and mode != "decode":
                delta = "—（整批调度 token 数缺测）"
            else:
                delta = f"{left_ms - right_ms:+.3f}"
                count += 1
        dims = [SCOPES[scope]]
        if mode:
            dims.append(mode)
        dims.extend(f"{name}={value}" for name, value in (("rank", rank), ("dp_rank", dp_rank),
                    ("pp_rank", pp_rank), ("role", role), ("lane", lane)) if value)
        if work:
            dims.extend((f"batch_size={work[0]}", f"scheduled_tokens={work[1]}"))
            if mode == "decode" and work[1] == "?":
                dims.append("仅同批大小的阶段耗时，token 工作量待核")
        print(f"  {phase} [{' · '.join(dims)}]  A {value_text(left_ms, a.get(key, []))}"
              f"  B {value_text(right_ms, b.get(key, []))}  Δ {delta} ms  |  {boundary}")
        for side, rows in (("A", a.get(key, [])), ("B", b.get(key, []))):
            clocks = {r["clock"] for r in rows}
            if len(clocks) > 1:
                print(f"    {side} 的 {len(rows)} 条记录来自 {len(clocks)} 个时钟，请按 rank / lane 拆分。")
    if not count:
        print("没有可直接计算差值的阶段。请核实两个版本的边界、归属及采集粒度。")


def client_window(rows, *, first_phase=None, expected=None, at_ns=None, pd_fanout=False):
    """One completed client cohort. Retain endpoints only, not a copy of every frame."""
    prefix = "client.pd_fanout_" if pd_fanout else "client."
    total_phase = prefix + "total"
    if first_phase is None:
        first_phase = prefix + ("first_generated" if pd_fanout else "first_response_frame")
    if not first_phase.startswith(prefix + "first_"):
        raise ValueError(f"首事件应选用 {prefix}first_* 阶段")
    totals, firsts, rooms = {}, {}, {}
    streams, boundaries = set(), {}
    for row in rows:
        key = client_stream_key(row)
        if key is None:
            continue
        rid, clock, role, lane = key
        phase = row["phase"]
        if phase == "client.incomplete" or row.get("stream_complete") is False:
            raise ValueError(f"{rid} 流未完成，无法计算完整窗口")
        streams.add((clock, role, lane))
        if len(streams) > 1:
            raise ValueError("需使用同一客户端时钟、角色和 lane")
        # Count a RID even if the export contains only a header or chunk.
        room = rooms.setdefault(rid, None)
        if "bootstrap_room" in row:
            if room is not None and room != row["bootstrap_room"]:
                raise ValueError(f"{rid} 出现多个 bootstrap room")
            rooms[rid] = row["bootstrap_room"]
        if phase not in (total_phase, first_phase):
            continue
        boundary = row.get("boundary", default_boundary(row))
        if not boundary or boundaries.setdefault(phase, boundary) != boundary:
            raise ValueError(f"{phase} 边界缺失或混用")
        target = totals if phase == total_phase else firsts
        if rid in target or "duration_ns" in row:
            raise ValueError(f"{rid} 需要唯一、有起止时间的 {phase}")
        target[rid] = (row["start_ns"], row["end_ns"])

    n = len(totals)
    if not n or len(rooms) != n or (expected is not None and n != expected):
        raise ValueError(f"客户端 RID 数 {len(rooms)}，完整区间 {n}，期望 {expected}")
    for rid, (start, first) in firsts.items():
        if start != totals[rid][0] or first > totals[rid][1]:
            raise ValueError(f"{rid} 首事件与 {total_phase} 起点或范围不符")
    origin = min(start for start, _ in totals.values())
    last = max(start for start, _ in totals.values())
    end = max(stop for _, stop in totals.values())
    wall = end - origin
    clock, role, lane = streams.pop()
    # Only a fully observed cohort supports the post-first interval average.
    after_first = None
    if wall and len(firsts) == n:
        after_first = sum(stop - firsts[r][1] for r, (_, stop) in totals.items()) / wall
    result = dict(clock=clock, role=role, lane=lane, boundaries=boundaries, requests=n,
                  expected=expected, first_phase=first_phase, first_observed=len(firsts),
                  wall_ns=wall, issue_span_ns=last - origin, drain_ns=end - last,
                  issue_rate_rps=(n - 1) * 1e9 / (last - origin) if last > origin else None,
                  mean_inflight=sum(b - a for a, b in totals.values()) / wall if wall else None,
                  mean_after_first=after_first,
                  last_issued=sorted(r for r, (a, _) in totals.items() if a == last),
                  last_finished=sorted(r for r, (_, b) in totals.items() if b == end))
    if at_ns is not None:
        stamp = origin + integer(at_ns, "at_ns")
        pending = {r for r, (a, b) in totals.items() if a <= stamp < b}
        result["snapshot"] = dict(offset_ns=at_ns, pending=len(pending),
                                  not_issued=sum(a > stamp for a, _ in totals.values()),
                                  completed=sum(b <= stamp for _, b in totals.values()),
                                  waiting_first=sum(firsts[r][1] > stamp for r in pending & firsts.keys()),
                                  first_unknown=len(pending - firsts.keys()))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    for mode, help_text in (("brief", "用中文解读一条请求"), ("show", "打印所有命中请求的实测事件")):
        view = modes.add_parser(mode, help=help_text)
        view.add_argument("files", nargs="+")
        view.add_argument("--request-id", required=True)
    compare = modes.add_parser("compare", help="比较已确认同口径的阶段")
    for side in ("left", "right"):
        compare.add_argument(f"--{side}", required=True, nargs="+")
        compare.add_argument(f"--{side}-id", required=True)
    window = modes.add_parser("window", help="汇总同一客户端发压窗口和排空时间")
    window.add_argument("files", nargs="+")
    window.add_argument("--expected", type=int, help="该窗口应含的请求数")
    window.add_argument("--at-ns", type=int, help="从首次发出起算的快照偏移，单位纳秒")
    window.add_argument("--first-phase", help="首事件的阶段键，须与时间窗口同起点")
    window.add_argument("--pd-wave", type=int, help="直接读取 pd_workload 的指定正式波次，从两路最早派发计时")
    args = parser.parse_args()
    try:
        if args.mode == "window":
            if args.pd_wave is None:
                rows = iter_rows(args.files)
            else:
                from pd_client_timeline import decode_events
                if len(args.files) != 1:
                    raise ValueError("--pd-wave 只接受一份 pd_workload 原件")
                rows = (normalize(row) for row in decode_events(Path(args.files[0]), wave=args.pd_wave))
            result = client_window(rows, first_phase=args.first_phase, expected=args.expected,
                                   at_ns=args.at_ns, pd_fanout=args.pd_wave is not None)
            print(json.dumps(result, ensure_ascii=False))
        elif args.mode == "brief":
            from brief import emit_brief
            emit_brief(read_rows(args.files, args.request_id), args.request_id)
        elif args.mode == "show":
            emit_timeline(read_rows(args.files, args.request_id), args.request_id)
        else:
            emit_comparison(read_rows(args.left, args.left_id),
                            read_rows(args.right, args.right_id))
    except (OSError, ValueError, KeyError, TypeError) as exc:
        parser.exit(2, f"error: {exc}\n")


if __name__ == "__main__":
    main()
