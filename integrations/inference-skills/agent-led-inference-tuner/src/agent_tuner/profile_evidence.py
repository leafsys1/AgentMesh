"""Join verified originals into immediate, non-stage Profile completion records.

No remote reads or profiler calls occur here. The caller supplies complete raw
producer logs or a verified finite log scan, actual worker PIDs, and metadata
parsed from verified full reads. Selected scan lines are never a complete log.
"""
from __future__ import annotations

from datetime import datetime, timedelta
import hashlib
import json
import posixpath
import re

from .profile_lifecycle import _original_path, _reference, namespace


_LOG = re.compile(r'^\[(?P<time>\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})[^\]]*?\bTP(?P<rank>\d+)[^\]]*\]\s*(?P<body>.*)$')
_START = re.compile(r'^Profiling starts(?P<stage> for \w+)?\. Traces will be saved to: (?P<output>.+) \(with profile id: (?P<profile>.+)\)$')
_DONE = re.compile(r'^Profiling done\. Traces are saved to: (?P<output>.+)$')
_NATIVE = re.compile(r'.+_(?P<pid>\d+)_(?P<time>\d{17})_ascend_pt')
_META = re.compile(r'profiler_info(?:_(?P<rank>\d+))?\.json')


class ProfileLogScanner:
    """Bounded memory event join over a finite original, including huge noise.

    Only the first candidate start/done per controlled rank is retained. Counts
    and intervening starts preserve the full-log uniqueness rules. An overlong
    potentially relevant native line is unavailable evidence, never truncated
    event text. Unrelated long lines can be discarded without an analysis cap.
    """
    _line_limit = 64 * 1024
    _native_prefix = re.compile(rb'^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}')
    # Match str.splitlines() on UTF-8 originals, including across range edges.
    _break = re.compile(rb'\r\n?|\n|\v|\f|\x1c|\x1d|\x1e|\xc2\x85|\xe2\x80[\xa8\xa9]')

    def __init__(self, output, ranks, watched_lines=()):
        self.output = output
        self.ranks = list(ranks)
        self.states = {rank: {'start_count': 0, 'done_count': 0,
                              'intervening_start': False, 'events': []} for rank in ranks}
        self.buffer = bytearray(); self.line_offset = 0; self.offset = 0
        self.dropping = False; self.parse_complete = True; self.pending = b''
        self.watched = [{'reference': dict(ref), 'hasher': hashlib.sha256(), 'read_bytes': 0}
                        for ref in watched_lines]

    def consume(self, raw, offset):
        if offset != self.offset:
            raise ValueError('Profile log scanner requires contiguous original ranges')
        for watched in self.watched:
            ref = watched['reference']
            begin = max(offset, ref['line_offset'])
            end = min(offset + len(raw), ref['line_offset'] + ref['line_bytes'])
            if begin < end:
                watched['hasher'].update(raw[begin - offset:end - offset])
                watched['read_bytes'] += end - begin
        data = self.pending + raw
        origin = offset - len(self.pending)
        hold = 2 if data.endswith(b'\xe2\x80') else 1 if data.endswith((b'\xc2', b'\xe2')) else 0
        self.pending = data[-hold:] if hold else b''
        data = data[:-hold] if hold else data
        position = 0
        for boundary in self._break.finditer(data):
            self._piece(data[position:boundary.start()])
            if not self.dropping:
                self._line(bytes(self.buffer), self.line_offset)
            self.buffer.clear(); self.dropping = False
            self.line_offset = origin + boundary.end()
            position = boundary.end()
        self._piece(data[position:])
        self.offset += len(raw)

    def _piece(self, piece):
        if self.dropping:
            return
        available = self._line_limit - len(self.buffer)
        self.buffer.extend(piece[:available])
        if len(piece) > available:
            prefix = bytes(self.buffer)
            head = _LOG.fullmatch(prefix.decode('utf-8', errors='replace'))
            if (self._native_prefix.match(prefix) and b']' not in prefix
                    or head and head['body'].startswith(('Profiling starts', 'Profiling done.'))):
                self.parse_complete = False
            self.buffer.clear(); self.dropping = True

    def _line(self, raw, offset):
        try:
            line = raw.decode('utf-8')
        except UnicodeDecodeError:
            if self._native_prefix.match(raw):
                self.parse_complete = False
            return
        events = _events(line)
        # A physical native event line must contain exactly one parsed event.
        if len(events) != 1:
            return
        event = events[0]
        state = self.states.get(event['rank'])
        if state is None:
            return
        event.update(index=offset, line_offset=offset, line_bytes=len(raw),
                     line_sha256='sha256:' + hashlib.sha256(raw).hexdigest(), raw=line)
        candidate = (event['kind'] == 'start' and event['output'] == self.output
                     and namespace(event['profile']) == posixpath.basename(posixpath.normpath(self.output)))
        if event['kind'] == 'start':
            if state['start_count'] and not state['done_count']:
                state['intervening_start'] = True
            if candidate:
                state['start_count'] += 1
                state['last_start'] = event
                if state['start_count'] == 1:
                    state['events'].append(event)
        elif state['start_count'] and event['output'] == self.output:
            state['done_count'] += 1
            state['last_done'] = event
            if state['done_count'] == 1:
                state['events'].append(event)

    def finish(self):
        self._piece(self.pending)
        self.pending = b''
        if self.buffer and not self.dropping:
            self._line(bytes(self.buffer), self.line_offset)
        self.buffer.clear()
        return {'format': 'native_immediate_log_scan_v1', 'output_dir': self.output,
                'expected_ranks': self.ranks, 'parse_complete': self.parse_complete,
                'scanned_bytes': self.offset,
                'watched_lines': [dict(item['reference'], read_bytes=item['read_bytes'],
                                       observed_sha256='sha256:' + item['hasher'].hexdigest())
                                  for item in self.watched],
                'rank_scans': [dict(value, rank_id=rank) for rank, value in self.states.items()]}


