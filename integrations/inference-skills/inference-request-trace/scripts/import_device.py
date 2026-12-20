"""Import explicitly mapped device X events from a Chrome trace as batch intervals."""

import argparse
from collections import defaultdict
from decimal import Decimal, DecimalException, InvalidOperation
import gzip
import hashlib
import json
from pathlib import Path
import zlib

from timeline import normalize


SCALE = {"ns": 1, "us": 1000, "ms": 1000000}
MAX_NS = Decimal(2**64 - 1)
MAP_KEYS = {"trace_sha256", "event_index", "match", "clock", "rank", "step",
            "batch", "request_ids", "batch_size", "role", "bootstrap_room", "source"}


def unique_fields(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("JSON record contains a duplicate field")
        result[key] = value
    return result


def load_trace(path):
    digest = hashlib.sha256()
    with path.open("rb") as raw:
        for block in iter(lambda: raw.read(1024 * 1024), b""):
            digest.update(block)
        raw.seek(0)
        try:
            if path.suffix.lower() == ".gz":
                with gzip.GzipFile(fileobj=raw) as stream:
                    document = json.load(stream, parse_float=Decimal)
            else:
                document = json.load(raw, parse_float=Decimal)
        except (RecursionError, zlib.error):
            raise ValueError("Invalid Chrome trace JSON or gzip data") from None
    events = document.get("traceEvents") if isinstance(document, dict) else document
    if not isinstance(events, list):
        raise ValueError("Expected a traceEvents array or a top-level array")
    return digest.hexdigest(), events


def read_map(path, digest):
    entries = []
    with path.open(encoding="utf-8-sig") as stream:
        for line_num, line in enumerate(stream, 1):
            if not line.strip():
                continue
            entry = json.loads(line, object_pairs_hook=unique_fields)
            if not isinstance(entry, dict) or entry.keys() - MAP_KEYS:
                raise ValueError(f"Map line {line_num}: unexpected field or record type")
            if entry.get("trace_sha256") != digest:
                raise ValueError(f"Map line {line_num}: trace SHA-256 mismatch")
            if ("event_index" in entry) == ("match" in entry):
                raise ValueError(f"Map line {line_num}: supply exactly one event_index or match")
            if not {"clock", "rank", "request_ids", "source"} <= entry.keys():
                raise ValueError(f"Map line {line_num}: missing clock, rank, request_ids or source")
            entries.append((line_num, entry))
    if not entries:
        raise ValueError("Empty event map")
    return entries


def field_value(event, key):
    if key.startswith("args."):
        args = event.get("args")
        return args.get(key[5:]) if isinstance(args, dict) else None
    return event.get(key)


def valid_id(value):
    return type(value) is int or (type(value) is str and bool(value.strip()))


def resolve(events, entries):
    resolved = {}
    selectors = defaultdict(dict)
    for line_num, entry in entries:
        if "event_index" in entry:
            index = entry["event_index"]
            if type(index) is not int or not 0 <= index < len(events):
                raise ValueError(f"Map line {line_num}: invalid event_index")
            resolved[line_num] = index
            continue
        match = entry["match"]
        if not isinstance(match, dict) or not match:
            raise ValueError(f"Map line {line_num}: match must be a nonempty object")
        keys = tuple(sorted(match))
        if not any(k == "id" or k.startswith("args.") for k in keys):
            raise ValueError(f"Map line {line_num}: match requires a verified id or args field")
        if any(k not in {"id", "name", "pid", "tid", "cat"} and
               not (k.startswith("args.") and len(k) > 5) for k in keys):
            raise ValueError(f"Map line {line_num}: unsupported match field")
        values = tuple(match[k] for k in keys)
        if not all(valid_id(v) for v in values) or values in selectors[keys]:
            raise ValueError(f"Map line {line_num}: invalid or duplicate selector")
        selectors[keys][values] = line_num
    if selectors:
        for index, event in enumerate(events):
            if not isinstance(event, dict) or event.get("ph") != "X":
                continue
            for keys, lookup in selectors.items():
                values = tuple(field_value(event, k) for k in keys)
                if not all(valid_id(v) for v in values):
                    continue
                line_num = lookup.get(values)
                if line_num is None:
                    continue
                if line_num in resolved:
                    raise ValueError(f"Map line {line_num}: selector matches multiple X events")
                resolved[line_num] = index
    if len(resolved) != len(entries):
        missing = next(n for n, _ in entries if n not in resolved)
        raise ValueError(f"Map line {missing}: no matching X event")
    if len(set(resolved.values())) != len(entries):
        raise ValueError("Duplicate mapping for an event; combine proven members in request_ids")
    return resolved


def scaled_time(value, scale):
    if type(value) not in (int, str, Decimal):
        raise ValueError("Invalid X event ts or dur")
    try:
        number = Decimal(value)
    except InvalidOperation:
        raise ValueError("Invalid numeric ts or dur") from None
    if not number.is_finite() or not 0 <= number <= MAX_NS / scale:
        raise ValueError("X event ts or dur outside the supported time range")
    return number * scale


def convert(trace_path, map_path, unit):
    digest, events = load_trace(trace_path)
    entries = read_map(map_path, digest)
    resolved = resolve(events, entries)
    rows = []
    for line_num, entry in entries:
        index = resolved[line_num]
        event = events[index]
        if not isinstance(event, dict) or event.get("ph") != "X":
            raise ValueError(f"Map line {line_num}: selected event is not a complete X interval")
        start = scaled_time(event.get("ts"), SCALE[unit])
        end = start + scaled_time(event.get("dur"), SCALE[unit])
        if end > MAX_NS:
            raise ValueError(f"Map line {line_num}: X event end is outside the supported time range")
        row = {k: entry[k] for k in ("clock", "rank", "step", "batch", "request_ids",
                                     "batch_size", "role", "bootstrap_room", "source") if k in entry}
        row.update(phase="device.activity", name=event.get("name"), scope="batch",
                   start_ns=int(start.to_integral_value()), end_ns=int(end.to_integral_value()))
        try:
            normalize(row)
        except ValueError as exc:
            raise ValueError(f"Map line {line_num}: {exc}") from exc
        row["clock"] = f"device-{digest[:16]}/{row['clock']}/rank-{row['rank']}"
        row["source"] += f" | sha256={digest} traceEvents[{index}] unit={unit}"
        if valid_id(event.get("pid")) and valid_id(event.get("tid")):
            lane = f"{event['pid']}/{event['tid']}"
            if lane.isprintable():
                row["lane"] = lane
        rows.append(row)
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("trace", type=Path, help="Chrome JSON or JSON.GZ")
    parser.add_argument("--map", required=True, type=Path, help="verified event membership map (JSONL)")
    parser.add_argument("--unit", choices=SCALE, default="us", help="unit of raw ts and dur (default: us)")
    parser.add_argument("-o", "--output", type=Path, help="new JSONL file; default stdout")
    args = parser.parse_args()
    try:
        rows = convert(args.trace, args.map, args.unit)
        if args.output:
            with args.output.open("x", encoding="utf-8", newline="\n") as stream:
                for row in rows:
                    print(json.dumps(row, ensure_ascii=True), file=stream)
        else:
            for row in rows:
                print(json.dumps(row, ensure_ascii=True))
    except (OSError, EOFError, ValueError, RecursionError, DecimalException) as exc:
        parser.exit(2, f"Device import failed: {exc}\n")


if __name__ == "__main__":
    main()
