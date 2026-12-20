"""Trace one single-prompt, single-choice V1 completions request inside an isolated EngineCore.

prepare takes the image's original core.py and writes a *new* private copy. Mount
the copy in place in the experiment container, add this module to PYTHONPATH,
and set VLLM_STEP_TRACE_RID, VLLM_STEP_TRACE_DIR and VLLM_STEP_TRACE_ROLE.
For consecutive captures, list distinct RIDs in VLLM_STEP_TRACE_RID separated
by commas, then send each one after the preceding one has finished. A scheduler
captures whichever registered RID actually arrives. Each target has its own
JSONL; subsequent files in that process end in "-2.jsonl", "-3.jsonl" and so on.
"""

import argparse
import ast
import atexit
import inspect
import json
import os
import re
import sys
from pathlib import Path
from time import monotonic_ns


def native_batch_mode(scheduler, out):
    """Use the pre-step offsets and post-schedule counters in V1's native output contract."""
    try:
        if (scheduler.connector is not None or scheduler.ec_connector is not None
                or scheduler.is_encoder_decoder or scheduler.use_v2_model_runner
                or scheduler.num_spec_tokens != 0 or scheduler.num_sampled_tokens_per_step != 1
                or out.scheduled_spec_decode_tokens or out.scheduled_encoder_inputs
                or out.preempted_req_ids):
            return None
        work = out.num_scheduled_tokens
        if any(type(count) is not int or count < 0 for count in work.values()):
            return None
        members = {rid: count for rid, count in work.items() if count > 0}
        if not members or out.total_num_scheduled_tokens != sum(members.values()):
            return None

        cached = out.scheduled_cached_reqs
        if cached.resumed_req_ids:
            return None
        offsets = [(entry.req_id, entry.num_computed_tokens) for entry in out.scheduled_new_reqs]
        offsets.extend(zip(cached.req_ids, cached.num_computed_tokens, strict=True))
        positions = dict(offsets)
        if len(positions) != len(offsets) or positions.keys() != members.keys():
            return None

        modes = set()
        for rid, count in members.items():
            request = scheduler.requests[rid]
            start, prompt = positions[rid], request.num_prompt_tokens
            if (request.sampling_params is None or request.num_preemptions or request.session_id
                    or request.mm_features or type(start) is not int or type(prompt) is not int
                    or start < 0 or prompt <= 0 or request.num_computed_tokens != start + count):
                return None
            if start + count <= prompt:
                modes.add("prefill")
            elif start >= prompt and count == 1:
                modes.add("decode")
            else:
                return None
        return "mixed" if len(modes) == 2 else modes.pop()
    except Exception:
        # Optional mode evidence must never discard the request's core timing rows.
        return None


