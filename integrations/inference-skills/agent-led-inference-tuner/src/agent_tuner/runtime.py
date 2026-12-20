"""One coordinator for complete service groups, remote participants and evidence."""
from __future__ import annotations
import argparse
import copy
import json
import math
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import time
import urllib.request
from urllib.parse import urlsplit
from pathlib import Path
from .core import Store,CoreError,atomic_json,load_json,digest,identity,same_process,file_lock
from .process_identity import open_stable_process_handle

TERMINAL={'released','failed'}

def _mutate(store,eid,**values):
    def f(r):r.update(values)
    return store.update(eid,f)

def _operation(store,eid,name,**values):
    def f(r):r['operations'].setdefault(name,{}).update(values)
    return store.update(eid,f)

def _env(cookie,extra=None,snapshot=None):
    out=dict(os.environ);out.update(extra or {});out['AIT_EXPERIMENT_COOKIE']=cookie
    package=str(snapshot or Path(__file__).resolve().parents[1])
    out['PYTHONPATH']=package+(os.pathsep+out['PYTHONPATH'] if out.get('PYTHONPATH') else '')
    return out

def _source_provenance(task,head,dirty,snapshot_matches_head):
    historical=task.get('source_ref');actual=None;notes=[]
    if isinstance(historical,str):
        parsed=urlsplit(historical)
        match=re.search(r'/(?:tree|commit|blob)/([0-9a-fA-F]{40})(?:/|$)',parsed.path)
        if not match or parsed.scheme not in ('http','https') or parsed.username or parsed.password or parsed.query:
            notes.append('Task source_ref is historical; no credential-free immutable commit URL was verified.')
        elif not head or match.group(1).lower()!=head.lower():
            notes.append('Task source_ref points to a different historical commit than actual git_head.')
        elif not snapshot_matches_head:
            notes.append('Task URL matches the base HEAD, but actual captured Python files do not match that commit; use the saved snapshot.')
        else:actual=historical
    else:notes.append('No immutable source URL was supplied for the actual implementation.')
    if dirty:notes.append('Working tree has local changes; git_head alone does not identify all executed content. File hashes and the saved snapshot are authoritative.')
    if not snapshot_matches_head:notes.append('Actual source is the retrievable Python snapshot with its complete file manifest, not the Task version label.')
    return {'task_source_ref':historical,'task_code_version':task.get('code_version'),'actual_source_ref':actual,
            'source_ref':actual,'source_ref_meaning':'Compatibility alias of actual_source_ref only; Task history is task_source_ref.',
            'snapshot_matches_git_head':bool(snapshot_matches_head),'source_reference_notes':notes}

def _snapshot(store,eid):
    path=store.path(eid); target=path/'code-snapshot'; manifest_path=path/'source-manifest.json'
    if manifest_path.exists():
        manifest=load_json(manifest_path)
        for name,expected in manifest['files'].items():
            if 'sha256:'+__import__('hashlib').sha256((target/name).read_bytes()).hexdigest()!=expected:
                raise CoreError('state_unknown','Execution source snapshot changed','run',[str(manifest_path)])
        return target,manifest
    if target.exists():raise CoreError('state_unknown','Incomplete source snapshot; do not overwrite','run')
    source=Path(__file__).resolve().parent;target.mkdir()
    hashes={}
    for f in sorted(source.rglob('*.py')):
        name='agent_tuner/'+f.relative_to(source).as_posix();out=target/name;out.parent.mkdir(parents=True,exist_ok=True)
        payload=f.read_bytes()
        with out.open('xb') as stream:stream.write(payload);stream.flush();os.fsync(stream.fileno())
        hashes[name]='sha256:'+__import__('hashlib').sha256(payload).hexdigest()
    project=source.parents[1]
    def git(*args):
        r=subprocess.run(['git',*args],cwd=project,capture_output=True,text=True,timeout=10)
        return r.stdout.strip() if r.returncode==0 else None
    head=git('rev-parse','HEAD');dirty=git('status','--porcelain');matches=False
    if head:
        relative=source.relative_to(project).as_posix()
        tracked=git('ls-tree','-r','--name-only',head,'--',relative)
        expected_paths={relative+'/'+name.removeprefix('agent_tuner/') for name in hashes}
        tracked_paths={name for name in (tracked or '').splitlines() if name.endswith('.py')}
        matches=expected_paths==tracked_paths
        if matches:
            for name,expected in hashes.items():
                result=subprocess.run(['git','show',head+':'+relative+'/'+name.removeprefix('agent_tuner/')],cwd=project,capture_output=True,timeout=10)
                if result.returncode or 'sha256:'+__import__('hashlib').sha256(result.stdout).hexdigest()!=expected:matches=False;break
    manifest={'files':hashes,'snapshot_content_digest':digest(hashes),'git_head':head,'dirty':dirty,
              'request_execution_implementation_sha':store.read(eid)['request'].get('execution_implementation_sha'),
              **_source_provenance(store.task,head,dirty,matches),
              'execution_source':'saved_python_source_snapshot','snapshot_path':str(target),'at':time.time()}
    atomic_json(manifest_path,manifest)
    _mutate(store,eid,actual_code_version=manifest)
    return target,manifest

def _members(cookie,group=None):
    found=[]
    for p in Path('/proc').iterdir():
        if not p.name.isdigit():continue
        try:
            stat=(p/'stat').read_text();fields=stat[stat.rfind(')')+2:].split()
            if group is not None and int(fields[2])!=group:continue
            current=identity(int(p.name))
            if current.get('status')=='unknown':raise CoreError('state_unknown','Process inventory permission/identity unknown','cleanup')
            if current.get('status') in ('absent','zombie'):continue
            if group is None:
                if current.get('cookie')==cookie:found.append(current)
            else:
                if current.get('cookie')!=cookie:raise CoreError('state_unknown','Process group contains a member outside this task cookie','cleanup')
                found.append(current)
        except (FileNotFoundError,ProcessLookupError):continue
        except PermissionError as exc:raise CoreError('state_unknown','Cannot inspect relevant process inventory','cleanup') from exc
    return found

def _stop_owned(cookie,service):
    # Scanning exact cookie also finds surviving children after timeout/root exits.
    deadline=time.monotonic()+10
    while time.monotonic()<deadline:
        members=_members(cookie)
        if not members:return True
        groups={p['process_group_id'] for p in members}
        for group in groups:_members(cookie,group)  # Reject unowned members before any signal.
        force=time.monotonic()>deadline-5
        for member in members:
            handle=None
            try:
                handle=open_stable_process_handle(member['pid'])
                if not same_process(member):continue
                handle.send_signal(force=force)
            except ProcessLookupError:pass
            finally:
                if handle:handle.close()
        time.sleep(.1)
    return not _members(cookie)

def _owned_listener(endpoint,cookie):
    """Match actual destination addresses and require all eligible inodes owned.

    A same-port listener on another local address cannot attest this endpoint.
    Wildcard/dual-stack possibilities are included conservatively; an unknown
    or foreign eligible listener refuses readiness rather than choosing one.
    """
    import ipaddress
    if not cookie:return None
    try:
        parsed=urlsplit(endpoint);port=parsed.port
        if port is None:return None
        def normalized(value):
            address=ipaddress.ip_address(value.split('%',1)[0])
            return address.ipv4_mapped or address if address.version==6 else address
        destinations={normalized(item[4][0]) for item in socket.getaddrinfo(parsed.hostname,port,type=socket.SOCK_STREAM)}
    except (OSError,ValueError,TypeError):return None
    if not destinations:return None
    inodes={}
    for table,family in (('/proc/net/tcp',4),('/proc/net/tcp6',6)):
        try:
            for line in Path(table).read_text().splitlines()[1:]:
                fields=line.split()
                if fields[3]!='0A':continue
                host,encoded_port=fields[1].split(':')
                if int(encoded_port,16)!=port:continue
                packed=(bytes.fromhex(host)[::-1] if family==4 else
                        b''.join(bytes.fromhex(host[i:i+8])[::-1] for i in range(0,32,8)))
                address=ipaddress.ip_address(packed);mapped=normalized(str(address))
                eligible=(mapped in destinations or address.is_unspecified and
                          (family==6 or any(x.version==4 for x in destinations)))
                if eligible:inodes[fields[9]]={'local_address':str(address),'address_family':family}
        except (OSError,IndexError,ValueError):return None
    if not inodes:return None
    proofs=[];owned=set()
    for member in _members(cookie):
        try:
            matched=False
            for fd in (Path('/proc')/str(member['pid'])/'fd').iterdir():
                try:link=os.readlink(fd)
                except FileNotFoundError:continue
                if link.startswith('socket:[') and link[8:-1] in inodes:
                    keys=('pid','start_id','boot_id','container_identity','cookie')
                    if (member.get('status')!='running' or member.get('cookie')!=cookie
                            or any(member.get(key) is None for key in keys)):return None
                    inode=link[8:-1];owned.add(inode)
                    proofs.append({'socket_inode':inode,'pid':member['pid'],'start_id':member['start_id'],
                                   'boot_id':member['boot_id'],'container_identity':member['container_identity'],**inodes[inode],
                                   'endpoint_addresses':sorted(map(str,destinations))})
                    matched=True
            if matched:
                current=identity(member['pid'])
                if current.get('status')!='running' or any(current.get(key)!=member[key] for key in keys):return None
        except (OSError,PermissionError):return None
    if owned!=set(inodes):return None
    return sorted(proofs,key=lambda x:(x['pid'],x['socket_inode'])) or None

