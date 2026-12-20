"""Capture one OpenAI-compatible or native SGLang streaming request."""

import argparse
import http.client
import json
import math
import os
import re
import sys
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from urllib import error, parse, request


class ProbeError(Exception):
    """A static message safe to print without exposing the request or response."""

    def __init__(self, message, reason="invalid_sse"):
        super().__init__(message)
        self.reason = reason


class IncompleteCapture(ProbeError):
    """A failed stream that yielded usable SSE observations."""

    def __init__(self, failure, captured):
        self.detected_at = time.perf_counter_ns()
        self.captured = captured
        if isinstance(failure, ProbeError):
            message, reason = str(failure), failure.reason
        elif isinstance(failure, error.HTTPError):
            message, reason = f"HTTP {failure.code}; capture failed", "transport_error"
        else:
            message = f"capture failed ({type(failure).__name__})"
            reason = "timeout" if isinstance(failure, TimeoutError) else "transport_error"
        super().__init__(message, reason)


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def sse_events(response):
    data = []
    event_type = b""
    for raw in response:
        line = raw.rstrip(b"\r\n")
        if not line:
            if data:
                yield time.perf_counter_ns(), event_type, b"\n".join(data)
            data = []
            event_type = b""
            continue
        field, _, value = line.partition(b":")
        value = value[1:] if value.startswith(b" ") else value
        if field == b"data":
            data.append(value)
        elif field == b"event":
            event_type = value
    raise ProbeError("SSE ended before a complete [DONE] event", "eof_before_done")


class StreamCapture:
    def __init__(self, choice_count):
        self.choice_count = choice_count
        self.frames = []
        self.first_nonempty_choices_ns = None
        self.done = None

    @contextmanager
    def open(self, req, timeout):
        opener = request.build_opener(NoRedirect())
        self.started = time.perf_counter_ns()
        try:
            with opener.open(req, timeout=timeout) as response:
                self.headers_read = time.perf_counter_ns()
                if response.headers.get_content_type() != "text/event-stream":
                    raise ProbeError("response is not text/event-stream")
                yield response
        except (ProbeError, http.client.HTTPException, OSError) as exc:
            if self.frames:
                raise IncompleteCapture(exc, self) from None
            raise

    def events(self, response):
        for observed, event_type, raw_data in sse_events(response):
            if event_type == b"error":
                raise ProbeError("SSE error event", "sse_error")
            if raw_data.strip() == b"[DONE]":
                self.done = observed
                break
            try:
                event = json.loads(raw_data)
            except (ValueError, UnicodeError, RecursionError):
                raise ProbeError("invalid SSE JSON") from None
            if not isinstance(event, dict) or event.get("error") is not None:
                raise ProbeError("invalid or error SSE payload", "sse_error")
            yield observed, event

    def result(self, finishes, usage, timings, server_ids):
        return (self.started, self.headers_read, self.done, self.frames, finishes, usage, timings, server_ids,
                self.first_nonempty_choices_ns)


def has_text(value):
    return isinstance(value, str) and bool(value)


def classify_choices(choices, seen, finished, expected_choices):
    kinds = set()
    if not isinstance(choices, list):
        raise ProbeError("invalid choices array")
    for choice in choices:
        if not isinstance(choice, dict):
            raise ProbeError("invalid choice")
        index = choice.get("index", 0 if expected_choices == 1 else None)
        if type(index) is not int or not 0 <= index < expected_choices:
            raise ProbeError("invalid choice index")
        seen.add(index)
        reason = choice.get("finish_reason")
        previous_finish = finished.get(index)
        if reason is not None:
            if not has_text(reason) or reason.lower() in {"error", "abort", "aborted", "cancelled", "canceled"}:
                raise ProbeError("stream reported an unsuccessful finish", "unsuccessful_finish")
            finished[index] = reason if reason in STANDARD_FINISH else "other"
        delta = choice.get("delta") or {}
        if not isinstance(delta, dict):
            raise ProbeError("invalid choice delta")
        choice_kinds = set()
        if has_text(choice.get("text")) or has_text(delta.get("content")):
            choice_kinds.add("content")
        if has_text(delta.get("reasoning_content")) or has_text(delta.get("reasoning")):
            choice_kinds.add("reasoning")
        if delta.get("tool_calls") or delta.get("function_call"):
            choice_kinds.add("tool_call")
        if previous_finish is not None and (choice_kinds or finished[index] != previous_finish):
            raise ProbeError("choice changed after its terminal finish")
        kinds.update(choice_kinds)
    return kinds