class Trace:
    def __init__(self, scheduler, rid, role, directory, *, remaining=()):
        markers = (rid, *remaining)
        if len(markers) != len(set(markers)) or any(not re.fullmatch(r"[A-Za-z0-9._-]{1,128}", m)
                                                     for m in markers):
            raise ValueError("each target must have a distinct valid RID")
        if role not in ("standalone", "prefill", "decode"):
            raise ValueError("invalid role")
        self.rid = None
        self.role = role
        self.scheduler = scheduler
        self.directory = Path(directory)
        self.remaining = set(markers)
        self.ordinal = 1
        self.worker_keys = os.environ.get("VLLM_STEP_TRACE_WORKER") == "1"
        self.pid = os.getpid()
        self.clock = f"vllm.{role}.pid{self.pid}.monotonic"
        # Completions attaches prompt index 0; the input processor may append a random suffix.
        self.matchers = {m: re.compile(re.escape(f"cmpl-{m}-0") + r"(?:-[0-9a-f]{8})?")
                         for m in markers}
        self.internal = None
        self.admitted = None
        self.cycle = 0
        self.selected = self.linked = self.tokens = 0
        self.pending = {}  # Retain the actual object until its update; prevent id() reuse.
        self.finish = None
        self.closed = False
        self.events = []
        self.schedule_original = scheduler.schedule
        self.update_original = scheduler.update_from_output
        self.add_original = scheduler.add_request
        self.file = self.open_file()
        self.schedule_source = self.source(self.schedule_original)
        self.update_source = self.source(self.update_original)
        self.add_source = self.source(self.add_original)
        print(f"VLLM_STEP_TRACE_READY pid={self.pid} scheduler={type(scheduler).__module__}."
              f"{type(scheduler).__qualname__} schedule={self.schedule_source} "
              f"update={self.update_source} add={self.add_source}", flush=True)
        scheduler.schedule = self.schedule
        scheduler.update_from_output = self.update
        scheduler.add_request = self.add
        atexit.register(self.shutdown)

    def open_file(self):
        suffix = f"-{self.ordinal}" if self.ordinal > 1 else ""
        return (self.directory / f"vllm-{self.role}-{self.pid}{suffix}.jsonl").open("x", encoding="utf-8")

    @staticmethod
    def source(fn):
        fn = inspect.unwrap(fn)
        return f"{fn.__module__}.{fn.__qualname__}@{Path(inspect.getfile(fn)).name}#{fn.__code__.co_firstlineno}"

    def emit(self, phase, name, source, start, end, *, batch=False, **fields):
        row = dict(collector="vllm.scheduler", role=self.role, clock=self.clock,
                   phase=phase, name=name, source=source, start_ns=start, end_ns=end)
        if batch:
            row.update(scope="batch", request_ids=[self.rid])
        else:
            row.update(scope="request", request_id=self.rid)
        self.events.append(dict(row, **fields))
        if len(self.events) >= 256:
            self.flush()

    def flush(self):
        self.file.writelines(json.dumps(row, ensure_ascii=False) + "\n" for row in self.events)
        self.file.flush()
        self.events.clear()

    def observe(self, operation, *args):
        """A collector failure must not replace an engine result or its exception."""
        try:
            operation(*args)
        except Exception as exc:
            self.closed = True
            self.events.clear()
            self.pending.clear()
            try:
                # Do not include the exception text, which could contain request data.
                print(f"VLLM_STEP_TRACE_INCOMPLETE pid={self.pid} cause={type(exc).__name__}",
                      file=sys.stderr, flush=True)
            except OSError:
                pass
            try:
                self.file.close()
            except OSError:
                pass

    def close(self, reason):
        if not self.closed and self.internal is not None:
            now = monotonic_ns()
            self.emit("capture.status", "vLLM scheduler capture closed", self.update_source, now, now,
                      reason=reason, finish_reason=self.finish, captured_steps=self.selected,
                      linked_results=self.linked, pending_results=len(self.pending),
                      dropped_events=0, output_tokens=self.tokens)
        if not self.file.closed:
            self.flush()
            self.file.close()
        self.pending.clear()
        if reason == "finished" and self.remaining:
            self.rid = self.internal = self.admitted = self.finish = None
            self.selected = self.linked = self.tokens = 0
            self.ordinal += 1
        else:
            self.closed = True

    def shutdown(self):
        if os.getpid() == self.pid and not self.closed:
            self.observe(self.close, "scheduler_exit")

    def add(self, request, *args, **kwargs):
        result = self.add_original(request, *args, **kwargs)
        if not self.closed:
            self.observe(self.after_add, request, monotonic_ns())
        return result

    def after_add(self, request, now):
        rid = next((rid for rid, pattern in self.matchers.items()
                    if pattern.fullmatch(request.request_id)), None)
        if rid is None:
            return
        if rid == self.rid:
            self.close("ambiguous_request_id")
            return
        if rid not in self.remaining:
            return
        if self.internal is not None:
            self.close("targets_out_of_order")
            return
        if self.file.closed:
            self.file = self.open_file()
        self.remaining.remove(rid)
        self.rid = rid
        self.internal = request.request_id
        self.admitted = now
        self.emit("scheduler.request_match", "Target request admitted", self.add_source, now, now,
                  internal_request_id=self.internal, external_sequence_id=f"cmpl-{rid}-0")

    def schedule(self, *args, **kwargs):
        if self.closed:
            return self.schedule_original(*args, **kwargs)
        self.cycle += 1
        start = monotonic_ns()
        try:
            out = self.schedule_original(*args, **kwargs)
        except BaseException:
            self.observe(self.close, "schedule_error")
            raise
        end = monotonic_ns()
        if self.internal is not None:
            self.observe(self.after_schedule, out, start, end)
        return out

    def after_schedule(self, out, start, end):
        work = out.num_scheduled_tokens
        target = work.get(self.internal, 0)
        if target > 0:
            self.selected += 1
            ids = dict(step=self.selected, scheduler_step=self.cycle)
            fields = dict(**ids, batch_size=sum(n > 0 for n in work.values()),
                          scheduled_tokens=sum(work.values()))
            if self.role == "standalone":
                mode = native_batch_mode(self.scheduler, out)
                if mode is not None:
                    fields["mode"] = mode
            if self.worker_keys:
                from vllm_worker_trace import token_offset
                fields["target_token_offset"] = token_offset(out, self.internal)
            self.pending[id(out)] = (out, end, fields)
            self.emit("scheduler.select", "Batch selection host wall time", self.schedule_source,
                      start, end, batch=True, **fields)
            self.emit("scheduler.target_work", "Target scheduled tokens", self.schedule_source,
                      end, end, **ids, scheduled_tokens=target)
            if self.selected == 1:
                self.emit("scheduler.admission_to_selection", "Admission return to first schedule return",
                          self.add_source + " -> " + self.schedule_source, self.admitted, end, **ids,
                          boundary="vLLM add_request return to first schedule return containing target")

    def update(self, scheduler_output, *args, **kwargs):
        key = id(scheduler_output)
        active = self.pending.get(key)
        start = monotonic_ns() if active else None
        try:
            result = self.update_original(scheduler_output, *args, **kwargs)
        except BaseException:
            if not self.closed and self.internal is not None:
                self.observe(self.close, "update_error")
            raise
        if active is not None:
            end = monotonic_ns()
            self.observe(self.after_update, scheduler_output, result, start, end)
        return result

    def after_update(self, scheduler_output, result, start, end):
        original, selected_at, fields = self.pending.pop(id(scheduler_output))
        assert original is scheduler_output
        self.linked += 1
        self.emit("scheduler.select_to_update", "Schedule return to update entry for this batch",
                  self.schedule_source + " -> " + self.update_source, selected_at, start,
                  batch=True, boundary="vLLM schedule return to update_from_output entry", **fields)
        self.emit("scheduler.update_from_output", "Host scheduler result processing",
                  self.update_source, start, end, batch=True,
                  boundary="vLLM update_from_output entry to return", **fields)
        delta = 0
        for bundle in result.values():
            for entry in bundle.outputs:
                if entry.request_id == self.internal:
                    delta += len(entry.new_token_ids)
                    if entry.finish_reason is not None:
                        value = entry.finish_reason.name.lower()
                        self.finish = value if value in ("stop", "length", "abort", "error") else "other"
        self.tokens += delta
        self.emit("scheduler.output_progress", "Target output IDs emitted by scheduler update",
                  self.update_source, end, end, step=fields["step"], scheduler_step=fields["scheduler_step"],
                  output_tokens=self.tokens, output_tokens_delta=delta)
        if self.finish is not None and not self.pending:
            reason = {"stop": "finished", "length": "finished", "abort": "request_aborted",
                      "error": "request_error"}.get(self.finish, "other_finish")
            self.close(reason)


