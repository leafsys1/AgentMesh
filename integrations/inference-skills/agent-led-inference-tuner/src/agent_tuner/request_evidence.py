"""One request cohort for measurement reduction and formal result evaluation."""
from __future__ import annotations
import hashlib
import math
from .core import canonical, digest
from .workload import PHASE_KEYS


IDENTITY_KEYS = ('experiment_id', 'request_digest', 'operation_id')
METRIC_FIELDS = ('phase', 'status', 'started_epoch', 'finished_epoch',
                 'output_tokens', 'latency_seconds', 'ttft_seconds', 'timing_boundary')


class RequestCohort:
    """Retain rejected rows in the journal; never count them as completions."""
    def __init__(self, request, binding):
        self.binding = {key: binding.get(key) for key in IDENTITY_KEYS}
        self.planned = {(phase, item['id'])
                        for phase, key in PHASE_KEYS
                        for item in request['protocol'].get(key, [])}
        self.seen = set()
        self.issues = []
        self.unknown_facts = [key for key, value in self.binding.items()
                              if not isinstance(value, str) or not value]
        self.hasher = hashlib.sha256()
        self.accepted_rows = self.measurement_rows = 0

    def reject(self, number, reason, *, unknown=False):
        self.issues.append({'line': number, 'reason': reason,
                            'status': 'unknown' if unknown else 'invalid'})

    def accept(self, row, number):
        if not isinstance(row, dict):
            self.reject(number, 'row_not_object'); return False
        row_id = (row.get('phase'), row.get('request_id'))
        try: planned = row_id in self.planned
        except TypeError: planned = False
        if not planned:
            self.reject(number, 'unplanned_phase_or_request_id'); return False
        missing = [key for key in IDENTITY_KEYS
                   if not isinstance(row.get(key), str) or not row[key]]
        mismatch = [key for key in IDENTITY_KEYS
                    if key not in self.unknown_facts and key not in missing
                    and row[key] != self.binding[key]]
        if mismatch:
            self.reject(number, 'identity_mismatch:' + ','.join(mismatch)); return False
        if missing:
            self.reject(number, 'identity_missing:' + ','.join(missing), unknown=True); return False
        if row_id in self.seen:
            # Match the reducer's attempt denominator while disqualifying the
            # duplicate cohort. No successful duplicate can erase an error.
            self.reject(number, 'duplicate_phase_and_request_id')
        self.seen.add(row_id)
        try:encoded=canonical(row)
        except (TypeError,ValueError):
            self.reject(number,'nonfinite_or_noncanonical_row');return False
        self.hasher.update(encoded)
        self.accepted_rows += 1
        self.measurement_rows += row['phase'] == 'measurement'
        return True

    def evidence(self):
        status = ('invalid' if any(x['status'] == 'invalid' for x in self.issues)
                  else 'unknown' if self.unknown_facts or self.issues else 'complete')
        return {'schema': 1, 'binding': self.binding, 'status': status,
                'accepted_rows': self.accepted_rows, 'measurement_rows': self.measurement_rows,
                'rowset_sha256': 'sha256:' + self.hasher.hexdigest(),
                'issues': list(self.issues), 'unknown_facts': list(self.unknown_facts)}


def measurement_binding(record, experiment):
    """Bind the operation to its submitted API-2 participant manifest."""
    request = record['request']; config = request.get('config', {})
    member = config.get('measurement', {})
    binding = {'experiment_id': experiment, 'request_digest': record['request_digest'],
               'operation_id': None}
    evidence = {'status': 'unknown', 'reason': 'Original API-2 measurement submission is unavailable'}
    if request.get('execution_api') != 2 or not isinstance(member, dict) or not member.get('id'):
        return binding, evidence
    entry = record.get('participants', {}).get(member['id'])
    if not isinstance(entry, dict) or not entry.get('submitted_intent_at'):
        return binding, evidence
    manifest = entry.get('manifest')
    if not isinstance(manifest, dict) or not entry.get('operation_id'):
        return binding, evidence
    expected = {'experiment_id': experiment, 'request_digest': record['request_digest'],
                'operation_id': entry['operation_id'], 'participant_id': member['id'],
                'group_id': 'client-measurement', 'role': 'measurement',
                'node': member.get('node'), 'container': member.get('container')}
    if (digest(manifest) != entry.get('manifest_digest')
            or entry.get('channel') != member.get('channel')
            or any(manifest.get(key) != value for key, value in expected.items())):
        return binding, {'status': 'invalid', 'reason': 'Original measurement participant manifest binding differs'}
    binding['operation_id'] = entry['operation_id']
    return binding, {'status': 'complete', 'participant_id': member['id'],
                     'operation_id': entry['operation_id'], 'manifest_digest': entry['manifest_digest']}


def metric_projection(row):
    return {key: row[key] for key in METRIC_FIELDS if key in row}


def check_metric_inputs(rows):
    """Missing/invalid timing cannot verify the metric denominator."""
    issues = []
    for number, row in enumerate(rows, 1):
        if row.get('phase') != 'measurement': continue
        previous_issues=len(issues)
        for key in ('started_epoch', 'finished_epoch'):
            value = row.get(key)
            if type(value) not in (int, float) or not math.isfinite(value):
                issues.append({'row': number, 'field': key, 'reason': 'finite timing input unavailable'})
        if not isinstance(row.get('status'), str):
            issues.append({'row': number, 'field': 'status', 'reason': 'attempt status unavailable'})
        if row.get('status') == 'success' and 'output_tokens' not in row:
            issues.append({'row': number, 'field': 'output_tokens', 'reason': 'output count input unavailable'})
        for key in ('latency_seconds', 'ttft_seconds'):
            value = row.get(key)
            if value is not None and (type(value) not in (int, float) or not math.isfinite(value) or value < 0):
                issues.append({'row': number, 'field': key, 'reason': 'finite nonnegative metric input unavailable'})
        if len(issues)==previous_issues and row['finished_epoch'] < row['started_epoch']:
            issues.append({'row': number, 'field': 'finished_epoch', 'reason': 'finish precedes start'})
    return issues