# Server fields are untrusted. Retain recognizable opaque IDs and exact echoes of our own ID.
SERVER_ID_PREFIXES = ("chatcmpl-", "cmpl-", "req-", "request-")
OPAQUE_ID = re.compile(
    rf"(?:{'|'.join(SERVER_ID_PREFIXES)})?"
    r"(?:[a-fA-F0-9]{16,64}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})"
)
TIMING_FIELDS = ("time_to_first_token_ms", "generation_time_ms", "queue_time_ms", "mean_itl_ms")
STANDARD_FINISH = {"stop", "length", "tool_calls", "function_call", "content_filter"}


def retain_server_id(value, request_id):
    return isinstance(value, str) and (
        value == request_id
        or OPAQUE_ID.fullmatch(value) is not None
        or any(value == prefix + request_id for prefix in SERVER_ID_PREFIXES)
    )


def capture(req, timeout, request_id, expected_choices):
    captured = StreamCapture(expected_choices)
    seen = set()
    finished = {}
    usage = {}
    timings = {}
    server_ids = set()
    with captured.open(req, timeout) as response:
        header_id = response.headers.get("X-Request-Id", "")
        if retain_server_id(header_id, request_id):
            server_ids.add(header_id)
        for observed, event in captured.events(response):
            stream_id = event.get("id")
            attributable = retain_server_id(stream_id, request_id)
            if attributable:
                server_ids.add(stream_id)
            counts = event.get("usage")
            if isinstance(counts, dict):
                for key in ("prompt_tokens", "completion_tokens", "total_tokens"):
                    value = counts.get(key)
                    if type(value) is int and value >= 0:
                        usage[key] = value
                        attributable = True
            metrics = event.get("metrics")
            if isinstance(metrics, dict):
                for key in TIMING_FIELDS:
                    value = metrics.get(key)
                    if type(value) in (int, float) and 0 <= value < float("inf"):
                        timings[key] = value
                        attributable = True
            choices = event.get("choices", [])
            kinds = classify_choices(choices, seen, finished, expected_choices)
            if choices and captured.first_nonempty_choices_ns is None:
                captured.first_nonempty_choices_ns = observed
            if choices or attributable:
                captured.frames.append((observed, kinds, {}))
        if len(seen) != expected_choices or seen != set(finished):
            raise ProbeError("missing expected choices or terminal finish reasons", "missing_terminal_finish")
    return captured.result(finished, usage, timings, server_ids)


def capture_sglang(req, timeout, request_id):
    captured = StreamCapture(1)
    usage = {}
    finish = None
    previous_text = ""
    previous_count = 0
    with captured.open(req, timeout) as response:
        for observed, event in captured.events(response):
            meta = event.get("meta_info")
            if not isinstance(meta, dict) or meta.get("id") != request_id:
                raise ProbeError("native response ID does not match the target rid")
            if finish is not None:
                raise ProbeError("native stream continued after its terminal frame")
            kinds = set()
            text = event.get("text")
            if isinstance(text, str) and text != previous_text:
                if text:
                    kinds.add("native_text")
                previous_text = text
            for key in ("prompt_tokens", "completion_tokens", "cached_tokens"):
                value = meta.get(key)
                if type(value) is int and value >= 0:
                    usage[key] = value
            fields = {}
            if "completion_tokens" in meta:
                count = meta["completion_tokens"]
                if type(count) is not int or count < previous_count:
                    raise ProbeError("invalid or decreasing cumulative completion count")
                if count > previous_count:
                    kinds.add("generated")
                fields.update(output_tokens=count, output_tokens_delta=count - previous_count)
                previous_count = count
            reason = meta.get("finish_reason")
            if reason is not None:
                kind = reason.get("type") if isinstance(reason, dict) else reason
                if not isinstance(kind, str) or kind not in STANDARD_FINISH:
                    raise ProbeError("native stream reported an unsuccessful or unsupported finish",
                                     "unsuccessful_finish")
                finish = kind
            captured.frames.append((observed, kinds, fields))
        if finish is None:
            raise ProbeError("native stream is missing a terminal finish reason", "missing_terminal_finish")
    return captured.result({0: finish}, usage, {}, {request_id})


