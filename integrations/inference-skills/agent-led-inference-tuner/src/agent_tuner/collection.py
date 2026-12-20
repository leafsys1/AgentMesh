"""Append-only, bounded reads of originals from already bound participant operations.

This module never submits, reconciles, profiles, measures or stops a process.
Collections qualify source/content bindings, not model output or trace completeness.
"""
from __future__ import annotations
import base64
import hashlib
import json
import math
from pathlib import Path, PurePosixPath
import os
import time
import uuid
from .core import Store, CoreError, atomic_json, canonical, digest, load_json
from .participant import ParticipantClient
from .source_snapshot import run_frozen, verify_source

DEFAULT_MAX_BYTES = 16 * 1024 * 1024


def _sha(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def _file_sha(path):
    h=hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda:stream.read(1024*1024),b''):h.update(block)
    return 'sha256:'+h.hexdigest()


def _relative(value):
    if not isinstance(value,str) or not value or '\x00' in value:
        raise CoreError('input','An exact nonempty participant-relative original path is required','collect')
    path=PurePosixPath(value)
    if path.is_absolute() or '..' in path.parts or str(path)!=value:
        raise CoreError('scope','Original path must be a canonical safe relative path','collect')
    return path


def _expected(record, participant):
    entry=record.get('participants',{}).get(participant)
    if not isinstance(entry,dict) or not entry.get('submitted_intent_at'):
        raise CoreError('evidence','No original participant submission is bound for '+participant,'collect')
    manifest=entry.get('manifest')
    if not isinstance(manifest,dict) or digest(manifest)!=entry.get('manifest_digest'):
        raise CoreError('evidence','Original participant manifest is missing or differs','collect')
    for key,value in (('operation_id',entry.get('operation_id')),('experiment_id',record['experiment_id']),
                      ('request_digest',record['request_digest']),('participant_id',participant)):
        if manifest.get(key)!=value:
            raise CoreError('evidence','Original '+key+' binding differs','collect')
    from .layout import participant_map
    declared=participant_map(record['request']['config']).get(participant)
    if not declared or entry.get('channel')!=declared.get('channel'):
        raise CoreError('evidence','Original operation is not a declared participant/channel','collect')
    for key in ('node','container','group_id','role'):
        if manifest.get(key)!=declared.get(key):
            raise CoreError('evidence','Original participant '+key+' differs from complete request','collect')
    if declared['kind'] in ('sglang','vllm-ascend') and (manifest.get('devices')!=declared.get('devices') or manifest.get('model_path')!=declared.get('model_path')):
        raise CoreError('evidence','Original model/resource allocation differs from complete request','collect')
    observed=entry.get('observation') or {}
    binding=observed.get('binding') or {}
    namespace=binding.get('container_identity')
    operation_path=observed.get('operation_path') or observed.get('work_dir')
    if not namespace or not operation_path:
        raise CoreError('evidence','Original namespace/work directory binding is unavailable; cannot substitute current identity','collect')
    job=PurePosixPath(operation_path)
    if (not job.is_absolute() or job.name!=hashlib.sha256(entry['operation_id'].encode()).hexdigest()
            or job.parent.name!='operations'):
        raise CoreError('evidence','Original operation work directory differs from its stable identity','collect')
    if any(binding.get(key)!=manifest.get(key) for key in ('node','container')):
        raise CoreError('evidence','Original observed producer target differs from manifest','collect')
    pins=[value for value in (manifest.get('storage_identity'),entry.get('original_storage_identity'),observed.get('storage_identity')) if value is not None]
    storage=pins[0] if pins else None
    if storage is not None and (not isinstance(storage,dict) or any(value!=storage for value in pins)
            or storage.get('node_root')!=str(job.parent.parent)
            or storage.get('binding_digest')!=(observed.get('binding_digest') or digest(binding))):
        raise CoreError('evidence','Original persistent storage identity differs from its operation binding','collect')
    return {'entry':entry,'manifest':manifest,'operation_id':entry['operation_id'],'node':manifest['node'],
            'container':manifest['container'],'container_identity':namespace,'job':job,'node_root':job.parent.parent,
            'binding_digest':observed.get('binding_digest') or digest(binding),'participant_id':participant,
            'group_id':manifest['group_id'],'role':manifest['role'],'storage_identity':storage}


