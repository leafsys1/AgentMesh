"""Convert the consumer-facing Decode stream of a P/D capture into timeline rows."""

import argparse
import hashlib
import json
import logging
from pathlib import Path

from pd_workload import valid_decode_completion


def check_role(role):
    if (role["ok"] is not True or role["finish"] not in ("stop", "length")
            or not isinstance(role["frames"], list) or not role["frames"]):
        raise ValueError("Incomplete role capture")
    if "prompt_tokens" in role and (type(role["prompt_tokens"]) is not int or role["prompt_tokens"] < 0):
        raise ValueError("Invalid native prompt count")
    stamps = [role["dispatch_ns"], role["headers_ns"]]
    last_count = 0
    growth = []
    for frame in role["frames"]:
        stamps.append(frame["at_ns"])
        if "completion_tokens" in frame:
            count = frame["completion_tokens"]
            if type(count) is not int or count < last_count:
                raise ValueError("Invalid cumulative token count")
            if count > last_count:
                growth.append((frame["at_ns"], count))
            last_count = count
    stamps.append(role["done_ns"])
    if any(type(s) is not int or s < 0 for s in stamps) or any(b < a for a, b in zip(stamps, stamps[1:])):
        raise ValueError("Invalid ordering of dispatch, headers, frames or DONE")
    if "first_text_ns" in role and role["first_text_ns"] not in stamps[2:-1]:
        raise ValueError("First text timestamp has no matching frame")
    expected = (growth[0][0], growth[0][1], growth[-1][0]) if growth else (None, None, None)
    actual = (role.get("first_count_ns"), role.get("first_count"), role.get("last_count_ns"))
    total = role.get("completion_tokens", 0)
    if (actual != expected or any(value is not None and type(value) is not int for value in actual)
            or type(total) is not int or total != last_count):
        raise ValueError("Frame counts disagree with capture summary")


def decode_events(capture, rid=None, *, wave=None):
    """Select one RID or a measured wave, with one file identity for all rows."""
    if (rid is None) == (wave is None) or (wave is not None and (type(wave) is not int or wave < 0)):
        raise ValueError("Select one RID or a non-negative measured wave")
    clock, matches = _select_rows(capture, rid, wave)
    for events in matches:
        for event in events:
            yield {"clock": clock, **event}


def _select_rows(capture, rid, wave):
    checksum = hashlib.sha256()
    matches = {}
    width, slots = None, set()
    first_room = capture_id = None
    with capture.open("rb") as raw:
        for number, line in enumerate(raw, 1):
            checksum.update(line)
            if not line.strip():
                continue
            record = json.loads(line)
            if wave is not None:
                if record["phase"] != "measured" or record["wave"] != wave:
                    continue
                size, slot = record.get("client_concurrency"), record.get("slot")
                if (type(record["wave"]) is not int or type(size) is not int or size < 1
                        or (width is not None and width != size)):
                    raise ValueError(f"Invalid wave number or inconsistent client_concurrency in wave {wave}")
                if type(slot) is not int or not 0 <= slot < size or slot in slots:
                    raise ValueError(f"Invalid or duplicate slot in wave {wave} at line {number}")
                room = record.get("room")
                if type(room) is not int or not slot < room < 2**63 or (slots and room - slot != first_room):
                    raise ValueError(f"Invalid room or inconsistent room - slot in wave {wave} at line {number}")
                origin = record.get("capture_id")
                if "capture_id" in record and (not isinstance(origin, str) or not origin.strip()):
                    raise ValueError(f"Invalid capture_id at line {number}")
                if slots and origin != capture_id:
                    raise ValueError(f"Mixed capture_id in wave {wave} at line {number}")
                width, first_room, capture_id = size, room - slot, origin
                slots.add(slot)
            elif record["rid"] != rid:
                continue
            if record["rid"] in matches:
                raise ValueError("Multiple captures for requested RID")
            if record["ok"] is not True:
                raise ValueError("Expected complete successful captures for the selection")
            # Verify each wave member now. Keep only endpoints while hashing the rest of the file.
            rows = _decode_rows(capture, number, record, window=wave is not None)
            matches[record["rid"]] = tuple(rows) if wave is not None else rows
    if not matches:
        raise ValueError("No matching capture")
    if wave is not None and len(slots) != width:
        raise ValueError(f"Incomplete wave {wave}: {len(slots)} of {width} slots")
    if len(slots) > 1 and capture_id is None:
        logging.getLogger(__name__).warning(
            "Legacy wave without capture_id: cannot rule out mixing captures that reused the same rooms.")
    return f"pd-client-{checksum.hexdigest()[:16]}.monotonic", matches.values()