def _vllm_ready(endpoint, model_path, served_name, cookie):
    """A no-generation health probe and model list on the owned listener."""
    from urllib.request import build_opener, ProxyHandler
    before = _owned_listener(endpoint, cookie)
    if not before:
        return None
    opener = build_opener(ProxyHandler({}))
    try:
        with opener.open(endpoint+'/health', timeout=2) as response:
            if response.status != 200:
                return None
        with opener.open(endpoint+'/v1/models', timeout=2) as response:
            models = json.load(response)
        if not any(m.get('id') == served_name and m.get('root', model_path) == model_path
                   for m in models['data']):
            return None
        if before != _owned_listener(endpoint, cookie):
            return None
        return {'server_info': {'model_path': model_path, 'models': models}, 'listener_ownership': before,
                'readiness': {'endpoint':'/health','generates_inference':False,'http_status':200}}
    except (OSError, ValueError, KeyError, TypeError):
        return None


def _server_ready(endpoint,model,cookie=None):
    try:
        before=_owned_listener(endpoint,cookie)
        if not before:return None
        # In the installed SGLang build, /ready only reads is_ready(): Up,
        # not paused, and not exiting. /health and /health_generate can issue
        # a generated token and are deliberately never used by this probe.
        observed_at=time.time()
        ready_request=urllib.request.Request(endpoint+'/ready',method='GET')
        with urllib.request.urlopen(ready_request,timeout=1) as response:
            if response.status!=200:return None
            ready_body=response.read(4096)
            readiness={'endpoint':'/ready','method':'GET','http_status':response.status,'response_body':ready_body.decode('utf-8',errors='replace'),
                       'observed_at':observed_at,'generates_inference':False,'basis':'Installed http_server.ready calls tokenizer_manager.is_ready(); metadata availability alone is insufficient.'}
        req=urllib.request.Request(endpoint+'/get_server_info',method='GET')
        with urllib.request.urlopen(req,timeout=1) as response:info=json.load(response)
        observed=info.get('model_path') or info.get('server_args',{}).get('model_path')
        observed_args=info.get('server_args') if isinstance(info.get('server_args'),dict) else info
        readiness['skip_server_warmup']=observed_args.get('skip_server_warmup')
        readiness['generation_checked_by_probe']=False
        readiness['meaning']='Framework readiness state only; skipped warmup is not generation validation. Actual requests require separately accounted measurement.'
        after=_owned_listener(endpoint,cookie)
        if observed!=model or before!=after:return None
        return {'server_info':info,'listener_ownership':after,'readiness':readiness}
    except (OSError,ValueError,TimeoutError):return None


# API 2 has one coordinating record; remote journals are original operation facts.
# Schema-1 controls are dispatched by the CLI into their saved implementation.
def _binding(store,request):
    if request.get('execution_api')!=2:
        raise CoreError('legacy_version','Use the original saved implementation for this historical request','run')
    if store.task.get('test_only'):return
    expected=store.task.get('controller_binding',{})
    actual=identity(os.getpid())
    if expected.get('container_identity')!=actual.get('container_identity') or expected.get('hostname')!=socket.gethostname():
        raise CoreError('scope','Coordinator is not in its frozen controller container','run')

def _channel(store,channel,timeout=10.,expected_storage_identity=None):
    from .participant import ParticipantClient
    value=store.task.get('channels',{}).get(channel)
    if not isinstance(value,dict) or not value.get('token_file'):
        raise CoreError('environment','Participant channel is not provisioned: '+str(channel),'run')
    path=store.root/'channel-bindings.json'
    index=load_json(path) if path.exists() else {}
    if not isinstance(index,dict):
        raise CoreError('state_unknown','Saved channel index is not an object','participant/connect',[str(path)])
    bound=index.get(channel,{})
    if not isinstance(bound,dict):
        raise CoreError('state_unknown','Saved channel binding is not an object: '+str(channel),'participant/connect',[str(path)])
    pinned=bound.get('storage_identity')
    if expected_storage_identity is not None and pinned is not None and expected_storage_identity!=pinned:
        raise CoreError('state_unknown','Original operation storage conflicts with Task channel binding','participant/connect')
    return ParticipantClient(value['url'],value['token_file'],timeout=timeout,expected_storage_identity=expected_storage_identity or pinned)


def _operation_channel(store,entry,timeout=10.):
    """Control/observe an original operation even if the channel index was lost.

    The operation's own saved identity is authority. Initial binding discovery
    belongs only to new preparation and cannot be a control fallback.
    """
    original=entry.get('original_storage_identity');manifest=entry.get('manifest',{}).get('storage_identity')
    if original is not None and manifest is not None and original!=manifest:
        raise CoreError('state_unknown','Original operation storage references conflict','participant/connect')
    pinned=original or manifest
    if not isinstance(pinned,dict) or not pinned.get('store_id'):
        raise CoreError('state_unknown','Original operation lacks persistent storage binding; use original source/evidence','participant/connect')
    return _channel(store,entry['channel'],timeout,expected_storage_identity=pinned)


def _clock_basis(sent,received,monotonic_roundtrip,reply):
    remote=reply.get('observed_at');remote_mono=reply.get('monotonic_at')
    boot=reply.get('observed_identity',{}).get('boot_id')
    values=(sent,received,monotonic_roundtrip,remote,remote_mono)
    if any(isinstance(x,bool) or not isinstance(x,(int,float)) or not math.isfinite(x) for x in values) or not boot or received<sent or monotonic_roundtrip<0 or abs(received-sent-monotonic_roundtrip)>.5:
        raise CoreError('clock_unknown','Cannot establish bounded participant/coordinator clock relation','run')
    return {'coordinator_sent_at':sent,'coordinator_received_at':received,
            'coordinator_monotonic_roundtrip':monotonic_roundtrip,
            'participant_observed_at':remote,'participant_monotonic_at':remote_mono,
            'participant_boot_id':boot,'offset_lower_bound_seconds':remote-received,
            'offset_upper_bound_seconds':remote-sent,
            'method':'Participant wall/monotonic pair bracketed by coordinator wall/monotonic request; conservative offset lower bound'}

def _node_deadline(record,binding):
    basis=binding.get('clock_basis')
    if not isinstance(basis,dict):raise CoreError('clock_unknown','Participant local deadline requires saved clock basis','run')
    rebuilt=_clock_basis(basis.get('coordinator_sent_at'),basis.get('coordinator_received_at'),
                         basis.get('coordinator_monotonic_roundtrip'),
                         {'observed_at':basis.get('participant_observed_at'),'monotonic_at':basis.get('participant_monotonic_at'),
                          'observed_identity':{'boot_id':basis.get('participant_boot_id')}})
    saved_boot=binding.get('observed_identity',{}).get('boot_id',binding.get('boot_id'))
    if saved_boot!=rebuilt['participant_boot_id'] or any(basis.get(k)!=rebuilt[k] for k in ('offset_lower_bound_seconds','offset_upper_bound_seconds')):
        raise CoreError('clock_unknown','Participant boot or saved clock interval changed','run')
    deadline=record.get('deadline')
    if isinstance(deadline,bool) or not isinstance(deadline,(int,float)) or not math.isfinite(deadline):raise CoreError('clock_unknown','Original coordinator deadline is invalid','run')
    if deadline<=time.time():raise CoreError('deadline','Original coordinator deadline already expired','run')
    return deadline+rebuilt['offset_lower_bound_seconds']

def _check_endpoint_windows(record,bindings):
    from .layout import participants
    for cid in sorted({p['channel'] for p in participants(record['request']['config'])}):
        binding=bindings.get(cid)
        if not isinstance(binding,dict):raise CoreError('state_unknown','Selected channel lacks original endpoint binding','run',[cid])
        endpoint_deadline=binding.get('deadline')
        if isinstance(endpoint_deadline,bool) or not isinstance(endpoint_deadline,(int,float)) or not math.isfinite(endpoint_deadline):
            raise CoreError('state_unknown','Selected channel original endpoint deadline is unknown','run',[cid])
        mapped=_node_deadline(record,binding)
        if binding.get('reconnect_read_control_only') or mapped>endpoint_deadline:
            raise CoreError('scope','Selected channel cannot accept the original mapped experiment deadline','run',[cid],
                            {'coordinator_deadline':record['deadline'],'mapped_node_deadline':mapped,'original_endpoint_deadline':endpoint_deadline,
                             'reconnect_read_control_only':binding.get('reconnect_read_control_only',False)})

def _binding_channels(store,request):
    from .layout import participants
    declared=store.task.get('channels',{});found={}
    path=store.root/'channel-bindings.json'
    with file_lock(store.root/'.channel-bindings.lock'):
        previous=load_json(path) if path.exists() else {}
        for cid in sorted({p['channel'] for p in participants(request['config'])}):
            sent=time.time();sent_mono=time.monotonic()
            reply=_channel(store,cid).call('binding')
            received_mono=time.monotonic();received=time.time()
            basis=_clock_basis(sent,received,received_mono-sent_mono,reply)
            observed={**reply.get('binding',{}),**{k:v for k,v in reply.items() if k!='binding'},
                      'clock_basis':basis,'boot_id':basis['participant_boot_id']}

            for key in ('node','container'):
                if observed.get(key)!=declared[cid].get(key):raise CoreError('scope','Actual channel target differs for '+cid,'run')
            keys=('node','container','container_identity','hostname','net_namespace','node_root','boot_id','storage_identity')
            if cid in previous and any(previous[cid].get(k)!=observed.get(k) for k in keys):
                raise CoreError('environment_changed','Frozen channel binding changed: '+cid,'run')
            previous[cid]=observed;found[cid]=observed
        atomic_json(path,previous)
    return found