def _source(expected, relative):
    rel=_relative(relative)
    parts=rel.parts
    if parts[0]=='external-artifacts':
        if len(parts)<3 or not parts[1].isdigit():
            raise CoreError('scope','External original lacks a bound artifact root','collect')
        index=int(parts[1]);dirs=expected['manifest'].get('artifact_dirs',[])
        if index>=len(dirs):raise CoreError('scope','External artifact root is not in original manifest','collect')
        root=_relative(dirs[index])
        actual=expected['node_root']/root/PurePosixPath(*parts[2:])
    else:actual=expected['job']/rel
    return {'node':expected['node'],'container':expected['container'],
            'container_identity':expected['container_identity'],'operation_id':expected['operation_id'],
            'participant_id':expected['participant_id'],'group_id':expected['group_id'],'role':expected['role'],
            'path':str(actual),**({'storage_identity':expected['storage_identity']} if expected.get('storage_identity') is not None else {})}


def _check_source(observed,expected,relative):
    wanted=_source(expected,relative)
    if not isinstance(observed,dict) or any(observed.get(k)!=wanted[k] for k in
            ('node','container','container_identity','operation_id','path')):
        raise CoreError('evidence','Producer identity/path differs for '+relative,'collect')
    if expected.get('storage_identity') is not None and observed.get('storage_identity')!=expected['storage_identity']:
        raise CoreError('evidence','Producer persistent storage differs for '+relative,'collect')
    if any(k in observed and observed[k]!=wanted[k] for k in ('participant_id','group_id','role')):
        raise CoreError('evidence','Producer participant/group/role differs for '+relative,'collect')
    return wanted


def _decode(reply,expected,relative,offset):
    source=_check_source(reply.get('source'),expected,relative)
    if reply.get('operation_id')!=expected['operation_id'] or reply.get('path')!=relative or reply.get('offset')!=offset:
        raise CoreError('evidence','Read response operation/path/offset differs','collect')
    if reply.get('changing'):
        raise CoreError('evidence','Original changed during this bounded read','collect')
    if reply.get('encoding')=='base64':
        try:data=base64.b64decode(reply['content'],validate=True)
        except (ValueError,TypeError) as exc:raise CoreError('evidence','Invalid original base64 response','collect') from exc
    elif reply.get('encoding')=='utf-8':data=reply['content'].encode('utf-8')
    else:raise CoreError('evidence','Unknown original read encoding','collect')
    if reply.get('bytes_read')!=len(data) or (reply.get('slice_sha256') and reply['slice_sha256']!=_sha(data)):
        raise CoreError('evidence','Original slice content differs from read metadata','collect')
    return data,source


def _read_control(client,expected,relative,max_bytes):
    probe=client.call('read',{'operation_id':expected['operation_id'],'file':relative,'offset':0,'limit':1,'full_digest':True})
    first,_=_decode(probe,expected,relative,0)
    size=probe.get('total_bytes');sha=probe.get('sha256')
    if type(size)!=int or not 0<=size<=max_bytes or not isinstance(sha,str) or not sha.startswith('sha256:'):
        raise CoreError('evidence','Original identity material is unavailable or exceeds its finite bound','collect')
    version=probe.get('read_version')
    if not isinstance(version,dict):raise CoreError('evidence','Identity original lacks a stable observed version','collect')
    payload=bytearray();offset=0
    while offset<size:
        reply=client.call('read',{'operation_id':expected['operation_id'],'file':relative,'offset':offset,
                         'limit':min(1048576,size-offset),'full_digest':False,'expected_read_version':version})
        raw,_=_decode(reply,expected,relative,offset)
        if not raw or reply.get('total_bytes')!=size or reply.get('read_version')!=version:
            raise CoreError('evidence','Identity original was truncated or changed','collect')
        payload.extend(raw);offset+=len(raw)
    if _sha(payload)!=sha:raise CoreError('evidence','Identity original hash differs','collect')
    try:value=json.loads(payload)
    except ValueError as exc:raise CoreError('evidence','Identity original is not valid JSON','collect') from exc
    return value,{'path':relative,'bytes':size,'sha256':sha,'source':_source(expected,relative)}


