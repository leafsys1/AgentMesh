"""Validate V1 scheduler host evidence using the original step identities and boundaries."""

from collections import defaultdict
import re


VLLM_BOUNDARIES = {
    "scheduler.admission_to_selection": "vLLM add_request return to first schedule return containing target",
    "scheduler.select_to_update": "vLLM schedule return to update_from_output entry",
    "scheduler.update_from_output": "vLLM update_from_output entry to return",
}
VLLM_BATCH = ("scheduler.select", "scheduler.select_to_update", "scheduler.update_from_output")
VLLM_STEPS = (*VLLM_BATCH, "scheduler.target_work", "scheduler.output_progress")
VLLM_META = ("scheduler.request_match", "scheduler.admission_to_selection", "capture.status")
VLLM_WORKER_BOUNDARY = "vLLM Ascend NPUWorker.execute_model entry to return (host)"


def scheduler_phases(rows):
    phases = defaultdict(list)
    for row in rows:
        if vllm_observation(row):
            phases[row["phase"]].append(row)
    return phases


def vllm_observation(row):
    phase = row["phase"]
    return (row.get("collector") == "vllm.scheduler"
            and phase in (*VLLM_STEPS, *VLLM_META)
            and row.get("role") in ("standalone", "prefill", "decode")
            and row.get("boundary") == VLLM_BOUNDARIES.get(phase)
            and row["scope"] == ("batch" if phase in VLLM_BATCH else "request")
            and "start_ns" in row and "end_ns" in row)


def host_calls_in_order(rows):
    return all(left["end_ns"] <= right["start_ns"] for left, right in zip(rows, rows[1:]))


def complete_vllm_steps(phases, rid):
    """Return linked SchedulerOutput rows only when the input joins end to end."""
    if any(len(phases[phase]) != 1 for phase in VLLM_META):
        return None
    match, admission, status = (phases[phase][0] for phase in VLLM_META)
    external = f"cmpl-{rid}-0"
    internal = match.get("internal_request_id")
    captured = status.get("captured_steps")
    if (not isinstance(internal, str)
            or not re.fullmatch(re.escape(external) + r"(?:-[0-9a-f]{8})?", internal)
            or match.get("external_sequence_id") != external
            or status.get("reason") != "finished" or status.get("finish_reason") not in ("stop", "length")
            or type(captured) is not int or captured < 1 or status.get("linked_results") != captured
            or status.get("pending_results") != 0 or status.get("dropped_events") != 0):
        return None
    if any(len(phases[phase]) != captured for phase in VLLM_STEPS):
        return None
    if any((r["role"], r["clock"]) != (match["role"], match["clock"])
           for phase in (*VLLM_META, *VLLM_STEPS) for r in phases[phase]):
        return None
    indexes = [{r.get("step"): r for r in phases[phase] if type(r.get("step")) is int} for phase in VLLM_STEPS]
    expected = set(range(1, captured + 1))
    if any(index.keys() != expected for index in indexes):
        return None

    first = indexes[0][1]
    if not (match["start_ns"] == match["end_ns"] == admission["start_ns"] <= first["start_ns"]
            and admission["end_ns"] == first["end_ns"] and admission.get("step") == 1
            and admission.get("scheduler_step") == first.get("scheduler_step")
            and status["start_ns"] == status["end_ns"]):
        return None
    if any(r.get("request_id") != rid for phase in (*VLLM_META, "scheduler.target_work", "scheduler.output_progress")
           for r in phases[phase]):
        return None

    ordered = []
    prior_cycle, prior_select = 0, match["end_ns"]
    for step in range(1, captured + 1):
        select, dispatch, update, work, progress = (index[step] for index in indexes)
        cycle = select.get("scheduler_step")
        size, total, target = (select.get("batch_size"), select.get("scheduled_tokens"), work.get("scheduled_tokens"))
        members = select.get("request_ids", ())
        if (type(cycle) is not int or cycle <= prior_cycle
                or any(r.get("scheduler_step") != cycle for r in (dispatch, update, work, progress))
                or any(type(n) is not int or n < 1 for n in (size, total, target))
                or target + size - 1 > total or (size == 1 and total != target) or rid not in members
                or any((r.get("batch_size"), r.get("scheduled_tokens"), r.get("request_ids"),
                        r.get("target_token_offset")) != (size, total, members, select.get("target_token_offset"))
                       for r in (dispatch, update))
                or not (prior_select <= select["start_ns"] <= select["end_ns"]
                        == work["start_ns"] == work["end_ns"] == dispatch["start_ns"]
                        <= dispatch["end_ns"] == update["start_ns"]
                        <= update["end_ns"] == progress["start_ns"] == progress["end_ns"] <= status["start_ns"])):
            return None
        ordered.append((select, dispatch, update, work, progress))
        prior_cycle, prior_select = cycle, select["end_ns"]

    # The EngineCore can wait on multiple batches, but its scheduler calls run on one thread.
    calls = sorted(phases["scheduler.select"] + phases["scheduler.update_from_output"],
                   key=lambda r: (r["start_ns"], r["end_ns"]))
    if not host_calls_in_order(calls):
        return None

    total = 0
    # Updates may be observed in a different order from selection. The input
    # order breaks ties in the local clock's update return timestamps.
    for progress in sorted(phases["scheduler.output_progress"], key=lambda r: r["end_ns"]):
        delta = progress.get("output_tokens_delta")
        if type(delta) is not int or delta < 0 or progress.get("output_tokens") != total + delta:
            return None
        total += delta
    if status.get("output_tokens") != total:
        return None
    return ordered
