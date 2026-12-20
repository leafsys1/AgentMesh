"""Import one successful request from before/after vLLM Prometheus snapshots.

Use externally verified snapshots bracketing just this RID on the same role
and endpoint. The counters themselves cannot identify a request by RID.
"""

import argparse
from collections import defaultdict
from decimal import Decimal, DecimalException
import json
from pathlib import Path
import re
import sys
from typing import NamedTuple

from import_spans import SECRET


# Names also used by the live vLLM reference collector. The six phase names
# are the duration-only phases displayed by the timeline's brief renderer.
PHASES = {
    "request_queue_time_seconds": "queue",
    "time_to_first_token_seconds": "internal_ttft",
    "request_prefill_time_seconds": "scheduled_to_first",
    "request_decode_time_seconds": "first_to_last",
    "request_inference_time_seconds": "scheduled_to_last",
    "e2e_request_latency_seconds": "internal_e2e",
}
TPOT = "request_time_per_output_token_seconds"
TOKENS = ("request_prompt_tokens", "request_generation_tokens")
GAUGES = ("num_requests_running", "num_requests_waiting")
OUTCOMES = "request_success_total"
SUCCESS = {"stop", "length", "repetition"}
FAILURE = {"abort", "error"}
HISTOGRAMS = (*TOKENS, *PHASES, TPOT)
METRICS = {*GAUGES, OUTCOMES, *(name + suffix for name in HISTOGRAMS for suffix in ("_count", "_sum"))}
INTEGERS = {*GAUGES, OUTCOMES, *(name + "_count" for name in HISTOGRAMS), *(name + "_sum" for name in TOKENS)}
HEAD = re.compile(r"vllm:([a-zA-Z_][a-zA-Z_0-9]*)")
SAMPLE = re.compile(
    r'(\{(?:[^"{}]*"(?:\\.|[^"\\])*")*[^"{}]*\})?\s+'
    r'([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(?:\s+[+-]?\d+)?\s*'
)
LABEL = re.compile(r'\s*([a-zA-Z_][a-zA-Z_0-9]*)\s*=\s*"((?:[^"\\]|\\[n"\\])*)"\s*(?:,|$)')


class Sample(NamedTuple):
    value: Decimal
    line: int


def parse_labels(block, location):
    labels = {}
    remaining = block[1:-1] if block else ""
    while remaining.strip():
        match = LABEL.match(remaining)
        if not match:
            raise ValueError(f"{location}: invalid Prometheus label")
        name, value = match.groups()
        if name in labels:
            raise ValueError(f"{location}: duplicate Prometheus label")
        labels[name] = json.loads('"' + value + '"')
        remaining = remaining[match.end():]
    return labels


def read_snapshot(path, model):
    series = defaultdict(dict)
    with path.open(encoding="utf-8-sig") as stream:
        for line_number, line in enumerate(stream, 1):
            line = line.strip()
            head = HEAD.match(line)
            if not head or head[1] not in METRICS:
                continue
            name = head[1]
            location = f"{path.name}:{line_number} (vllm:{name})"
            sample = SAMPLE.fullmatch(line[head.end():])
            if not sample:
                raise ValueError(f"{location}: invalid Prometheus sample")
            labels = parse_labels(sample[1], location)
            if labels.get("model_name") != model:
                continue
            key = tuple(sorted(labels.items()))
            if key in series[name]:
                raise ValueError(f"{location}: duplicate metric series")
            value = Decimal(sample[2])
            if not 0 <= value < 2**64 or (name in INTEGERS and value != value.to_integral_value()):
                raise ValueError(f"{location}: invalid metric value")
            series[name][key] = Sample(value, line_number)
    return series


def stable_series(before, after, name):
    old, new = before.get(name, {}), after.get(name, {})
    if not old or not new:
        raise ValueError(f"Missing vllm:{name} series in one or both snapshots")
    if old.keys() != new.keys():
        raise ValueError(f"Changed label sets for vllm:{name} between snapshots")
    return old, new


def deltas(before, after, name):
    old, new = stable_series(before, after, name)
    result = {key: new[key].value - sample.value for key, sample in old.items()}
    if any(value < 0 for value in result.values()):
        raise ValueError(f"vllm:{name} decreased; the counter or histogram may have reset")
    return result


