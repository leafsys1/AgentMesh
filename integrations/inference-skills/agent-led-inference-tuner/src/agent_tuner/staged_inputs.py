"""Content-bound bulk input transfer for an existing participant operation.

Only data under payloads/ can be staged. Chunk calls have a fixed network bound;
the declared complete byte count is not limited by the small control-file cap.
No operation is submitted, adopted, restarted, or extended by these calls.
"""
from __future__ import annotations
import base64
import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from .core import CoreError, atomic_json, canonical, digest, file_lock, load_json

CHUNK_BYTES = 512 * 1024


def _sha_file(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return 'sha256:' + h.hexdigest()


def _target(path, name):
    rel = Path(name) if isinstance(name, str) else Path('')
    if (not isinstance(name, str) or rel.is_absolute() or len(rel.parts) < 2
            or rel.parts[0] != 'payloads' or '..' in rel.parts
            or any(part.startswith('.') for part in rel.parts) or '\x00' in name
            or rel.suffix in ('.py', '.pyc', '.pyo', '.so')):
        raise CoreError('scope', 'Bulk inputs must be ordinary data within payloads/', 'input-stage')
    target = Path(path) / rel
    cursor = target
    while cursor != Path(path).parent:
        if cursor.is_symlink():
            raise CoreError('scope', 'Symlink bulk input path rejected', 'input-stage')
        if cursor == Path(path):
            break
        cursor = cursor.parent
    return target


def _descriptor(payload, operation_id, storage_identity):
    size = payload.get('total_bytes', payload.get('bytes'))
    sha = payload.get('sha256')
    if type(size) is not int or size < 0 or not isinstance(sha, str) or not re.fullmatch(r'sha256:[0-9a-f]{64}', sha):
        raise CoreError('input', 'Bulk input requires a finite byte count and complete SHA256', 'input-stage')
    return {'path': payload.get('file', payload.get('path')), 'bytes': size,
            'sha256': sha, 'operation_id': operation_id, 'storage_identity': storage_identity}


def _seal_path(path, file):
    return Path(path) / 'staged-inputs' / (hashlib.sha256(file.encode()).hexdigest() + '.json')


def validate_ref(path, ref):
    """Validate original sealed data; no copying and no state migration."""
    if not isinstance(ref, dict):
        raise CoreError('input', 'Expected a content-bound bulk input descriptor', 'input-stage')
    target = _target(path, ref.get('path'))
    expected = _descriptor(ref, ref.get('operation_id'), ref.get('storage_identity'))
    seal = _seal_path(path, expected['path'])
    if not seal.is_file() or seal.is_symlink() or load_json(seal) != expected:
        raise CoreError('evidence', 'Bulk input has no matching immutable seal', 'input-stage', [str(seal)])
    if not target.is_file() or target.stat().st_size != expected['bytes'] or _sha_file(target) != expected['sha256']:
        raise CoreError('evidence', 'Bulk input bytes differ from their immutable descriptor', 'input-stage', [str(target)])
    return target


def validate_input_refs(path, manifest, write=False, storage_identity=None):
    refs = manifest.get('input_refs', [])
    if not isinstance(refs, list):
        raise CoreError('input', 'input_refs must be a descriptor list', 'input-stage')
    names = set()
    for ref in refs:
        if not isinstance(ref, dict):
            raise CoreError('input', 'input_refs entries must be descriptors', 'input-stage')
        if (ref.get('operation_id') != manifest.get('operation_id')
                or ref.get('path') in names):
            raise CoreError('evidence', 'Bulk input belongs to another operation or repeats a filename', 'input-stage')
        if storage_identity is not None and ref.get('storage_identity') != storage_identity:
            raise CoreError('evidence', 'Bulk input seal belongs to another persistent store', 'input-stage')
        names.add(ref.get('path'))
        validate_ref(path, ref)
    return refs


def handle(store, action, payload):
    if action != 'input-stage':
        raise CoreError('input', 'Unknown bulk-input action', 'input-stage')
    operation_id = payload.get('operation_id')
    path = store.path(operation_id)
    stage = payload.get('stage')
    if stage == 'validate-controls':
        path.mkdir(parents=True, exist_ok=True)
        with file_lock(path / '.dispatch.lock'):
            if (path / 'stop.json').exists():
                raise CoreError('stopped', 'Original stop fence prevents new control validation', 'input-stage')
            store._input_files({'input_files':payload.get('input_files')},path,write=False)
            return {'operation_id':operation_id,'storage_identity':store.storage_identity,
                    'stage':stage,'controls_validated':True,'status':'validated_only_no_launch'}
    if stage not in ('chunk', 'seal', 'inspect', 'validate-measurement'):
        raise CoreError('input', 'Unknown bulk-input stage', 'input-stage')
    ref = _descriptor(payload, operation_id, store.storage_identity)
    target = _target(path, ref['path'])
    path.mkdir(parents=True, exist_ok=True)
    with file_lock(path / '.dispatch.lock'):
        if (path / 'stop.json').exists():
            raise CoreError('stopped', 'Original stop fence prevents bulk-input mutation or consumption', 'input-stage')
        seal = _seal_path(path, ref['path'])
        if seal.exists():
            validate_ref(path, ref)
            if stage == 'chunk':
                raw = _decode(payload)
                offset = payload.get('offset')
                if type(offset) is not int or offset < 0 or offset + len(raw) > ref['bytes']:
                    raise CoreError('input', 'Invalid retry offset', 'input-stage')
                with target.open('rb') as stream:
                    stream.seek(offset)
                    if stream.read(len(raw)) != raw:
                        raise CoreError('evidence', 'Sealed input retry differs; no overwrite', 'input-stage')
        elif stage in ('inspect', 'validate-measurement'):
            raise CoreError('evidence', 'Complete bulk input has not been sealed', 'input-stage')
        elif (path / 'request.json').exists():
            raise CoreError('state_unknown', 'Cannot add unsealed inputs after original operation submission', 'input-stage')
        elif stage == 'chunk':
            raw = _decode(payload); offset = payload.get('offset')
            if type(offset) is not int or offset < 0 or offset + len(raw) > ref['bytes']:
                raise CoreError('input', 'Invalid bounded bulk-input offset', 'input-stage')
            header = _seal_path(path, ref['path']).with_suffix('.pending.json')
            header.parent.mkdir(parents=True, exist_ok=True)
            if header.exists() and load_json(header) != ref:
                raise CoreError('evidence', 'Original input descriptor changed during transfer', 'input-stage')
            if not header.exists():
                atomic_json(header, ref)
            target.parent.mkdir(parents=True, exist_ok=True)
            size = target.stat().st_size if target.exists() else 0
            if offset > size:
                raise CoreError('input', 'Bulk input transfer cannot skip bytes', 'input-stage')
            with target.open('r+b' if target.exists() else 'w+b') as stream:
                stream.seek(offset)
                if offset < size:
                    if offset + len(raw) > size or stream.read(len(raw)) != raw:
                        raise CoreError('evidence', 'Input retry differs from existing bytes', 'input-stage')
                else:
                    stream.write(raw); stream.flush(); os.fsync(stream.fileno())
        elif stage == 'seal':
            if not target.is_file() or target.stat().st_size != ref['bytes'] or _sha_file(target) != ref['sha256']:
                raise CoreError('evidence', 'Bulk input is incomplete or digest differs; no seal published', 'input-stage')
            header = seal.with_suffix('.pending.json')
            if header.exists() and load_json(header) != ref:
                raise CoreError('evidence', 'Original input descriptor changed before seal', 'input-stage')
            atomic_json(seal, ref)
        ready = seal.exists()
        client_facts = {}
        if stage == 'validate-measurement':
            request = _read_request(path, ref)
            if digest(request) != payload.get('request_digest'):
                raise CoreError('evidence', 'Measurement bulk request differs from original request identity', 'input-stage')
            if not isinstance(request.get('protocol', {}).get('requests'), list):
                raise CoreError('input', 'Bulk request lacks its complete planned request collection', 'input-stage')
            if payload.get('probe_aisbench'):
                if 'measurement' not in store.binding['allowed_kinds']:
                    raise CoreError('scope','AISBench probe requires the selected measurement endpoint','input-stage')
                member = request['config']['measurement']
                if any(member.get(k) != store.binding[k] for k in ('node','container')):
                    raise CoreError('scope','Selected measurement client differs from the endpoint binding','input-stage')
                # Staging accepts data before service dispatch. A request must not
                # introduce new executable search paths or loader hooks into this probe.
                env = dict(os.environ)
                provisioned = store.binding.get('measurement_env',{})
                for key,val in member.get('env',{}).items():
                    if key in provisioned and provisioned[key]==val:
                        env[key]=val
                    elif key.startswith(('PYTHON','LD_')) and env.get(key)!=val:
                        raise CoreError('adapter_gap','Bind the client interpreter environment on its endpoint: '+key,'prepare')
                env.update(ASCEND_RT_VISIBLE_DEVICES='',TORCH_DEVICE_BACKEND_AUTOLOAD='0',PYTHONDONTWRITEBYTECODE='1')
                env['PYTHONPATH'] = os.pathsep.join(filter(None,[str(Path(__file__).resolve().parents[1]),env.get('PYTHONPATH')]))
                try:
                    run = subprocess.run([sys.executable,'-B','-m','agent_tuner.client_probe',str(target)],
                                         env=env,capture_output=True,text=True,timeout=60)
                except subprocess.TimeoutExpired as exc:
                    raise CoreError('environment','AISBench client capability check timed out before model startup','prepare') from exc
                if run.returncode:
                    raise CoreError('adapter_gap','AISBench client import or request construction failed before model startup: '
                                    +run.stderr[-1500:]+'. If the client is missing, ask about deployment or an alternative. '
                                    'If the request is unsupported, retain its protocol and use a compatible client.','prepare')
                try:
                    client_facts = json.loads(run.stdout.splitlines()[-1])
                except (ValueError,IndexError) as exc:
                    raise CoreError('evidence','AISBench probe returned no readable capability result','prepare') from exc
        return {'operation_id': operation_id, 'aisbench_probe':client_facts, 'storage_identity': store.storage_identity,
                'stage': stage, 'status': 'sealed' if ready else 'staging',
                'received_bytes': target.stat().st_size if target.exists() else 0,
                'input_ref': ref, 'measurement_consumable': stage == 'validate-measurement'}


def _decode(payload):
    try:
        value = payload.get('content')
        if not isinstance(value, str) or len(value) > (CHUNK_BYTES + 2) // 3 * 4:
            raise ValueError('chunk too large')
        raw = base64.b64decode(value, validate=True)
        if len(raw) > CHUNK_BYTES:
            raise ValueError('chunk too large')
        return raw
    except (ValueError, TypeError) as exc:
        raise CoreError('input', 'Expected a base64 chunk of at most512KiB', 'input-stage') from exc


def stage_bytes(client, operation_id, file, raw):
    """Stage exact finite bytes, resuming identical chunks without retransmitting a sealed input."""
    if not isinstance(raw,bytes):
        raise CoreError('input','Bulk input content must be exact bytes','input-stage')
    sha='sha256:'+hashlib.sha256(raw).hexdigest()
    common={'operation_id':operation_id,'file':file,'total_bytes':len(raw),'sha256':sha}
    try:
        existing=client.call('input-stage',{**common,'stage':'inspect'})
        if existing.get('status')=='sealed':return existing['input_ref']
    except CoreError as exc:
        if exc.category!='evidence':raise
    for offset in range(0,len(raw),CHUNK_BYTES):
        client.call('input-stage',{**common,'stage':'chunk','offset':offset,
                                  'content':base64.b64encode(raw[offset:offset+CHUNK_BYTES]).decode('ascii')})
    return client.call('input-stage',{**common,'stage':'seal'})['input_ref']


def preflight_measurement_inputs(store, eid, bindings):
    """Stage and parse complete request before any expensive participant launch."""
    from .runtime import _channel, _operation_id
    record=store.read(eid);member=record['request']['config']['measurement']
    op=_operation_id(eid,member['id']);client=_channel(store,member['channel'],expected_storage_identity=bindings[member['channel']]['storage_identity'])
    ref=stage_bytes(client,op,'payloads/request.json',canonical(record['request']))
    probe = not store.task.get('test_only')
    if probe:
        client = _channel(store,member['channel'],timeout=75,expected_storage_identity=bindings[member['channel']]['storage_identity'])
    result=client.call('input-stage',{'operation_id':op,'file':ref['path'],'total_bytes':ref['bytes'],
        'sha256':ref['sha256'],'stage':'validate-measurement','request_digest':record['request_digest'],'probe_aisbench':probe})
    if probe:
        if not result.get('aisbench_probe',{}).get('request_shapes'):
            raise CoreError('adapter_gap','Measurement endpoint did not verify the AISBench request builder','run')
        atomic_json(store.path(eid)/'client-preflight.json',result['aisbench_probe'])
    if not result.get('measurement_consumable') or result['input_ref']!=ref:
        raise CoreError('evidence','Measurement endpoint could not consume complete original request','run')
    return ref


def build_measurement_context_inputs(record, context):
    ref = record.get('measurement_input_ref')
    if not ref or ref.get('operation_id') != context.get('operation_id'):
        raise CoreError('evidence', 'Measurement request was not preflighted at its original endpoint', 'measure')
    control = {k: v for k, v in context.items() if k != 'request'}
    control['request_ref'] = ref
    refs=[ref]
    if record.get('measurement_ready_ref') is not None:
        control['ready_ref']=record['measurement_ready_ref'];refs.append(record['measurement_ready_ref'])
    return {'measurement-context.json': json.dumps(control, ensure_ascii=False, sort_keys=True, allow_nan=False) + '\n'}, refs


def load_context_request(context, base):
    if 'request_ref' not in context:
        return context['request']  # Historical inline source fixtures remain content-checked.
    ref = context['request_ref']
    if 'request' in context or ref.get('operation_id') != context.get('operation_id'):
        raise CoreError('evidence', 'Measurement context has conflicting input identity', 'measure')
    return _read_request(base, ref)


def _read_request(base, ref):
    target = validate_ref(base, ref)
    with target.open('rb') as stream:
        raw = stream.read(ref['bytes'] + 1)
    if len(raw) != ref['bytes'] or 'sha256:' + hashlib.sha256(raw).hexdigest() != ref['sha256']:
        raise CoreError('evidence_changing', 'Bulk request changed while its content was read', 'measure')
    return json.loads(raw)


def validate_context_ready(context, base):
    ref=context.get('ready_ref')
    if ref is None:return
    if not isinstance(ref,dict) or ref.get('operation_id')!=context.get('operation_id'):
        raise CoreError('evidence','Ready proof belongs to another measurement operation','measure')
    full=_read_request(base,ref);selected=context.get('service_ready',{})
    if any(full.get(k)!=context.get(k) or selected.get(k)!=context.get(k) for k in ('experiment_id','request_digest')):
        raise CoreError('evidence','Ready original identity differs from measurement','measure')
    actual_groups=full.get('groups');groups=selected.get('groups')
    if not isinstance(actual_groups,dict) or not isinstance(groups,dict) or set(groups)!=set(actual_groups):
        raise CoreError('evidence','Ready group set differs from original proof','measure')
    for group_id,value in actual_groups.items():
        wanted={k:value[k] for k in ('state','members','leader') if k in value}
        if value.get('state')!='ready' or groups[group_id]!=wanted:
            raise CoreError('evidence','Minimal ready state differs from complete source proof','measure')