def _scan_events(scan, source, control, require_parse_complete=True):
    """Validate the scan provenance and selected exact original event lines."""
    if not isinstance(scan, dict):
        return None
    size, sha, version = scan.get('source_bytes'), scan.get('source_sha256'), scan.get('read_version')
    original = scan.get('source')
    summary = scan.get('event_scan')
    span = scan.get('read_range')
    if (scan.get('scan_complete') is not True or scan.get('complete') is not False
            or type(size) is not int or size < 0 or scan.get('read_bytes') != size
            or not isinstance(sha, str) or not re.fullmatch(r'sha256:[0-9a-f]{64}', sha)
            or scan.get('scan_sha256') != sha or not isinstance(version, dict) or version.get('size') != size
            or not isinstance(span, dict) or span.get('offset') != 0 or span.get('bytes') != size
            or type(span.get('range_calls')) is not int or span['range_calls'] < (1 if size else 0)
            or scan.get('source_artifact_path') != 'stderr.log' or not isinstance(original, dict)
            or not isinstance(original.get('path'), str) or not original['path']
            or not isinstance(summary, dict) or summary.get('format') != 'native_immediate_log_scan_v1'
            or summary.get('output_dir') != control['output_directory']
            or summary.get('expected_ranks') != source.get('expected_ranks')
            or type(summary.get('parse_complete')) is not bool
            or require_parse_complete and summary['parse_complete'] is not True
            or summary.get('scanned_bytes') != size):
        return None
    for key in ('participant_id', 'operation_id', 'node', 'container', 'container_identity', 'group_id', 'role', 'storage_identity'):
        if key in source and original.get(key) != source[key]:
            return None
    entry = source.get('analysis_entry')
    pin = entry.get('storage_identity') if isinstance(entry, dict) else None
    if pin is not None and original.get('storage_identity') != pin:
        return None
    rows = summary.get('rank_scans')
    ranks = source.get('expected_ranks')
    if (not isinstance(rows, list) or len(rows) != len(ranks)
            or [row.get('rank_id') for row in rows if isinstance(row, dict)] != ranks):
        return None
    events = []
    for row in rows:
        if (type(row.get('start_count')) is not int or row['start_count'] < 0
                or type(row.get('done_count')) is not int or row['done_count'] < 0
                or type(row.get('intervening_start')) is not bool):
            return None
        selected = row.get('events')
        if not isinstance(selected, list) or len(selected) > 2:
            return None
        for kind in ('start', 'done'):
            latest = row.get('last_' + kind)
            if latest is not None and (not _valid_scan_event(latest, row['rank_id'], size) or latest['kind'] != kind):
                return None
        parsed_events = []
        for event in selected:
            if not _valid_scan_event(event, row['rank_id'], size):
                return None
            parsed_events.append(event)
        # Only an unambiguous full-scan pair can contribute completion events.
        if (row['start_count'] == 1 and row['done_count'] == 1
                and not row['intervening_start'] and len(parsed_events) == 2
                and [event['kind'] for event in parsed_events] == ['start', 'done']
                and parsed_events[0]['index'] < parsed_events[1]['index']):
            events.extend(parsed_events)
    return events