def isolated_engine(before, after):
    gauge_keys = []
    for name in GAUGES:
        old, new = stable_series(before, after, name)
        if any(sample.value for series in (old, new) for sample in series.values()):
            raise ValueError(f"Endpoint is not idle at both snapshots (vllm:{name})")
        gauge_keys.append(old.keys())
    if gauge_keys[0] != gauge_keys[1]:
        raise ValueError("Running and waiting gauges have different label sets")

    outcome_engines = set()
    successes = []
    for key, count in deltas(before, after, OUTCOMES).items():
        labels = dict(key)
        reason = labels.pop("finished_reason", None)
        engine = tuple(sorted(labels.items()))
        outcome_engines.add(engine)
        if reason not in SUCCESS | FAILURE:
            raise ValueError("Missing or unknown finished_reason in vllm:request_success_total")
        if count and reason in FAILURE:
            raise ValueError("Abort or error recorded by vllm:request_success_total inside the window")
        if count:
            successes.append((engine, count))
    if outcome_engines != gauge_keys[0]:
        raise ValueError("Outcome counters do not match the idle gauge label sets")
    if len(successes) != 1 or successes[0][1] != 1:
        raise ValueError("Expected exactly one successful request across all matching label sets")
    return successes[0][0], outcome_engines


def histogram_delta(before, after, name, engine, engines):
    counts = deltas(before, after, name + "_count")
    sums = deltas(before, after, name + "_sum")
    if counts.keys() != sums.keys() or engine not in counts or not counts.keys() <= engines:
        raise ValueError(f"vllm:{name} count/sum labels do not match the successful request's labels")
    if counts[engine] != 1 or any(
        counts[key] or sums[key] for key in counts.keys() - {engine}
    ):
        raise ValueError(f"Expected exactly one observation on the successful request's labels for vllm:{name}")
    return sums[engine]


def records(before_path, after_path, request_id, role, model, input_tokens, output_tokens):
    before, after = (read_snapshot(path, model) for path in (before_path, after_path))
    engine, engines = isolated_engine(before, after)
    for name, expected in zip(TOKENS, (input_tokens, output_tokens)):
        if histogram_delta(before, after, name, engine, engines) != expected:
            raise ValueError(f"Token sum for vllm:{name} does not match the expected {expected} tokens")

    phases = PHASES.copy()
    # A single output token has no inter-token interval.
    if output_tokens > 1 and any(name in snap for snap in (before, after)
                                 for name in (TPOT + "_count", TPOT + "_sum")):
        phases[TPOT] = "mean_time_per_output_token"
    for name, phase in phases.items():
        seconds = histogram_delta(before, after, name, engine, engines)
        count, total = name + "_count", name + "_sum"
        pointers = [
            f"{side} {path.name}:{snap[count][engine].line},{snap[total][engine].line}"
            for side, path, snap in (("before", before_path, before), ("after", after_path, after))
        ]
        yield dict(
            request_id=request_id, role=role, scope="request", clock="vllm.prometheus." + role,
            phase="vllm.host." + phase, name="vllm:" + name,
            duration_ns=int((seconds * 10**9).to_integral_value()),
            source=" -> ".join(pointers),
        )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path, help="raw Prometheus text from before the isolated request")
    parser.add_argument("after", type=Path, help="raw Prometheus text from after the request and metrics flush")
    parser.add_argument("--request-id", required=True, help="non-sensitive RID verified from the experiment")
    parser.add_argument("--role", required=True, choices=("standalone", "prefill", "decode"))
    parser.add_argument("--model", required=True, help="exact model_name label on this endpoint")
    parser.add_argument("--input-tokens", type=int, required=True, help="expected input tokens reported by this role")
    parser.add_argument("--output-tokens", type=int, required=True, help="expected output tokens reported by this role")
    parser.add_argument("-o", "--output", type=Path, help="write to a new JSONL file; default stdout")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-zA-Z0-9_.-]{1,128}", args.request_id) or SECRET.search(args.request_id):
        parser.error("Choose a non-sensitive request label with letters, digits, period, underscore or hyphen")
    if min(args.input_tokens, args.output_tokens) < 1 or not args.model:
        parser.error("Supply a model label and positive input and output token counts")
    try:
        rows = list(records(args.before, args.after, args.request_id, args.role, args.model,
                            args.input_tokens, args.output_tokens))
        if args.output:
            with args.output.open("x", encoding="utf-8", newline="\n") as stream:
                for row in rows:
                    print(json.dumps(row), file=stream)
        else:
            for row in rows:
                print(json.dumps(row), file=sys.stdout)
    except (ValueError, DecimalException) as exc:
        parser.exit(2, f"vLLM metrics import failed: {exc}\n")
    except OSError as exc:
        parser.exit(2, f"vLLM metrics import failed: {type(exc).__name__}\n")


if __name__ == "__main__":
    main()
