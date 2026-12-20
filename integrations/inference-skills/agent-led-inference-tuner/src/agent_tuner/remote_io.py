"""Finite range transfer of one source original, without per-range full hashes."""
from __future__ import annotations
import base64
import hashlib
import os
import re
import shutil
from pathlib import Path
from .core import CoreError


def _bytes(reply, limit):
    try:
        if reply.get('encoding') == 'utf-8':
            raw = reply['content'].encode('utf-8')
        elif reply.get('encoding') == 'base64':
            raw = base64.b64decode(reply['content'], validate=True)
        else:
            raise ValueError('unknown encoding')
        if (reply.get('changing') or type(reply.get('bytes_read')) is not int
                or len(raw) != reply['bytes_read'] or len(raw) > limit
                or 'sha256:' + hashlib.sha256(raw).hexdigest() != reply.get('slice_sha256')):
            raise ValueError('inconsistent slice')
        return raw
    except (KeyError, ValueError, TypeError) as exc:
        raise CoreError('evidence', 'Source returned an invalid or changing bounded slice', 'read') from exc


def scan_original(call, operation_id, file, consume, verify_source=None, *,
                  probe=None, probe_only=False, expected_bytes=None,
                  expected_sha256=None, expected_read_version=None):
    """Scan one finite original, optionally reusing its bound full-digest probe.

    A reusable probe is {'request': FULL_DIGEST_REQUEST, 'response': REPLY};
    it may also retain receipt_ref and a finite read_timeout_seconds request bound. Its request, operation/path, full SHA,
    complete size/version and source are validated again, never a prefix SHA.
    probe_only establishes a stable observed full digest, not a raw range scan.
    Caller checks cancellation/deadline before every request and before reuse.
    """
    request={'operation_id':operation_id,'file':file,'offset':0,'limit':1,'full_digest':True}
    if type(probe_only) is not bool:
        raise CoreError('input','probe_only must be boolean','read')
    if probe is None:
        response=call('read',request)
    else:
        reused_request=probe.get('request') if isinstance(probe,dict) else None
        if not isinstance(reused_request,dict) or not isinstance(probe.get('response'),dict):
            raise CoreError('evidence','Reusable probe lacks a bound full-digest request/response','read')
        reused_request=dict(reused_request)
        if 'read_timeout_seconds' in reused_request:
            seconds=reused_request.pop('read_timeout_seconds')
            if type(seconds) not in (int,float) or not 0<seconds<=60:
                raise CoreError('evidence','Reusable probe has an invalid source read timeout','read')
        if reused_request!=request:
            raise CoreError('evidence','Reusable probe is not this exact full-digest read request','read')
        response=probe['response']
    _bytes(response,1)
    size,whole,version=response.get('total_bytes'),response.get('sha256'),response.get('read_version')
    version_fields={'device','inode','size','mtime_ns','ctime_ns'}
    if (type(size) is not int or size<0 or not isinstance(whole,str)
            or not re.fullmatch(r'sha256:[0-9a-f]{64}',whole)
            or response.get('offset')!=0 or response.get('operation_id')!=operation_id
            or response.get('path')!=file or not isinstance(version,dict)
            or set(version)!=version_fields or any(type(value) is not int for value in version.values())
            or version['size']!=size or response.get('bytes_read')!=min(1,size)):
        raise CoreError('evidence','Original hash/size/version probe differs from selected scan','read')
    if ((expected_bytes is not None and expected_bytes!=size)
            or (expected_sha256 is not None and expected_sha256!=whole)
            or (expected_read_version is not None and expected_read_version!=version)):
        raise CoreError('evidence_changing','Original probe differs from selected size/hash/read_version','read')
    source=response.get('source') or {}
    if source.get('operation_id')!=operation_id:
        raise CoreError('evidence','Original scan belongs to another operation','read')
    if verify_source:verify_source(source)
    if probe_only:
        return {'source_artifact_path':file,'source':source,'source_sha256':whole,
            'source_bytes':size,'read_version':version,'read_bytes':0,
            'probe_verified':True,'scan_complete':False,'raw_scan_complete':False,'complete':False,
            'read_range':{'offset':0,'bytes':0,'range_calls':0},
            'retention':'Complete observed source digest only; no full raw scan or copy',
            'verification':'Full-digest request and observed source/size/version checked'}
    if not callable(consume):
        raise CoreError('input','A complete original scan requires a consume callback','read')
    hasher=hashlib.sha256();offset=0;ranges=0
    while offset<size:
        limit=min(1024*1024,size-offset)
        reply=call('read',{'operation_id':operation_id,'file':file,
            'offset':offset,'limit':limit,'full_digest':False,'expected_read_version':version})
        current=reply.get('source') or {}
        if (reply.get('operation_id')!=operation_id or reply.get('path')!=file
                or reply.get('offset')!=offset or reply.get('total_bytes')!=size
                or reply.get('read_version')!=version
                or any(current.get(key)!=source.get(key) for key in
                    ('node','container','container_identity','participant_id',
                     'group_id','role','operation_id','path','storage_identity'))):
            raise CoreError('evidence_changing','Selected scan source original/version changed between ranges','read')
        if verify_source:verify_source(current)
        raw=_bytes(reply,limit)
        if not raw:raise CoreError('evidence','Premature end of selected scan original','read')
        consume(raw,offset)
        hasher.update(raw);offset+=len(raw);ranges+=1
    if 'sha256:'+hasher.hexdigest()!=whole:
        raise CoreError('evidence','Complete scanned original differs from selected full hash','read')
    return {'source_artifact_path':file,'source':source,'source_sha256':whole,'source_bytes':size,
        'read_version':version,'read_bytes':offset,'probe_verified':True,
        'scan_sha256':whole,'scan_complete':True,'raw_scan_complete':True,'complete':False,
        'read_range':{'offset':0,'bytes':offset,'range_calls':ranges},
        'retention':'Derived event evidence only; no complete-original copy',
        'verification':'Full-digest probe checked; contiguous version-pinned ranges; complete scan hash checked'}