def render(request,store,bindings=None):
    from .layout import render_layout
    _binding(store,request)
    bindings=bindings or _binding_channels(store,request)
    plans=render_layout(store.task,request,bindings)
    return plans,{'verification_type':'synthetic_process' if store.task.get('test_only') else 'target_environment',
                  'channels':bindings,'physical_nodes':sorted({p['node'] for p in plans.values()}),
                  'limitation':'Rendered parameters are declarations; producer parser, process and server observations are separate.'}

def _controller_gone(record):
    saved=record.get('controller')
    if not saved:return not record.get('operations',{}).get('controller_launch')
    current=identity(saved['pid'])
    if current.get('status')=='unknown':return False
    return current.get('status') in ('absent','zombie') or any(current.get(k)!=saved.get(k) for k in ('start_id','boot_id','container_identity'))

def _spawn(store,eid,recovery=False):
    with file_lock(store.root/'.allocation.lock'),file_lock(store.path(eid)/'.dispatch.lock'):
        if not recovery:store.assert_allocation_open()
        record=store.read(eid);_binding(store,record['request']);path=store.path(eid)
        if record['phase'] in ('released','cancelled'):return record
        if record.get('controller') and same_process(record['controller']):return record
        if not _controller_gone(record):raise CoreError('state_unknown','Original coordinator launch is unresolved; do not respawn','run')
        with file_lock(path/'.worker.lock',nonblocking=True):pass
        if (path/'stop.json').exists() and not record['budget']['reserved']:
            return _mutate(store,eid,phase='cancelled')
        if recovery:
            if not record['budget']['reserved']:raise CoreError('state_unknown','No original reservation to resume','resume')
        else:
            if record['request']['protocol']['kind']=='benchmark':
                from .evaluation import validate_metric_contract
                validate_metric_contract(store.task.get('objective',{}))
            plans,facts=render(record['request'],store)
            from .staged_inputs import preflight_measurement_inputs
            input_ref=preflight_measurement_inputs(store,eid,facts['channels'])
            facts['producer_preflight']=_producer_preflight(store,eid,plans,facts['channels'])
            store.update(eid,lambda value:value.update(measurement_input_ref=input_ref))
            preview={**store.read(eid),'deadline':time.time()+record['request']['limits']['wall_seconds']}
            _,preview_inputs=_measurement_plan(store,preview,facts['channels'],preflight_only=True)
            member=record['request']['config']['measurement']
            checked=_channel(store,member['channel'],expected_storage_identity=facts['channels'][member['channel']]['storage_identity']).call('input-stage',{'operation_id':_operation_id(eid,member['id']),
                'stage':'validate-controls','input_files':preview_inputs})
            if not checked.get('controls_validated'):raise CoreError('evidence','Original measurement endpoint rejected small control preview','run')
            facts['measurement_control_preflight']={'result':checked,'control_file_bytes':{name:len(data.encode('utf-8')) for name,data in preview_inputs.items()},
                'meaning':'Size/path/encoding check of shared control shape with fixed-length future-ready placeholders; not service readiness or a launch.'}
            atomic_json(path/'rendered.json',{'plans':plans,'facts':facts,'experiment_id':eid,'request_digest':record['request_digest']})
            record=store.read(eid)
            if not record['budget']['reserved'] and (record['phase']=='cancelled' or (path/'stop.json').exists()):
                return _mutate(store,eid,phase='cancelled')
            new_reservation=not record['budget']['reserved']
            if new_reservation:
                _check_endpoint_windows({**record,'deadline':time.time()+record['request']['limits']['wall_seconds']},facts['channels'])
            record=store.reserve(eid)
            if new_reservation:
                try:_check_endpoint_windows(record,facts['channels'])
                except CoreError as exc:
                    _cleanup(store,eid,exc.as_dict())
                    raise
        snapshot,manifest=_snapshot(store,eid);cookie=secrets.token_hex(24)
        _operation(store,eid,'controller_launch',state='intent',cookie=cookie,at=time.time(),recovery=recovery,previous=record.get('controller'))
        argv=[sys.executable,'-m','agent_tuner.runtime','--root',str(store.root),'--experiment',eid,'--worker']
        if recovery:argv.append('--recovery')
        with (path/'worker.log').open('ab',buffering=0) as log:
            process=subprocess.Popen(argv,stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True,close_fds=True,env=_env(cookie,snapshot=snapshot))
        observed=identity(process.pid)
        if observed.get('status')!='running' or observed.get('cookie')!=cookie:
            raise CoreError('state_unknown','Coordinator created without verified handle; observe original intent','run')
        _mutate(store,eid,controller=observed,phase='starting' if not recovery else 'reconciling')
        _operation(store,eid,'controller_launch',state='submitted',identity=observed)
        return store.read(eid)

def run(root,experiment_id):return _spawn(Store(root),experiment_id)

def _participant_update(store,eid,pid,**values):
    def update(record):
        entry=record.setdefault('participants',{}).setdefault(pid,{})
        entry.update(values)
        observed=values.get('observation') or {}
        if observed.get('request') and digest(observed['request'])==entry.get('manifest_digest'):
            entry['original_ledger_confirmed']=True
            entry['original_storage_identity']=observed.get('storage_identity')
    return store.update(eid,update)

def _operation_id(eid,pid):return eid+':participant:'+pid+':1'

def _profile_owner(store, record):
    """Runtime-owned binding, never a profile option supplied by the request."""
    controller=record.get('controller') or {}
    return {'experiment_id':record['experiment_id'],'request_digest':record['request_digest'],
            'measurement_operation_id':_operation_id(record['experiment_id'],record['request']['config']['measurement']['id']),
            'task_id':store.task['task_id'],'scope_digest':store.scope_digest,
            'controller_identity':{k:controller.get(k) for k in ('pid','start_id','boot_id','container_identity')}}

def _observation(store,eid,pid,entry,timeout=10.):
    try:
        result=_operation_channel(store,entry,timeout=timeout).call('observe',{'operation_id':entry['operation_id']})
        if result.get('operation_id')!=entry['operation_id'] or (result.get('request') and digest(result['request'])!=entry.get('manifest_digest')):
            raise CoreError('state_unknown','Participant original manifest binding differs','observe')
        expected=entry.get('original_storage_identity') or entry.get('manifest',{}).get('storage_identity')
        if expected and result.get('storage_identity')!=expected:
            raise CoreError('state_unknown','Original persistent operation storage differs','observe')
        if entry.get('original_ledger_confirmed') and not result.get('request'):
            result.update(status='unknown',resource_state='unknown',limitation='Previously confirmed original operation ledger is missing; a new empty stop fence is not release proof')
        elif result.get('status')=='absent' and entry.get('submitted_intent_at'):
            result.update(status='unknown',resource_state='unknown',limitation='Absent observation cannot exclude delayed original submission; stop fence is required')
        return result
    except CoreError as exc:return {'status':'unknown','resource_state':'unknown','error':exc.as_dict(),'observed_at':time.time()}

def _observe_all(store,record):
    from concurrent.futures import ThreadPoolExecutor
    entries=record.get('participants',{})
    def one(item):
        pid,entry=item;return pid,_observation(store,record['experiment_id'],pid,entry)
    with ThreadPoolExecutor(max_workers=max(1,min(32,len(entries)))) as pool:return dict(pool.map(one,entries.items()))

def reconcile(root,experiment_id,intent='observe',reason=''):
    store=Store(root);record=store.read(experiment_id);_binding(store,record['request']);path=store.path(experiment_id)
    if intent=='observe':
        return {'experiment_id':experiment_id,'record':record,'observation':{'at':time.time(),
            'controller':identity(record['controller']['pid']) if record.get('controller') else None,
            'participants':_observe_all(store,record)},'limitations':['Observe does not advance, submit, claim, stop or measure.']}
    if intent=='stop':
        atomic_json(path/'stop.json',{'experiment_id':experiment_id,'request_digest':record['request_digest'],'reason':reason,'at':time.time()})
        if not record['budget']['reserved']:return _mutate(store,experiment_id,phase='cancelled')
    elif intent not in ('resume','takeover'):raise CoreError('input','Unknown reconciliation intent','reconcile')
    if record.get('controller') and same_process(record['controller']):return {'status':'original_controller_active','record':record,'stop_requested':intent=='stop'}
    return _spawn(store,experiment_id,recovery=True)

