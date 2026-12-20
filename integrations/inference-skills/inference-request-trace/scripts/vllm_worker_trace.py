"""Measure NPUWorker.execute_model host calls and join them to one V1 request.

For a private worker.py overlay, use prepare ORIGINAL PRIVATE_COPY and enable
VLLM_STEP_TRACE_WORKER=1 with a single VLLM_STEP_TRACE_RID. map requires the
complete scheduler JSONL and one raw file for every requested worker rank.
"""

import argparse
import ast
import inspect
import json
import os
from pathlib import Path
import re
import sys
from time import monotonic_ns


def token_offset(out, internal):
    # These are snapshots sent to the worker before the scheduler advances the request.
    positions = [req.num_computed_tokens for req in out.scheduled_new_reqs if req.req_id == internal]
    cached = out.scheduled_cached_reqs
    positions.extend(n for rid, n in zip(cached.req_ids, cached.num_computed_tokens, strict=True)
                     if rid == internal)
    if len(positions) != 1 or type(positions[0]) is not int or positions[0] < 0:
        raise ValueError("target needs one native computed-token offset")
    return positions[0]


def install(worker_class):
    if os.environ.get("VLLM_STEP_TRACE_WORKER") != "1":
        return
    rid = os.environ["VLLM_STEP_TRACE_RID"]
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,128}", rid):
        raise ValueError("worker capture requires one target RID")
    matcher = re.compile(re.escape(f"cmpl-{rid}-0") + r"(?:-[0-9a-f]{8})?")
    role = os.environ["VLLM_STEP_TRACE_ROLE"]
    if role not in ("standalone", "decode", "prefill"):
        raise ValueError("invalid role")
    directory = Path(os.environ["VLLM_STEP_TRACE_DIR"])
    original = worker_class.execute_model
    source = f"{original.__module__}.{original.__qualname__}@worker.py#{inspect.getsourcelines(original)[1]}"
    stream = None
    disabled = False

    def fail(exc):
        nonlocal disabled
        disabled = True
        try:
            print(f"VLLM_WORKER_TRACE_INCOMPLETE pid={os.getpid()} cause={type(exc).__name__}",
                  file=sys.stderr, flush=True)
        except OSError:
            pass

    def execute(worker, scheduler_output, *args, **kwargs):
        nonlocal stream
        if disabled:
            return original(worker, scheduler_output, *args, **kwargs)
        try:
            work = scheduler_output.num_scheduled_tokens
            matched = [key for key, n in work.items() if n > 0 and matcher.fullmatch(key)]
            if matched:
                internal, = matched
                pid, rank = os.getpid(), worker.rank
                fields = dict(request_id=rid, internal_request_id=internal, role=role, rank=rank, pid=pid,
                              target_token_offset=token_offset(scheduler_output, internal),
                              target_scheduled_tokens=work[internal], scheduled_tokens=sum(work.values()),
                              batch_size=sum(n > 0 for n in work.values()), source=source)
                if stream is None:
                    name = f"worker-{role}-rank{rank}-pid{pid}.raw.jsonl"
                    stream = (directory / name).open("x", encoding="utf-8", buffering=1)
                    print(f"VLLM_WORKER_TRACE_READY pid={pid} rank={rank} source={source}", flush=True)
        except Exception as exc:
            fail(exc)
            matched = []
        if not matched:
            return original(worker, scheduler_output, *args, **kwargs)
        start = monotonic_ns()
        result = original(worker, scheduler_output, *args, **kwargs)
        end = monotonic_ns()
        try:
            stream.write(json.dumps(dict(fields, start_ns=start, end_ns=end)) + "\n")
        except Exception as exc:
            fail(exc)
        return result

    worker_class.execute_model = execute


def prepare(original, destination):
    text = original.read_text(encoding="utf-8")
    tree = ast.parse(text)
    cls, = [node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == "NPUWorker"]
    fn, = [node for node in cls.body if isinstance(node, ast.FunctionDef) and node.name == "execute_model"]
    if [a.arg for a in fn.args.args[:2]] != ["self", "scheduler_output"] or "from vllm_worker_trace import" in text:
        raise ValueError("unexpected or already instrumented NPUWorker.execute_model")
    text += "\nfrom vllm_worker_trace import install as _install_worker_trace\n_install_worker_trace(NPUWorker)\n"
    compile(text, str(destination), "exec")
    with destination.open("x", encoding="utf-8", newline="\n") as stream:
        stream.write(text)


def integer(row, field, minimum=0):
    value = row.get(field)
    if type(value) is not int or value < minimum:
        raise ValueError(f"invalid {field}")
    return value