def _valid_scan_event(event, rank, size):
    if not isinstance(event, dict) or not isinstance(event.get('raw'), str):
        return False
    raw = event['raw'].encode('utf-8')
    offset = event.get('line_offset')
    parsed = _events(event['raw'])
    return (type(offset) is int and offset >= 0 and offset + len(raw) <= size
            and event.get('line_bytes') == len(raw) and event.get('index') == offset
            and event.get('line_sha256') == 'sha256:' + hashlib.sha256(raw).hexdigest()
            and len(parsed) == 1 and event.get('rank') == rank
            and all(event.get(key) == parsed[0].get(key) for key in
                    ('kind', 'rank', 'profile', 'stage', 'output', 'time')))


def log_end_conflicts(evidence, sources):
    """Positive capture/line counterfacts; changed whole-log hashes are not one.

    Historical native end remains in the saved witness. New same-capture
    activity or an actually reread, changed cited line conflicts with using
    that witness to declare the *current* control resolved. Missing reads,
    missing old ranges, rotation and unparsed text alone establish no conflict.
    """
    control = evidence['binding']; result = []
    for before in evidence.get('sources', []):
        prior = before.get('log_ref', {})
        if prior.get('scan_complete') is not True:
            continue
        matches = [source for source in sources
                   if source.get('participant_id') == before['participant_id']
                   and source.get('operation_id') == before['operation_id']]
        if len(matches) != 1:
            continue
        source = matches[0]; scan = source.get('log_ref')
        if _scan_events(scan, source, control, require_parse_complete=False) is None:
            continue
        if any(scan['source'].get(key) != prior.get('source', {}).get(key) for key in
               ('node', 'container', 'container_identity', 'participant_id', 'group_id',
                'role', 'operation_id', 'path', 'storage_identity')):
            continue
        old_version, version = prior.get('read_version', {}), scan['read_version']
        same_lineage = all(type(old_version.get(key)) is int
                           and old_version[key] == version.get(key) for key in ('device', 'inode'))
        rows = {row['rank_id']: row for row in scan['event_scan']['rank_scans']}
        old_rows = {row['rank_id']: row for row in prior.get('event_scan', {}).get('rank_scans', [])}
        base = {'participant_id': before['participant_id'], 'operation_id': before['operation_id'],
                'path': scan['source']['path'], 'source': scan['source'],
                'prior_log_sha256': prior['source_sha256'], 'observed_log_sha256': scan['source_sha256'],
                'read_version': version, 'read_range': scan['read_range']}
        for record in before.get('completion_records', []):
            rank = record['rank_id']; row = rows.get(rank)
            if row is None:
                continue
            start = row.get('last_start')
            end = _events(record['end_log'])
            late_start = (start is not None and start.get('profile') == control['operation_id']
                          and start['output'] == control['output_directory'] and len(end) == 1
                          and start['time'] > end[0]['time'])
            if late_start:
                result.append(dict(base, rank_id=rank, kind='new_same_capture_start_after_end', event=start))
            elif same_lineage:
                for kind in ('start', 'done'):
                    latest = row.get('last_' + kind)
                    count = kind + '_count'
                    if (latest is not None and latest['output'] == control['output_directory']
                            and (kind == 'done' or latest.get('profile') == control['operation_id'])
                            and row[count] > old_rows.get(rank, {}).get(count, row[count])
                            and latest['line_offset'] >= prior['source_bytes']):
                        result.append(dict(base, rank_id=rank, kind='appended_same_capture_event_ambiguity', event=latest))
            if not same_lineage or scan.get('witness_digest') != evidence['digest']:
                continue
            for kind, ref in record.get('log_lines', {}).items():
                watched = [item for item in scan['event_scan'].get('watched_lines', [])
                           if item.get('rank_id') == rank and item.get('kind') == kind
                           and all(item.get(key) == ref.get(key) for key in
                                   ('line_offset', 'line_bytes', 'line_sha256'))]
                if len(watched) != 1:
                    continue
                observed = watched[0]
                if (observed.get('read_bytes') == ref['line_bytes']
                        and re.fullmatch(r'sha256:[0-9a-f]{64}', observed.get('observed_sha256', ''))
                        and observed['observed_sha256'] != ref['line_sha256']):
                    result.append(dict(base, rank_id=rank, kind='cited_profile_log_line_changed',
                                       log_event=kind, line_offset=ref['line_offset'], line_bytes=ref['line_bytes'],
                                       prior_line_sha256=ref['line_sha256'],
                                       observed_line_sha256=observed['observed_sha256']))
    return result


