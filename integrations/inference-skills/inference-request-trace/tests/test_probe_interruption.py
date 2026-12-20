"""Exercise the probe CLI against complete and interrupted local SSE responses."""

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from threading import Event, Thread
import unittest


PROBE = Path(__file__).resolve().parents[1] / "scripts" / "probe.py"
RID = "trace-fixture-rid"
PROMPT = "private-fixture-prompt"
OUTPUT = "private-fixture-output"
TOKEN = "private-fixture-key"
ERROR = "private-fixture-error"
HEADER_ID = "private-fixture-header"
BODY_ID = "private-fixture-body-id"
QUERY = "private-fixture-query"
DONE = b"data: [DONE]\n\n"


def data_frame(payload):
    return b"data: " + json.dumps(payload).encode("utf-8") + b"\n\n"


def output_frame(protocol, count, finish=None):
    if protocol == "sglang-native":
        meta = {"id": RID, "prompt_tokens": 7, "completion_tokens": count,
                "finish_reason": {"type": finish, "matched": ERROR} if finish else None}
        return data_frame({"text": OUTPUT + str(count), "meta_info": meta})
    choice = {"index": 0, "delta": {} if finish else {"content": OUTPUT}, "finish_reason": finish}
    return data_frame({"id": BODY_ID, "choices": [choice]})