def _verify_remote(client,expected):
    original,request_proof=_read_control(client,expected,'request.json',2*1024*1024)
    if original!=expected['manifest'] or digest(original)!=expected['entry']['manifest_digest']:
        raise CoreError('evidence','Remote request is not the original frozen participant manifest','collect')
    dispatch,dispatch_proof=_read_control(client,expected,'dispatch.json',128*1024)
    for key,value in (('operation_id',expected['operation_id']),('manifest_digest',digest(original)),
                      ('binding_digest',expected['binding_digest']),('deadline',original['deadline'])):
        if dispatch.get(key)!=value:
            raise CoreError('evidence','Remote dispatch '+key+' differs from original binding','collect')
    return {'request':request_proof,'dispatch':dispatch_proof,'manifest_digest':digest(original),
            'binding_digest':expected['binding_digest'],'status':'original_identity_verified'}


def collect_evidence(root,experiment,participants=None,files=None,max_total_bytes=DEFAULT_MAX_BYTES):
    """Read current originals using retrievable actual collector source."""
    return run_frozen('collect',root,experiment=experiment,participants=participants,files=files,
                      max_total_bytes=max_total_bytes,collection_id=uuid.uuid4().hex)


def _collect(root,experiment,participants=None,files=None,max_total_bytes=DEFAULT_MAX_BYTES,
             collection_id=None,implementation=None):
    if type(max_total_bytes)!=int or max_total_bytes<1:
        raise CoreError('input','max-total-bytes must be a finite positive integer','collect')
    store=Store(root);record=store.read(experiment)
    if record.get('execution_api')!=2:
        raise CoreError('legacy_version','Collect requires the original API-2 participant bindings','collect')
    verify_source(implementation)
    if Path(__file__).resolve()!=Path(implementation['snapshot_path'])/'agent_tuner/collection.py':
        raise CoreError('evidence','Collector is not executing its saved original source','collect')
    ids=list(participants or sorted(record.get('participants',{})))
    if not ids or len(ids)!=len(set(ids)) or any(pid not in record.get('participants',{}) for pid in ids):
        raise CoreError('input','Select distinct original participant IDs','collect')
    selectors=list(files or [])
    if len(selectors)>128 or any(not isinstance(item,str) for item in selectors):
        raise CoreError('input','At most 128 exact file selectors are accepted','collect')
    collection_id=collection_id or uuid.uuid4().hex
    if not isinstance(collection_id,str) or not __import__('re').fullmatch('[0-9a-f]{32}',collection_id):
        raise CoreError('input','Invalid collection identity','collect')
    base=store.path(experiment);target=base/'collections'/collection_id
    target.mkdir(parents=True,exist_ok=False)
    parameters={'participants':ids,'files':selectors,'max_total_bytes':max_total_bytes}
    result={'schema':1,'collection_id':collection_id,'experiment_id':experiment,'request_digest':record['request_digest'],
            'record_snapshot_digest':digest(record),'created_at':time.time(),'implementation':implementation,
            'parameters':parameters,'participants':{},'selected_files':[],'materializations':{},'errors':[],
            'bytes_materialized':0,'bytes_downloaded':0,'copy_bytes_reserved':0,'status':'indexing','inventory_scope':'Reported producer snapshot; future outputs and producer limits remain possible',
            'limitations':['Source/content verification does not qualify model output, PD transfer or Profile completeness.',
                           'The selected raw-copy byte bound excludes identity proof reads (at most 2MiB request and 128KiB dispatch per selected participant).',
                           'No original record, measurement, profile state or earlier inventory is rewritten.']}
    atomic_json(target/'intent.json',{k:result[k] for k in ('schema','collection_id','experiment_id','request_digest',
                                                         'record_snapshot_digest','created_at','implementation','parameters')})
    deadline=time.monotonic()+105.;clients={};expected={};inventories={};invalid_paths={}
    def client_for(pid):
        if time.monotonic()>=deadline:raise CoreError('collection_timeout','Finite original-read window expired','collect')
        if pid not in clients:
            entry=record['participants'][pid];channel=store.task.get('channels',{}).get(entry['channel'])
            if not isinstance(channel,dict) or any(channel.get(k)!=expected[pid][k] for k in ('node','container')):
                raise CoreError('scope','Original channel target differs from participant','collect')
            pin=expected[pid].get('storage_identity')
            if pin is None:
                raise CoreError('legacy_version','Original operation has no persistent storage pin; use its original compatible collector/source; current address cannot supply missing historical identity','collect')
            clients[pid]=ParticipantClient(channel['url'],channel['token_file'],timeout=min(10.,max(.05,deadline-time.monotonic())),expected_storage_identity=pin)
        clients[pid].timeout=min(10.,max(.05,deadline-time.monotonic()))
        return clients[pid]
    def failure(where,exc):
        result['errors'].append({'where':where,'error':exc.as_dict() if isinstance(exc,CoreError) else
                                {'category':'collection_unknown','fact':type(exc).__name__+': '+str(exc)}})
    for pid in ids:
        try:
            expected[pid]=_expected(record,pid);client=client_for(pid)
            proof=_verify_remote(client,expected[pid])
            inventory=client.call('artifacts',{'operation_id':expected[pid]['operation_id']})
            if inventory.get('operation_id')!=expected[pid]['operation_id'] or inventory.get('binding_digest')!=expected[pid]['binding_digest'] or inventory.get('storage_identity')!=expected[pid]['storage_identity']:
                raise CoreError('evidence','Inventory operation/source binding differs','collect')
            items=inventory.get('files')
            if not isinstance(items,list) or len(items)>512:
                raise CoreError('evidence','Producer inventory lacks its finite file list','collect')
            indexed={};problems=[];invalid_paths[pid]=set()
            for item in items:
                try:
                    relative=item['path'];_relative(relative)
                    if relative in indexed:raise CoreError('evidence','Duplicate producer original path','collect')
                    _check_source(item.get('source'),expected[pid],relative)
                    if type(item.get('bytes'))!=int or item['bytes']<0:raise CoreError('evidence','Invalid original byte size','collect')
                    indexed[relative]=item
                except Exception as exc:
                    problems.append(str(exc))
                    if isinstance(item,dict) and isinstance(item.get('path'),str):
                        invalid_paths[pid].add(item['path']);indexed.pop(item['path'],None)
            inventories[pid]=indexed
            result['participants'][pid]={'operation_id':expected[pid]['operation_id'],'manifest_digest':digest(expected[pid]['manifest']),
                'source':{k:expected[pid][k] for k in ('node','container','container_identity','participant_id','group_id','role')},
                'identity_proof':proof,'inventory':inventory,'inventory_entry_errors':problems,
                'verified_inventory_paths':sorted(indexed),'possibly_truncated':bool(inventory.get('truncated') or inventory.get('next_cursor')),'status':'indexed' if not problems else 'partial'}
            atomic_json(target/'participants'/pid/'inventory.json',inventory)
            if problems:failure(pid,CoreError('evidence','Some reported inventory entries failed source/path checks','collect'))
        except Exception as exc:
            result['participants'][pid]={'status':'unavailable'};failure(pid,exc)
    chosen=[];seen=set()
    for selector in selectors:
        try:
            prefix,separator,relative=selector.partition(':')
            if separator and prefix in ids:pid=prefix
            else:
                relative=selector
                candidates=[pid for pid,items in inventories.items() if relative in items]
                if len(candidates)==1:pid=candidates[0]
                elif len(ids)==1:pid=ids[0]
                else:raise CoreError('input','Use participant:path for an ambiguous or unlisted original','collect')
            _relative(relative)
            if pid not in inventories:raise CoreError('evidence','Original participant identity was not verified','collect')
            if (pid,relative) not in seen:seen.add((pid,relative));chosen.append((pid,relative))
        except Exception as exc:failure(selector,exc)
    for pid,relative in chosen:
        selected={'participant_id':pid,'operation_id':expected[pid]['operation_id'],'remote_relative':relative,
                  'source':_source(expected[pid],relative),'materialized':False,'status':'pending'}
        result['selected_files'].append(selected)
        try:
            if relative in invalid_paths.get(pid,set()):
                raise CoreError('evidence','Selected inventory entry failed its producer binding','collect')
            client=client_for(pid);item=inventories[pid].get(relative)
            if item is None:
                probe=client.call('read',{'operation_id':expected[pid]['operation_id'],'file':relative,'offset':0,'limit':1,'full_digest':False})
                _decode(probe,expected[pid],relative,0)
                item={'path':relative,'source':probe['source'],'bytes':probe.get('total_bytes'),'sha256':probe.get('sha256'),
                      'status':'changing' if probe.get('changing') else 'saved'}
                selected['discovery']='Exact selected path read through original registered roots; not fabricated as inventoried'
            else:selected['discovery']='Producer inventory'
            source=_check_source(item.get('source'),expected[pid],relative);size=item.get('bytes');sha=item.get('sha256')
            selected.update(source=source,bytes=size,sha256=sha)
            if type(size)!=int or size<0:raise CoreError('evidence','Selected original has invalid byte size','collect')
            if item.get('status')=='changing':raise CoreError('evidence','Selected original is still changing','collect')
            if size>max_total_bytes-result['copy_bytes_reserved']:
                selected.update(status='retained_remote_size_limit',limitation='Original retained at producer; no raw copy attempted')
                continue
            result['copy_bytes_reserved']+=size  # Failed attempts retain their selected copy reservation.
            destination=target/'artifacts'/pid/Path(relative)
            from .remote_io import stream_original
            def bounded_call(action,payload):
                reply=client_for(pid).call(action,payload)
                if action=='read' and payload.get('full_digest') is False:
                    raw,_=_decode(reply,expected[pid],relative,payload['offset'])
                    result['bytes_downloaded']+=len(raw)
                return reply
            try:
                transfer=stream_original(bounded_call,expected[pid]['operation_id'],relative,destination,
                    expected_bytes=size,expected_sha256=sha,
                    verify_source=lambda actual:_check_source(actual,expected[pid],relative))
            except Exception:
                partial=destination.with_name('.'+destination.name+'.verified-transfer')
                if partial.exists():
                    selected['partial_copy']={'path':partial.relative_to(base).as_posix(),'bytes':partial.stat().st_size,
                                              'sha256':_file_sha(partial),'status':'unverified_partial'}
                raise
            sha=transfer['source_sha256'];selected['sha256']=sha;selected['read_proof']=transfer
            local=destination.relative_to(base).as_posix()
            selected.update(status='verified_materialization',materialized=True,path=local)
            result['materializations'][local]={**source,'sha256':sha,'bytes':size,'remote_relative':relative,
                      'manifest_digest':digest(expected[pid]['manifest']),'request_digest':record['request_digest'],
                      'storage':{'node':store.task.get('controller_binding',{}).get('node'),'path':str(destination)},
                      'collection_id':collection_id,'materialized':True,'read_proof':transfer}
            result['bytes_materialized']+=size
        except Exception as exc:
            selected['status']='failed';failure(pid+':'+relative,exc)
    after=store.read(experiment)
    result['record_after_digest']=digest(after)
    result['record_changed_during_collection']=digest(after)!=digest(record)
    for pid in ids:
        original=record.get('participants',{}).get(pid,{})
        current=after.get('participants',{}).get(pid,{})
        if any(current.get(k)!=original.get(k) for k in ('operation_id','manifest_digest','channel')):
            failure(pid,CoreError('state_unknown','Original participant binding changed during collection','collect'))
    result['finished_at']=time.time()
    result['status']='partial' if result['errors'] or any(not item.get('materialized') for item in result['selected_files']) else 'materialized' if chosen else 'indexed'
    result['all_requested_files_verified']=bool(selectors) and not result['errors'] and all(x.get('materialized') for x in result['selected_files'])
    result['inventory_complete_claimed']=False
    result['collection_path']=str(target/'manifest.json')
    result['collection_relative']=(target/'manifest.json').relative_to(base).as_posix()
    verify_source(implementation)
    atomic_json(target/'manifest.json',result)
    return result


