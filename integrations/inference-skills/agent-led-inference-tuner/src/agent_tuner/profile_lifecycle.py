"""Bounded SGLang Profile requests and conservative source-evidence checks.

These helpers establish neither framework exclusivity nor device correctness.
References must come from the original, source-verified collector; hashes are
checked for their required shape here, while the collector verifies raw bytes.
"""
from __future__ import annotations

import hashlib
import math
import posixpath
import re


class ProfileError(ValueError):
    pass


def _text(value):
    return isinstance(value, str) and bool(value.strip())


def _positive_finite(value):
    try:
        return type(value) in (int, float) and math.isfinite(value) and value > 0
    except OverflowError:
        return False


def normalize_profile_analysis(value):
    """Analysis is a separately declared read budget, never a sampling policy."""
    if not isinstance(value, dict):
        raise ProfileError('Profile analysis must be an object')
    allowed = {'enabled', 'seconds', 'ranks', 'max_event_bytes', 'max_depth'}
    if set(value) - allowed:
        raise ProfileError('Unsupported Profile analysis options: ' + ', '.join(sorted(map(str, set(value) - allowed))))
    result = {'enabled': False, 'seconds': None, 'ranks': {},
              'max_event_bytes': 4 * 1024**2, 'max_depth': 64}
    result.update(value)
    if type(result['enabled']) is not bool:
        raise ProfileError('Profile analysis enabled must be boolean')
    if result['seconds'] is not None or result['enabled']:
        if not _positive_finite(result['seconds']):
            raise ProfileError('Enabled Profile analysis requires its own positive finite seconds budget')
    for key in ('max_event_bytes', 'max_depth'):
        if type(result[key]) is not int or result[key] < 1:
            raise ProfileError('Profile analysis ' + key + ' must be a positive integer')
    ranks = result['ranks']
    if (not isinstance(ranks, dict) or any(not _text(pid) or not isinstance(ids, list) or not ids
            or any(type(rank) is not int or rank < 0 for rank in ids) or len(set(ids)) != len(ids)
            for pid, ids in ranks.items())):
        raise ProfileError('Profile analysis ranks must map participants to distinct nonnegative rank lists')
    result['ranks'] = {pid: list(ids) for pid, ids in ranks.items()}
    return result


def normalize_profile(profile, *, known_group_ids=None):
    """Normalize the supported subset; never trust requested ownership claims."""
    if not isinstance(profile, dict):
        raise ProfileError('Profile must be an object')
    allowed = {'enabled', 'mode', 'seconds', 'activities', 'with_stack',
               'record_shapes', 'num_steps', 'profile_by_stage', 'profile_stages',
               'start_step', 'merge_profiles', 'targets', 'question', 'seconds_by_group',
               'stop_timeout_seconds', 'analysis'}
    unknown = set(profile) - allowed
    if unknown:
        raise ProfileError('Unsupported Profile options: ' + ', '.join(sorted(map(str, unknown))))
    result = {'enabled': False, 'mode': 'time', 'seconds': None,
              'activities': ['CPU', 'GPU'], 'with_stack': False,
              'record_shapes': False, 'num_steps': None}
    result.update({key: profile[key] for key in result if key in profile})
    if 'analysis' in profile:
        result['analysis'] = normalize_profile_analysis(profile['analysis'])
        if result['analysis']['enabled'] and not result['enabled']:
            raise ProfileError('Profile analysis requires an enabled capture')
    for key, kind in (('targets', list), ('question', str)):
        if key in profile:
            if not isinstance(profile[key], kind):
                raise ProfileError(key + ' has an invalid metadata type')
            result[key] = profile[key]
    for key in ('enabled', 'with_stack', 'record_shapes'):
        if type(result[key]) is not bool:
            raise ProfileError(key + ' must be a boolean')
    for key in ('profile_by_stage', 'merge_profiles'):
        if key in profile and type(profile[key]) is not bool:
            raise ProfileError(key + ' must be a boolean')
        if profile.get(key, False):
            raise ProfileError(key + ' is unsupported')
    stages = profile.get('profile_stages')
    if stages is not None and (not isinstance(stages, list) or stages):
        raise ProfileError('profile_stages must be empty')
    if 'start_step' in profile and profile['start_step'] is not None:
        if type(profile['start_step']) is not int or profile['start_step'] != 0:
            raise ProfileError('Deferred start_step is unsupported')
    if result['mode'] not in ('time', 'auto_steps'):
        raise ProfileError('Profile mode must be time or auto_steps')
    if 'stop_timeout_seconds' in profile:
        stop_timeout = profile['stop_timeout_seconds']
        if stop_timeout is not None:
            if not _positive_finite(stop_timeout):
                raise ProfileError('stop_timeout_seconds must be positive and finite, or null')
            if result['mode'] != 'time':
                raise ProfileError('stop_timeout_seconds is supported only in time mode')
        result['stop_timeout_seconds'] = stop_timeout
    seconds = result['seconds']
    if seconds is not None or result['enabled']:
        if not _positive_finite(seconds):
            raise ProfileError('A positive finite Profile seconds bound is required')
    if 'seconds_by_group' in profile:
        bounds=profile['seconds_by_group']
        if not isinstance(bounds,dict):
            raise ProfileError('seconds_by_group must map controlled group IDs to seconds')
        if bounds and (not result['enabled'] or not _positive_finite(seconds)):
            raise ProfileError('seconds_by_group requires an enabled Profile and global seconds bound')
        if any(not _text(group) or not _positive_finite(value) or value>seconds
               for group,value in bounds.items()):
            raise ProfileError('Group seconds must be positive finite values no greater than global seconds')
        if known_group_ids is not None and set(bounds)-set(known_group_ids):
            raise ProfileError('seconds_by_group names an unknown or uncontrolled group')
        result['seconds_by_group']=dict(bounds)
    activities = result['activities']
    if (not isinstance(activities, list) or not activities
            or any(not isinstance(item, str) or item not in ('CPU', 'GPU') for item in activities)
            or len(set(activities)) != len(activities)):
        raise ProfileError('activities must be distinct CPU/GPU values')
    result['activities'] = list(activities)
    steps = result['num_steps']
    if result['mode'] == 'auto_steps':
        if type(steps) is not int or steps <= 0:
            raise ProfileError('auto_steps requires positive integer num_steps')
    elif steps is not None:
        raise ProfileError('time mode cannot specify num_steps')
    return result