def _events(text):
    result = []
    for index, line in enumerate(text.splitlines()):
        parsed = _LOG.fullmatch(line.rstrip())
        if not parsed:
            continue
        body = parsed['body']
        event = _START.fullmatch(body) or _DONE.fullmatch(body)
        if event:
            result.append(dict(event.groupdict(), rank=int(parsed['rank']), index=index,
                               time=parsed['time'], raw=line,
                               kind='start' if body.startswith('Profiling starts') else 'done'))
    return result


def _pair(events, rank, profile_id, output):
    events = [event for event in events if event['rank'] == rank]
    starts = [event for event in events if event['kind'] == 'start'
              and event['profile'] == profile_id and event['output'] == output]
    if len(starts) != 1 or starts[0].get('stage'):
        return None
    start = starts[0]
    later = [event for event in events if event['index'] > start['index']]
    dones = [event for event in later if event['kind'] == 'done' and event['output'] == output]
    if len(dones) != 1 or any(event['kind'] == 'start' and event['index'] < dones[0]['index'] for event in later):
        return None
    return start, dones[0]


def _metadata(read, source, output):
    if not isinstance(read, dict) or read.get('complete') is not True:
        return None
    ref = dict(read, sha256=read.get('source_sha256') or read.get('sha256'),
               bytes=read.get('source_bytes', read.get('read_bytes', read.get('bytes'))))
    if not _reference(ref, source, output):
        return None
    if read.get('slice_sha256', ref['sha256']) != ref['sha256']:
        return None
    value = read.get('metadata')
    content = read.get('content')
    if isinstance(content, str):
        raw = content.encode('utf-8')
        if ('sha256:' + hashlib.sha256(raw).hexdigest()).removeprefix('sha256:') != ref['sha256'].removeprefix('sha256:') or len(raw) != ref['bytes']:
            return None
        try:
            value = json.loads(content)
        except ValueError:
            return None
    if not isinstance(value, dict) or type(value.get('rank_id')) is not int:
        return None
    path = _original_path(ref)
    native = _NATIVE.fullmatch(posixpath.basename(posixpath.dirname(path)))
    name = _META.fullmatch(posixpath.basename(path))
    if not native or not name or (name['rank'] is not None and int(name['rank']) != value['rank_id']):
        return None
    if (not isinstance(value.get('start_info'), dict) or not value['start_info']
            or not isinstance(value.get('end_info'), dict) or not value['end_info']):
        return None
    pid = int(native['pid'])
    if 'pid' in value and (type(value['pid']) is not int or value['pid'] != pid):
        return None
    return {'metadata': value, 'metadata_ref': ref, 'pid': pid,
            'rank_id': value['rank_id'], 'native_time': native['time']}