def write_spans(output, request_id, traceparent, start, headers, frames, choice_count, *,
                first_nonempty_choices_ns, done=None, failure=None):
    def span(phase, name, begin, end, **fields):
        row = dict(request_id=request_id, clock=f"client.{traceparent}.monotonic", phase=phase,
                   name=name, start_ns=begin, end_ns=end, scope="request", source="probe.py",
                   choice_count=choice_count, **fields)
        if failure is not None:
            row["stream_complete"] = False
        output.write(json.dumps(row) + "\n")

    if done is not None:
        span("client.total", "HTTP dispatch to SSE [DONE]", start, done, attributable_frame_count=len(frames))
    span("client.headers", "HTTP dispatch to response headers", start, headers)
    span("client.first_response_frame", "HTTP dispatch to first attributable SSE data frame", start, frames[0][0])
    if first_nonempty_choices_ns is not None:
        span("client.first_nonempty_choices", "HTTP dispatch to first SSE frame with nonempty OpenAI choices",
             start, first_nonempty_choices_ns)
    first_ms = {}
    for mark, kinds, fields in frames:
        for kind in sorted(kinds):
            if kind not in first_ms:
                first_ms[kind] = (mark - start) / 1e6
                first_fields = {"output_tokens": fields["output_tokens"]} if kind == "generated" else {}
                span("client.first_" + kind, "HTTP dispatch to first " + kind + " delta", start, mark, **first_fields)
        name = "Received SSE chunk (" + ", ".join(sorted(kinds)) + ")" if kinds else "Received SSE frame"
        span("client.chunk", name, mark, mark, **fields)
    output_marks = [mark for mark, kinds, _ in frames if kinds]
    if failure is not None:
        span("client.incomplete", "Incomplete SSE stream", failure.detected_at, failure.detected_at,
             reason=failure.reason, first_frame_ns=frames[0][0], last_frame_ns=frames[-1][0])
    elif output_marks:
        span("client.stream", "First to last output-bearing SSE chunk", output_marks[0], output_marks[-1])
    return first_ms, len(output_marks)