def normalize_request_profile(request):
    """Bind optional group budgets to the same selected groups as API-2 control.

    Default requests retain their previous parameter contract. A nonempty map
    needs the actual model layout/selection, never a request-side grant alone.
    """
    profile=request.get('protocol',{}).get('profile',{})
    spec=normalize_profile(profile)
    analysis=spec.get('analysis',{})
    if analysis.get('ranks'):
        if request.get('execution_api')!=2:
            raise ProfileError('Profile analysis rank selection requires API-2 service groups')
        groups=request.get('config',{}).get('service_groups',[])
        try:
            members={p['id']:g['id'] for g in groups for p in g.get('participants',[])}
            selected=spec.get('targets') or ([next(p['id'] for p in groups[0]['participants'] if p['rank']==0)] if groups else [])
        except (KeyError, TypeError, StopIteration) as exc:
            raise ProfileError('Profile analysis cannot bind the service-group layout') from exc
        controlled={members[pid] for pid in selected if pid in members}
        if any(pid not in members or members[pid] not in controlled for pid in analysis['ranks']):
            raise ProfileError('Profile analysis names a participant outside the actual controlled groups')
    if not spec.get('seconds_by_group'):
        return spec
    if request.get('execution_api')!=2:
        raise ProfileError('seconds_by_group requires an API-2 model-group layout')
    groups=request.get('config',{}).get('service_groups')
    if not isinstance(groups,list) or not groups:
        raise ProfileError('seconds_by_group requires actual selected model groups')
    members={}
    try:
        for group in groups:
            if not isinstance(group,dict) or not isinstance(group.get('id'),str) or not group['id']:
                raise ValueError('missing group identity')
            for participant in group['participants']:
                if participant['id'] in members:raise ValueError('duplicate participant')
                members[participant['id']]=group['id']
        selected=spec.get('targets') or [next(p['id'] for p in groups[0]['participants'] if p['rank']==0)]
        if (any(not isinstance(pid,str) or pid not in members for pid in selected)
                or len(selected)!=len(set(selected))):
            raise ValueError('unknown or duplicated selected participant')
        controlled={members[pid] for pid in selected}
    except (KeyError,TypeError,ValueError,StopIteration) as exc:
        raise ProfileError('seconds_by_group cannot bind the selected model participants') from exc
    return normalize_profile(profile,known_group_ids=controlled)