def map_rows(scheduler, raw_files, rid, ranks):
    from timeline import normalize, read_rows
    from vllm_step_evidence import VLLM_WORKER_BOUNDARY, complete_vllm_steps, host_calls_in_order, scheduler_phases

    events = read_rows([scheduler], rid)
    phases = scheduler_phases(events)
    linked = complete_vllm_steps(phases, rid)
    if not linked:
        raise ValueError("scheduler input must contain one complete, unambiguous target lane")
    match, = phases["scheduler.request_match"]
    expected = {}
    for select, _dispatch, _update, work, _progress in linked:
        key = (match["internal_request_id"], integer(select, "target_token_offset"), work["scheduled_tokens"])
        if key in expected:
            raise ValueError("scheduler reused the target offset and work; ambiguous worker association")
        expected[key] = select

    if not ranks or len(set(ranks)) != len(ranks) or any(type(rank) is not int or rank < 0 for rank in ranks):
        raise ValueError("supply a unique nonnegative expected rank list")
    if len(raw_files) != len(ranks) or len(set(p.resolve() for p in raw_files)) != len(raw_files):
        raise ValueError("supply one distinct raw worker file per expected rank")
    result, seen_ranks = [], set()
    for path in raw_files:
        seen, owners, calls = set(), set(), []
        with path.open(encoding="utf-8") as stream:
            for line, text in enumerate(stream, 1):
                row = json.loads(text)
                rank, pid = integer(row, "rank"), integer(row, "pid", 1)
                owners.add((rank, pid))
                if (row.get("request_id") != rid or row.get("role") != match["role"] or rank not in ranks
                        or not re.fullmatch(r"vllm_ascend\.worker\.worker\.NPUWorker\.execute_model@worker\.py#\d+",
                                            row.get("source", ""))):
                    raise ValueError(f"wrong target, role, rank or source at {path.name}:{line}")
                key = (row.get("internal_request_id"), integer(row, "target_token_offset"),
                       integer(row, "target_scheduled_tokens", 1))
                select = expected.get(key)
                if select is None or key in seen:
                    raise ValueError(f"unknown or repeated native worker key at {path.name}:{line}")
                if any(integer(row, field, 1) != select[field] for field in ("scheduled_tokens", "batch_size")):
                    raise ValueError(f"worker batch size or scheduled work mismatch at {path.name}:{line}")
                seen.add(key)
                calls.append(normalize(dict(
                    collector="vllm.worker", clock=f"vllm.{match['role']}.worker.rank{rank}.pid{pid}.monotonic",
                    role=match["role"], rank=rank, scope="batch", request_ids=[rid], phase="worker.execute_model",
                    name="NPUWorker.execute_model host call", boundary=VLLM_WORKER_BOUNDARY,
                    internal_request_id=key[0], scheduler_clock=match["clock"],
                    step=select["step"], scheduler_step=select["scheduler_step"], batch_size=select["batch_size"],
                    scheduled_tokens=select["scheduled_tokens"], target_token_offset=key[1],
                    target_scheduled_tokens=key[2], start_ns=integer(row, "start_ns"), end_ns=integer(row, "end_ns"),
                    source=f"{path.name}:{line} {row['source']} + {select['_location']}")))
        if seen != set(expected) or len(owners) != 1:
            raise ValueError(f"worker file {path.name} has missing steps or multiple owners")
        ordered = sorted(calls, key=lambda row: row["step"])
        if not host_calls_in_order(ordered):
            raise ValueError(f"worker calls overlap or are out of order in {path.name}")
        result.extend(calls)
        rank, _pid = owners.pop()
        if rank in seen_ranks:
            raise ValueError("duplicate worker rank")
        seen_ranks.add(rank)
    if seen_ranks != set(ranks):
        raise ValueError("incomplete worker rank set")
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    overlay = actions.add_parser("prepare")
    overlay.add_argument("original", type=Path)
    overlay.add_argument("destination", type=Path)
    mapper = actions.add_parser("map")
    mapper.add_argument("--scheduler", required=True, type=Path)
    mapper.add_argument("--request-id", required=True)
    mapper.add_argument("--ranks", required=True, help="comma-separated expected global ranks")
    mapper.add_argument("--out", required=True, type=Path)
    mapper.add_argument("raw", nargs="+", type=Path)
    args = parser.parse_args()
    if args.action == "prepare":
        prepare(args.original, args.destination)
    else:
        try:
            rows = map_rows(args.scheduler, args.raw, args.request_id, [int(s) for s in args.ranks.split(",")])
            with args.out.open("x", encoding="utf-8") as stream:
                for row in rows:
                    print(json.dumps(row, ensure_ascii=False), file=stream)
        except (OSError, ValueError) as exc:
            parser.exit(2, f"worker map failed: {exc}\n")