def _make_manifest(store,record,plan,bindings,input_files=None):
    binding=bindings[plan['channel']];pid=plan['id'];eid=record['experiment_id']
    expected=record.get('actual_code_version',{}).get('files',{})
    if not store.task.get('test_only') and binding.get('source_files')!=expected:
        raise CoreError('implementation_mismatch','Node source differs from this execution snapshot; stage matching code before new submission','run',[pid])
    manifest={'operation_id':_operation_id(eid,pid),'experiment_id':eid,'request_digest':record['request_digest'],
            'participant_id':pid,'group_id':plan['group_id'],'role':plan['role'],'kind':plan['kind'],
            'node':plan['node'],'container':plan['container'],'scope_reference':store.task['scope_source']['reference'],
            'deadline':_node_deadline(record,binding),'coordinator_deadline':record['deadline'],
            'clock_basis':binding['clock_basis'],'remaining_seconds':max(0,record['deadline']-time.time()),
            'argv':plan['argv'],'env':plan.get('env',{}),
            'devices':plan.get('devices',[]),'model_path':plan.get('model_path'),
            'source_binding':binding.get('source_binding'),'input_files':input_files or {},
            'storage_identity':binding['storage_identity'],'input_refs':plan.get('input_refs',[]),
            'artifact_dirs':['artifacts/'+eid+'/'+plan['group_id']] if plan['kind'] in ('sglang','vllm-ascend','synthetic') else []}
    for key in ('implementation_env','implementation_files'):
        if plan.get(key):
            manifest[key]=plan[key]
    if record['request']['protocol'].get('profile',{}).get('enabled') and plan['role'] in ('joint','prefill','decode'):
        manifest['profiling_owner']=_profile_owner(store,record)
    return manifest

def _submit_plan(store,eid,plan,bindings,input_files=None):
    pid=plan['id'];record=store.read(eid)
    previous=record.get('participants',{}).get(pid)
    if previous and previous.get('submitted_intent_at'):
        observed=_observation(store,eid,pid,previous)
        _participant_update(store,eid,pid,observation=observed,state=observed.get('status','unknown'))
        return observed  # A sent intent is never replayed, including absent replies.
    record=_wait_window(store,eid)
    _check_endpoint_windows(record,bindings)
    manifest=_make_manifest(store,record,plan,bindings,input_files)
    _participant_update(store,eid,pid,channel=plan['channel'],operation_id=manifest['operation_id'],
                        group_id=plan['group_id'],role=plan['role'],kind=plan['kind'],
                        state='intent',manifest=manifest,manifest_digest=digest(manifest),submitted_intent_at=time.time())
    try:_wait_window(store,eid)
    except CoreError as exc:
        if exc.category not in ('stop_requested','deadline'):raise
        _participant_update(store,eid,pid,known_not_dispatched={
            'operation_id':manifest['operation_id'],'manifest_digest':digest(manifest),'at':time.time(),
            'reason':exc.as_dict(),'basis':'Saved stop/deadline observed after intent persistence and before invoking participant submit; original intent retained. Cleanup still requires original participant stop/release proof.'})
        raise
    submission_error=None
    try:observed=_operation_channel(store,store.read(eid)['participants'][pid]).call('submit',manifest)
    except CoreError as exc:
        submission_error=exc
        _participant_update(store,eid,pid,submission_error=exc.as_dict())
        observed=_observation(store,eid,pid,store.read(eid)['participants'][pid])
        observed['submission_error']=exc.as_dict()
    _participant_update(store,eid,pid,state=observed.get('status','unknown'),observation=observed)
    if submission_error and submission_error.category!='transport_unknown':raise submission_error
    return observed

def _child_running(observation):
    saved=(observation.get('state') or {}).get('child');current=observation.get('child_observation') or {}
    return bool(saved) and current.get('status')=='running' and all(saved.get(k)==current.get(k) for k in ('pid','start_id','boot_id','container_identity','cookie'))

def _released(observation):
    state=observation.get('resource_state')
    if state=='not_submitted':
        fence=observation.get('stop') or {};storage=observation.get('storage_identity')
        return bool(storage) and observation.get('status')=='stop_fenced' and fence.get('storage_identity')==storage and fence.get('operation_id')==observation.get('operation_id') and not observation.get('accepted_receipt')
    return state=='released' and observation.get('status') not in ('unknown','running','starting')

def _store_observations(store,eid,observations):
    def update(record):
        for pid,observation in observations.items():
            entry=record['participants'][pid];entry.update(observation=observation,state=observation.get('status','unknown'))
            if observation.get('request') and digest(observation['request'])==entry.get('manifest_digest'):
                entry['original_ledger_confirmed']=True;entry['original_storage_identity']=observation.get('storage_identity')
    store.update(eid,update)