class ProbeInterruptionTest(unittest.TestCase):
    protocols = ("openai", "sglang-native")

    def run_probe(self, protocol, payload, *, stall=False, existing=None):
        received_auth = []
        release_handler = Event()

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                received_auth.append(self.headers.get("Authorization"))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("X-Request-Id", HEADER_ID)
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(payload)
                if stall:
                    release_handler.wait(10)
                self.close_connection = True

            def log_message(self, *args):
                pass

        with tempfile.TemporaryDirectory() as folder, HTTPServer(("127.0.0.1", 0), Handler) as server:
            spec = Path(folder) / "request.json"
            prompt_field = "text" if protocol == "sglang-native" else "prompt"
            spec.write_text(json.dumps({prompt_field: PROMPT, "stream": True}), encoding="utf-8")
            output = Path(folder) / "client.jsonl"
            if existing is not None:
                output.write_bytes(existing)
            worker = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
            worker.start()
            try:
                run = subprocess.run(
                    [sys.executable, str(PROBE), "--protocol", protocol, "--request-id", RID,
                     "--request", str(spec), "--out", str(output), "--timeout", "1" if stall else "2",
                     "--url", f"http://127.0.0.1:{server.server_port}/generate?tag={QUERY}",
                     "--api-key-env", "PROBE_FIXTURE_API_KEY"],
                    env={**os.environ, "NO_PROXY": "127.0.0.1", "no_proxy": "127.0.0.1",
                         "PROBE_FIXTURE_API_KEY": TOKEN},
                    check=False, capture_output=True, encoding="utf-8", timeout=10,
                )
            finally:
                release_handler.set()
                server.shutdown()
                worker.join()
            captured = output.read_bytes() if output.exists() else None
        diagnostic = run.stdout + run.stderr + (captured or b"").decode("utf-8")
        for secret in (PROMPT, OUTPUT, TOKEN, ERROR, HEADER_ID, BODY_ID, QUERY):
            self.assertNotIn(secret, diagnostic)
        self.assertEqual(received_auth, [] if existing is not None else ["Bearer " + TOKEN])
        return run, captured

    def partial_rows(self, run, captured, reason, diagnostic):
        self.assertNotEqual(run.returncode, 0)
        self.assertEqual(run.stdout, "")
        self.assertIn(diagnostic, run.stderr)
        self.assertIsNotNone(captured, run.stderr)
        rows = [json.loads(line) for line in captured.splitlines()]
        phases = [row["phase"] for row in rows]
        self.assertEqual(phases[0], "client.headers")
        self.assertEqual(phases.count("client.incomplete"), 1)
        self.assertEqual(phases[-1], "client.incomplete")
        self.assertNotIn("client.total", phases)
        self.assertNotIn("client.stream", phases)
        self.assertTrue(all(row["stream_complete"] is False for row in rows))
        self.assertEqual({row["request_id"] for row in rows}, {RID})
        self.assertEqual({row["choice_count"] for row in rows}, {1})
        self.assertEqual(len({row["clock"] for row in rows}), 1)
        chunks = [row for row in rows if row["phase"] == "client.chunk"]
        incomplete = rows[-1]
        self.assertEqual(incomplete["first_frame_ns"], chunks[0]["start_ns"])
        self.assertEqual(incomplete["last_frame_ns"], chunks[-1]["end_ns"])
        self.assertGreaterEqual(incomplete["start_ns"], incomplete["last_frame_ns"])
        self.assertEqual(incomplete["end_ns"], incomplete["start_ns"])
        self.assertEqual(incomplete["reason"], reason)
        return rows, chunks

    def test_interrupted_output_retains_validated_frame_boundaries(self):
        for protocol in self.protocols:
            prefix = output_frame(protocol, 1) + output_frame(protocol, 3)
            cases = (
                ("unfinished SSE frame", output_frame(protocol, 9).rstrip(b"\n"), False, "eof_before_done",
                 "SSE ended before a complete [DONE] event"),
                ("invalid JSON", b"data: " + ERROR.encode("ascii") + b"\n\n", False, "invalid_sse",
                 "invalid SSE JSON"),
                ("error event", b"event: error\n" + data_frame({"error": ERROR}), False, "sse_error",
                 "SSE error event"),
                ("transport timeout", b"", True, "timeout", "TimeoutError"),
                ("missing finish", DONE, False, "missing_terminal_finish", "terminal finish"),
            )
            for interruption, suffix, stall, reason, diagnostic in cases:
                with self.subTest(protocol=protocol, interruption=interruption):
                    run, captured = self.run_probe(protocol, prefix + suffix, stall=stall)
                    rows, chunks = self.partial_rows(run, captured, reason, diagnostic)
                    self.assertEqual(len(chunks), 2)
                    phase = "client.first_generated" if protocol == "sglang-native" else "client.first_content"
                    first = next(row for row in rows if row["phase"] == phase)
                    self.assertEqual(first["start_ns"], rows[0]["start_ns"])
                    self.assertEqual(first["end_ns"], chunks[0]["start_ns"])
                    if protocol == "sglang-native":
                        self.assertEqual([row["output_tokens"] for row in chunks], [1, 3])
                        self.assertEqual([row["output_tokens_delta"] for row in chunks], [1, 2])
                    else:
                        self.assertTrue(all("output_tokens" not in row for row in chunks))

    def test_terminal_frame_without_done_is_still_incomplete(self):
        for protocol in self.protocols:
            with self.subTest(protocol=protocol):
                terminal = output_frame(protocol, 1, "stop")
                run, captured = self.run_probe(protocol, output_frame(protocol, 1) + terminal)
                rows, chunks = self.partial_rows(run, captured, "eof_before_done",
                                                 "SSE ended before a complete [DONE] event")
                self.assertEqual(len(chunks), 2)
                self.assertTrue(all("finish_reasons" not in row and "sse_done_ms" not in row for row in rows))

    def test_role_only_frame_is_retained_without_output_delta(self):
        role = data_frame({"id": BODY_ID, "choices": [{"index": 0, "delta": {"role": "assistant"}}]})
        run, captured = self.run_probe("openai", role)
        rows, chunks = self.partial_rows(run, captured, "eof_before_done",
                                         "SSE ended before a complete [DONE] event")
        self.assertEqual([row["phase"] for row in rows],
                         ["client.headers", "client.first_response_frame", "client.first_nonempty_choices",
                          "client.chunk", "client.incomplete"])
        self.assertEqual(rows[1]["end_ns"], chunks[0]["start_ns"])
        self.assertEqual(rows[2]["end_ns"], chunks[0]["start_ns"])
        self.assertNotIn("output_tokens", chunks[0])

    def test_usage_followed_by_invalid_choices_has_no_choices_marker(self):
        usage = data_frame({"choices": [], "usage": {"prompt_tokens": 2}})
        malformed = data_frame({"choices": [{"index": 0}, {"index": 2}]})
        run, captured = self.run_probe("openai", usage + malformed)
        rows, chunks = self.partial_rows(run, captured, "invalid_sse", "invalid choice index")
        self.assertEqual(len(chunks), 1)
        self.assertNotIn("client.first_nonempty_choices", [r["phase"] for r in rows])

    def test_failure_before_first_valid_frame_leaves_no_artifact(self):
        for protocol in self.protocols:
            for wire in (b"", b"data: " + ERROR.encode("ascii") + b"\n\n"):
                with self.subTest(protocol=protocol, wire=wire):
                    run, captured = self.run_probe(protocol, wire)
                    self.assertNotEqual(run.returncode, 0)
                    self.assertEqual(run.stdout, "")
                    self.assertIsNone(captured)

    def test_existing_output_is_preserved_without_sending_request(self):
        existing = b"existing output\n"
        run, captured = self.run_probe("openai", b"", existing=existing)
        self.assertNotEqual(run.returncode, 0)
        self.assertEqual(run.stdout, "")
        self.assertIn("output already exists", run.stderr)
        self.assertEqual(captured, existing)

    def test_success_keeps_completed_timeline_and_stdout_summary(self):
        for protocol in self.protocols:
            with self.subTest(protocol=protocol):
                wire = output_frame(protocol, 1) + output_frame(protocol, 3) + output_frame(protocol, 3, "stop") + DONE
                run, captured = self.run_probe(protocol, wire)
                self.assertEqual(run.returncode, 0, run.stderr)
                self.assertEqual(run.stderr, "")
                rows = [json.loads(line) for line in captured.splitlines()]
                phases = [row["phase"] for row in rows]
                self.assertEqual(phases[:2], ["client.total", "client.headers"])
                self.assertEqual(phases.count("client.chunk"), 3)
                self.assertEqual(phases[-1], "client.stream")
                self.assertNotIn("client.incomplete", phases)
                self.assertTrue(all("stream_complete" not in row for row in rows))
                summary = json.loads(run.stdout)
                self.assertEqual(summary["finish_reasons"], {"0": "stop"})
                self.assertEqual(summary["output_bearing_chunks"], 2)
                self.assertGreaterEqual(summary["sse_done_ms"], 0)


if __name__ == "__main__":
    unittest.main()