def install(scheduler):
    configured = os.environ.get("VLLM_STEP_TRACE_RID")
    if configured:
        rid, *remaining = configured.split(",")
        Trace(scheduler, rid, os.environ["VLLM_STEP_TRACE_ROLE"], os.environ["VLLM_STEP_TRACE_DIR"],
              remaining=remaining)


def prepare(original, destination):
    src = original.read_text(encoding="utf-8")
    tree = ast.parse(src)
    core, = [node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == "EngineCore"]
    init, = [node for node in core.body if isinstance(node, ast.FunctionDef) and node.name == "__init__"]
    # Require the single unconditional, instance-level scheduler construction in this image.
    assignment, = [node for node in init.body if isinstance(node, (ast.AnnAssign, ast.Assign))
                   and any(isinstance(target, ast.Attribute) and ast.unparse(target) == "self.scheduler"
                           for target in ([node.target] if isinstance(node, ast.AnnAssign) else node.targets))]
    if "from vllm_scheduler_trace import install" in src:
        raise ValueError("input already contains the trace hook")
    lines = src.splitlines(keepends=True)
    indent = " " * assignment.col_offset
    lines.insert(assignment.end_lineno, indent + "from vllm_scheduler_trace import install\n"
                 + indent + "install(self.scheduler)\n")
    patched = "".join(lines)
    compile(patched, str(destination), "exec")
    with destination.open("x", encoding="utf-8", newline="\n") as stream:
        stream.write(patched)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("prepare",))
    parser.add_argument("original", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    prepare(args.original, args.destination)