def report(output, request_id, traceparent, capture_data):
    start, headers, done, frames, finishes, usage, timings, server_ids, first_nonempty_choices_ns = capture_data
    first_ms, output_count = write_spans(output, request_id, traceparent, start, headers, frames, len(finishes),
                                         first_nonempty_choices_ns=first_nonempty_choices_ns, done=done)
    summary = dict(request_id=request_id, traceparent=traceparent, server_ids=sorted(server_ids),
                   sse_done_ms=(done - start) / 1e6, first_delta_ms=first_ms,
                   output_bearing_chunks=output_count, observed_choices=len(finishes), finish_reasons=finishes,
                   server_usage=usage, server_metrics_ms=timings)
    if first_nonempty_choices_ns is not None:
        summary["first_nonempty_choices_ms"] = (first_nonempty_choices_ns - start) / 1e6
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True, help="Full HTTP(S) generation URL")
    parser.add_argument("--protocol", choices=("openai", "sglang-native"), default="openai")
    parser.add_argument("--request", required=True, type=Path, help="UTF-8 JSON request file with stream:true")
    parser.add_argument("--out", required=True, type=Path, help="New JSONL path")
    parser.add_argument("--request-id", help="Opaque correlation ID; default is random")
    parser.add_argument("--api-key-env", help="Name of an environment variable containing an optional bearer token")
    parser.add_argument("--timeout", type=float, default=180, help="Socket operation timeout in seconds (default 180)")
    args = parser.parse_args()
    request_id = args.request_id or "rt-" + uuid.uuid4().hex
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,128}", request_id):
        raise ProbeError("request ID must contain 1 to 128 ASCII letters, digits, '.', '_' or '-'")
    if not math.isfinite(args.timeout) or args.timeout <= 0:
        raise ProbeError("timeout must be finite and positive")
    parts = parse.urlsplit(args.url)
    if parts.scheme not in {"http", "https"} or not parts.hostname or parts.username is not None or parts.fragment:
        raise ProbeError("expected an HTTP(S) URL without userinfo or fragment")
    body = args.request.read_bytes()
    try:
        spec = json.loads(body.decode("utf-8-sig"))
    except (ValueError, UnicodeError):
        raise ProbeError("invalid UTF-8 JSON request") from None
    if not isinstance(spec, dict) or spec.get("stream") is not True:
        raise ProbeError("request must contain stream:true")
    expected_choices = spec.get("n", 1)
    if type(expected_choices) is not int or expected_choices < 1:
        raise ProbeError("n must be a positive integer")
    prompts = spec.get("prompt")
    if isinstance(prompts, list) and prompts and isinstance(prompts[0], (str, list)):
        expected_choices *= len(prompts)
    if args.protocol == "sglang-native":
        sampling = spec.get("sampling_params", {})
        ids = spec.get("input_ids")
        embeds = spec.get("input_embeds")
        has_ids = isinstance(ids, list) and all(type(i) is int and i >= 0 for i in ids)
        has_embeds = (isinstance(embeds, list) and bool(embeds) and all(isinstance(row, list) and row
                      and all(type(value) in (int, float) for value in row) for row in embeds))
        inputs = [v for v in (spec.get("text"), ids, embeds) if v is not None]
        if (not isinstance(sampling, dict) or type(sampling.get("n", 1)) is not int or sampling.get("n", 1) != 1
                or len(inputs) != 1 or not (isinstance(spec.get("text"), str) or has_ids or has_embeds)):
            raise ProbeError("native capture requires a single generated sequence")
        if spec.get("rid", request_id) != request_id:
            raise ProbeError("native rid must match --request-id")
        spec["rid"] = request_id
        body = json.dumps(spec).encode("utf-8")
    traceparent = "00-" + uuid.uuid4().hex + "-" + uuid.uuid4().hex[-16:] + "-01"
    headers = {"Content-Type": "application/json", "Accept": "text/event-stream",
               "X-Request-Id": request_id, "traceparent": traceparent}
    if args.api_key_env:
        token = os.environ.get(args.api_key_env)
        if not token:
            raise ProbeError("API key environment variable is missing or empty")
        headers["Authorization"] = "Bearer " + token
    req = request.Request(args.url, data=body, headers=headers, method="POST")
    try:
        output = args.out.open("x", encoding="utf-8", newline="\n")
    except FileExistsError:
        raise ProbeError("output already exists; choose a new JSONL path") from None
    failure = None
    try:
        with output:
            try:
                if args.protocol == "sglang-native":
                    captured = capture_sglang(req, args.timeout, request_id)
                else:
                    captured = capture(req, args.timeout, request_id, expected_choices)
            except IncompleteCapture as exc:
                failure = exc
                partial = failure.captured
                write_spans(output, request_id, traceparent, partial.started, partial.headers_read,
                            partial.frames, partial.choice_count,
                            first_nonempty_choices_ns=partial.first_nonempty_choices_ns, failure=failure)
            else:
                summary = report(output, request_id, traceparent, captured)
    except BaseException as exc:
        try:
            args.out.unlink(missing_ok=True)
        except OSError:
            pass
        if failure is not None and isinstance(exc, OSError):
            raise failure from None
        raise
    if failure is not None:
        raise failure
    print(json.dumps(summary))


if __name__ == "__main__":
    try:
        main()
    except ProbeError as exc:
        sys.exit(str(exc))
    except error.HTTPError as exc:
        sys.exit(f"HTTP {exc.code}; capture failed")
    except (http.client.HTTPException, OSError, ValueError) as exc:
        sys.exit(f"capture failed ({type(exc).__name__})")