def _fetch(store,eid,pid,entry,max_file_bytes=8*1024*1024):
    from .remote_io import stream_original
    import hashlib
    client=_operation_channel(store,entry);op=entry['operation_id'];path=store.path(eid)
    inventory=client.call('artifacts',{'operation_id':op});items={item['path']:item for item in inventory.get('files',[])}
    required=('measurement-result.json','raw/requests.jsonl') if entry['role']=='measurement' else ()
    control_pages={}
    if any(entry.get('manifest',{}).get(k) for k in ('implementation_env','implementation_files')):
        required=(*required,'implementation-identity.json')
    for relative in required:
        page=client.call('artifacts',{'operation_id':op,'prefix':relative,'limit':1});control_pages[relative]=page
        for item in page.get('files',[]):
            if item['path']==relative:items[relative]=item
    inventory['required_file_inventory']=control_pages
    atomic_json(path/('inventory-'+pid+'.json'),inventory);sources={};saved_sources=set()
    def save_sources():
        pending={local:value for local,value in sources.items() if local not in saved_sources}
        if not pending:return
        def update(record):
            indexed=record.setdefault('artifact_sources',{})
            for local,current in pending.items():
                previous=indexed.get(local,{})
                value=copy.deepcopy(current)
                history=copy.deepcopy(previous.get('previous_copies',[]))
                if previous.get('materialized') or previous.get('partial_copy'):
                    same=(previous.get('transport')==value.get('transport')
                          and previous.get('sha256')==value.get('sha256')
                          and previous.get('bytes')==value.get('bytes'))
                    if same and not value.get('materialized') and not value.get('copy_state_conflict'):
                        value=copy.deepcopy(previous)
                        value.setdefault('copy_attempts',[]).append(copy.deepcopy(current))
                    elif not same or value.get('copy_state_conflict'):
                        prior=copy.deepcopy(previous);prior.pop('previous_copies',None)
                        history.append(prior)
                    elif previous.get('copy_attempts'):
                        value['copy_attempts']=copy.deepcopy(previous['copy_attempts'])
                if history:value['previous_copies']=history
                indexed[local]=value
        store.update(eid,update)
        saved_sources.update(pending)
    # Inventory is lexical, so optional raw/profile-read may precede raw/requests.
    # Collect the result and request originals before any diagnostic projection.
    ordered=[items[name] for name in required if name in items]
    ordered.extend(item for name,item in items.items() if name not in required)
    for item in ordered:
        relative=item['path'];rel=Path(relative)
        if rel.is_absolute() or '..' in rel.parts:raise CoreError('evidence','Participant artifact path escapes projection','collect')
        if relative.startswith(('executor-sources/','endpoint-sources/')):continue
        destination=path/'raw'/'participants'/pid/rel
        transport={**item.get('source',{}),'participant_id':pid,'group_id':entry['group_id'],'role':entry['role'],
                   'channel':entry['channel'],'operation_id':op,'remote_relative':relative}
        source={**transport,'transport':transport,'sha256':item.get('sha256'),'bytes':item.get('bytes')}
        local=destination.relative_to(path).as_posix()
        if item.get('status')=='changing' or (relative not in required and (not item.get('sha256') or item['bytes']>max_file_bytes)):
            sources[local]={**source,'materialized':False,'read_method':'Bound original operation/source-container tools or version-pinned Participant.read; no total analysis byte cap'}
            save_sources();continue
        producer_verified=[False]
        def check_source(observed):
            if any(observed.get(key)!=item.get('source',{}).get(key) for key in ('node','container','container_identity','operation_id','path')):
                raise CoreError('evidence','Fetched bytes differ from original source identity','collect')
            # stream_original checks the full probe hash/size/operation before
            # this callback. Inventory identity alone is not this evidence.
            producer_verified[0]=True
        # These are optional profile projections, not the journals/results
        # needed to prove original-resource closure. Cancellation/deadline must
        # also fence cleanup copies after the measurement reader has stopped.
        optional_profile=relative.startswith(('external-artifacts/','raw/profile-read/'))
        partial=destination.with_name('.'+destination.name+'.verified-transfer')
        # Unknown ownership must never attach an older temporary to this attempt.
        prior_partial=True
        transport_reads=[];state_error=[None]
        def local_io_error(exc,stage,local_path=None):
            return CoreError('evidence_io','Local artifact '+stage+' failed: '+type(exc).__name__+': '+str(exc),
                             'collect',[str(local_path or destination)],
                             {'stage':stage,'exception_type':type(exc).__name__,'errno':exc.errno,
                              'filename':str(exc.filename) if exc.filename is not None else None,
                              'operation_id':op,'remote_relative':relative,'source':item.get('source',{})})
        def read_call(action,payload):
            if optional_profile:
                # State/cancellation reads are not artifact-copy failures.
                try:
                    stopped=(path/'stop.json').exists()
                    deadline=None if stopped else store.read(eid).get('deadline')
                except (CoreError,OSError) as exc:
                    state_error[0]=exc
                    raise
                if stopped:
                    raise CoreError('stop_requested','Optional profile copy cancelled; original retained','collect')
                if isinstance(deadline,(int,float)) and time.time()>=deadline:
                    raise CoreError('deadline','Original deadline ended optional profile copy; original retained','collect')
            reply=client.call(action,payload)
            if optional_profile:
                transport_reads.append({key:reply.get(key) for key in ('offset','bytes_read','read_version')})
                transport_reads[-1]['full_digest']=payload.get('full_digest')
            return reply
        # This is authoritative state, not optional artifact I/O. Its failure
        # must escape before entering the transfer-error handler.
        previous_copy=(store.read(eid).get('artifact_sources',{}).get(local,{})
                       if optional_profile else {})
        try:
            prior_partial=partial.exists()
            transfer=stream_original(read_call,op,relative,destination,expected_bytes=item['bytes'],expected_sha256=item.get('sha256'),verify_source=check_source)
        except (CoreError,OSError) as exc:
            if exc is state_error[0]:raise
            error=local_io_error(exc,'transfer') if isinstance(exc,OSError) else exc
            if not optional_profile:
                if error is exc:raise
                raise error from exc
            interrupted={**source,'materialized':False,'complete':False,
                         'read_error':error.as_dict(),'transport_reads':transport_reads,
                         'read_method':'Optional copy incomplete; original remains available through its bound operation/source identity'}
            # A failed new transfer does not revoke an unchanged old copy.
            # Positive facts about this exact destination do revoke its current
            # claim, independently of the still-complete measurement alias.
            if producer_verified[0]:
                try:
                    observation={'path':str(destination),'expected_bytes':item['bytes'],
                                 'expected_sha256':item.get('sha256')}
                    if not destination.exists():
                        observation['status']='absent'
                    elif not destination.is_file():
                        observation['status']='not_file'
                    else:
                        size=destination.stat().st_size
                        observation['observed_bytes']=size
                        if size!=item['bytes']:
                            observation['status']='size_conflict'
                        else:
                            # Optional copies are already bounded by max_file_bytes.
                            checksum=hashlib.sha256()
                            with destination.open('rb') as stream:
                                for block in iter(lambda:stream.read(1048576),b''):checksum.update(block)
                            observed_sha='sha256:'+checksum.hexdigest()
                            if observed_sha!=item.get('sha256'):
                                observation.update(status='content_conflict',observed_sha256=observed_sha)
                    if observation.get('status'):
                        interrupted['copy_state_observation']=observation
                        # A destination is normally absent when only a retained
                        # partial exists. Revoke only a previous complete claim;
                        # do not displace that valid partial on an ordinary retry.
                        if previous_copy.get('materialized') is True:
                            interrupted['copy_state_conflict']=True
                except OSError as observation_error:
                    interrupted['copy_state_observation_error']=local_io_error(observation_error,'existing copy observation').as_dict()
            # Observe only a new temporary owned by this attempt. File I/O can
            # fail again during observation; retain both errors and no invented range.
            copied_bytes=0
            try:
                if not prior_partial and partial.is_file():
                    size=partial.stat().st_size
                    if size:
                        checksum=hashlib.sha256()
                        with partial.open('rb') as stream:
                            for block in iter(lambda:stream.read(1048576),b''):checksum.update(block)
                        interrupted['partial_copy']={'path':partial.relative_to(path).as_posix(),'bytes':size,
                                                     'sha256':'sha256:'+checksum.hexdigest(),
                                                     'meaning':'Observed local prefix only; not a verified complete original'}
                        interrupted['read_range']={'offset':0,'bytes':size}
                        copied_bytes=size
            except OSError as observation_error:
                interrupted['partial_observation_error']=local_io_error(observation_error,'partial observation').as_dict()
            cancelled=error.category in ('stop_requested','deadline')
            interrupted['read_status']=(('interrupted' if transport_reads else 'skipped') if cancelled
                                        else 'partial' if copied_bytes else 'error')
            sources[local]=interrupted
            # Later mandatory-original validation may still fail. Keep the
            # already observed partial's provenance before attempting it.
            save_sources()
            continue
        if not transfer['complete']:raise CoreError('evidence','Required original transfer remained partial','collect')
        source.update(sha256=transfer['source_sha256'],bytes=transfer['source_bytes'],read_version=transfer['read_version'],read_range=transfer['read_range'])
        sources[local]={**source,'materialized':True,'storage':{'node':store.task.get('controller_binding',{}).get('node'),'path':str(destination)}}
        save_sources()
        if entry['role']=='measurement' and (relative.startswith('raw/') or relative=='measurement-result.json'):
            alias=path/relative;prior_alias=True;alias_conflict=False
            try:
                alias.parent.mkdir(parents=True,exist_ok=True)
                prior_alias=alias.exists()
                if prior_alias:
                    checksum=hashlib.sha256()
                    with alias.open('rb') as stream:
                        for block in iter(lambda:stream.read(1048576),b''):checksum.update(block)
                    if 'sha256:'+checksum.hexdigest()!=transfer['source_sha256']:
                        alias_conflict=True
                        raise CoreError('evidence','Existing original projection differs; select a new verified copy instead of overwriting','collect',[str(alias)])
                else:shutil.copyfile(destination,alias)
            except (CoreError,OSError) as exc:
                # The participant projection is complete. An alias copy and a
                # later conflict with its retained prefix are separate failures.
                error=local_io_error(exc,'alias projection',alias) if isinstance(exc,OSError) else exc
                failed_alias={**sources[local],'materialized':False,'complete':False,'storage':None,
                              'projection_of':local,'read_status':'error','read_error':error.as_dict()}
                # These describe the complete participant copy, not this alias.
                for key in ('read_range','partial_copy','copy_attempts','previous_copies'):
                    failed_alias.pop(key,None)
                if alias_conflict or not prior_alias:failed_alias['copy_state_conflict']=True
                if not prior_alias:
                    try:
                        if alias.is_file():
                            size=alias.stat().st_size
                            if size:
                                checksum=hashlib.sha256()
                                with alias.open('rb') as stream:
                                    for block in iter(lambda:stream.read(1048576),b''):checksum.update(block)
                                failed_alias['partial_copy']={'path':alias.relative_to(path).as_posix(),'bytes':size,
                                                              'sha256':'sha256:'+checksum.hexdigest(),
                                                              'meaning':'Observed new alias prefix only; not a complete original'}
                                failed_alias['read_range']={'offset':0,'bytes':size}
                    except OSError as observation_error:
                        failed_alias['partial_observation_error']=local_io_error(observation_error,'alias prefix observation',alias).as_dict()
                sources[relative]=failed_alias
                save_sources()
                if not optional_profile:
                    if error is exc:raise
                    raise error from exc
                continue
            sources[relative]={**sources[local],'storage':{'node':store.task.get('controller_binding',{}).get('node'),'path':str(alias)},'projection_of':local}
            save_sources()
    save_sources();return inventory

