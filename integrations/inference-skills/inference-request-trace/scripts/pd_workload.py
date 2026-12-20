"""Replay a native SGLang /generate request against a fixed prefill/decode pair."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import http.client
import json
import math
import random
import re
from pathlib import Path
from threading import Barrier
from time import perf_counter_ns
from urllib import error, parse, request
from uuid import uuid4


def digest(value):
    raw = json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    return hashlib.sha256(raw.encode()).hexdigest()


def trace_targets(value):
    targets = {}
    for item in value.split(","):
        raw, _, rid = item.partition("=")
        if (len(targets) >= 64 or not re.fullmatch(r"[0-9]{1,19}", raw) or int(raw) >= 2**63
                or not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", rid)
                or int(raw) in targets or rid in targets.values()):
            raise argparse.ArgumentTypeError("expected 1-64 unique decimal room=RID pairs")
        targets[int(raw)] = rid
    return targets


def sse(response):
    parts = []
    event = b""
    for raw in response:
        line = raw.rstrip(b"\r\n")
        if not line:
            if parts:
                yield perf_counter_ns(), event, b"\n".join(parts)
            parts, event = [], b""
            continue
        key, _, value = line.partition(b":")
        if key == b"data":
            parts.append(value.removeprefix(b" "))
        elif key == b"event":
            event = value.strip()
    raise ValueError("stream ended before complete [DONE]")


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def role_post(url, body, rid, barrier, timeout):
    result = {"frames": [], "ok": False}
    try:
        req = request.Request(url, data=body, headers={
            "Content-Type": "application/json", "Accept": "text/event-stream", "X-Request-ID": rid,
        })
        opener = request.build_opener(request.ProxyHandler({}), NoRedirect())
    except BaseException:
        barrier.abort()
        raise
    barrier.wait()
    result["dispatch_ns"] = perf_counter_ns()
    try:
        with opener.open(req, timeout=timeout) as response:
            result["headers_ns"] = perf_counter_ns()
            if response.headers.get_content_type() != "text/event-stream":
                raise ValueError("expected text/event-stream")
            previous_count = 0
            for observed, event, raw in sse(response):
                if event == b"error":
                    raise ValueError("SSE error event")
                if raw.strip() == b"[DONE]":
                    result["done_ns"] = observed
                    break
                item = json.loads(raw)
                meta = item.get("meta_info", {}) if isinstance(item, dict) else {}
                if not isinstance(meta, dict) or meta.get("id") != rid or "error" in item:
                    raise ValueError("native error or mismatched response RID")
                if "finish" in result:
                    raise ValueError("native stream continued after its terminal frame")
                frame = {"at_ns": observed}
                for field in ("prompt_tokens", "completion_tokens", "cached_tokens"):
                    value = meta.get(field)
                    if field in meta and (type(value) is not int or value < 0):
                        raise ValueError("invalid native token count")
                    if type(value) is int and value >= 0:
                        result[field] = value
                        if field == "completion_tokens":
                            frame[field] = value
                            if value < previous_count:
                                raise ValueError("decreasing cumulative completion count")
                            if value > previous_count:
                                result.setdefault("first_count_ns", observed)
                                result.setdefault("first_count", value)
                                result["last_count_ns"] = observed
                            previous_count = value
                if isinstance(item.get("text"), str) and item["text"]:
                    result.setdefault("first_text_ns", observed)
                result["frames"].append(frame)
                reason = meta.get("finish_reason")
                if reason is not None:
                    kind = reason.get("type") if isinstance(reason, dict) else reason
                    if kind not in ("length", "stop"):
                        raise ValueError("unsuccessful finish reason")
                    result["finish"] = kind
                    if kind == "length" and isinstance(reason, dict) and "length" in reason:
                        length = reason["length"]
                        if type(length) is not int or length < 0:
                            raise ValueError("invalid native finish length")
                        result["finish_length"] = length
                    ids = item.get("output_ids")
                    if (isinstance(ids, list) and ids and len(ids) == meta.get("completion_tokens")
                            and all(type(token) is int and token >= 0 for token in ids)):
                        result["output_ids_sha256"] = digest(ids)
                    if isinstance(item.get("text"), str):
                        result["terminal_frame_text_sha256"] = digest(item["text"])
        if "finish" not in result:
            raise ValueError("missing terminal finish reason")
        result["ok"] = True
    except error.HTTPError as exc:
        result["error"] = f"HTTP {exc.code}"
    except (OSError, http.client.HTTPException, ValueError, TypeError, AttributeError) as exc:
        result["error"] = str(exc) if type(exc) is ValueError else type(exc).__name__
    result["return_ns"] = perf_counter_ns()
    return result


def valid_decode_completion(role, maximum):
    count = role.get("completion_tokens")
    # A finish-only frame can follow a prior count that already reached the known limit.
    terminal_count = role["frames"][-1].get("completion_tokens", role.get("finish_length", maximum))
    finish_length = role.get("finish_length", count)
    return (type(maximum) is int and maximum > 0 and type(count) is int
            and 0 <= count <= maximum and count == terminal_count
            and type(finish_length) is int and finish_length == count)


def run_wave(args, pool, spec, first_room, width, phase, wave):
    barrier = Barrier(2 * width)
    requests = []
    for slot in range(width):
        room = first_room + slot
        rid = args.trace_targets.get(room) or f"{args.rid_prefix}-{room}"
        payload = dict(spec)
        if args.input_tokens:
            # Same-shape warmups replay the corresponding measured input set.
            input_phase, input_wave = ("measured", wave % args.waves) if phase == "matched_warmup" else (phase, wave)
            rng = random.Random(f"{args.seed}-{input_phase}-{input_wave}-{slot}")
            payload.pop("text", None)
            payload["input_ids"] = [rng.randrange(1000, 10000) for _ in range(args.input_tokens)]
        input_value = payload.get("input_ids", payload.get("text"))
        request_sha256 = digest(payload)
        payload.update(rid=rid, bootstrap_host=args.bootstrap_host, bootstrap_port=args.bootstrap_port,
                       bootstrap_room=room, stream=True)
        body = json.dumps(payload, ensure_ascii=False).encode()
        pair = {"phase": phase, "wave": wave, "slot": slot, "rid": rid, "room": room,
                "input_sha256": digest(input_value), "request_sha256_without_routing": request_sha256,
                "client_concurrency": width, "synthetic_input_seed": args.seed if args.input_tokens else None,
                "server_mode_declared": args.server_mode,
                "requested_output_tokens": spec["sampling_params"]["max_new_tokens"],
                "require_exact_output_tokens": args.require_exact_output_tokens}
        if args.server_mode == "instrumented":
            pair["matches_configured_trace_room"] = room in args.trace_targets
        requests.append((pair, rid, body, len(input_value) if isinstance(input_value, list) else None))
    pairs = []
    try:
        for pair, rid, body, expected_input in requests:
            p = pool.submit(role_post, args.prefill, body, rid, barrier, args.timeout)
            d = pool.submit(role_post, args.decode, body, rid, barrier, args.timeout)
            pairs.append((pair, p, d, expected_input))
    except BaseException:
        barrier.abort()
        raise
    for row, p, d, expected_input in pairs:
        prefill, decode = p.result(), d.result()
        row.update(prefill=prefill, decode=decode)
        start = min(prefill["dispatch_ns"], decode["dispatch_ns"])
        row["fanout_skew_ms"] = abs(prefill["dispatch_ns"] - decode["dispatch_ns"]) / 1e6
        row["ok"] = (prefill["ok"] and decode["ok"] and decode.get("prompt_tokens", 0) > 0
                     and prefill.get("prompt_tokens", decode["prompt_tokens"]) == decode["prompt_tokens"]
                     and (expected_input is None or decode["prompt_tokens"] == expected_input)
                     and valid_decode_completion(decode, row["requested_output_tokens"]))
        row["output_length_matches_request"] = (row["ok"]
                                                 and decode["completion_tokens"] == row["requested_output_tokens"])
        for key in ("done", "first_text", "first_count"):
            if f"{key}_ns" in decode:
                row[f"{key}_ms"] = (decode[f"{key}_ns"] - start) / 1e6
        if row["ok"] and "last_count_ns" in decode:
            row["client_last_count_to_done_ms"] = (decode["done_ns"] - decode["last_count_ns"]) / 1e6
        # A coalesced first count cannot locate the receipt of token 1.
        if row["ok"] and decode.get("first_count") == 1 and decode["completion_tokens"] > 1:
            row["client_count_tpot_ms"] = ((decode["last_count_ns"] - decode["first_count_ns"])
                                           / 1e6 / (decode["completion_tokens"] - 1))
        yield row


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prefill", required=True, help="Full P /generate URL")
    parser.add_argument("--decode", required=True, help="Full D /generate URL")
    parser.add_argument("--bootstrap-host", required=True, help="Prefill bootstrap address reachable by decode")
    parser.add_argument("--bootstrap-port", type=int, required=True)
    parser.add_argument("--request", type=Path, required=True, help="Single text or input_ids native request JSON")
    parser.add_argument("--require-exact-output-tokens", action="store_true",
                        help="Require Decode to generate exactly sampling_params.max_new_tokens")
    parser.add_argument("--room-base", type=int, required=True, help="First unused room in caller-reserved range")
    parser.add_argument("--rid-prefix", default="pd-trace")
    parser.add_argument("--server-mode", choices=("instrumented", "original"), required=True,
                        help="Explicit operator declaration about both loaded scheduler sources")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--trace-room", type=int, help="Room configured at instrumented service startup")
    group.add_argument("--trace-targets", type=trace_targets,
                       help="Exact room=RID pairs configured at both P/D services, comma-separated")
    parser.add_argument("--target-rid", help="Use this RID for the configured trace room")
    parser.add_argument("--concurrency", type=int, default=1, help="Client logical requests released in one burst")
    parser.add_argument("--waves", type=int, default=1)
    parser.add_argument("--warmup", type=int, default=0, help="Serial warmup count before measured bursts")
    parser.add_argument("--warmup-waves", type=int, default=0,
                        help="Unmeasured bursts at the measured concurrency, replaying its inputs in order")
    parser.add_argument("--input-tokens", type=int, help="Replace input with deterministic synthetic token IDs")
    parser.add_argument("--seed", type=int, default=271828)
    parser.add_argument("--timeout", type=float, default=240, help="Per-socket timeout in seconds")
    parser.add_argument("--out", required=True, type=Path, help="New JSONL result file")
    args = parser.parse_args()
    try:
        spec = json.loads(args.request.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError, UnicodeError):
        parser.error("could not load UTF-8 request JSON")
    if not isinstance(spec, dict):
        parser.error("expected a single native request object")
    ids = spec.get("input_ids")
    has_ids = isinstance(ids, list) and bool(ids) and all(type(n) is int and n >= 0 for n in ids)
    has_text = isinstance(spec.get("text"), str)
    if (has_text + has_ids != 1 or ("text" in spec and not has_text) or ("input_ids" in spec and not has_ids)
            or "input_embeds" in spec or "rid" in spec or any(k.startswith("bootstrap_") for k in spec)):
        parser.error("supply a single input without RID or bootstrap fields")
    sampling = spec.get("sampling_params", {})
    if not isinstance(sampling, dict):
        parser.error("sampling_params must be a JSON object")
    out_len = sampling.get("max_new_tokens")
    if (type(out_len) is not int or out_len < 1 or type(sampling.get("n", 1)) is not int
            or sampling.get("n", 1) != 1):
        parser.error("request requires explicit positive max_new_tokens and n=1")
    if not (1 <= args.concurrency <= 256 and args.waves > 0 and args.warmup >= 0 and args.warmup_waves >= 0
            and math.isfinite(args.timeout) and args.timeout > 0
            and 1 <= args.bootstrap_port <= 65535 and (args.input_tokens is None or args.input_tokens > 0)):
        parser.error("invalid workload dimensions")
    for url in (args.prefill, args.decode):
        u = parse.urlsplit(url)
        if (u.scheme not in ("http", "https") or not u.hostname or u.username is not None
                or u.path != "/generate" or u.query or u.fragment):
            parser.error("endpoints must be full native /generate URLs")
    if (args.server_mode == "instrumented") != (args.trace_room is not None or args.trace_targets is not None):
        parser.error("specify --trace-room or --trace-targets exactly when using instrumented services")
    if args.target_rid and args.trace_room is None:
        parser.error("--target-rid requires --trace-room")
    if not all(re.fullmatch(r"[A-Za-z0-9_.-]{1,100}", v) for v in (args.rid_prefix, args.target_rid or "unused")):
        parser.error("invalid request ID")
    first_measured = args.room_base + args.warmup + args.concurrency * args.warmup_waves
    end_room = first_measured + args.concurrency * args.waves
    if args.trace_targets is None:
        args.trace_targets = {args.trace_room: args.target_rid} if args.trace_room is not None else {}
    if (args.room_base < 1 or end_room > 2**63 or any(not 1 <= room < 2**63 for room in args.trace_targets)
            or any(args.room_base <= room < first_measured for room in args.trace_targets)):
        parser.error("invalid signed-64-bit room range or configured trace room consumed during warmup")
    # A target alias must not duplicate the automatic RID of another room in this run.
    for room, rid in args.trace_targets.items():
        if rid and args.room_base <= room < end_room and rid.startswith(args.rid_prefix + "-"):
            suffix = rid[len(args.rid_prefix) + 1:]
            if suffix.isdecimal() and str(int(suffix)) == suffix:
                other = int(suffix)
                if (args.room_base <= other < end_room and other != room
                        and not args.trace_targets.get(other)):
                    parser.error("target RID collides with another request in this workload")
    with args.out.open("x", encoding="utf-8", newline="\n") as output, ThreadPoolExecutor(2 * args.concurrency) as pool:
        # Local provenance only. Repeated invocations can reuse the same room range.
        capture_id = uuid4().hex
        room = args.room_base
        phases = (("warmup", args.warmup, 1), ("matched_warmup", args.warmup_waves, args.concurrency),
                  ("measured", args.waves, args.concurrency))
        for phase, waves, width in phases:
            for wave in range(waves):
                rows = list(run_wave(args, pool, spec, room, width, phase, wave))
                start = min(min(r[k]["dispatch_ns"] for k in ("prefill", "decode")) for r in rows)
                stop = max((r["decode"].get("done_ns") or r["decode"]["return_ns"]) for r in rows)
                accepted = [r for r in rows if r["ok"]
                            and (not args.require_exact_output_tokens or r["output_length_matches_request"])]
                tokens = sum(r["decode"]["completion_tokens"] for r in accepted)
                for row in rows:
                    row["capture_id"] = capture_id
                    print(json.dumps(row, separators=(",", ":")), file=output)
                output.flush()
                print(json.dumps({"capture_id": capture_id, "phase": phase, "wave": wave,
                                  "requested": width, "ok": sum(r["ok"] for r in rows),
                                  "accepted": len(accepted), "first_room": room, "last_room": room + width - 1,
                                  "dispatch_to_last_decode_s": (stop - start) / 1e9,
                                  "successful_output_tok_s": tokens * 1e9 / (stop - start) if stop > start else None}), flush=True)
                room += width
                if len(accepted) != width:
                    return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
