"""Convert one confirmed inference trace from Jaeger query JSON or OTLP JSON."""

import argparse
from collections import defaultdict
from decimal import Decimal, DecimalException, InvalidOperation
import hashlib
import json
from pathlib import Path
import re
import sys


# OutputProcessor.do_tracing writes these six duration attributes in seconds.
# Only inspect them on vLLM's llm_request span. They have no start timestamps.
VLLM_DURATION = {
    "gen_ai.latency.time_in_queue": "queue",
    "gen_ai.latency.time_to_first_token": "ttft",
    "gen_ai.latency.time_in_model_prefill": "prefill",
    "gen_ai.latency.time_in_model_decode": "decode",
    "gen_ai.latency.time_in_model_inference": "inference",
    "gen_ai.latency.e2e": "e2e",
}
SECRET = re.compile(
    r"(?i)(?:\b(?:bearer|basic)\s+|\bsk-[a-z0-9_-]{8,}|hf_[a-z0-9]{8,}|gh[pousr]_[a-z0-9]{8,}"
    r"|github_pat_|(?:AKIA|ASIA)[0-9A-Z]{16}|eyJ[\w-]+\."
    r"|\b(?:authorization|api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*\S)"
)
SGL_THREAD = re.compile(
    r"(?P<thread>[A-Za-z0-9_.-]+)\s*(?P<ranks>(?:\[(?:TP|PP|DP) [0-9]+\]\s*)*)"
    r"\(host:(?P<host>[a-zA-Z0-9_-]+) \| pid:(?P<pid>[0-9]+)\)"
)
PRODUCER_KEYS = ("host.id", "host.name", "host_id", "process.pid", "pid", "service.instance.id")
# req_time_stats.RequestStage markers nested under a trace.py thread span use
# that thread's host timestamps, even when async export pools several hosts.
SGL_THREAD_STAGES = {
    "tokenize", "api_server_dispatch", "dpc_dispatch", "request_process",
    "prefill_waiting", "decode_forward", "decode_loop", "prefill_forward", "chunked_prefill",
    "mm_encode", "prefill_prepare", "prefill_bootstrap", "prefill_transfer_kv_cache",
    "decode_prepare", "decode_bootstrap", "decode_waiting", "decode_transferred",
    "decode_fake_output", "spec_draft", "run_batch_cpu",
}


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:16]