def _measurement_plan(store,record,bindings,preflight_only=False):
    import hashlib
    from .layout import participant_map,group_entry
    config=record['request']['config'];p=config['measurement'];b=bindings[p['channel']]
    op=_operation_id(record['experiment_id'],p['id']);job=Path(b['node_root'])/'operations'/hashlib.sha256(op.encode()).hexdigest()
    targets=[];declared=record['request']['protocol'].get('profile',{})
    selected=declared.get('targets',[])
    if declared.get('enabled') and not selected:
        selected=[group_entry(config['service_groups'][0])['id']]
    members=participant_map(config)
    for pid in selected:
        member=members[pid];group=next(g for g in config['service_groups'] if g['id']==member['group_id'])
        control=group_entry(group);bound=bindings[member['channel']]
        targets.append({'participant_id':pid,'group_id':group['id'],'role':group['role'],'node':member['node'],'container':member['container'],
                        'operation_id':_operation_id(record['experiment_id'],pid),'control_url':control['url'],
                        'channel':{**{k:store.task['channels'][member['channel']][k] for k in ('url','token_file')},'storage_identity':bound['storage_identity']},
                        'output_dir':str(Path(bound['node_root'])/'artifacts'/record['experiment_id']/group['id'])})
    # Framework control fans out to a group. Analysis may read only a subset,
    # but completion must account for every actual controlled source/rank.
    control_targets=[];control_scope={}
    selected_groups={target['group_id'] for target in targets}
    for group in config['service_groups']:
        if group['id'] not in selected_groups:continue
        ready=record.get('groups',{}).get(group['id'],{}).get('proof',{}).get('proof',{}) or {}
        info=ready.get('server_info') or {};args=info.get('server_args',info)
        tp=args.get('tp_size',args.get('tensor_parallel_size'));nn=args.get('nnodes')
        # Only the observed pure-TP topology is understood by this first auto
        # adapter. Unknown topology is not inferred from selected device count.
        pure=(type(tp)==int and tp>0 and type(nn)==int and nn==len(group['participants']) and tp%nn==0
              and args.get('dp_size')==1 and args.get('pp_size')==1
              and args.get('ep_size',args.get('moe_ep_size'))==1)
        control_scope[group['id']]=[]
        for member in group['participants']:
            bound=bindings[member['channel']]
            ranks=list(range(member['rank']*(tp//nn),(member['rank']+1)*(tp//nn))) if pure else []
            target={'participant_id':member['id'],'group_id':group['id'],'role':group['role'],
                    'node':member['node'],'container':member['container'],'operation_id':_operation_id(record['experiment_id'],member['id']),
                    'control_url':group_entry(group)['url'],
                    'channel':{**{k:store.task['channels'][member['channel']][k] for k in ('url','token_file')},'storage_identity':bound['storage_identity']},
                    'output_dir':str(Path(bound['node_root'])/'artifacts'/record['experiment_id']/group['id']),
                    'analysis_selected':member['id'] in selected,'expected_ranks':ranks}
            control_targets.append(target)
            control_scope[group['id']].append({'participant_id':member['id'],'operation_id':target['operation_id'],'ranks':ranks})
    model=config.get('served_model_name')
    if not model:model=config['service_groups'][0].get('params',{}).get('served_model_name')
    if not model and config.get('framework')=='vllm-ascend':model=group_entry(config['service_groups'][0])['model_path']
    if not model:raise CoreError('input','Explicit served_model_name required for actual client identity','measure')
    minimal_groups={}
    for group in config['service_groups']:
        members=[member['id'] for member in group['participants']]
        proof=record.get('groups',{}).get(group['id'],{})
        if not preflight_only and (proof.get('state')!='ready' or proof.get('members')!=members):
            raise CoreError('evidence','Original service group readiness is incomplete before measurement','measure')
        minimal_groups[group['id']]={'state':'ready','members':members,'leader':group_entry(group)['id']}
    if preflight_only:
        record={**record,'measurement_ready_ref':{'path':'payloads/service-ready.json','bytes':sys.maxsize,'sha256':'sha256:'+'0'*64,
                'operation_id':op,'storage_identity':b['storage_identity']}}
    elif not record.get('measurement_ready_ref'):
        raise CoreError('evidence','Full original service readiness must be sealed before measurement','measure')
    context={'schema':2,'experiment_id':record['experiment_id'],'request_digest':record['request_digest'],'operation_id':op,
             'request':record['request'],'deadline':_node_deadline(record,b),
             'coordinator_deadline':record['deadline'],'clock_basis':b['clock_basis'],'client_entry':config['client_entry'],
             'service_ready':{'experiment_id':record['experiment_id'],'request_digest':record['request_digest'],'groups':minimal_groups},'model':model,'profile_targets':targets,
             'profile_control_targets':control_targets,'profile_control_scope':control_scope,'profile_owner':_profile_owner(store,record),
             'ready_producer':{**{key:store.task.get('controller_binding',{}).get(key) for key in ('node','container','container_identity')},
                               'path':str(store.path(record['experiment_id'])/'service-ready.json'),'sha256':record['measurement_ready_ref']['sha256']},
             'producer':{'id':p['id'],'node':p['node'],'container':p['container'],'channel':p['channel'],'container_identity':b.get('container_identity'),
                         'participant_id':p['id'],'group_id':'client-measurement','role':'measurement'},
             'verification_type':'synthetic_process' if store.task.get('test_only') else 'target_environment'}
    argv=[b.get('python_executable','python3'),'-m','agent_tuner.measurement','--context-file',str(job/'measurement-context.json')]
    kind='measurement'
    if store.task.get('test_only') and p.get('synthetic_argv'):argv=p['synthetic_argv'];kind='synthetic'
    plan={**p,'argv':argv,'env':p.get('env',{}),'kind':kind,'role':'measurement','group_id':'client-measurement','devices':[]}
    from .staged_inputs import build_measurement_context_inputs
    if preflight_only:
        # Fixed-width worst numeric values cover later timestamp formatting without claiming actual ready/deadline evidence.
        context['deadline']=context['coordinator_deadline']=-sys.float_info.max
    inputs,input_refs=build_measurement_context_inputs(record,context)
    plan['input_refs']=input_refs
    return plan,inputs

def _producer_preflight(store,eid,plans,bindings):
    if store.task.get('test_only'):return {}
    from concurrent.futures import ThreadPoolExecutor
    from .layout import device_preflight_text
    def inspect(item):
        pid,plan=item
        if plan['kind'] not in ('sglang','vllm-ascend','router'):return pid,{'status':'not_required'}
        facts=_channel(store,plan['channel'],timeout=80,expected_storage_identity=bindings[plan['channel']]['storage_identity']).call('inspect',{'kind':plan['kind'],'module':plan['argv'][2],'model_path':plan.get('model_path')})
        atomic_json(store.path(eid)/('preflight-'+pid+'.json'),facts)
        parser=facts.get('parser',{})
        if parser.get('returncode')!=0:raise CoreError('adapter_gap','Actual producer parser unavailable: '+pid,'preflight')
        flags=set(parser.get('flags',[]));missing=[x for x in plan['argv'][3:] if x.startswith('--') and x.split('=',1)[0] not in flags]
        if missing:raise CoreError('adapter_gap','Actual producer parser lacks '+str(missing),'preflight',[pid])
        if plan['kind'] in ('sglang','vllm-ascend'):
            devices=facts.get('devices',{})
            if devices.get('returncode')!=0:raise CoreError('environment','Device observation unavailable on '+pid,'preflight')
            device_preflight_text(devices['stdout'],plan['devices'])
        return pid,facts
    with ThreadPoolExecutor(max_workers=max(1,min(32,len(plans)))) as pool:return dict(pool.map(inspect,plans.items()))

def _wait_window(store,eid):
    record=store.read(eid);path=store.path(eid)
    if (path/'stop.json').exists():raise CoreError('stop_requested','Original experiment stop requested','worker')
    if time.time()>=record['deadline']:raise CoreError('deadline','Original experiment deadline reached','worker')
    return record

def _wait_dependencies(store,eid,plans,ids,end):
    while time.time()<end:
        record=_wait_window(store,eid)
        observed={pid:_observation(store,eid,pid,record['participants'][pid]) for pid in ids}
        _store_observations(store,eid,observed);proofs={}
        if any(_released(o) for o in observed.values()):
            raise CoreError('participant_failed','Required dependency exited before application readiness','worker',ids)
        for pid in ids:
            if not _child_running(observed[pid]):continue
            plan=plans[pid]
            if plan['kind']=='synthetic' and store.task.get('test_only'):
                proofs[pid]={'ready':True,'meaning':'Explicit synthetic test-only launcher liveness; not an application/backend proof'}
            elif plan['kind']=='memfabric_store':
                entry=record['participants'][pid]
                proof=_operation_channel(store,entry,timeout=3).call('ready',{
                    'operation_id':entry['operation_id'],'url':plan['env']['MF_CONFIG_STORE_URL']})
                if proof.get('ready'):proofs[pid]=proof
            else:raise CoreError('adapter_gap','No application readiness adapter for '+plan['kind'],'worker',[pid])
        if len(proofs)==len(ids):
            def save(r):r.setdefault('dependency_readiness',{}).update(proofs)
            store.update(eid,save);return proofs
        time.sleep(.2)
    raise CoreError('readiness_timeout','Dependencies did not become application-ready within original startup window','worker',ids)

def _wait_groups(store,eid,config,plans,end):
    from .layout import group_entry
    pending={g['id']:g for g in config['service_groups']}
    while pending and time.time()<end:
        record=_wait_window(store,eid);observed=_observe_all(store,record);_store_observations(store,eid,observed)
        for gid,g in list(pending.items()):
            ids=[p['id'] for p in g['participants']]
            if any(_released(observed.get(pid,{})) for pid in ids):raise CoreError('participant_failed','Required group member exited: '+gid,'worker',ids)
            if not all(_child_running(observed.get(pid,{})) for pid in ids):continue
            leader=group_entry(g);entry=record['participants'][leader['id']]
            try:reply=_operation_channel(store,entry,timeout=5).call('ready',{'operation_id':entry['operation_id'],'url':leader['url'],'model_path':leader['model_path'],
                'expected_model_name':plans[leader['id']].get('rendered_params',{}).get('served_model_name')})
            except CoreError as exc:reply={'ready':False,'error':exc.as_dict()}
            if reply.get('ready'):
                proof={'state':'ready','at':time.time(),'members':ids,'leader':leader['id'],'proof':reply,
                       'basis':'All declared launcher children observed live; owned rank-zero framework ready; init logs retained per participant. Generation requires actual measurement.'}
                def update(r,gid=gid,proof=proof):r['groups'][gid]=proof
                store.update(eid,update);pending.pop(gid)
        if pending:time.sleep(.5)
    if pending:raise CoreError('readiness_timeout','Required groups not ready: '+','.join(pending),'worker')

def _wait_router(store,eid,plan,bindings,end,model):
    while time.time()<end:
        record=_wait_window(store,eid);entry=record['participants'][plan['id']];observed=_observation(store,eid,plan['id'],entry)
        _participant_update(store,eid,plan['id'],observation=observed,state=observed.get('status','unknown'))
        if _released(observed):raise CoreError('participant_failed','Router exited before its client entry became ready','worker')
        if _child_running(observed):
            try:proof=_operation_channel(store,entry,timeout=5).call('ready',{'operation_id':entry['operation_id'],'url':plan['url'],'model_path':model})
            except CoreError as exc:proof={'ready':False,'error':exc.as_dict()}
            if proof.get('ready'):
                atomic_json(store.path(eid)/'router-ready.json',proof);return
        time.sleep(.5)
    raise CoreError('readiness_timeout','Router entry did not become ready','worker')

def _run_body(store,eid,recovery):
    from concurrent.futures import ThreadPoolExecutor
    record=store.read(eid);config=record['request']['config'];path=store.path(eid)
    if recovery and (path/'stop.json').exists():return
    record=_wait_window(store,eid)
    rendered=load_json(path/'rendered.json');plans=rendered['plans'];bindings=rendered['facts']['channels']
    readiness_end=min(record['deadline'],record['reserved_at']+record['request']['limits']['readiness_seconds'])
    if recovery:
        pid=config['measurement']['id'];entry=record.get('participants',{}).get(pid)
        if entry and entry.get('submitted_intent_at'):
            # A measurement intent is irreversible. Never submit it or its services
            # again; original node journals, not a newly applied startup timer,
            # determine whether it is still active or already terminal.
            ready_file=path/'service-ready.json'
            ready=load_json(ready_file) if ready_file.exists() else {}
            expected_groups={g['id'] for g in config['service_groups']}
            if (ready.get('experiment_id')!=eid or ready.get('request_digest')!=record['request_digest']
                    or set(ready.get('groups',{}))!=expected_groups
                    or any(g.get('state')!='ready' for g in ready.get('groups',{}).values())
                    or entry.get('role')!='measurement'
                    or entry.get('operation_id')!=_operation_id(eid,pid)):
                raise CoreError('state_unknown','Original measurement lacks matching completed-startup/operation evidence','resume')
            observed=_observe_all(store,record);_store_observations(store,eid,observed)
            measurement_observation=observed.get(pid,{})
            if not _released(measurement_observation):
                required=[p['id'] for p in plans.values() if p['role'] in ('joint','prefill','decode','router')]
                unavailable=[member for member in required if not _child_running(observed.get(member,{}))]
                if unavailable:
                    raise CoreError('state_unknown','Original required service identities are not all currently live; cannot resume active measurement','resume',unavailable)
            atomic_json(path/('resume-measurement-'+str(time.time_ns())+'.json'),
                        {'at':time.time(),'experiment_id':eid,'request_digest':record['request_digest'],
                         'operation_id':entry['operation_id'],'deadline':record['deadline'],
                         'original_readiness_end':readiness_end,'participants':observed,
                         'basis':'Completed startup and sent measurement intent; observe the same original operations without resubmission.'})
            _mutate(store,eid,phase='measuring')
            _wait_measurement(store,eid,{'id':pid,'channel':entry['channel']})
            return
    from .layout import dependency_batches
    for batch in dependency_batches(config):
        _wait_window(store,eid)
        active=[unit for unit in batch if unit['kind']!='measurement']
        selected=[plans[pid] for unit in active for pid in unit['members']]
        # Submit every member of every eligible distributed group before waiting.
        with ThreadPoolExecutor(max_workers=max(1,min(32,len(selected)))) as pool:
            list(pool.map(lambda p:_submit_plan(store,eid,p,bindings),selected))
        auxiliary=[pid for unit in active if unit['kind']=='dependency' for pid in unit['members']]
        if auxiliary:_wait_dependencies(store,eid,plans,auxiliary,readiness_end)
        groups=[g for g in config['service_groups'] if 'group:'+g['id'] in {unit['id'] for unit in active}]
        if groups:_wait_groups(store,eid,{**config,'service_groups':groups},plans,readiness_end)
        for unit in active:
            if unit['kind']=='router':
                plan=plans[unit['members'][0]]
                model=config.get('served_model_name') or config['service_groups'][0].get('params',{}).get('served_model_name')
                _wait_router(store,eid,plan,bindings,readiness_end,model)
    record=_mutate(store,eid,phase='ready')
    atomic_json(path/'service-ready.json',{'experiment_id':eid,'request_digest':record['request_digest'],'client_entry':config['client_entry'],
                'groups':record['groups'],'deadline':record['deadline'],'generation_checked_by_probe':False,'verification_type':rendered['facts']['verification_type']})
    from .staged_inputs import stage_bytes
    member=config['measurement'];ready_ref=stage_bytes(_channel(store,member['channel'],expected_storage_identity=bindings[member['channel']]['storage_identity']),_operation_id(eid,member['id']),
        'payloads/service-ready.json',(path/'service-ready.json').read_bytes())
    record=store.update(eid,lambda value:value.update(measurement_ready_ref=ready_ref))
    _wait_window(store,eid)
    plan,inputs=_measurement_plan(store,record,bindings);_submit_plan(store,eid,plan,bindings,inputs)
    _mutate(store,eid,phase='measuring')
    _wait_measurement(store,eid,plan)


def _wait_measurement(store,eid,plan):
    while True:
        record=_wait_window(store,eid);entry=record['participants'][plan['id']];observed=_observation(store,eid,plan['id'],entry)
        _participant_update(store,eid,plan['id'],observation=observed,state=observed.get('status','unknown'))
        if _released(observed):
            # Cleanup finalizes once and stops owned services before copying persistent originals.
            break
        # Losing a required service interrupts only this dependent measurement.
        other=_observe_all(store,record)
        failed=[pid for pid,o in other.items() if pid!=plan['id'] and record['participants'][pid]['role'] in ('joint','prefill','decode','router') and _released(o)]
        if failed:raise CoreError('participant_failed','Service member exited during client measurement','worker',failed)
        time.sleep(.5)

def _stop_entries(store,eid,ids,grace):
    end=time.monotonic()+grace
    for pid in ids:
        entry=store.read(eid)['participants'][pid]
        try:
            value=_operation_channel(store,entry,timeout=10).call('stop',{'operation_id':entry['operation_id'],'reason':'Original experiment cleanup/stop'})
            _participant_update(store,eid,pid,observation=value,state=value.get('status','unknown'))
        except CoreError as exc:_participant_update(store,eid,pid,state='unknown',cleanup_error=exc.as_dict())
    while time.monotonic()<end:
        record=store.read(eid);observed={pid:_observation(store,eid,pid,record['participants'][pid]) for pid in ids}
        _store_observations(store,eid,observed)
        if all(_released(o) for o in observed.values()):return observed
        time.sleep(.25)
    return {pid:store.read(eid)['participants'][pid].get('observation',{}) for pid in ids}

def _cleanup(store,eid,error):
    record=store.read(eid);path=store.path(eid)
    _mutate(store,eid,phase='cleanup_pending')
    measured=[pid for pid,e in record['participants'].items() if e['role']=='measurement']
    # Let the original client end/finalize Profile before stopping its services.
    _stop_entries(store,eid,measured,min(65,max(5,record['deadline']-time.time()+5)))
    for pid in measured:
        entry=store.read(eid)['participants'][pid]
        try:
            if _released(entry.get('observation',{})) and entry['kind']=='measurement':
                _operation_channel(store,entry,timeout=35).call('finalize',{'operation_id':entry['operation_id']})
        except CoreError as exc:_participant_update(store,eid,pid,evidence_error=exc.as_dict())
    record=store.read(eid)
    router=[pid for pid,e in record['participants'].items() if e['role']=='router']
    models=[pid for pid,e in record['participants'].items() if e['role'] in ('joint','prefill','decode')]
    dependencies=[pid for pid,e in record['participants'].items() if e['role']=='dependency']
    _stop_entries(store,eid,router,8)
    _stop_entries(store,eid,models,15)
    _stop_entries(store,eid,dependencies,8)
    record=store.read(eid);observed=_observe_all(store,record);_store_observations(store,eid,observed)
    # Finalize needs the original services; saved-byte copying does not.
    # Issue every original service stop before any cleanup fetch, including a
    # measurement fetch. Copy/Store-write failures must not skip these stops.
    for pid,entry in record['participants'].items():
        try:_fetch(store,eid,pid,entry)
        except CoreError as exc:_participant_update(store,eid,pid,evidence_error=exc.as_dict())
    record=store.read(eid);all_released=all(_released(o) for o in observed.values())
    client_terminal=all(_released(observed.get(pid,{})) for pid in measured)
    proof={'at':time.time(),'service_released':all_released,'measurement_terminal':client_terminal,'error':error,
           'participant_proofs':observed,'stopped':(path/'stop.json').exists(),
           'ordering':'fence/load-stop and client/profile finalize before router/models/dependencies'}
    # Append current terminal resource facts. Historical capture, export and
    # parsing results are never rewritten by service cleanup.
    profile_path=path/'measurement-result.json'
    profile_result=load_json(profile_path) if profile_path.exists() else {}
    by_operation={entry['operation_id']:pid for pid,entry in record['participants'].items() if pid in models}
    proof['profile_control_closure']={}
    for control in profile_result.get('profile',{}).get('controls',{}).values():
        operations=control.get('source_operation_ids',[])
        closed=bool(operations) and all(op in by_operation and _released(observed.get(by_operation[op],{})) for op in operations)
        proof['profile_control_closure'][control['operation_id']]={
            'status':'original_services_terminal' if closed else 'unknown',
            'source_operation_ids':operations,'participant_proof_ids':[by_operation[op] for op in operations if op in by_operation],
            'meaning':'resource closure only; does not establish sampled steps, complete export or successful analysis'}
    atomic_json(path/'cleanup.json',proof);_mutate(store,eid,cleanup=proof)
    result_path=path/'measurement-result.json';result=load_json(result_path) if result_path.exists() else None
    model_launches={pid:observed.get(pid,{}).get('launch_accounting',{}) for pid in models}
    # A terminal process inventory cannot refund a launch whose intent or stable
    # recovered child was recorded before a controller/state publication fault.
    charged=any(fact.get('experiment_charge')!=0 for fact in model_launches.values())
    planned=record['budget']['reservation'];actual={'experiments':int(charged),
             'requests':result.get('requests_used',planned['requests']) if result else planned['requests'] if measured else 0,
             'profile_seconds':result.get('profile_seconds',planned['profile_seconds']) if result else planned['profile_seconds'] if measured else 0,
             'wall_seconds':max(0,time.time()-record['reserved_at'])}
    actual['requests']=actual['requests'] if isinstance(actual['requests'],(int,float)) and not isinstance(actual['requests'],bool) else planned['requests']
    actual['profile_seconds']=actual['profile_seconds'] if isinstance(actual['profile_seconds'],(int,float)) and not isinstance(actual['profile_seconds'],bool) else planned['profile_seconds']
    if result and result.get('profile_accounting',{}).get('unresolved_operation_ids'):
        actual['profile_seconds']=max(actual['profile_seconds'],planned['profile_seconds'])
    _mutate(store,eid,model_launch_accounting=model_launches,accounting_basis={'experiment_charge':'One configuration charged when any model launch is observed or conservatively unresolved after original child intent; definite no-child terminal facts can charge zero.',
             'conservative_launch_participants':[pid for pid,fact in model_launches.items() if fact.get('status')!='observed_child' and fact.get('experiment_charge')!=0],
             'experiment_unit':'one complete Agent-selected configuration, with participant launches separately retained',
             'requests':'original client dispatch accounting; missing terminal result is conservatively charged',
             'profile_seconds':'capture control-window seconds; unresolved client facts conservatively retain declared window',
             'scope':'released resources do not imply output/profile evidence is complete'})
    if all_released and client_terminal:store.settle(eid,actual,release=True)
    else:store.settle(eid,actual,release=False);_mutate(store,eid,phase='unknown')
    return store.read(eid)

def _release_diagnostics(store,record,observed,connections=None):
    """Small identity-bound facts, never raw manifests, capabilities or cookies."""
    historical={'record_phase':record.get('phase'),'budget_released':record.get('budget',{}).get('released'),
                'service_released':record.get('cleanup',{}).get('service_released'),
                'measurement_terminal':record.get('cleanup',{}).get('measurement_terminal')}
    rows=[]
    for pid,entry in sorted(record.get('participants',{}).items()):
        value=observed.get(pid,{})
        error=value.get('error')
        row={'participant_id':pid,'operation_id':entry.get('operation_id'),'channel':entry.get('channel'),
             'group_id':entry.get('group_id'),'role':entry.get('role'),
             'expected_storage_identity':entry.get('original_storage_identity') or entry.get('manifest',{}).get('storage_identity'),
             'status':value.get('status'),'resource_state':value.get('resource_state'),
             'release_gate_passed':_released(value),'historical_release':dict(historical),
             'observation_error':{k:error[k] for k in ('category','fact','affected_action','refs') if k in error} if isinstance(error,dict) else None,
             'limitation':value.get('limitation')}
        if connections is not None:row['connection']=connections.get(pid,{})
        rows.append(row)
    return {'experiment_id':record['experiment_id'],'request_digest':record.get('request_digest'),
            'participants':rows,'failed_participants':[r['participant_id'] for r in rows if not r['release_gate_passed']],
            'meaning':'Historical release remains a recorded fact. An unavailable observation does not prove resources are occupied. Final closure still requires original online proof; no reconnect or replay is performed.'}


def preflight_allocation(root,timeout=10.):
    """Read original binding/operation facts without writing Task state or control.

    This advisory check does not acquire closure locks or grant closure. A final
    close always performs its own checks/observation. No endpoint is restarted.
    """
    if isinstance(timeout,bool) or not isinstance(timeout,(int,float)) or not math.isfinite(timeout) or timeout<=0:
        raise CoreError('input','Preflight timeout must be positive and finite','preflight-allocation')
    store=Store(root);fence=store.allocation_fence()
    result={'root':str(store.root),'scope_digest':store.scope_digest,'observed_at':time.time(),
            'not_a_closure_authorization':True,'read_only':True,'experiments':[],
            'limitations':['Binding/observe only; no new submission, reconnect, stop, resume or finalization.',
                           'Deadlines are reported in their source clock; cached values do not prove the current connection expired.',
                           'Controller/worker locks, budget and final closure gates are checked only by normal close-allocation.']}
    if fence:
        return {**result,'status':'already_closed','successor_root':fence['successor_root'],'fence_path':str(store.root/'allocation-closed.json')}
    registry=store._registry();records=[store._read(x['experiment_id'],registry) for x in registry['requests'].values()]
    before={r['experiment_id']:digest(r) for r in records};cached_path=store.root/'channel-bindings.json'
    cached=load_json(cached_path) if cached_path.exists() else {}
    if not isinstance(cached,dict):raise CoreError('state_unknown','Saved channel index is not an object','preflight-allocation')
    from concurrent.futures import ThreadPoolExecutor
    observed_count=0;bindings_ok=True;legacy=False
    for record in records:
        if record.get('execution_api')!=2:
            legacy=True;result['experiments'].append({'experiment_id':record['experiment_id'],'status':'original_adapter_required'});continue
        def one(item):
            pid,entry=item;saved=cached.get(entry.get('channel'),{})
            connection={'last_known':{k:saved.get(k) for k in ('deadline','connection_deadline','observed_at','reconnect_read_control_only','clock_basis') if isinstance(saved,dict) and k in saved},
                        'last_known_meaning':'Saved observation only; not current reachability or lease proof','current':None}
            try:
                binding=_operation_channel(store,entry,timeout=timeout).call('binding')
                connection['current']={k:binding.get(k) for k in ('deadline','connection_deadline','observed_at','reconnect_read_control_only','storage_identity','node_root','implementation_sha256')}
                expiry=binding.get('connection_deadline');sample=binding.get('observed_at')
                if (type(expiry) in (int,float) and type(sample) in (int,float) and math.isfinite(expiry) and math.isfinite(sample)):
                    connection['current']['remaining_seconds_at_source_observation']=expiry-sample
                value=_observation(store,record['experiment_id'],pid,entry,timeout=timeout)
            except CoreError as exc:
                value={'status':'unknown','resource_state':'unknown','error':exc.as_dict(),'observed_at':time.time()}
                connection['binding_error']={k:v for k,v in exc.as_dict().items() if k in ('category','fact','affected_action','refs')}
            return pid,value,connection
        entries=record.get('participants',{})
        with ThreadPoolExecutor(max_workers=max(1,min(32,len(entries)))) as pool:values=list(pool.map(one,entries.items()))
        observations={pid:value for pid,value,_ in values};connections={pid:c for pid,_,c in values}
        report=_release_diagnostics(store,record,observations,connections)
        result['experiments'].append(report);observed_count+=len(values)
        bindings_ok=bindings_ok and all(c.get('current') is not None for _,_,c in values)
    changed=digest(store._registry())!=digest(registry)
    if not changed:
        changed=any(digest(store._read(eid,registry))!=sha for eid,sha in before.items())
    result['snapshot_changed_during_check']=changed
    all_terminal=all(not report.get('failed_participants') for report in result['experiments'])
    result['status']='snapshot_changed' if changed else 'original_adapter_required' if legacy else 'observed_terminal' if observed_count and bindings_ok and all_terminal else 'needs_attention' if observed_count else 'no_dispatched_participants'
    result['observed_participants']=observed_count
    return result


def verify_participant_release(store,record):
    observed=_observe_all(store,record)
    if not all(_released(o) for o in observed.values()):
        raise CoreError('state_unknown','A participant has no current original terminal proof','close-allocation',
                        details=_release_diagnostics(store,record,observed))
    return {'participants':observed,'basis':'Original operation/channel identities independently observed; no state adoption'}

def worker(root,experiment_id,recovery=False):
    store=Store(root);eid=experiment_id;path=store.path(eid);cookie=os.environ.get('AIT_EXPERIMENT_COOKIE')
    _binding(store,store.read(eid)['request'])
    with file_lock(path/'.worker.lock',nonblocking=True):
        for _ in range(200):
            record=store.read(eid)
            if record.get('controller',{}).get('pid')==os.getpid() and record['controller'].get('cookie')==cookie:break
            time.sleep(.025)
        else:raise CoreError('state_unknown','Original coordinator ownership grant missing','worker')
        error=None
        try:_run_body(store,eid,recovery)
        except CoreError as exc:error=exc.as_dict();atomic_json(path/'worker-error.json',error)
        except Exception as exc:
            error={'category':'unclassified_error','fact':type(exc).__name__+': '+str(exc),'affected_action':'worker'}
            atomic_json(path/'worker-error.json',error)
        finally:
            try:_cleanup(store,eid,error)
            except Exception as exc:
                atomic_json(path/'cleanup-error.json',{'category':'state_unknown','fact':type(exc).__name__+': '+str(exc),'at':time.time()})
                _mutate(store,eid,phase='unknown')

def main(argv=None):
    parser=argparse.ArgumentParser();parser.add_argument('--root',required=True);parser.add_argument('--experiment',required=True)
    parser.add_argument('--worker',action='store_true');parser.add_argument('--recovery',action='store_true');a=parser.parse_args(argv)
    if not a.worker:raise SystemExit('Use the public run/reconcile operations')
    worker(a.root,a.experiment,a.recovery)

if __name__=='__main__':main()