def build_start_body(spec, profile_id, output_dir):
    """Emit only supported native fields; time mode omits num_steps entirely."""
    spec = normalize_profile(spec)
    if not _text(profile_id) or not _text(output_dir):
        raise ProfileError('Profile identity and output directory are required')
    body = {'output_dir': output_dir, 'activities': spec['activities'],
            'with_stack': spec['with_stack'], 'record_shapes': spec['record_shapes'],
            'profile_id': profile_id, 'merge_profiles': False, 'profile_by_stage': False}
    if spec['mode'] == 'auto_steps':
        body['num_steps'] = spec['num_steps']
    return body


def control_id(measurement_operation_id, group_id):
    if not _text(measurement_operation_id) or not _text(group_id):
        raise ProfileError('Measurement operation and group identity are required')
    return measurement_operation_id + ':profile:' + group_id


def namespace(profile_id):
    """A deterministic path component bound to the full control identity."""
    if not _text(profile_id):
        raise ProfileError('Profile identity is required')
    return 'profile-' + hashlib.sha256(profile_id.encode('utf-8')).hexdigest()[:24]


def _contains(log, value):
    return isinstance(log, str) and re.search(
        r'(?<![\w./:-])' + re.escape(value) + r'(?![\w./:-])', log) is not None


def _original_path(ref):
    source = ref.get('source', {})
    return source.get('path') or ref.get('source_artifact_path') or ref.get('path')


def _rank_log(log, rank, profile_id, output, end=False):
    if not isinstance(log, str):
        return False
    rank_pattern = r'(?:^|[\s\[])TP' + str(rank) + r'(?=\s|\])'
    return any(re.search(rank_pattern, line) and _contains(line, output)
               and ('Profiling done.' in line if end else
                    'Profiling starts.' in line and _contains(line, profile_id))
               for line in log.splitlines())


def _reference(ref, expected, output_dir, trace=False):
    if not isinstance(ref, dict):
        return False
    source = ref.get('source')
    if (not isinstance(source, dict) or source.get('operation_id') != expected['operation_id']
            or source.get('participant_id', expected['participant_id']) != expected['participant_id']):
        return False
    for key in ('node', 'container', 'container_identity', 'group_id', 'role', 'storage_identity'):
        if key in expected and source.get(key) != expected[key]:
            return False
    path = _original_path(ref)
    if not _text(path) or not _text(ref.get('path')):
        return False
    root = posixpath.normpath(output_dir)
    if not posixpath.normpath(path).startswith(root.rstrip('/') + '/'):
        return False
    digest = ref.get('sha256')
    if not isinstance(digest, str) or re.fullmatch(r'(?:sha256:)?[0-9a-f]{64}', digest) is None:
        return False
    if trace:
        if ref.get('status') != 'saved' or type(ref.get('bytes')) is not int or ref['bytes'] <= 0:
            return False
    elif ref.get('complete') is not True:
        return False
    for key in ('bytes', 'read_bytes'):
        if key in ref and (type(ref[key]) is not int or ref[key] <= 0):
            return False
    return ref.get('complete', True) is True


def _record(record, source, rank, control):
    """Return separate control/export checks and a diagnostic explanation."""
    participant, operation = source['participant_id'], source['operation_id']
    profile_id, output = control['operation_id'], control['output_directory']
    if (not isinstance(record, dict) or type(record.get('rank_id')) is not int
            or record['rank_id'] != rank or record.get('profile_id') != profile_id
            or record.get('output_dir') != output
            or record.get('participant_id', participant) != participant
            or record.get('operation_id', operation) != operation):
        return False, False, 'record identity differs'
    pid = record.get('pid')
    metadata = record.get('metadata')
    if (type(pid) is not int or pid <= 0 or not isinstance(metadata, dict)
            or type(metadata.get('rank_id')) is not int or metadata['rank_id'] != rank
            or ('pid' in metadata and (type(metadata['pid']) is not int or metadata['pid'] != pid))
            or not isinstance(metadata.get('start_info'), dict) or not metadata['start_info']
            or not isinstance(metadata.get('end_info'), dict) or not metadata['end_info']):
        return False, False, 'rank/PID/start/end metadata differs or is incomplete'
    workers = source.get('worker_pids')
    if workers is not None and (not isinstance(workers, (list, tuple, set))
                               or any(type(item) is not int or item <= 0 for item in workers)
                               or pid not in workers):
        return False, False, 'PID is outside the observed worker set'
    if (not _rank_log(record.get('start_log'), rank, profile_id, output)
            or not _rank_log(record.get('end_log'), rank, profile_id, output, end=True)):
        return False, False, 'original start/end logs do not bind this capture'
    ref = record.get('metadata_ref')
    if not _reference(ref, source, output):
        return False, False, 'metadata original reference is incomplete or belongs elsewhere'
    worker_dir = posixpath.basename(posixpath.dirname(posixpath.normpath(_original_path(ref))))
    if re.fullmatch(r'.+_' + str(pid) + r'_\d{17}_ascend_pt', worker_dir) is None:
        return False, False, 'metadata path does not bind the worker PID'
    trace = record.get('trace_ref')
    exported = _reference(trace, source, output, trace=True)
    if exported:
        parent = posixpath.dirname(posixpath.normpath(_original_path(ref)))
        exported = posixpath.normpath(_original_path(trace)).startswith(parent + '/')
    return True, exported, '' if exported else 'nonempty saved trace reference is unavailable'


