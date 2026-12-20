"""Bounded incremental syntax and event statistics for two trace JSON schemas.

This module performs no IO and does not verify a producer original. A caller
must separately establish the complete selected source bytes, hash, identity
and read_version (for example with remote_io.scan_original). parse_complete
only describes syntax/schema acceptance of the bytes supplied to this scanner.
"""
from __future__ import annotations

import codecs
import json
import math
import re


_WS = frozenset(b' \t\r\n')
_VALUE_END = frozenset(b' \t\r\n,]}')
_NAME_SAMPLE_BYTES = 1024
_STRING_SPECIAL = re.compile(rb'["\\]')
_CONTAINER_SPECIAL = re.compile(rb'["{}\[\]]')
_PRIMITIVE_END = re.compile(rb'[ \t\r\n,\]}]')


def _reject_constant(value):
    raise ValueError('Nonstandard JSON numeric constant is unsupported: ' + value)


def _unique_pairs(pairs):
    """Avoid silently choosing one duplicate event/metadata object field."""
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('Duplicate JSON object field')
        result[key] = value
    return result


class TraceEventScanner:
    """Consume contiguous raw bytes without retaining a whole trace.

    JSON/UTF8/schema failures are retained in finish()['error']; subsequent
    consume calls only account for their byte counts. This lets the caller
    choose whether to finish its independent original hash scan after failure.
    Incorrect caller types/offsets or reuse after finish raise TypeError or
    ValueError. No automatic retry, read, resampling or backend inference occurs.

    max_event_bytes bounds each event, ignored metadata value and wrapper key.
    max_depth bounds nested containers within one such value; the outer trace
    array and optional wrapper object are structural and do not use that budget.
    Operator names are actual bounded samples, never a top-K frequency claim.
    """

    def __init__(self, max_event_bytes=4 * 1024**2, max_depth=64, name_limit=512):
        for label, value, minimum in (
            ('max_event_bytes', max_event_bytes, 1),
            ('max_depth', max_depth, 1),
            ('name_limit', name_limit, 0),
        ):
            if type(value) is not int or value < minimum:
                raise ValueError(label + ' must be an integer >= ' + str(minimum))
        self.max_event_bytes = max_event_bytes
        self.max_depth = max_depth
        self.name_limit = name_limit
        self._utf8 = codecs.getincrementaldecoder('utf-8')('strict')
        self._next_offset = 0
        self._examined = 0
        self._state = 'root'
        self._schema = None
        self._wrapper = False
        self._trace_seen = False
        self._trace_complete = False
        self._pending_key = None
        self._frame = None
        self._peak = 0
        self._error = None
        self._finished = False
        self._result = None
        self._events = 0
        self._duration_count = 0
        self._duration_sum = 0.0
        self._sum_overflow = False
        self._invalid = {}
        self._names = set()
        self._names_truncated = False
        self._names_omitted_occurrences = 0

    def _fail(self, kind, message, offset):
        if self._error is None:
            self._error = {
                'kind': kind,
                'message': message[:512],
                'byte_offset': offset,
                'event_index': self._events,
                'context': self._state,
            }
        self._frame = None

    def consume(self, raw, offset):
        """Accept the next contiguous byte range; return no derived verdict."""
        if self._finished:
            raise ValueError('Scanner is already finished')
        if not isinstance(raw, (bytes, bytearray, memoryview)):
            raise TypeError('raw must be bytes-like')
        if type(offset) is not int or offset != self._next_offset:
            raise ValueError('Expected contiguous byte offset ' + str(self._next_offset))
        raw = raw if isinstance(raw, bytes) else bytes(raw)
        self._next_offset += len(raw)
        if self._error is not None:
            return
        pending = len(self._utf8.getstate()[0])
        try:
            # Validate across raw chunk boundaries, without replacing bad bytes.
            self._utf8.decode(raw, final=False)
        except UnicodeDecodeError as exc:
            self._fail('invalid_utf8', str(exc), offset - pending + exc.start)
            return
        index = 0
        while index < len(raw):
            # C-level searches skip ordinary string/container bytes in runs.
            # They do not decode JSON or retry an incomplete growing value.
            advanced = self._skip_frame_run(raw, index, offset)
            if self._error is not None:
                break
            if advanced != index:
                index = advanced
                continue
            absolute = offset + index
            self._process(raw[index], absolute)
            self._examined = absolute + 1
            if self._error is not None:
                break
            index += 1

    def _skip_frame_run(self, raw, index, offset):
        frame = self._frame
        if frame is None or frame['escape']:
            return index
        if frame['string']:
            pattern = _STRING_SPECIAL
        elif frame['mode'] == 'container':
            pattern = _CONTAINER_SPECIAL
        elif frame['mode'] == 'primitive':
            pattern = _PRIMITIVE_END
        else:
            return index
        match = pattern.search(raw, index)
        end = len(raw) if match is None else match.start()
        if end == index:
            return index
        available = self.max_event_bytes - len(frame['data'])
        wanted = end - index
        taken = min(available, wanted)
        frame['data'].extend(raw[index:index + taken])
        self._peak = max(self._peak, len(frame['data']))
        self._examined = offset + index + taken
        if taken != wanted:
            self._fail('resource_exceeded', 'JSON value exceeds max_event_bytes',
                       offset + index + taken)
        return index + taken

    def _start_frame(self, kind, byte, offset):
        self._frame = {
            'kind': kind, 'start': offset, 'data': bytearray(),
            'mode': None, 'stack': [], 'string': False, 'escape': False,
        }
        self._feed_frame(byte, offset)

    def _feed_frame(self, byte, offset):
        """Return False only when a primitive ended before the current byte.

        Framing visits each supplied byte once and decodes each complete value
        once. It never repeatedly raw_decodes an unfinished growing prefix.
        """
        frame = self._frame
        if frame['mode'] == 'primitive' and byte in _VALUE_END:
            self._finish_frame()
            return False
        if len(frame['data']) >= self.max_event_bytes:
            self._fail('resource_exceeded', 'JSON value exceeds max_event_bytes', offset)
            return True
        frame['data'].append(byte)
        self._peak = max(self._peak, len(frame['data']))
        if frame['mode'] is None:
            if byte in (ord('{'), ord('[')):
                frame['mode'] = 'container'
                frame['stack'].append(ord('}') if byte == ord('{') else ord(']'))
            elif byte == ord('"'):
                frame['mode'] = 'string'
                frame['string'] = True
            else:
                frame['mode'] = 'primitive'
            return True
        if frame['string']:
            if frame['escape']:
                frame['escape'] = False
            elif byte == ord('\\'):
                frame['escape'] = True
            elif byte == ord('"'):
                frame['string'] = False
                if frame['mode'] == 'string':
                    self._finish_frame()
            return True
        if byte == ord('"'):
            frame['string'] = True
        elif byte in (ord('{'), ord('[')):
            if len(frame['stack']) >= self.max_depth:
                self._fail('resource_exceeded', 'JSON value exceeds max_depth', offset)
                return True
            frame['stack'].append(ord('}') if byte == ord('{') else ord(']'))
        elif byte in (ord('}'), ord(']')):
            if not frame['stack'] or frame['stack'][-1] != byte:
                self._fail('invalid_json', 'Mismatched JSON closing delimiter', offset)
                return True
            frame['stack'].pop()
            if not frame['stack']:
                self._finish_frame()
        return True

    def _finish_frame(self):
        frame = self._frame
        self._frame = None
        try:
            text = frame['data'].decode('utf-8', errors='strict')
            value = json.loads(
                text, parse_constant=_reject_constant, object_pairs_hook=_unique_pairs,
            )
        except json.JSONDecodeError as exc:
            # JSONDecoder.pos counts characters, whereas receipts cite raw bytes.
            relative = len(text[:exc.pos].encode('utf-8'))
            self._fail('invalid_json', exc.msg, frame['start'] + relative)
            return
        except UnicodeDecodeError as exc:
            self._fail('invalid_utf8', str(exc), frame['start'] + exc.start)
            return
        except (ValueError, OverflowError, RecursionError) as exc:
            self._fail('invalid_json_value', str(exc), frame['start'])
            return
        if frame['kind'] == 'key':
            if not isinstance(value, str):
                self._fail('invalid_schema', 'Wrapper key must be a JSON string', frame['start'])
                return
            if value == 'traceEvents':
                if self._trace_seen:
                    self._fail('invalid_schema', 'Duplicate wrapper traceEvents field', frame['start'])
                    return
                self._trace_seen = True
            self._pending_key = value
            self._state = 'wrapper_colon'
        elif frame['kind'] == 'metadata':
            self._pending_key = None
            self._state = 'wrapper_delimiter'
        else:
            if not isinstance(value, dict):
                self._fail('invalid_schema', 'Each trace event must be an object', frame['start'])
                return
            self._record_event(value)
            self._events += 1
            self._state = 'event_delimiter'

    def _close_trace(self):
        self._trace_complete = True
        self._state = 'wrapper_delimiter' if self._wrapper else 'trailing'
        self._pending_key = None

    def _close_wrapper(self, offset):
        if not self._trace_seen or not self._trace_complete:
            self._fail('invalid_schema', 'Wrapper requires one traceEvents array', offset)
        else:
            self._state = 'trailing'

    def _process(self, byte, offset):
        # Only a primitive delimiter needs to be processed a second time: once
        # to complete the value, then once by its surrounding grammar state.
        if self._frame is not None:
            if self._feed_frame(byte, offset) or self._error is not None:
                return
        if byte in _WS:
            return
        state = self._state
        if state == 'root':
            if byte == ord('['):
                self._schema = 'event_array_v1'
                self._state = 'event_or_end'
            elif byte == ord('{'):
                self._schema = 'chrome_trace_object_v1'
                self._wrapper = True
                self._state = 'wrapper_key_or_end'
            else:
                self._fail('unsupported_schema', 'Expected trace event array or Chrome trace object', offset)
        elif state in ('event_or_end', 'event_required'):
            if byte == ord(']') and state == 'event_or_end':
                self._close_trace()
            elif byte == ord('{'):
                self._start_frame('event', byte, offset)
            else:
                self._fail('invalid_schema', 'Expected event object without missing or trailing comma', offset)
        elif state == 'event_delimiter':
            if byte == ord(','):
                self._state = 'event_required'
            elif byte == ord(']'):
                self._close_trace()
            else:
                self._fail('invalid_json', 'Expected comma or trace array closing bracket', offset)
        elif state in ('wrapper_key_or_end', 'wrapper_key_required'):
            if byte == ord('}') and state == 'wrapper_key_or_end':
                self._close_wrapper(offset)
            elif byte == ord('"'):
                self._start_frame('key', byte, offset)
            else:
                self._fail('invalid_json', 'Expected wrapper key without missing or trailing comma', offset)
        elif state == 'wrapper_colon':
            if byte == ord(':'):
                self._state = 'wrapper_value'
            else:
                self._fail('invalid_json', 'Expected colon after wrapper key', offset)
        elif state == 'wrapper_value':
            if self._pending_key == 'traceEvents':
                if byte == ord('['):
                    self._state = 'event_or_end'
                else:
                    self._fail('invalid_schema', 'Wrapper traceEvents must be an array', offset)
            elif byte in b',]}:':
                self._fail('invalid_json', 'Expected metadata JSON value', offset)
            else:
                self._start_frame('metadata', byte, offset)
        elif state == 'wrapper_delimiter':
            if byte == ord(','):
                self._state = 'wrapper_key_required'
            elif byte == ord('}'):
                self._close_wrapper(offset)
            else:
                self._fail('invalid_json', 'Expected comma or wrapper closing brace', offset)
        elif state == 'trailing':
            self._fail('invalid_json', 'Trailing content after complete trace JSON', offset)

    def _invalid_field(self, reason):
        self._invalid[reason] = self._invalid.get(reason, 0) + 1

    def _record_event(self, event):
        name = event.get('name')
        if isinstance(name, str):
            # Character length rejects obviously oversized names before encoding.
            fits = len(name) <= _NAME_SAMPLE_BYTES
            if fits:
                try:
                    fits = len(name.encode('utf-8', errors='strict')) <= _NAME_SAMPLE_BYTES
                except UnicodeEncodeError:
                    fits = False
            if fits and name in self._names:
                pass
            elif fits and len(self._names) < self.name_limit:
                self._names.add(name)
            else:
                self._names_truncated = True
                self._names_omitted_occurrences += 1
        if event.get('ph') != 'X':
            return
        if 'dur' not in event:
            self._invalid_field('duration_missing')
            return
        duration = event['dur']
        if type(duration) not in (int, float):
            self._invalid_field('duration_not_numeric')
            return
        try:
            finite = float(duration)
        except OverflowError:
            self._invalid_field('duration_not_finite')
            return
        if not math.isfinite(finite):
            self._invalid_field('duration_not_finite')
        elif finite < 0:
            self._invalid_field('duration_negative')
        else:
            self._duration_count += 1
            if not self._sum_overflow:
                accumulated = self._duration_sum + finite
                if math.isfinite(accumulated):
                    self._duration_sum = accumulated
                else:
                    self._sum_overflow = True
                    self._invalid_field('duration_sum_overflow')

    def finish(self):
        """End the supplied byte stream and return a JSON-serializable summary."""
        if self._finished:
            # Return a fresh projection, so caller mutations do not change it.
            return json.loads(json.dumps(self._result, allow_nan=False))
        if self._error is None:
            pending = len(self._utf8.getstate()[0])
            try:
                self._utf8.decode(b'', final=True)
            except UnicodeDecodeError as exc:
                self._fail('invalid_utf8', str(exc), self._next_offset - pending + exc.start)
        if self._error is None and self._frame is not None:
            if self._frame['mode'] == 'primitive':
                self._finish_frame()
            else:
                self._fail('unexpected_eof', 'Incomplete JSON value at EOF', self._next_offset)
        if self._error is None and self._state != 'trailing':
            self._fail('unexpected_eof', 'Incomplete trace JSON at EOF', self._next_offset)
        complete = self._error is None
        duration_complete = complete and not self._invalid and not self._sum_overflow
        self._result = {
            'format': 'incremental_trace_events_v1',
            'parse_complete': complete,
            'schema': self._schema,
            'status': 'complete' if duration_complete else 'partial',
            'trace_event_count': self._events,
            'x_duration_event_count': self._duration_count,
            'event_duration_sum_us': None if self._sum_overflow else self._duration_sum,
            'duration_statistics_status': 'complete' if duration_complete else 'partial',
            'sum_overflow': self._sum_overflow,
            'operator_names': sorted(self._names),
            'operator_names_truncated': self._names_truncated,
            'operator_names_omitted_occurrences': self._names_omitted_occurrences,
            'operator_names_meaning': 'Bounded actual names in encounter order, sorted for output; not top-K or a complete operator inventory',
            'invalid_fields': dict(sorted(self._invalid.items())),
            'error': None if self._error is None else dict(self._error),
            'raw_bytes_received': self._next_offset,
            'syntax_bytes_examined': self._examined,
            'event_buffer_peak_bytes': self._peak,
            'limits': {
                'max_event_bytes': self.max_event_bytes,
                'max_depth': self.max_depth,
                'name_limit': self.name_limit,
                'max_sample_name_utf8_bytes': _NAME_SAMPLE_BYTES,
                'depth_meaning': 'Nested containers within one event or ignored metadata value; structural wrapper/trace array excluded',
            },
            'original_verification_required': True,
            'limitations': [
                'parse_complete covers supplied bytes only; caller must separately verify complete source range, hash, identity and read_version.',
                'Only top-level event object arrays or one Chrome object with a unique traceEvents array are supported.',
                'Each event, ignored metadata value and wrapper key has a byte bound; nested object duplicate fields and nonstandard NaN/Infinity constants are rejected.',
                'Operator names are bounded actual samples; names over 1024 UTF8 bytes and names beyond name_limit are omitted with truncation metadata.',
                'Finite nonnegative numeric X durations are accumulated; invalid fields and sum overflow make duration statistics partial.',
                'Duration sums can overlap across threads and ranks; they are not wall-clock shares, step counts or causal bottleneck evidence.',
                'JSON integer conversion also depends on the executing Python integer-string limit; conversion failures are explicit errors.',
            ],
        }
        self._finished = True
        return json.loads(json.dumps(self._result, allow_nan=False))