def enrich_sources(control, sources):
    """Return source copies with records and issues, preserving raw input facts.

    Required additions: complete ``log_text`` or verified ``log_ref`` scan,
    ``worker_pids`` and ``expected_ranks``. Complete metadata reads include a
    parsed ``metadata`` dict or exact UTF-8 JSON ``content``. Trace references
    come from inventory artifacts with saved status, nonzero bytes and full SHA.
    Missing or ambiguous evidence remains an issue, never an inferred record.
    """
    output = control['output_directory']
    profile_id = control['operation_id']
    isolated = posixpath.basename(posixpath.normpath(output)) == namespace(profile_id)
    result = []
    for original in sources:
        source = dict(original)
        result.append(source)
        source['completion_records'] = records = []
        source['completion_issues'] = issues = []
        ranks, workers, text = source.get('expected_ranks'), source.get('worker_pids'), source.get('log_text')
        if (not isolated or not isinstance(ranks, list) or not ranks
                or any(type(rank) is not int or rank < 0 for rank in ranks) or len(set(ranks)) != len(ranks)
                or not isinstance(workers, list) or not workers
                or any(type(pid) is not int or pid <= 0 for pid in workers)):
            issues.append('Unique control namespace, complete producer log, actual worker PIDs and rank scope required')
            continue
        scan_ref = source.get('log_ref')
        if isinstance(scan_ref, dict) and ('scan_complete' in scan_ref or 'event_scan' in scan_ref):
            events = _scan_events(scan_ref, source, control)
        else:
            events = _events(text) if isinstance(text, str) else None
        if events is None:
            issues.append('Complete producer log or verified full-version log scan required')
            continue
        candidates = [value for read in source.get('reads', [])
                      if (value := _metadata(read, source, output)) is not None]
        artifacts = source.get('artifacts', [])
        for rank in ranks:
            selected = [value for value in candidates if value['rank_id'] == rank]
            inventoried = []
            for artifact in artifacts:
                path = _original_path(artifact)
                if not isinstance(path, str) or not path.startswith(output.rstrip('/') + '/'):
                    continue
                name = _META.fullmatch(posixpath.basename(path))
                if name and (name['rank'] is None or int(name['rank']) == rank):
                    inventoried.append(path)
            pair = _pair(events, rank, profile_id, output)
            if len(selected) != 1 or len(inventoried) != 1 or not pair:
                issues.append('rank-' + str(rank) + ': metadata or immediate start/done association missing or ambiguous')
                continue
            record = selected[0]
            if record['pid'] not in workers or _original_path(record['metadata_ref']) != inventoried[0]:
                issues.append('rank-' + str(rank) + ': metadata PID/path differs from actual producer')
                continue
            start, done = pair
            try:
                timestamp = datetime.strptime(record.pop('native_time'), '%Y%m%d%H%M%S%f')
                first = datetime.strptime(start['time'], '%Y-%m-%d %H:%M:%S')
                last = datetime.strptime(done['time'], '%Y-%m-%d %H:%M:%S')
                if not first - timedelta(seconds=1) <= timestamp <= last + timedelta(seconds=1):
                    raise ValueError('native timestamp outside original log window')
            except ValueError:
                issues.append('rank-' + str(rank) + ': native metadata directory time differs from original capture')
                continue
            parent = posixpath.dirname(_original_path(record['metadata_ref']))
            traces = [artifact for artifact in artifacts if isinstance(artifact, dict)
                      and isinstance(_original_path(artifact), str)
                      and _original_path(artifact).startswith(parent + '/')
                      and posixpath.basename(_original_path(artifact)) == 'trace_view.json'
                      and _reference(artifact, source, output, trace=True)]
            if len(traces) != 1:
                issues.append('rank-' + str(rank) + ': unique saved trace with full digest unavailable')
            explicit_stop = any(control.get(key) for key in ('end_intent', 'stop_intent', 'stop_sent', 'end', 'end_error'))
            record.update(profile_id=profile_id, output_dir=output,
                          participant_id=source['participant_id'], operation_id=source['operation_id'],
                          start_log=start['raw'], end_log=done['raw'], steps_observed=None,
                          trace_ref=traces[0] if len(traces) == 1 else None,
                          identity_raw={'worker_pids': list(workers), 'metadata_source': record['metadata_ref']['source']},
                          end_reason='native_auto' if control.get('mode') == 'auto_steps' and not explicit_stop else 'native_end')
            if source.get('log_ref', {}).get('scan_complete') is True:
                record['log_lines'] = {key: {field: event[field] for field in
                                       ('line_offset', 'line_bytes', 'line_sha256')}
                                       for key, event in (('start', start), ('done', done))}
            records.append(record)
    return result