def collection_sources(base,record):
    """Validate local append-only collection bindings without any endpoint read."""
    base=Path(base);sources={};remote=[];errors=[]
    for path in sorted((base/'collections').glob('*/manifest.json')):
        try:
            value=load_json(path)
            if value.get('schema')!=1 or value.get('collection_id')!=path.parent.name or value.get('experiment_id')!=record['experiment_id'] or value.get('request_digest')!=record['request_digest']:
                raise CoreError('evidence','Collection identity differs from original experiment','read',[str(path)])
            verify_source(value['implementation'])
            # Publish each collection only after all of its bindings have passed.
            pending_remote = []
            for relative,entry in value.get('materializations',{}).items():
                rel=_relative(relative)
                if not rel.is_relative_to(PurePosixPath('collections')/path.parent.name/'artifacts'):
                    raise CoreError('evidence','Materialization escapes its own collection','read')
                expected=_expected(record,entry['participant_id'])
                if entry.get('manifest_digest')!=digest(expected['manifest']) or entry.get('request_digest')!=record['request_digest']:
                    raise CoreError('evidence','Collection materialization differs from original participant input','read')
                _check_source(entry,expected,entry['remote_relative'])
                file=base/Path(relative)
                if file.is_symlink() or not file.resolve().is_relative_to(base.resolve()) or not file.is_file() or file.stat().st_size!=entry['bytes'] or _file_sha(file)!=entry['sha256']:
                    raise CoreError('evidence','Collection materialized content differs','read',[str(file)])
            for pid,item in value.get('participants',{}).items():
                if item.get('status') not in ('indexed','partial'):continue
                expected=_expected(record,pid)
                if item.get('manifest_digest')!=digest(expected['manifest']):raise CoreError('evidence','Collection inventory belongs to another manifest','read')
                inventory=item.get('inventory',{})
                if inventory.get('operation_id')!=expected['operation_id'] or inventory.get('binding_digest')!=expected['binding_digest']:
                    raise CoreError('evidence','Collection inventory source differs','read')
                checked=item.get('verified_inventory_paths')
                if checked is None:checked=[row.get('path') for row in inventory.get('files',[])]  # Earlier schema-1 collections are independently rechecked.
                if not isinstance(checked,list) or len(checked)!=len(set(checked)):
                    raise CoreError('evidence','Collection verified inventory path set is invalid','read')
                for original in inventory.get('files',[]):
                    if original.get('path') not in checked:continue  # Known rejected raw entries remain facts, not trusted sources.
                    source=_check_source(original.get('source'),expected,original['path'])
                    pending_remote.append({'collection_id':value['collection_id'],'path':original['path'],'source':source,
                                   'sha256':original.get('sha256'),'bytes':original.get('bytes'),
                                   'status':'producer_original_retained','operation_id':expected['operation_id'],
                                   'read_method':'participant/read with this original operation and exact relative path'})
            for selected in value.get('selected_files',[]):
                if selected.get('materialized') or selected.get('status') not in ('retained_remote_size_limit','retained_remote_hash_unavailable'):
                    continue
                expected=_expected(record,selected['participant_id'])
                source=_check_source(selected.get('source'),expected,selected['remote_relative'])
                pending_remote.append({'collection_id':value['collection_id'],'path':selected['remote_relative'],'source':source,
                               'sha256':selected.get('sha256'),'bytes':selected.get('bytes'),
                               'status':selected['status'],'operation_id':expected['operation_id'],
                               'read_method':'participant/read using original operation and exact selected path'})
            sources.update(value.get('materializations', {}))
            remote.extend(pending_remote)
        except Exception as exc:
            errors.append({'path':str(path),'status':'collection_invalid','fact':str(exc)})
    unique={(row['collection_id'],row['operation_id'],row['path']):row for row in remote}
    return sources,list(unique.values()),errors