def span_name(value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("Selected span has no operation name")
    value = value.strip()
    # SGLang's root label ends in a caller-controlled request ID prefix.
    match = re.fullmatch(r"((?:prefill |decode )?Req) \S+", value, re.I)
    if match:
        return match[1] + " <id>"
    thread = SGL_THREAD.fullmatch(value)
    if thread and not SECRET.search(thread["thread"]):
        return " ".join((thread["thread"] + " " + thread["ranks"]).split())
    if (not SECRET.search(value) and len(value) <= 120
            and re.fullmatch(r"[A-Za-z0-9_./:()\[\] -]+", value)
            and not re.search(r"(?:[A-Za-z0-9_-]{40}|\s\S+\s\S+\s\S+)", value)):
        return value
    return "redacted-span-" + digest(value)


def parse_id(value, lengths):
    if isinstance(value, str) and len(value) in lengths and re.fullmatch("[a-fA-F0-9]+", value):
        if int(value, 16):
            return value.lower().zfill(max(lengths))
    return None


def uint(value, field):
    if isinstance(value, str) and re.fullmatch("[0-9]{1,20}", value):
        value = int(value)
    if type(value) is not int or not 0 <= value < 2**64:
        raise ValueError(f"Selected span has invalid {field}")
    return value


def load_documents(path):
    # File exporters can append one compact JSON envelope per line. Also accept
    # a normal pretty-printed export. Do not include payload text in errors.
    with path.open(encoding="utf-8-sig") as stream:
        first = next((line for line in stream if line.strip()), "")
        if not first:
            raise ValueError("Trace input is empty")
        try:
            one = json.loads(first, parse_float=Decimal)
        except json.JSONDecodeError:
            yield json.loads(first + stream.read(), parse_float=Decimal)
            return
        yield one
        for line in stream:
            if line.strip():
                yield json.loads(line, parse_float=Decimal)


def array(obj, key):
    if not isinstance(obj, dict) or not isinstance(obj.get(key), list):
        raise ValueError(f"Trace export is missing array '{key}'")
    if not all(isinstance(item, dict) for item in obj[key]):
        raise ValueError(f"Invalid record in '{key}'")
    return obj[key]


def attributes(items):
    if not isinstance(items, list) or any(not isinstance(item, dict) for item in items):
        raise ValueError("Invalid resource or span attributes")
    values = {}
    for item in items:
        key, value = item.get("key"), item.get("value")
        if isinstance(value, dict):
            value = next((value[t] for t in ("stringValue", "intValue", "doubleValue") if t in value), None)
        if isinstance(key, str) and type(value) in (str, int, Decimal):
            values[key] = value
    return values


def make_clock(trace_id, origin, group, attrs):
    # Present opaque clock IDs to avoid exporting deployment names and host IDs.
    identity = [str(attrs.get(k, "")).strip() for k in PRODUCER_KEYS]
    identity = [value if value.lower() != "unknown" else "" for value in identity]
    host_known = any(identity[:3])
    if (host_known and any(identity[3:5])) or identity[5]:
        group = ""  # A known producer can span several Collector export envelopes.
    return origin + "-" + digest(json.dumps([trace_id, group, identity]))


def native_spans(doc, doc_index, trace_id):
    if not isinstance(doc, dict):
        raise ValueError("Expected a Jaeger query object or OTLP resourceSpans object")
    if "resourceSpans" in doc:
        for index, resource in enumerate(array(doc, "resourceSpans")):
            res_attrs = attributes(resource.get("resource", {}).get("attributes", []))
            for scope in array(resource, "scopeSpans"):
                for span in array(scope, "spans"):
                    if parse_id(span.get("traceId"), (16, 32)) != trace_id:
                        continue
                    attrs = attributes(span.get("attributes", []))
                    group = f"{doc_index}/{index}"
                    clock = make_clock(trace_id, "otlp", group, {**res_attrs, **attrs})
                    start = uint(span.get("startTimeUnixNano"), "startTimeUnixNano")
                    end = uint(span.get("endTimeUnixNano"), "endTimeUnixNano")
                    producer = make_clock(trace_id, "otlp", group, res_attrs)
                    yield span.get("spanId"), span.get("parentSpanId"), span.get("name"), start, end, attrs, clock, producer
        return
    for ti, trace in enumerate(array(doc, "data")):
        if parse_id(trace.get("traceID"), (16, 32)) != trace_id:
            continue
        for span in array(trace, "spans"):
            if parse_id(span.get("traceID"), (16, 32)) != trace_id:
                continue
            process = span.get("processID")
            details = trace.get("processes", {}).get(process, {})
            attrs = attributes(span.get("tags", []))
            # If Jaeger has no process key, do not pool unrelated spans.
            group = f"{doc_index}/{ti}/{process or span.get('spanID')}"
            proc_attrs = attributes(details.get("tags", []))
            clock = make_clock(trace_id, "jaeger", group, {**proc_attrs, **attrs})
            start = uint(span.get("startTime"), "startTime") * 1000
            end = start + uint(span.get("duration"), "duration") * 1000
            parents = {parse_id(ref.get("spanID"), (16,)) for ref in span.get("references", [])
                       if ref.get("refType") == "CHILD_OF" and parse_id(ref.get("traceID"), (16, 32)) == trace_id}
            parent = next(iter(parents)) if len(parents) == 1 else None
            # Jaeger process IDs identify distinct producers within a query result.
            yield span.get("spanID"), parent, span.get("operationName"), start, end, attrs, clock, group


def records(path, trace_id, request_id, root_id):
    by_id = {}
    children = defaultdict(list)
    request_roots = {}
    thread_lanes = {}
    producers = {}
    span_identities = {}
    for index, doc in enumerate(load_documents(path)):
        for raw_id, parent, raw_name, start, end, attrs, clock, producer in native_spans(doc, index, trace_id):
            sid = parse_id(raw_id, (16,))
            if sid is None or end < start:
                raise ValueError("Selected trace has an invalid span ID or time range")
            name = span_name(raw_name)
            base = dict(request_id=request_id, clock=clock, scope="trace", source=f"span:{sid}")
            rows = [dict(base, phase="native.span", name=name, start_ns=start, end_ns=end)]
            if raw_name == "llm_request":
                for key, phase in VLLM_DURATION.items():
                    if key not in attrs:
                        continue
                    try:
                        seconds = Decimal(str(attrs[key]))
                    except InvalidOperation:
                        raise ValueError(f"Invalid duration attribute {key}") from None
                    if not seconds.is_finite() or not 0 <= seconds < Decimal(2**64) / 10**9:
                        raise ValueError(f"Invalid duration attribute {key}")
                    ns = int((seconds * 10**9).to_integral_value())
                    measured_scope = "request" if attrs.get("gen_ai.request.id") == request_id else "trace"
                    rows.append(dict(base, scope=measured_scope, phase="vllm." + phase, name=key, duration_ns=ns))
            if sid in by_id:
                raise ValueError("Duplicate span ID in the selected trace; deduplicate the export first")
            by_id[sid] = rows
            producers[sid] = producer
            span_identities[sid] = {k: str(attrs[k]) for k in PRODUCER_KEYS if k in attrs}
            thread = SGL_THREAD.fullmatch(raw_name.strip())
            host = attrs.get("host_id")
            if (thread and isinstance(host, str) and host and host != "unknown"
                    and thread["host"] == host[:8] and thread["pid"] == str(attrs.get("pid"))):
                rows[0]["lane"] = name
                thread_lanes[sid] = (clock, name)
            if raw_name == "llm_request" or re.fullmatch(r"(?:prefill |decode )?Req \S+", raw_name.strip(), re.I):
                rid = attrs.get("gen_ai.request.id") or attrs.get("rid")
                request_roots[sid] = (str(rid) if rid else sid, attrs.get("bootstrap_room"))
            children[parse_id(parent, (16,))].append(sid)
    if not by_id:
        raise ValueError("No spans matched --trace-id")
    if root_id is None:
        selected = by_id.keys()
    else:
        if root_id not in by_id:
            raise ValueError("No span matched --root-span-id within the selected trace")
        selected = set()
        pending = [root_id]
        while pending:
            sid = pending.pop()
            if sid in selected:
                raise ValueError("Cycle in selected span parenting")
            selected.add(sid)
            pending.extend(children[sid])
    roots = [identity for sid, identity in request_roots.items() if sid in selected]
    if len({rid for rid, _ in roots}) > 1 or len({room for _, room in roots if room is not None}) > 1:
        raise ValueError("Multiple native requests in selected spans; supply --root-span-id for the target request")
    for thread_sid, (clock, lane) in thread_lanes.items():
        thread_row = by_id[thread_sid][0]
        pending = children[thread_sid].copy()
        seen = {thread_sid}
        while pending:
            sid = pending.pop()
            if sid in seen:
                continue
            seen.add(sid)
            row = by_id[sid][0]
            if row["name"] not in SGL_THREAD_STAGES or producers[sid] != producers[thread_sid]:
                continue
            if not thread_row["start_ns"] <= row["start_ns"] <= row["end_ns"] <= thread_row["end_ns"]:
                continue
            identities = span_identities[sid]
            if any(identities.get(k, value) != value for k, value in span_identities[thread_sid].items()):
                continue
            row.update(clock=clock, lane=lane)
            pending.extend(children[sid])
    return [row for sid, rows in by_id.items() if sid in selected for row in rows]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path, help="Jaeger query JSON or OTLP JSON / JSONL")
    parser.add_argument("--trace-id", required=True, help="16 or 32 hexadecimal digits, confirmed for this request")
    parser.add_argument("--request-id", required=True, help="non-sensitive label for the confirmed request")
    parser.add_argument("--root-span-id", help="request root in a shared trace; import its CHILD_OF subtree only")
    parser.add_argument("-o", "--output", type=Path, help="write to a new JSONL file; default stdout")
    args = parser.parse_args()
    trace_id = parse_id(args.trace_id, (16, 32))
    root_id = parse_id(args.root_span_id, (16,))
    if not trace_id or (args.root_span_id and not root_id):
        parser.error("Trace and span IDs must be nonzero hexadecimal IDs of the specified length")
    if not re.fullmatch(r"[a-zA-Z0-9_.-]{1,128}", args.request_id) or SECRET.search(args.request_id):
        parser.error("Choose a non-sensitive request label with letters, digits, period, underscore or hyphen")
    try:
        rows = records(args.input, trace_id, args.request_id, root_id)
        if args.output:
            with args.output.open("x", encoding="utf-8", newline="\n") as stream:
                for row in rows:
                    print(json.dumps(row, ensure_ascii=True), file=stream)
        else:
            for row in rows:
                print(json.dumps(row, ensure_ascii=True))
    except (OSError, ValueError, AttributeError, TypeError, RecursionError, DecimalException) as exc:
        parser.exit(2, f"Trace import failed: {exc}\n")


if __name__ == "__main__":
    main()