def stream_original(call, operation_id, file, destination, expected_bytes=None,
                    expected_sha256=None, max_bytes=None, verify_source=None):
    """Hash-probe once; stream version-bound ranges; locally hash complete copy.

    max_bytes is an optional *copy* choice, never a limit on source analysis.
    Partial prefixes do not claim the complete-file hash. Caller supplies the
    already storage-pinned authenticated call and may enforce producer identity.
    """
    probe_payload = {'operation_id': operation_id, 'file': file, 'offset': 0,
                     'limit': 1, 'full_digest': True}
    if expected_sha256 is not None:
        probe_payload['expected_sha256'] = expected_sha256
    probe = call('read', probe_payload)
    _bytes(probe, 1)
    size, whole, version = probe.get('total_bytes'), probe.get('sha256'), probe.get('read_version')
    if (type(size) is not int or size < 0 or not isinstance(whole, str)
            or not re.fullmatch(r'sha256:[0-9a-f]{64}',whole) or probe.get('offset')!=0
            or probe.get('operation_id')!=operation_id or probe.get('path')!=file
            or not isinstance(version, dict) or version.get('size') != size
            or (expected_bytes is not None and expected_bytes != size)
            or (expected_sha256 is not None and expected_sha256 != whole)):
        raise CoreError('evidence', 'Original hash/size/version probe differs from its selected evidence', 'read')
    source = probe.get('source') or {}
    if source.get('operation_id') != operation_id:
        raise CoreError('evidence', 'Original read belongs to another operation', 'read')
    if verify_source:
        verify_source(source)
    if max_bytes is not None and (type(max_bytes) is not int or max_bytes < 0):
        raise CoreError('input', 'Copy prefix limit must be a nonnegative finite byte count', 'read')
    wanted = size if max_bytes is None else min(size, max_bytes)
    destination = Path(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_name('.' + destination.name + '.verified-transfer')
    if temporary.exists():
        raise CoreError('state_unknown', 'Prior transfer partial exists; inspect it before another copy', 'read', [str(temporary)])
    free = shutil.disk_usage(destination.parent).free
    if wanted > free:
        raise CoreError('space', 'Selected original copy exceeds available destination space; source retained', 'read')
    hasher = hashlib.sha256(); offset = 0; ranges = 0
    try:
        with temporary.open('xb') as stream:
            while offset < wanted:
                limit = min(1024 * 1024, wanted - offset)
                reply = call('read', {'operation_id': operation_id, 'file': file,
                                     'offset': offset, 'limit': limit, 'full_digest': False,
                                     'expected_read_version': version})
                current = reply.get('source') or {}
                if (reply.get('operation_id')!=operation_id or reply.get('path')!=file
                        or reply.get('offset') != offset or reply.get('total_bytes') != size or reply.get('read_version') != version
                        or any(current.get(k) != source.get(k) for k in
                               ('node','container','container_identity','participant_id','group_id','role','operation_id','path'))):
                    raise CoreError('evidence_changing', 'Selected source original/version changed between ranges', 'read')
                if verify_source:
                    verify_source(current)
                raw = _bytes(reply, limit)
                if not raw:
                    raise CoreError('evidence', 'Premature end of selected source original', 'read')
                stream.write(raw); hasher.update(raw); offset += len(raw); ranges += 1
            stream.flush(); os.fsync(stream.fileno())
        copied_sha = 'sha256:' + hasher.hexdigest()
        if wanted == size and copied_sha != whole:
            raise CoreError('evidence', 'Complete transferred original differs from selected full hash', 'read')
        if destination.exists():
            old = hashlib.sha256()
            with destination.open('rb') as previous:
                for block in iter(lambda: previous.read(1024 * 1024), b''):
                    old.update(block)
            if destination.stat().st_size != wanted or 'sha256:' + old.hexdigest() != copied_sha:
                raise CoreError('evidence', 'Existing original copy differs; refusing to overwrite it', 'read', [str(destination)])
            temporary.unlink()
        else:
            os.replace(temporary, destination)
        return {'path': str(destination), 'source_sha256': whole, 'source_bytes': size,
                'read_bytes': wanted, 'complete': wanted == size, 'slice_sha256': copied_sha,
                'read_version': version, 'source': source,
                'read_range': {'offset': 0, 'bytes': wanted, 'range_calls': ranges},
                'verification': 'One complete hash probe; version-pinned double-observed ranges; complete local hash checked when fully copied'}
    except Exception:
        # Keep the owned partial for diagnosis; never publish it as an original.
        raise