def _decode_rows(capture, number, capture_row, *, window):
    for key in ("prefill", "decode"):
        check_role(capture_row[key])
    role = capture_row["decode"]
    requested = capture_row.get("requested_output_tokens")
    count = role.get("completion_tokens")
    if "require_exact_output_tokens" in capture_row or "output_length_matches_request" in capture_row:
        strict = capture_row.get("require_exact_output_tokens")
        matches = count == requested
        if not role.get("prompt_tokens"):
            raise ValueError("Missing positive Decode prompt count")
        if (type(strict) is not bool or not valid_decode_completion(role, requested)
                or capture_row.get("output_length_matches_request") is not matches):
            raise ValueError("Invalid Decode output length evidence")
        if strict and not matches:
            raise ValueError("Decode count disagrees with the required output length")
    elif requested is not None and (type(requested) is not int or requested < 1 or count != requested):
        raise ValueError("Decode count disagrees with the requested output length")
    prefill_input = capture_row["prefill"].get("prompt_tokens")
    if prefill_input is not None and "prompt_tokens" in role and prefill_input != role["prompt_tokens"]:
        raise ValueError("Prefill and Decode prompt counts disagree")
    common = dict(scope="request", request_id=capture_row["rid"],
                  role="decode", source=f"{capture.name}:{number} decode", bootstrap_room=capture_row["room"])
    started = role["dispatch_ns"]
    fanout = min(capture_row["prefill"]["dispatch_ns"], started)

    def row(phase, name, end, start=started, **fields):
        return {**common, "phase": phase, "name": name, "boundary": name, "start_ns": start, "end_ns": end, **fields}

    yield row("client.total", "Decode HTTP dispatch to SSE [DONE]", role["done_ns"])
    yield row("client.pd_fanout_total", "First P/D dispatch to Decode SSE [DONE]", role["done_ns"], start=fanout)
    if not window:
        yield row("client.headers", "Decode HTTP dispatch to response headers", role["headers_ns"])
    if "first_text_ns" in role:
        yield row("client.first_native_text", "Decode HTTP dispatch to first nonempty text", role["first_text_ns"])
        yield row("client.pd_fanout_first_text", "First P/D dispatch to Decode first nonempty text",
                  role["first_text_ns"], start=fanout)
    if "first_count_ns" in role:
        yield row("client.first_generated", "Decode HTTP dispatch to first reported token count",
                  role["first_count_ns"], output_tokens=role["first_count"])
        if not window:
            yield row("client.last_count_to_done", "Last increasing completion count to Decode SSE [DONE]",
                      role["done_ns"], start=role["last_count_ns"])
            yield row("client.stream", "First to last increasing completion count",
                      role["last_count_ns"], start=role["first_count_ns"],
                      boundary="First to last native SSE frame with an increase in cumulative completion tokens")
        yield row("client.pd_fanout_first_generated", "First P/D dispatch to Decode first reported token count",
                  role["first_count_ns"], start=fanout, output_tokens=role["first_count"])
    if window:
        return
    last_count = 0
    for index, frame in enumerate(role["frames"], 1):
        time = frame["at_ns"]
        count = frame.get("completion_tokens")
        details = {"sse_frame": index}
        if count is not None:
            details.update(output_tokens=count, output_tokens_delta=count - last_count)
            last_count = count
        yield row("client.chunk", "Decode native SSE frame", time, start=time, **details)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("--rid", required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    try:
        rows = list(decode_events(args.input, args.rid))
        with args.out.open("x", encoding="utf-8", newline="\n") as output:
            for record in rows:
                print(json.dumps(record, ensure_ascii=True), file=output)
    except (OSError, KeyError, TypeError, ValueError) as exc:
        parser.exit(2, f"error: {exc}\n")


if __name__ == "__main__":
    main()