def assess_completion(control, sources, scope):
    """Assess all controlled ranks, independently of any selected analysis rank.

    ``scope`` is the actual control scope, not a list derived from artifacts.
    Explicit observed step counts remain independent of native end/export proof.
    """
    mode = control.get('mode') if isinstance(control, dict) else None
    result = {'control_end_status': 'unknown', 'steps_status': 'not_requested' if mode == 'time' else 'unknown',
              'steps_required': True if mode == 'auto_steps' else False if mode == 'time' else None,
              'export_status': 'partial', 'issues': [],
              'expected_ranks': [], 'verified_ranks': []}
    issues = result['issues']
    if (not isinstance(control, dict) or not _text(control.get('operation_id'))
            or not _text(control.get('output_directory'))
            or not isinstance(sources, list) or not isinstance(scope, list) or not scope):
        issues.append('Missing control identity, sources, or actual controlled scope')
        return result
    expected = {}
    for item in scope:
        if (not isinstance(item, dict) or not _text(item.get('participant_id'))
                or not _text(item.get('operation_id')) or not isinstance(item.get('ranks'), list)
                or not item['ranks'] or any(type(rank) is not int or rank < 0 for rank in item['ranks'])
                or len(set(item['ranks'])) != len(item['ranks'])):
            issues.append('Invalid actual controlled rank scope')
            return result
        key = (item['participant_id'], item['operation_id'])
        if key in expected:
            issues.append('Duplicate actual controlled source scope')
            return result
        expected[key] = item['ranks']
    ended, exported, observed = [], [], []
    for (participant, operation), ranks in expected.items():
        matches = [source for source in sources if isinstance(source, dict)
                   and source.get('participant_id') == participant and source.get('operation_id') == operation]
        for rank in ranks:
            identity = {'participant_id': participant, 'operation_id': operation, 'rank_id': rank}
            result['expected_ranks'].append(identity)
            label = participant + '/' + operation + '/rank-' + str(rank)
            if len(matches) != 1 or matches[0].get('inventory_complete') is not True:
                issues.append(label + ': source missing, duplicated, or inventory incomplete')
                ended.append(False); exported.append(False); observed.append(None)
                continue
            source = matches[0]
            records = source.get('completion_records', [])
            matches_rank = [record for record in records if isinstance(record, dict) and record.get('rank_id') == rank] if isinstance(records, list) else []
            if len(matches_rank) != 1:
                issues.append(label + ': expected one unique original completion record')
                ended.append(False); exported.append(False); observed.append(None)
                continue
            record = matches_rank[0]
            valid, saved, issue = _record(record, source, rank, control)
            ended.append(valid); exported.append(saved)
            steps = record.get('steps_observed')
            observed.append(steps if valid and type(steps) is int and steps >= 0 else None)
            if valid:
                result['verified_ranks'].append(identity)
            if issue:
                issues.append(label + ': ' + issue)
    if ended and all(ended):
        result['control_end_status'] = 'verified'
    if exported and all(exported):
        result['export_status'] = 'verified'
    requested = control.get('requested_steps')
    if control.get('mode') == 'auto_steps' and type(requested) is int and requested > 0:
        if any(steps is not None and steps < requested for steps in observed):
            result['steps_status'] = 'not_met'
        elif observed and all(steps is not None and steps >= requested for steps in observed):
            result['steps_status'] = 'met'
    return result
