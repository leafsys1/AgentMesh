"""Bounded node/container executor. The coordinator owns choices and global budgets.

No Docker/SSH access, search, retry, lease or shared-filesystem assumption.
Each submitted operation has frozen inputs, a durable ID and a local deadline.
"""
from __future__ import annotations
import argparse, base64, hashlib, hmac, json, math, os, re, secrets, shutil
import socket, subprocess, sys, time
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request, urlopen, build_opener, ProxyHandler
from .core import CoreError, atomic_json, canonical, digest, file_lock, identity, load_json
from .process_identity import open_stable_process_handle
from .source_snapshot import capture_source, verify_source

MODULES = {
    'vllm-ascend': {'vllm.entrypoints.cli.main'},
    'sglang': {'sglang.launch_server', 'sglang.cli.main', 'sglang.__main__'},
    'router': {'agent_tuner.vllm_ascend', 'sglang_router.launch_router', 'sglang_router', 'sglang.srt.disaggregation.mini_lb'},
    'measurement': {'agent_tuner.measurement', 'agent_tuner.measurement_worker'},
    'memfabric_store': {'memfabric_hybrid.launch_ascend_mf_store','agent_tuner.dependency'},
}
IDENTITY_KEYS = ('pid', 'start_id', 'boot_id', 'container_identity', 'cookie')
MAX_BODY, MAX_READ = 2 * 1024 * 1024, 1024 * 1024


def _hash_file(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return 'sha256:' + h.hexdigest()


def _finite(value):
    return not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(value)



def _check_clock_basis(manifest):
    basis=manifest.get('clock_basis')
    if basis is None:
        if 'remaining_seconds' in manifest or 'coordinator_deadline' in manifest:
            raise CoreError('input','Clock-mapped deadline metadata is incomplete','participant/submit')
        return
    required=('coordinator_sent_at','coordinator_received_at','coordinator_monotonic_roundtrip',
              'participant_observed_at','participant_monotonic_at','offset_lower_bound_seconds','offset_upper_bound_seconds')
    if (not isinstance(basis,dict) or any(not _finite(basis.get(k)) for k in required)
            or not _finite(manifest.get('remaining_seconds')) or manifest['remaining_seconds']<=0
            or not _finite(manifest.get('coordinator_deadline'))
            or basis['coordinator_monotonic_roundtrip']<0
            or basis['offset_lower_bound_seconds']>basis['offset_upper_bound_seconds']):
        raise CoreError('input','Finite complete clock mapping is required','participant/submit')
    sent=basis['coordinator_sent_at'];received=basis['coordinator_received_at']
    if received<sent or abs(received-sent-basis['coordinator_monotonic_roundtrip'])>.5:
        raise CoreError('state_unknown','Coordinator wall/monotonic bracket changed; no launch','participant/submit')
    lower=basis['participant_observed_at']-received
    upper=basis['participant_observed_at']-sent
    if (not math.isclose(basis['offset_lower_bound_seconds'],lower,rel_tol=0.,abs_tol=1e-6)
            or not math.isclose(basis['offset_upper_bound_seconds'],upper,rel_tol=0.,abs_tol=1e-6)):
        raise CoreError('state_unknown','Participant clock interval differs from its recorded samples','participant/submit')
    if manifest['deadline']>manifest['coordinator_deadline']+lower+1e-6:
        raise CoreError('scope','Node deadline exceeds the conservative mapping of the original coordinator deadline','participant/submit')
    if manifest['remaining_seconds']>manifest['coordinator_deadline']-sent+1e-6:
        raise CoreError('scope','Remaining seconds exceed the original coordinator deadline bracket','participant/submit')
    if basis.get('participant_boot_id')!=identity(os.getpid()).get('boot_id'):
        raise CoreError('state_unknown','Clock basis belongs to a different participant boot','participant/submit')
    epoch=time.time();mono=time.monotonic()
    if basis['participant_monotonic_at']>mono+1e-6:
        raise CoreError('state_unknown','Participant clock sample is from a future monotonic instant','participant/submit')
    step=(epoch-basis['participant_observed_at'])-(mono-basis['participant_monotonic_at'])
    if abs(step)>.5:
        raise CoreError('state_unknown','Participant clock changed relative to its sampled monotonic basis; no launch','participant/submit')


def _remaining(manifest,dispatch):
    value=manifest['deadline']-time.time()
    if manifest.get('clock_basis') is not None:
        if (not _finite(dispatch.get('received_monotonic'))
                or dispatch.get('received_boot_id')!=identity(os.getpid()).get('boot_id')):
            raise CoreError('state_unknown','Original monotonic dispatch basis is unavailable or from another boot','participant/worker')
        mono=time.monotonic()
        if dispatch['received_monotonic']>mono+1e-6:
            raise CoreError('state_unknown','Original received monotonic instant is in the future; no added time','participant/worker')
        value=min(value,manifest['remaining_seconds']-(mono-dispatch['received_monotonic']))
    return value


def _safe(base, relative):
    if not isinstance(relative, str) or not relative or '\x00' in relative:
        raise CoreError('input', 'A nonempty relative path is required', 'participant/read')
    rel = Path(relative)
    if rel.is_absolute() or '..' in rel.parts:
        raise CoreError('scope', 'Path escapes the operation', 'participant/read')
    base = Path(base).resolve()
    path = base / rel
    cursor = path
    while cursor != base:
        if cursor.is_symlink():
            raise CoreError('scope', 'Symlink evidence paths are rejected', 'participant/read')
        cursor = cursor.parent
    if not path.resolve().is_relative_to(base):
        raise CoreError('scope', 'Path escapes the operation', 'participant/read')
    if not path.is_file():
        raise CoreError('evidence', 'Saved original unavailable', 'participant/read', [str(path)])
    return path


def _matches(saved, current):
    return current.get('status') == 'running' and all(saved.get(k) == current.get(k) for k in IDENTITY_KEYS)


def _saved_child_spawn(path, state):
    """Recover the durable Popen anchor even if the following state save failed."""
    record=load_json(path/'child-spawn.json') if (path/'child-spawn.json').exists() else None
    saved=state.get('child_spawn')
    if saved is not None and record is not None:
        if any(saved.get(k)!=record.get(k) for k in ('pid','child_intent_digest')):
            raise CoreError('state_unknown','Conflicting original Popen observations','participant/stop')
        a=saved.get('observation') or {};b=record.get('observation') or {}
        keys=('pid','start_id','boot_id','container_identity')
        if all(a.get(k) is not None and b.get(k) is not None for k in keys) and any(a[k]!=b[k] for k in keys):
            raise CoreError('state_unknown','Conflicting stable Popen observations','participant/stop')
    return record if record is not None else saved


def _no_submission_proof(path, manifest, dispatch, state, launch):
    """Only the original actor's durable pre-Popen cancellation proves no launch."""
    proof_path=path/'child-not-submitted.json'
    if not proof_path.exists():
        return None
    proof=load_json(proof_path)
    source=load_json(path/'executor-source.json')
    writer=proof.get('worker') or {}
    if (not launch or proof.get('operation_id')!=manifest.get('operation_id')
            or proof.get('manifest_digest')!=digest(manifest)
            or proof.get('child_intent_digest')!=digest(launch)
            or proof.get('source_digest')!=source.get('source_digest')
            or not source.get('source_digest')
            or proof.get('reason')!='cancelled_before_popen'
            or not _finite(proof.get('at'))
            or any(writer.get(k) is None or writer.get(k)!=(dispatch.get('identity') or {}).get(k)
                   or writer.get(k)!=(state.get('worker') or {}).get(k) for k in IDENTITY_KEYS)
            or state.get('child') or state.get('child_spawn') or state.get('recovered_child_launch')
            or (path/'child-spawn.json').exists()):
        raise CoreError('state_unknown','No-submission proof conflicts with original worker/source or child evidence','participant/observe')
    return proof


def _await_child_identity(child, cookie, remaining, checkpoint, stopped=lambda:False, max_seconds=5.):
    """Bound first observation by the original deadline; Popen is not cookie proof."""
    until=time.monotonic()+min(max_seconds,max(0.,remaining()))
    previous=None
    while True:
        current=identity(child.pid)
        checkpoint(current)
        if (current.get('status')=='running' and current.get('cookie')==cookie
                and all(current.get(k) is not None for k in IDENTITY_KEYS)
                and previous is not None and _matches(previous,current)
                and child.poll() is None):
            return current
        if child.poll() is not None:
            raise CoreError('state_unknown','Submitted child exited before verified cookie identity','participant/worker')
        if stopped() or remaining()<=0 or time.monotonic()>=until:
            raise CoreError('state_unknown','Child submission lacks verified process handle within original bounded handshake','participant/worker')
        previous=current
        time.sleep(min(.025,max(0.,until-time.monotonic()),max(0.,remaining())))


def _members(cookie):
    return [value for p in Path('/proc').iterdir() if p.name.isdigit()
            for value in [identity(int(p.name))]
            if value.get('status') == 'running' and value.get('cookie') == cookie]


def _process_summary(current, cookie):
    """Minimal identity/argv classification; never record a complete environment."""
    result = {k: current.get(k) for k in ('pid','start_id','boot_id','container_identity',
                                        'process_group_id','session_id','status')}
    result.update(cookie_present=bool(current.get('cookie')),cookie_matches=current.get('cookie')==cookie,
                  observed_at=time.time())
    proc=Path('/proc')/str(current['pid'])
    try:
        stat=(proc/'stat').read_text();fields=stat[stat.rfind(')')+2:].split()
        if fields[19]!=current.get('start_id'):
            result['details_status']='identity_changed_during_read';return result
        result['ppid']=int(fields[1]);result['comm']=(proc/'comm').read_text().strip()[:64]
        raw=(proc/'cmdline').read_bytes();argv=raw.split(b'\0');argv=[v.decode(errors='replace') for v in argv if v]
        result['argv_summary']={'executable_name':Path(argv[0]).name if argv else None,
                                'argument_count':len(argv),'option_names':[v.split('=',1)[0] for v in argv[1:] if v.startswith('--')],
                                'sha256':'sha256:'+hashlib.sha256(raw).hexdigest()}
    except (OSError,ValueError,IndexError):
        result['details_status']='unavailable_or_exited'
    return result



def _timeout_binding(member, launch_intent=None, saved=None):
    """Classify a possible forwarder from original identity/intent, not exe alone.

    A deleted executable still has the original argv. Exe/argv metadata may be
    unreadable; a previously saved stable root plus original wrapper intent is
    enough to stop that owned PID with SIGKILL, never a forwardable TERM.
    """
    proc=Path('/proc')/str(member['pid']);exe=None;argv=None
    try:
        exe=os.readlink(proc/'exe')
        if exe.endswith(' (deleted)'):exe=exe[:-len(' (deleted)')]
    except OSError:pass
    try:argv=[value.decode() for value in (proc/'cmdline').read_bytes().split(b'\0') if value]
    except (OSError,UnicodeError):pass
    expected=(launch_intent or {}).get('argv')
    wrapper=(isinstance(expected,list) and len(expected)>4 and expected[1:3]==['--signal=TERM','--kill-after=2']
             and isinstance(expected[3],str) and expected[3].endswith('s')
             and (launch_intent or {}).get('cookie')==member.get('cookie'))
    root=member.get('process_group_id')==member['pid']==member.get('session_id')
    stable=root and saved is not None and _matches(saved,member)
    exact=wrapper and argv is not None and argv==expected
    executable_timeout=exe is not None and Path(exe).name=='timeout'
    verified=root and ((wrapper and (stable or exact)) or (stable and executable_timeout))
    possible=root and (wrapper or executable_timeout or exe is None)
    return {'verified':verified,'possible':possible,'original_wrapper_intent':bool(wrapper),
            'saved_stable_root':bool(stable),'argv_matches_original':bool(exact),
            'exe_metadata':'unavailable' if exe is None else 'observed','executable_path':exe,
            'argv_metadata':'unavailable' if argv is None else 'observed',
            'basis':'Original stable/cookie/session root and wrapper intent or exact original argv; exe metadata is supplementary'}


def stop_owned(saved, cookie, grace=3., prior_foreign=None, foreign_proofs=None, checkpoint=None, launch_intent=None, spawned=None, child_poll=None, no_submission=False):
    """Stop exact-cookie pidfds, while retaining unowned same-group uncertainty.

    Same PGID does not grant ownership and is not a reason to withhold a signal
    from a separately verified owned PID. Unattributed members are never killed.
    """
    if not isinstance(cookie,str) or not cookie:
        return {'released':False,'status':'unknown','fact':'No durable operation cookie','foreign_observations':prior_foreign or []}
    if spawned is not None and (not launch_intent or spawned.get('child_intent_digest')!=digest(launch_intent)
            or not isinstance(spawned.get('pid'),int) or spawned['pid']<=0):
        return {'released':False,'status':'unknown','fact':'Popen observation is not bound to original child intent',
                'foreign_observations':prior_foreign or []}
    recovered_child=None
    anchor=(spawned or {}).get('observation') or {}
    if spawned is not None and anchor and anchor.get('pid')!=spawned['pid']:
        return {'released':False,'status':'unknown','fact':'Popen stable observation has a different PID',
                'foreign_observations':prior_foreign or []}
    if (saved is None and (spawned or {}).get('verified_at') is not None
            and anchor.get('cookie')==cookie and all(anchor.get(k) is not None for k in IDENTITY_KEYS)):
        # The original bounded handshake completed before the state save. Keep
        # that positive observation even if its process has since terminated.
        saved=anchor;recovered_child=anchor
    if no_submission and (saved or spawned):
        return {'released':False,'status':'unknown','fact':'No-submission proof conflicts with an observed child',
                'foreign_observations':prior_foreign or []}
    if saved and saved.get('cookie')!=cookie:
        return {'released':False,'status':'unknown','fact':'Saved handle cookie differs from selected operation cookie','foreign_observations':prior_foreign or []}
    if saved:
        now=identity(saved['pid'])
        if now.get('status')=='unknown' or (now.get('status')=='running' and not _matches(saved,now)):
            return {'released':False,'status':'unknown','fact':'Saved identity differs or cannot be observed','foreign_observations':prior_foreign or []}
    deadline=time.monotonic()+max(.1,grace)
    sent=[];signal_keys=set();foreign={};groups=set();disarm_intents={};disarmed=[];checkpointed_foreign=set()
    # PGID is discovery evidence, never a stable identity. Re-observe every
    # previously unexplained identity even after it leaves all related groups.
    stable_keys=('pid','start_id','boot_id','container_identity')
    for previous in prior_foreign or []:
        entry=__import__('copy').deepcopy(previous);saved_foreign=entry.get('identity',{})
        key=tuple(saved_foreign.get(k) for k in stable_keys)
        if any(value is None for value in key):
            return {'released':False,'status':'unknown','fact':'Previous foreign identity is incomplete; cannot discard uncertainty',
                    'foreign_observations':prior_foreign}
        foreign[key]=entry
    if saved and saved.get('process_group_id'):
        groups.add(saved['process_group_id'])
    def deadline_control():
        facts=[]
        for value in disarmed:
            old=value['identity'];now=identity(old['pid'])
            terminal=now.get('status') in ('absent','zombie') or (now.get('status')=='running' and any(now.get(key)!=old.get(key) for key in ('start_id','boot_id','container_identity')))
            facts.append({'identity':old,'terminal_observed':terminal,'current_status':now.get('status')})
        return {'status':'original_root_terminal' if facts and all(fact['terminal_observed'] for fact in facts) else 'disarm_sent_unconfirmed' if facts else 'not_disarmed',
                'roots':facts,'limitation':'No cancellation is claimed without a verified root stop; earlier signals cannot be undone. Unknown withheld roots retain their original autonomous deadline.'}
    while True:
        members=_members(cookie)
        # An intent is not a terminal proof. In particular the actor may have
        # died between Popen and the first sidecar write. Empty inventory then
        # protects this operation; it never authorizes a new submission.
        spawn_pending=launch_intent is not None and saved is None and not no_submission
        live_child=child_poll is not None and child_poll() is None
        if child_poll is not None:
            spawn_pending=live_child
        if spawned is not None:
            initial=spawned.get('observation') or {}
            current=identity(spawned['pid'])
            complete=all(initial.get(k) is not None for k in stable_keys)
            replaced=(complete and all(current.get(k) is not None for k in stable_keys)
                      and current['pid']==initial['pid']
                      and any(current[k]!=initial[k] for k in ('start_id','boot_id')))
            if complete and initial.get('process_group_id'):
                groups.add(initial['process_group_id'])
            if current.get('status')=='running':
                if current.get('cookie')==cookie:
                    members.append(current)
                elif replaced:
                    # Only a changed start/boot proves this PID is a new process;
                    # a namespace/cgroup change alone does not end the old one.
                    spawn_pending=live_child
                else:
                    spawn_pending=True
            elif complete and current.get('status') in ('absent','zombie'):
                # A complete original stable anchor can prove its termination;
                # a bare PID/absent observation cannot establish that anchor.
                spawn_pending=live_child
            else:
                spawn_pending=True
        unsafe_timeout_binding=False
        if saved is None and launch_intent is not None:
            if launch_intent.get('cookie')!=cookie or not launch_intent.get('argv'):
                return {'released':False,'status':'unknown','fact':'Original child intent/cookie does not match','foreign_observations':prior_foreign or []}
            candidates=[member for member in members if _timeout_binding(member,launch_intent)['verified']]
            unsafe_timeout_binding=len(candidates)>1
            if len(candidates)==1:
                saved=candidates[0];recovered_child=saved
                spawn_pending=live_child
                groups.add(saved['process_group_id'])
        groups.update(member['process_group_id'] for member in members)
        for proc in Path('/proc').iterdir():
            if not proc.name.isdigit():continue
            current=identity(int(proc.name))
            if current.get('status')!='running' or current.get('process_group_id') not in groups or current.get('cookie')==cookie:
                continue
            key=tuple(current.get(k) for k in ('pid','start_id','boot_id','container_identity'))
            if key not in foreign:
                foreign[key]={'identity':_process_summary(current,cookie),'first_seen_at':time.time()}
        unresolved=[]
        for key,entry in foreign.items():
            now=identity(key[0])
            same=all(now.get(field)==value for field,value in zip(('pid','start_id','boot_id','container_identity'),key))
            entry['last_observation']=_process_summary(now,cookie)
            entry.pop('terminal_proof',None);entry.pop('non_task_proof',None)
            if now.get('status') in ('absent','zombie') or (now.get('status')=='running' and not same):
                entry['terminal_proof']={'status':now.get('status') if same or now.get('status')!='running' else 'identity_replaced',
                                         'observed_at':time.time()}
            elif same and now.get('status')=='running' and now.get('cookie')==cookie:
                entry['classification']='exact_cookie_reobserved'
                members.append(now)
            elif same and key in (foreign_proofs or {}) and now.get('cookie')==(foreign_proofs or {})[key]['owner_cookie']:
                entry['classification']='verified_other_operation'
                entry['non_task_proof']={k:v for k,v in foreign_proofs[key].items() if k!='owner_cookie'}
                entry['non_task_proof']['observed_at']=time.time()
            else:
                entry['classification']='unattributed_same_group'
                unresolved.append(entry)
        def progress():
            if checkpoint is not None:
                checkpoint({'released':False,'status':'cleanup_pending','signalled':sent,
                    'disarm_intents':list(disarm_intents.values()),'disarmed_forwarders':disarmed,'recovered_child':recovered_child,
                    'foreign_observations':list(foreign.values()),'deadline_control':deadline_control(),'observed_at':time.time()})
        if set(foreign)-checkpointed_foreign:
            progress();checkpointed_foreign.update(foreign)
        metadata={(member['pid'],member['start_id']):_timeout_binding(member,launch_intent,saved) for member in members}
        suspicious=[]
        for member in members:
            meta=metadata[(member['pid'],member['start_id'])]
            same_group_foreign=any(entry.get('last_observation',{}).get('status')=='running'
                and entry['last_observation'].get('process_group_id')==member.get('process_group_id')
                and not entry['last_observation'].get('cookie_matches') for entry in foreign.values())
            if same_group_foreign and meta['possible'] and (not meta['verified'] or unsafe_timeout_binding):
                suspicious.append({'identity':_process_summary(member,cookie),'binding':meta})
        if suspicious:
            return {'released':False,'status':'unknown','fact':'Possible original timeout forwarder cannot be bound safely; no forwardable signal sent',
                    'withheld_forwarders':suspicious,'foreign_observations':list(foreign.values()),'signalled':sent,'deadline_control':deadline_control()}
        # All signals below target individually proved cookies, never a PGID.
        unique={(m['pid'],m['start_id']):m for m in members}
        if not unique and not unresolved and not spawn_pending:
            return {'released':True,'status':'released','signalled':sent,'disarm_intents':list(disarm_intents.values()),'disarmed_forwarders':disarmed,'foreign_observations':list(foreign.values()),
                    'recovered_child':recovered_child,'deadline_control':deadline_control(), 'method':'Exact-cookie pidfd cleanup; original related groups inspected; any observed unattributed identities proved terminal',
                    'observed_at':time.time()}
        force=time.monotonic()>=deadline
        # GNU timeout can autonomously broadcast TERM at its original deadline.
        # Once non-owned group members are known, disarm only that strictly owned
        # timer with pidfd SIGKILL first. SIGKILL has no forwardable handler.
        # Other owned PIDs are then cleaned individually; foreign remains unknown.
        def has_non_owned_group(member):
            return [entry for entry in foreign.values()
                if entry.get('last_observation',{}).get('status')=='running'
                and entry['last_observation'].get('process_group_id')==member['process_group_id']
                and not entry['last_observation'].get('cookie_matches')]
        ordered=sorted(unique.values(),key=lambda value:value['pid']!=(saved or {}).get('pid'))
        for member in ordered:
            non_owned_group=has_non_owned_group(member)
            disarm=False
            binding=metadata.get((member['pid'],member['start_id']),{})
            if non_owned_group and binding.get('verified'):
                disarm=True;key=(member['pid'],member['start_id'])
                if key not in disarm_intents:
                    disarm_intents[key]={'identity':{k:member[k] for k in IDENTITY_KEYS},
                        'reason':'Stop the verified owned forwarder root without a handler-forwardable signal',
                        'root_binding':binding,'foreign_pids':[entry['identity']['pid'] for entry in non_owned_group],
                        'signal':'SIGKILL','at':time.time()}
                    progress()
            selected_force=force or disarm
            signal_key=(member['pid'],member['start_id'],selected_force)
            if signal_key in signal_keys:continue
            handle=None
            try:
                handle=open_stable_process_handle(member['pid'])
                if not _matches(member,identity(member['pid'])):continue
                if handle.observation.process_start_id!='linux-proc-startticks-'+member['start_id']:continue
                handle.send_signal(force=selected_force);signal_keys.add(signal_key)
                signal_fact={'pid':member['pid'],'start_id':member['start_id'],'force':selected_force}
                if disarm:
                    signal_fact['reason']='disarm_owned_group_forwarder_timer'
                    disarmed.append({**signal_fact,'at':time.time(),'identity':{k:member[k] for k in IDENTITY_KEYS}})
                sent.append(signal_fact)
                if disarm:progress()
            except ProcessLookupError:pass
            except (OSError,RuntimeError) as exc:
                return {'released':False,'status':'unknown','fact':type(exc).__name__+': '+str(exc),
                        'signalled':sent,'disarm_intents':list(disarm_intents.values()),'disarmed_forwarders':disarmed,'foreign_observations':list(foreign.values()),'deadline_control':deadline_control()}
            finally:
                if handle:handle.close()
        if time.monotonic()>deadline+2.:
            return {'released':False,'status':'unknown',
                    'fact':'Unverified original Popen child remains; empty cookie inventory is not terminal proof' if spawn_pending else 'Unattributed same-group process remains; never signalled' if unresolved else 'Owned processes remain after finite cleanup',
                    'signalled':sent,'disarm_intents':list(disarm_intents.values()),'disarmed_forwarders':disarmed,'foreign_observations':list(foreign.values()),
                    'owned_members':[_process_summary(m,cookie) for m in unique.values()],'deadline_control':deadline_control(),'observed_at':time.time()}
        time.sleep(.04)


def _save_cleanup(path, state, proof, pending=False, **fields):
    current=load_json(path/'state.json') if (path/'state.json').exists() else {}
    history=list(current.get('cleanup_history',[]))
    if current.get('cleanup') and current['cleanup']!=proof:
        history.append(current['cleanup'])
    value={**current,**state,**fields,'cleanup':proof,'cleanup_history':history,
           'resource_state':'released' if proof.get('released') and not pending else 'unknown',
           'updated_at':time.time()}
    recovered=proof.get('recovered_child')
    if recovered and not value.get('recovered_child_launch'):
        intent=load_json(path/'child-intent.json')
        if (recovered.get('cookie')!=intent.get('cookie') or not recovered.get('start_id')
                or not recovered.get('boot_id') or not recovered.get('container_identity')):
            raise CoreError('state_unknown','Recovered launch evidence differs from original child intent','participant/cleanup')
        value['recovered_child_launch']={'identity':recovered,'child_intent_digest':digest(intent),
            'observed_at':time.time(),'basis':'Original cookie/argv/session root was observed with stable identity during cleanup'}
    if pending:value['status']='unknown'
    atomic_json(path/'state.json',value)
    return value


class ParticipantStore:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.endpoint = load_json(self.root / 'endpoint.json')
        if self.endpoint.get('schema') != 2:
            raise CoreError('state_unknown', 'Unknown participant endpoint schema; use its original source', 'participant')
        self.binding = self.endpoint['binding']
        self.binding_digest = digest(self.binding)
        self.storage_identity = self.endpoint['storage_identity']
        if (self.storage_identity.get('node_root')!=str(self.root) or self.storage_identity.get('binding_digest')!=self.binding_digest):
            raise CoreError('state_unknown','Persistent endpoint storage identity differs','participant')
        actual = identity(os.getpid())
        if (self.binding.get('hostname') != socket.gethostname()
                or self.binding.get('container_identity') != actual.get('container_identity')):
            raise CoreError('scope', 'Actual namespace/hostname differs from endpoint binding', 'participant')

    @classmethod
    def create(cls, root, binding, deadline, reconnect_until=None, endpoint_source=None):
        if (not _finite(deadline) or (reconnect_until is None and deadline <= time.time())
                or not all(isinstance(binding.get(k), str) and binding[k] for k in
                           ('node', 'container', 'hostname', 'container_identity', 'scope_reference'))):
            raise CoreError('input', 'Binding and finite future endpoint deadline required', 'participant/serve')
        for name in ('allowed_models', 'allowed_devices', 'allowed_kinds'):
            if not isinstance(binding.get(name), list):
                raise CoreError('input', 'Binding requires ' + name, 'participant/serve')
        if (any(type(x) != int or x < 0 for x in binding['allowed_devices'])
                or len(set(binding['allowed_devices'])) != len(binding['allowed_devices'])
                or not set(binding['allowed_kinds']) <= {'sglang', 'vllm-ascend', 'router', 'measurement', 'memfabric_store', 'synthetic'}):
            raise CoreError('input', 'Invalid allowed devices or kinds', 'participant/serve')
        root = Path(root).resolve()
        root.mkdir(parents=True, exist_ok=True)
        value = {'schema': 2, 'binding': binding, 'deadline': deadline}
        with file_lock(root / '.endpoint.lock'):
            path = root / 'endpoint.json'
            if reconnect_until is not None and (not _finite(reconnect_until) or reconnect_until<=time.time() or not path.exists()):
                raise CoreError('input','Read/control reconnect requires an existing original root and finite future connection deadline','participant/serve')
            if path.exists():
                original=load_json(path)
                if any(original.get(k)!=v for k,v in value.items()):
                    raise CoreError('conflict', 'Existing endpoint binding/deadline is immutable', 'participant/serve')
            else:
                if any((root/name).exists() for name in ('operations','operation-receipts','server-handle.json','connection-history')):
                    raise CoreError('state_unknown','Original endpoint identity is missing from a used store; do not initialize a replacement','participant/serve')
                if endpoint_source is not None:value['endpoint_source']=endpoint_source
                value['storage_identity']={'store_id':secrets.token_hex(24),'node_root':str(root),'binding_digest':digest(binding)}
                atomic_json(path, value)
        return cls(root)

    def path(self, operation_id):
        if not isinstance(operation_id, str) or not operation_id or len(operation_id) > 256 or '\x00' in operation_id:
            raise CoreError('input', 'Invalid stable operation_id', 'participant')
        return self.root / 'operations' / hashlib.sha256(operation_id.encode()).hexdigest()

    def receipt_path(self, operation_id):
        return self.root/'operation-receipts'/self.path(operation_id).name

    def source(self, path, relative):
        manifest=load_json(path / 'request.json') if (path / 'request.json').exists() else {}
        return {'node': self.binding['node'], 'container': self.binding['container'], 'storage_identity':self.storage_identity,
                'container_identity': self.binding['container_identity'], 'path': str(path / relative),
                **{key:manifest.get(key) for key in ('operation_id','participant_id','group_id','role')}}

    def _output_dir(self, relative):
        if not isinstance(relative, str) or not relative.startswith('artifacts/'):
            raise CoreError('scope', 'Artifact directory must be relative under artifacts/', 'participant/submit')
        rel = Path(relative)
        if rel.is_absolute() or '..' in rel.parts or '\x00' in relative:
            raise CoreError('scope', 'Artifact directory escapes endpoint root', 'participant/submit')
        target = self.root / rel
        cursor = target
        while cursor != self.root:
            if cursor.is_symlink():
                raise CoreError('scope', 'Symlink artifact directory rejected', 'participant/submit')
            cursor = cursor.parent
        return target

    def _input_files(self, manifest, path, write=False):
        files = manifest.get('input_files', {})
        if not isinstance(files, dict) or len(files) > 64:
            raise CoreError('input', 'At most 64 bounded UTF-8 input files', 'participant/submit')
        total = 0
        reserved = {'request.json','dispatch.json','state.json','stop.json','child-intent.json','child-spawn.json','child-not-submitted.json',
                    'executor-source.json','executor-sources','worker.log','stdout.log','stderr.log',
                    'external-artifacts','finalize-intent.json','finalize-result.json'}
        for relative, content in files.items():
            if not isinstance(relative, str) or not isinstance(content, str):
                raise CoreError('input', 'Input filenames and contents must be strings', 'participant/submit')
            rel = Path(relative)
            if (not relative or rel.is_absolute() or '..' in rel.parts or '\x00' in relative
                    or any(part.startswith('.') for part in rel.parts) or rel.parts[0] in reserved
                    or rel.suffix in ('.py','.pyc','.pyo','.so')):
                raise CoreError('scope', 'Input path escapes job or replaces control files', 'participant/submit')
            data = content.encode('utf-8');total += len(data)
            if len(data) > 256*1024 or total > 1024*1024:
                raise CoreError('input', 'Input files exceed finite byte limits', 'participant/submit')
            target = path / rel;cursor = target
            while cursor != path:
                if cursor.is_symlink():
                    raise CoreError('scope', 'Symlink input path rejected', 'participant/submit')
                cursor = cursor.parent
            if write:
                target.parent.mkdir(parents=True, exist_ok=True)
                with target.open('xb') as stream:
                    stream.write(data);stream.flush();os.fsync(stream.fileno())

    def _validate(self, manifest, path):
        if manifest.get('storage_identity',self.storage_identity)!=self.storage_identity:
            raise CoreError('state_unknown','Manifest targets different persistent operation storage','participant/submit')
        for key in ('operation_id', 'experiment_id', 'request_digest', 'participant_id', 'group_id', 'role', 'kind'):
            if not isinstance(manifest.get(key), str) or not manifest[key]:
                raise CoreError('input', 'Manifest requires ' + key, 'participant/submit')
        if not re.fullmatch(r'sha256:[0-9a-f]{64}', manifest['request_digest']):
            raise CoreError('input', 'Expected canonical request digest', 'participant/submit')
        for name in ('node', 'container', 'scope_reference'):
            if name in manifest and manifest[name] != self.binding[name]:
                raise CoreError('scope', 'Manifest differs from endpoint ' + name, 'participant/submit')
        from .staged_inputs import validate_input_refs
        validate_input_refs(path,manifest,storage_identity=self.storage_identity)
        if manifest['kind'] not in self.binding['allowed_kinds']:
            raise CoreError('scope', 'Participant kind outside bound task', 'participant/submit')
        deadline = manifest.get('deadline')
        if not _finite(deadline) or not time.time() < deadline <= self.endpoint['deadline']:
            raise CoreError('scope', 'Original deadline expired or exceeds endpoint deadline', 'participant/submit')
        grace = manifest.get('stop_grace_seconds', 60. if manifest['kind']=='measurement' else 3.)
        if not _finite(grace) or not 0 <= grace <= 60:
            raise CoreError('input', 'stop_grace_seconds must be finite in [0,60]', 'participant/submit')
        _check_clock_basis(manifest)
        devices = manifest.get('devices', [])
        if (not isinstance(devices, list) or any(type(x) != int or x < 0 for x in devices)
                or len(set(devices)) != len(devices) or not set(devices) <= set(self.binding['allowed_devices'])):
            raise CoreError('scope', 'Devices differ from endpoint allocation', 'participant/submit')
        model = manifest.get('model_path')
        if model is not None and model not in self.binding['allowed_models']:
            raise CoreError('scope', 'Model path differs from endpoint allocation', 'participant/submit')
        cwd = Path(manifest.get('cwd', str(path))).resolve()
        if not cwd.is_relative_to(self.root) or not cwd.is_dir():
            raise CoreError('scope', 'cwd must exist within endpoint root', 'participant/submit')
        argv = manifest.get('argv')
        if (not isinstance(argv, list) or not argv or len(argv) > 256
                or any(not isinstance(x, str) or '\x00' in x or len(x) > 65536 for x in argv)):
            raise CoreError('input', 'Finite shell-free argv required', 'participant/submit')
        env = manifest.get('env', {})
        if (not isinstance(env, dict) or any(not isinstance(k, str) or not isinstance(v, str)
                or not k or '=' in k or '\x00' in k + v or k.startswith('AIT_') for k, v in env.items())):
            raise CoreError('input', 'env must contain strings without reserved AIT_ keys', 'participant/submit')
        expected_devices = ','.join(map(str, devices))
        if env.get('ASCEND_RT_VISIBLE_DEVICES', expected_devices) != expected_devices:
            raise CoreError('scope', 'Environment device mask differs from manifest', 'participant/submit')
        if manifest['kind'] != 'synthetic':
            executable = shutil.which(argv[0])
            if not executable or Path(executable).resolve() != Path(sys.executable).resolve() or len(argv) < 3 or argv[1] != '-m':
                raise CoreError('scope', 'Production participants require this Python and a trusted module', 'participant/submit')
            if argv[2] not in MODULES[manifest['kind']]:
                raise CoreError('scope', 'Module outside installed adapter entrypoints', 'participant/submit')
            if argv[2] == 'agent_tuner.vllm_ascend':
                bound = self.binding.get('vllm_router_script') or {}
                if argv[3:5] != [bound.get('path'), bound.get('sha256')]:
                    raise CoreError('scope', 'vLLM proxy must match participant binding', 'participant/submit')
            if manifest['kind'] == 'vllm-ascend':
                if not devices or not model or not Path(model).is_dir() or argv[3:5] != ['serve', model]:
                    raise CoreError('scope', 'vLLM requires the bound model and devices', 'participant/submit')
                if any(x.split('=')[0] in ('--model','--config') for x in argv[5:]):
                    raise CoreError('scope', 'vLLM argv overrides bound model/config', 'participant/submit')
            if manifest['kind'] == 'sglang':
                if not devices or not model or not Path(model).is_dir():
                    raise CoreError('scope', 'SGLang requires actual allowed model and devices', 'participant/submit')
                flags = argv[3:]
                selected = None
                for number, value in enumerate(flags):
                    if value in ('--model-path', '--model_path') and number + 1 < len(flags):
                        selected = flags[number + 1]
                    elif value.startswith('--model-path='):
                        selected = value.split('=', 1)[1]
                if selected != model:
                    raise CoreError('scope', 'SGLang argv does not select bound model', 'participant/submit')
            if manifest['kind'] == 'measurement' and not manifest.get('source_binding'):
                raise CoreError('evidence', 'Project measurement requires frozen source', 'participant/submit')
        self._input_files(manifest, path)
        artifact_dirs = manifest.get('artifact_dirs', [])
        if not isinstance(artifact_dirs, list) or len(artifact_dirs) > 16 or len(set(artifact_dirs)) != len(artifact_dirs):
            raise CoreError('input', 'At most 16 distinct artifact directories', 'participant/submit')
        for relative in artifact_dirs:
            self._output_dir(relative)
        source = manifest.get('source_binding')
        if source:
            self._validate_source(source)
        return cwd

    def submit(self, manifest):
        received_at=time.time();received_monotonic=time.monotonic()
        received_boot_id=identity(os.getpid()).get('boot_id')
        path = self.path(manifest.get('operation_id'))
        path.mkdir(parents=True, exist_ok=True)
        with file_lock(path / '.dispatch.lock'):
            request_path = path / 'request.json'
            if request_path.exists():
                if load_json(request_path) != manifest:
                    raise CoreError('conflict', 'Stable operation_id reused with changed manifest', 'participant/submit')
                return self.observe(manifest['operation_id'])
            if self.receipt_path(manifest['operation_id']).exists():
                raise CoreError('state_unknown','Previously accepted operation lost original ledger; never submit it again','participant/submit')
            if (path / 'stop.json').exists():
                return self.observe(manifest['operation_id'])
            self._validate(manifest, path)
            atomic_json(request_path, manifest)
            atomic_json(self.receipt_path(manifest['operation_id']),{'operation_id':manifest['operation_id'],'manifest_digest':digest(manifest),
                        'storage_identity':self.storage_identity,'accepted_at':time.time()})
            self._input_files(manifest, path, write=True)
            for relative in manifest.get('artifact_dirs', []):
                self._output_dir(relative).mkdir(parents=True, exist_ok=True)
            source = capture_source(path / 'executor-sources')
            atomic_json(path / 'executor-source.json', source)
            cookie = secrets.token_hex(24)
            intent = {'operation_id': manifest['operation_id'], 'manifest_digest': digest(manifest),
                      'binding_digest': self.binding_digest, 'storage_identity':self.storage_identity, 'deadline': manifest['deadline'],
                      'cookie': cookie, 'at': time.time(), 'state': 'intent',
                      'received_at':received_at,'received_monotonic':received_monotonic,'received_boot_id':received_boot_id}
            atomic_json(path / 'dispatch.json', intent)
            env = dict(os.environ)
            env['AIT_EXPERIMENT_COOKIE'] = cookie
            env['PYTHONPATH'] = source['snapshot_path'] + (os.pathsep + env['PYTHONPATH'] if env.get('PYTHONPATH') else '')
            argv = [sys.executable, '-B', '-m', 'agent_tuner.participant', 'worker', '--root', str(self.root),
                    '--operation-id', manifest['operation_id']]
            with (path / 'worker.log').open('ab', buffering=0) as log:
                try:
                    child = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                             cwd=str(path), env=env, start_new_session=True, close_fds=True)
                except OSError as exc:
                    atomic_json(path / 'dispatch.json', {**intent, 'state': 'not_submitted', 'error': str(exc)})
                    return self.observe(manifest['operation_id'])
            observed = identity(child.pid)
            if observed.get('status') != 'running' or observed.get('cookie') != cookie:
                raise CoreError('state_unknown', 'Worker launch lacks verified identity', 'participant/submit', [str(path)])
            atomic_json(path / 'dispatch.json', {**intent, 'state': 'submitted', 'identity': observed, 'submitted_at': time.time()})
        return self.observe(manifest['operation_id'])

    def observe(self, operation_id):
        path = self.path(operation_id)
        value = {'operation_id': operation_id, 'observed_at': time.time(), 'binding': self.binding,
                 'binding_digest': self.binding_digest, 'storage_identity':self.storage_identity, 'operation_path': str(path), 'work_dir': str(path),
                 'request': load_json(path / 'request.json') if (path / 'request.json').exists() else None,
                 'dispatch': load_json(path / 'dispatch.json') if (path / 'dispatch.json').exists() else None,
                 'state': load_json(path / 'state.json') if (path / 'state.json').exists() else None,
                 'stop': load_json(path / 'stop.json') if (path / 'stop.json').exists() else None,
                 'accepted_receipt':load_json(self.receipt_path(operation_id)) if self.receipt_path(operation_id).exists() else None,
                 'child_intent':load_json(path/'child-intent.json') if (path/'child-intent.json').exists() else None}
        receipt=value['accepted_receipt']
        if value['request'] and value['dispatch'] and value['dispatch'].get('manifest_digest') != digest(value['request']):
            raise CoreError('state_unknown', 'Saved operation manifest differs from dispatch intent', 'participant/observe')
        if value['request'] and value['state'] and value['state'].get('manifest_digest') != digest(value['request']):
            raise CoreError('state_unknown', 'Saved operation state differs from original manifest', 'participant/observe')
        if receipt and (receipt.get('operation_id')!=operation_id or receipt.get('storage_identity')!=self.storage_identity
                        or (value['request'] and receipt.get('manifest_digest')!=digest(value['request']))):
            raise CoreError('state_unknown','Accepted operation receipt differs from original storage/manifest','participant/observe')
        value['status'] = (value['state'] or {}).get('status', 'stop_fenced' if value['stop'] else
                          'unknown' if value['dispatch'] or value['request'] else 'absent')
        for label, saved in [('worker', (value['dispatch'] or {}).get('identity')),
                             ('child', (value['state'] or {}).get('child'))]:
            value[label + '_observation'] = identity(saved['pid']) if saved else None
        value['resource_state'] = (value['state'] or {}).get('resource_state', 'unknown' if value['dispatch'] or value['request'] else 'not_submitted')
        if receipt and not value['request']:
            value.update(status='unknown',resource_state='unknown',ledger_missing=True)
        launch=value['child_intent'];state=value['state'] or {}
        manifest_digest=digest(value['request']) if value['request'] else (receipt or {}).get('manifest_digest') or (value['dispatch'] or {}).get('manifest_digest')
        if launch and (launch.get('operation_id')!=operation_id or launch.get('manifest_digest')!=manifest_digest
                       or not isinstance(launch.get('cookie'),str) or not launch['cookie']
                       or not isinstance(launch.get('argv'),list) or not launch['argv']):
            raise CoreError('state_unknown','Child submission intent lacks original operation/manifest binding','participant/observe')
        recovered=state.get('recovered_child_launch')
        if recovered and (not launch or recovered.get('child_intent_digest')!=digest(launch)
                          or recovered.get('identity',{}).get('cookie')!=launch['cookie']):
            raise CoreError('state_unknown','Persisted recovered child is not the original submission','participant/observe')
        observed=state.get('child') or (recovered or {}).get('identity')
        if observed and launch and observed.get('cookie')!=launch['cookie']:
            raise CoreError('state_unknown','Observed child differs from original submission cookie','participant/observe')
        no_submission=_no_submission_proof(path,value['request'] or {},value['dispatch'] or {},state,launch)
        value['no_child_submission_proof']=no_submission
        if no_submission:
            charge=0;status='confirmed_no_child_submission';basis='Original actor durably cancelled before attempting Popen; proof binds original intent, worker and executor source.'
        elif observed:
            charge=1;status='observed_child';basis='A stable original model child was observed; later termination or cleanup does not erase its launch.'
        elif launch:
            charge=1;status='conservative_intent';basis='Original child submission intent is durable; actual Popen outcome was not observed. Conservatively charge, never refund from empty current PID inventory.'
        elif value['status']=='stop_fenced' or (value['resource_state']=='released' and state.get('cleanup',{}).get('method')=='No child submission'):
            charge=0;status='confirmed_no_child_submission';basis='Original stop fence or worker terminal no-child proof, with no launch intent or observed child.'
        elif value['resource_state']=='released':
            charge=1;status='conservative_terminal';basis='Cleanup is terminal but lacks a definitive no-child submission fact; retain original experiment charge rather than infer zero from absent PIDs.'
        else:
            charge=None;status='unknown';basis='Original operation is not terminal; retain its reservation.'
        value['launch_accounting']={'operation_id':operation_id,'manifest_digest':manifest_digest,'storage_identity':self.storage_identity,
            'status':status,'experiment_charge':charge,'basis':basis,'child_intent_digest':digest(launch) if launch else None,
            'observed_identity':observed}
        value['limitation'] = 'Observe never dispatches or infers release from an absent controller/bare PID; accepted receipt survives a missing operation journal.'
        return value

    def _foreign_proofs(self, operation_id, submitted=None):
        path=self.path(operation_id)
        if submitted is not None and (not isinstance(submitted,list) or len(submitted)>32):
            raise CoreError('input','At most 32 explicit foreign ownership proofs','participant/stop')
        proof_dir=path/'foreign-proofs'
        persisted=[load_json(p) for p in sorted(proof_dir.glob('*.json'))] if proof_dir.exists() else []
        if len({digest(v) for v in persisted+(submitted or [])})>32:
            raise CoreError('input','At most 32 distinct foreign ownership declarations per operation','participant/stop')
        selected=self.observe(operation_id).get('request') or {}
        stable=('pid','start_id','boot_id','container_identity')
        def verify(value):
            if not isinstance(value,dict) or set(value)!={'identity','operation_id'} or not isinstance(value.get('identity'),dict):
                raise CoreError('input','Foreign proof requires stable identity and owner operation_id','participant/stop')
            owner_id=value['operation_id'];saved=value['identity']
            if (owner_id==operation_id or any(saved.get(k) is None for k in stable)
                    or type(saved.get('pid'))!=int):
                raise CoreError('scope','Foreign proof cannot reclassify the selected operation or an incomplete identity','participant/stop')
            owner=self.observe(owner_id);request=owner.get('request') or {};dispatch=owner.get('dispatch') or {}
            child=(owner.get('state') or {}).get('child') or {}
            if (not selected or not request or not dispatch or dispatch.get('manifest_digest')!=digest(request)
                    or dispatch.get('binding_digest')!=self.binding_digest
                    or request.get('experiment_id')==selected.get('experiment_id')
                    or request.get('request_digest')==selected.get('request_digest')
                    or any(child.get(k)!=saved.get(k) for k in stable)
                    or not child.get('cookie') or child.get('container_identity')!=self.binding['container_identity']):
                raise CoreError('scope','Foreign ownership proof is not another bound experiment original child','participant/stop',[owner_id])
            intent=load_json(self.path(owner_id)/'child-intent.json')
            if intent.get('operation_id')!=owner_id or intent.get('manifest_digest')!=digest(request) or intent.get('cookie')!=child['cookie']:
                raise CoreError('state_unknown','Owner child cookie/intent is not bound to its original manifest','participant/stop',[owner_id])
            if not _matches(child,identity(saved['pid'])):
                raise CoreError('state_unknown','Foreign ownership proof is no longer the same live owner child','participant/stop',[owner_id])
            return tuple(saved[k] for k in stable),{'operation_id':owner_id,'experiment_id':request['experiment_id'],
                'request_digest':request['request_digest'],'manifest_digest':digest(request),
                'identity':{k:child[k] for k in stable},'owner_cookie':child['cookie'],
                'owner_path':str(self.path(owner_id)),'binding_digest':self.binding_digest,
                'basis':'Same endpoint immutable manifest/dispatch/child-intent and current exact child identity/cookie; no ownership transfer or signal authority'}
        result={}
        # Saved declarations are rechecked, never permanent waivers. A stale
        # owner proof cannot block the separate terminal-identity proof path.
        for value in persisted:
            try:key,proof=verify(value)
            except CoreError:continue
            result[key]=proof
        for value in submitted or []:
            key,proof=verify(value);result[key]=proof
        for value in submitted or []:atomic_json(proof_dir/(digest(value).removeprefix('sha256:')+'.json'),value)
        return result

    def stop(self, operation_id, reason='', foreign_proofs=None):
        path = self.path(operation_id)
        path.mkdir(parents=True, exist_ok=True)
        self._foreign_proofs(operation_id,foreign_proofs)
        with file_lock(path / '.dispatch.lock'):
            if not (path / 'stop.json').exists():
                atomic_json(path / 'stop.json', {'operation_id': operation_id, 'storage_identity':self.storage_identity, 'reason': str(reason), 'at': time.time()})
        observed = self.observe(operation_id)
        dispatch = observed['dispatch']
        if dispatch:
            saved = dispatch.get('identity')
            now = identity(saved['pid']) if saved else None
            if saved and now.get('status') in ('absent', 'zombie'):
                try:
                    with file_lock(path / '.worker.lock', nonblocking=True):
                        state = load_json(path/'state.json') if (path/'state.json').exists() else {}
                        launch = load_json(path / 'child-intent.json') if (path / 'child-intent.json').exists() else None
                        if launch or state.get('child'):
                            cookie=launch.get('cookie') if launch else state['child'].get('cookie')
                            if (launch and (launch.get('operation_id')!=operation_id or launch.get('manifest_digest')!=digest(observed['request']))):
                                raise CoreError('state_unknown','Original child intent is not bound to operation manifest','participant/stop')
                            proof=stop_owned(state.get('child') or state.get('recovered_child_launch',{}).get('identity'),cookie,launch_intent=launch,spawned=_saved_child_spawn(path,state),no_submission=bool(observed.get('no_child_submission_proof')),
                                prior_foreign=state.get('cleanup',{}).get('foreign_observations',[]),
                                foreign_proofs=self._foreign_proofs(operation_id),
                                checkpoint=lambda fact:_save_cleanup(path,state,fact,pending=True))
                            _save_cleanup(path,state,proof,
                                status='stopped' if proof['released'] else 'unknown',recovered_by=identity(os.getpid()))
                        # Missing child-intent/state is not evidence that no child was submitted.
                        # A saved worker terminal proof remains valid; otherwise keep unknown.
                except CoreError as exc:
                    if exc.category != 'busy':
                        raise
        return self.observe(operation_id)

    def device_preflight(self, manifest, path):
        if manifest['kind'] not in ('sglang','vllm-ascend'):
            return
        env = dict(os.environ);env.update(manifest.get('env',{}))
        binary = shutil.which('npu-smi',path=env.get('PATH'))
        if not binary:
            raise CoreError('environment', 'npu-smi unavailable before selected-device dispatch', 'participant/start')
        done = subprocess.run([binary,'info'],capture_output=True,text=True,timeout=20,env=env)
        facts = {'node':self.binding['node'],'container':self.binding['container'],
                 'operation_id':manifest['operation_id'],'manifest_digest':digest(manifest),
                 'argv':[binary,'info'],'returncode':done.returncode,'stdout':done.stdout,'stderr':done.stderr,
                 'observed_at':time.time(),'selected_devices':manifest.get('devices',[])}
        atomic_json(path/'device-preflight.json',facts)
        if done.returncode:
            raise CoreError('environment', 'Selected-device observation command failed', 'participant/start', [str(path/'device-preflight.json')])
        from .layout import device_preflight_text
        try:
            facts['interpretation'] = device_preflight_text(done.stdout,manifest['devices'])
        except CoreError as exc:
            facts['error'] = exc.as_dict();atomic_json(path/'device-preflight.json',facts);raise
        atomic_json(path/'device-preflight.json',facts)

    def inspect(self, payload):
        kind = payload.get('kind')
        if kind == 'profiling':
            from .profile_backend import inspect_profiling
            return inspect_profiling(self, payload.get('operation_id'))
        facts = {'node': self.binding['node'], 'container': self.binding['container'],
                 'observed_at': time.time(), 'python_executable': sys.executable, 'model': None,
                 'limitations': ['Read-only local observation; visibility is not ownership or an external scheduler reservation.']}
        model = payload.get('model_path')
        if model:
            if model not in self.binding['allowed_models']:
                raise CoreError('scope', 'Model outside endpoint task', 'participant/inspect')
            config = Path(model) / 'config.json'
            facts['model'] = {'path': model, 'config': load_json(config), 'config_sha256': _hash_file(config)}
        if kind in ('sglang','vllm-ascend','router'):
            if kind not in self.binding['allowed_kinds']:
                raise CoreError('scope', 'Inspection kind outside endpoint task', 'participant/inspect')
            module = payload.get('module') or {'sglang':'sglang.launch_server','vllm-ascend':'vllm.entrypoints.cli.main','router':'sglang_router.launch_router'}[kind]
            if module not in MODULES[kind]:
                raise CoreError('scope', 'Parser module outside adapter entrypoints', 'participant/inspect')
            argv = [sys.executable, '-m', module, '--help']
            if kind == 'vllm-ascend':
                import importlib.metadata
                facts['vllm_ascend_version'] = importlib.metadata.version('vllm-ascend')
                argv = [sys.executable, '-m', module, 'serve', '--help=all']
            elif module == 'agent_tuner.vllm_ascend':
                bound = self.binding.get('vllm_router_script') or {}
                argv = [sys.executable, '-m', module, bound['path'], bound['sha256'], '--help']
            try:
                done = subprocess.run(argv, capture_output=True, text=True, timeout=60)
                facts['parser'] = {'argv': argv, 'returncode': done.returncode, 'stdout': done.stdout,
                                   'stderr': done.stderr, 'flags': sorted(set(re.findall(r'--[A-Za-z0-9][A-Za-z0-9-]*', done.stdout)))}
            except (OSError,subprocess.TimeoutExpired) as exc:
                facts['parser'] = {'argv': argv, 'status': 'unknown', 'error': type(exc).__name__ + ': ' + str(exc)}
            binary = shutil.which('npu-smi')
            if binary:
                try:
                    done = subprocess.run([binary,'info'],capture_output=True,text=True,timeout=15)
                    facts['devices'] = {'argv':[binary,'info'],'returncode':done.returncode,'stdout':done.stdout,'stderr':done.stderr}
                except (OSError,subprocess.TimeoutExpired) as exc:
                    facts['devices'] = {'status':'unknown','error':type(exc).__name__ + ': ' + str(exc)}
            else:
                facts['devices'] = {'status':'unknown','fact':'npu-smi executable is unavailable'}
        target = self.root / 'inspections' / (str(time.time_ns()) + '.json')
        atomic_json(target,facts)
        return {**facts,'fact_path':str(target),'fact_digest':digest(facts)}

    def ready(self, operation_id, url, model_path=None, expected_model_name=None):
        observed = self.observe(operation_id)
        manifest = observed.get('request') or {}
        if manifest.get('kind')=='memfabric_store':
            from .dependency import ready
            return ready(self,operation_id,url,observed)
        router = manifest.get('kind') == 'router' or (manifest.get('kind') == 'synthetic' and manifest.get('role') == 'router' and 'synthetic' in self.binding['allowed_kinds'])
        accepted_kind = manifest.get('kind') in ('sglang','vllm-ascend') or (manifest.get('kind') == 'synthetic' and 'synthetic' in self.binding['allowed_kinds'])
        expected_name = expected_model_name or model_path
        if router:
            if not isinstance(expected_name, str) or not expected_name:
                raise CoreError('input', 'Router readiness requires expected_model_name', 'participant/ready')
        elif not accepted_kind or manifest.get('model_path') != model_path or model_path not in self.binding['allowed_models']:
            raise CoreError('scope', 'Readiness requires original bound model operation', 'participant/ready')
        parsed = urlsplit(url)
        if parsed.scheme != 'http' or parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in ('','/'):
            raise CoreError('scope', 'Expected a local plain HTTP base endpoint', 'participant/ready')
        # The producer, not a remote PID observer, proves local socket ownership.
        import fcntl, struct
        addresses = {'127.0.0.1', 'localhost', '::1'}
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            for _, name in socket.if_nameindex():
                try:
                    packed = fcntl.ioctl(probe.fileno(), 0x8915, struct.pack('256s', name[:15].encode()))
                    addresses.add(socket.inet_ntoa(packed[20:24]))
                except OSError:
                    pass
        if parsed.hostname not in addresses:
            raise CoreError('scope', 'Readiness endpoint is not on this producer', 'participant/ready')
        flags = manifest['argv'];port = None
        for index, value in enumerate(flags):
            if value == '--port' and index + 1 < len(flags):port = int(flags[index+1])
            elif value.startswith('--port='):port = int(value.split('=',1)[1])
        if parsed.port != port or port is None:
            raise CoreError('scope', 'Readiness port differs from original participant argv', 'participant/ready')
        saved = (observed.get('state') or {}).get('child')
        if not saved or not _matches(saved, identity(saved['pid'])):
            return {'ready': False, 'operation_id': operation_id, 'fact': 'Original child is absent, unknown or differs', 'observation': observed}
        from .runtime import _server_ready, _owned_listener
        if router:
            before = _owned_listener(url, saved['cookie'])
            if not before:
                proof = None
            else:
                metadata = {'endpoint':'/v1/models','method':'GET','expected_model_name':expected_name,
                            'generates_inference':False,'observed_at':time.time()}
                try:
                    opener = build_opener(ProxyHandler({}))
                    with opener.open(Request(url.rstrip('/') + '/v1/models',method='GET'),timeout=2) as response:
                        raw = response.read(256*1024+1);metadata['http_status']=response.status
                    metadata['response_body']=raw[:256*1024].decode('utf-8',errors='replace')
                    metadata['truncated']=len(raw)>256*1024
                    info = json.loads(raw) if not metadata['truncated'] else None
                    names = [item.get('id') for item in info.get('data',[]) if isinstance(item,dict)] if isinstance(info,dict) else []
                    after = _owned_listener(url,saved['cookie'])
                    proof = {'model_metadata':info,'listener_ownership':after,'readiness':metadata,
                             'meaning':'Owned router and model metadata only; no logical PD request/transfer proved.'} if expected_name in names and before==after else None
                except HTTPError as exc:
                    metadata.update(http_status=exc.code,response_body=exc.read(256*1024).decode('utf-8',errors='replace'))
                    atomic_json(self.path(operation_id)/'router-metadata.json',metadata)
                    raise CoreError('adapter_gap', 'Router lacks the selected no-generation /v1/models metadata path (HTTP '+str(exc.code)+')', 'participant/ready') from None
                except (OSError,ValueError,TimeoutError) as exc:
                    metadata['error']=type(exc).__name__+': '+str(exc);proof=None
                atomic_json(self.path(operation_id)/'router-metadata.json',metadata)
        elif manifest.get('kind') == 'vllm-ascend':
            from .runtime import _vllm_ready
            proof = _vllm_ready(url.rstrip('/'), model_path, expected_model_name or model_path, saved['cookie'])
        else:
            proof = _server_ready(url.rstrip('/'), model_path, saved['cookie'])
        value = {'operation_id': operation_id, 'manifest_digest': digest(manifest), 'ready': bool(proof),
                 'proof': proof, 'source': self.source(self.path(operation_id), 'ready-proof.json'),
                 'observed_at': time.time(), 'generates_inference': False,
                 'verification_type': 'synthetic_process' if manifest['kind'] == 'synthetic' else 'target_environment_unreviewed'}
        path = self.path(operation_id)
        atomic_json(path / 'readiness' / (str(time.time_ns()) + '.json'), value)
        atomic_json(path / 'ready-proof.json', value)
        if proof:
            atomic_json(path / 'server-info.json', proof.get('server_info', {}))
        return value

    def finalize(self, operation_id):
        path = self.path(operation_id)
        with file_lock(path / '.finalize.lock', nonblocking=True):
            observed = self.observe(operation_id)
            manifest = observed.get('request') or {}
            if manifest.get('kind') != 'measurement':
                raise CoreError('adapter_gap', 'Finalize only derives a terminal original measurement', 'participant/finalize')
            context_path = _safe(path, 'measurement-context.json')
            expected_text = manifest.get('input_files',{}).get('measurement-context.json')
            if expected_text is None or context_path.read_bytes() != expected_text.encode('utf-8'):
                raise CoreError('evidence', 'Original measurement context differs from frozen input', 'participant/finalize')
            context_value = load_json(context_path)
            expected_binding = {'schema':2,'experiment_id':manifest['experiment_id'],'request_digest':manifest['request_digest'],
                                'operation_id':operation_id,'deadline':manifest['deadline']}
            if any(context_value.get(k)!=v for k,v in expected_binding.items()):
                raise CoreError('evidence', 'Measurement context identity differs from participant manifest', 'participant/finalize')
            expected_binding['context_digest'] = digest({k:v for k,v in context_value.items() if not k.startswith('_')})
            result_path = path / 'measurement-result.json'
            if result_path.exists():
                result = load_json(result_path)
                if any(result.get(k)!=v for k,v in expected_binding.items()):
                    raise CoreError('evidence', 'Saved measurement result belongs to another context', 'participant/finalize')
                return {'operation_id': operation_id, 'status': 'saved_result', 'result': result}
            if (path / 'finalize-result.json').exists():
                return load_json(path / 'finalize-result.json')
            if (path / 'finalize-intent.json').exists():
                raise CoreError('state_unknown', 'Original offline finalizer has an unresolved intent; no replay', 'participant/finalize')
            if observed.get('resource_state') != 'released':
                raise CoreError('state_unknown', 'Original measurement executor has not proven release', 'participant/finalize')
            for key in ('worker_observation','child_observation'):
                current = observed.get(key)
                if current and current.get('status') not in ('absent','zombie'):
                    raise CoreError('busy' if current.get('status') == 'running' else 'state_unknown',
                                    'Original measurement process is live or unknown', 'participant/finalize')
            with file_lock(path / '.worker.lock', nonblocking=True):
                expected = manifest.get('input_files',{}).get('measurement-context.json')
                context = _safe(path, 'measurement-context.json')
                if expected is None or context.read_bytes() != expected.encode('utf-8'):
                    raise CoreError('evidence', 'Original measurement context differs from frozen input', 'participant/finalize')
                source = manifest.get('source_binding')
                if not source:
                    raise CoreError('evidence', 'No original measurement implementation binding', 'participant/finalize')
                self._validate_source(source)
                atomic_json(path / 'finalize-intent.json', {'operation_id': operation_id,
                            'manifest_digest': digest(manifest), 'context_sha256': _hash_file(context),
                            'source_binding': source, 'intent': 'offline_recover_only', 'at': time.time()})
                env = dict(os.environ)
                prefix = source.get('snapshot_path', source.get('path'))
                env['PYTHONPATH'] = prefix + (os.pathsep + env['PYTHONPATH'] if env.get('PYTHONPATH') else '')
                argv = [sys.executable, '-B', '-m', 'agent_tuner.measurement', '--context-file', str(context),
                        '--reconcile-context', 'recover']
                with (path / 'finalize.stdout.log').open('wb') as out, (path / 'finalize.stderr.log').open('wb') as err:
                    completed = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=out, stderr=err,
                                               cwd=str(path), env=env, timeout=30)
                try:
                    result = json.loads((path / 'finalize.stdout.log').read_text())
                except ValueError:
                    result = None
                value = {'operation_id': operation_id, 'status': 'finalized' if completed.returncode == 0 else 'unknown',
                         'returncode': completed.returncode, 'result': result, 'source_binding': source,
                         'at': time.time(), 'limitation': 'Offline original-source derivation only; no request or Profile replay.'}
                atomic_json(path / 'finalize-result.json', value)
                return value

    def _validate_source(self, source):
        source_path = Path(source.get('snapshot_path', source.get('path', ''))).resolve()
        if not source_path.is_relative_to(self.root):
            raise CoreError('scope', 'Source must persist within endpoint root', 'participant/submit')
        if 'snapshot_path' in source:
            return verify_source(source)
        if not isinstance(source.get('files'), dict) or not source['files']:
            raise CoreError('evidence', 'Frozen source manifest incomplete', 'participant/submit')
        actual_python = {p.relative_to(source_path).as_posix() for p in source_path.rglob('*.py')}
        if actual_python != {name for name in source['files'] if name.endswith('.py')}:
            raise CoreError('evidence', 'Frozen participant Python file set changed', 'participant/submit')
        for relative, expected in source['files'].items():
            file = _safe(source_path, relative)
            expected = expected.get('sha256') if isinstance(expected, dict) else expected
            if _hash_file(file) != expected:
                raise CoreError('evidence', 'Frozen source bytes differ', 'participant/submit')
        return source

    def _roots(self, operation_id):
        path = self.path(operation_id)
        self.observe(operation_id)
        roots = [('', path)]
        if (path / 'request.json').exists():
            manifest = load_json(path / 'request.json')
            for index, relative in enumerate(manifest.get('artifact_dirs', [])):
                roots.append(('external-artifacts/' + str(index) + '/', self.root / relative))
        return roots

    def _original(self, operation_id, relative):
        for prefix, base in reversed(self._roots(operation_id)):
            if relative.startswith(prefix):
                return _safe(base, relative[len(prefix):])
        raise CoreError('scope', 'Original is outside operation roots', 'participant/read')

    def artifacts(self, operation_id, root=None, prefix='', cursor=None, limit=512):
        path=self.path(operation_id);roots=self._roots(operation_id)
        if (type(limit)!=int or not 1<=limit<=512 or not isinstance(prefix,str)
                or '..' in Path(prefix).parts or Path(prefix).is_absolute()
                or (cursor is not None and not isinstance(cursor,str))):
            raise CoreError('input','Inventory requires relative prefix, lexical cursor and 1..512 page size','participant/artifacts')
        selected=roots
        if root is not None:
            selected=[(name,base) for name,base in roots if root==name or root==str(base) or (root=='operation' and name=='')]
            if len(selected)!=1:raise CoreError('scope','Inventory root is not one original registered operation/artifact root','participant/artifacts')
        entries=[]
        for name,base in selected:
            if not base.is_dir() or base.is_symlink():continue
            for file in base.rglob('*'):
                if not file.is_file() or file.is_symlink() or file.name.endswith('.lock'):continue
                relative=file.relative_to(base).as_posix();virtual=name+relative
                if not virtual.startswith(prefix) or (cursor is not None and virtual<=cursor):continue
                entries.append((virtual,base,relative))
        entries.sort(key=lambda row:row[0]);page=entries[:limit];files=[];hashed=0
        for virtual,base,relative in page:
            file=_safe(base,relative);stat=file.stat();sha=None;version=None;status='saved'
            if stat.st_size<=64*1024*1024 and hashed+stat.st_size<=256*1024*1024:
                try:
                    from .file_snapshot import read_file_snapshot
                    snapshot=read_file_snapshot(file,0,1,full_digest=True)
                    sha=snapshot['sha256'];version=snapshot['read_version'];hashed+=snapshot['total_bytes']
                except CoreError as exc:
                    if exc.category!='evidence_changing':raise
                    status='changing'
            after=file.stat()
            if (stat.st_ino,stat.st_size,stat.st_mtime_ns,stat.st_ctime_ns)!=(after.st_ino,after.st_size,after.st_mtime_ns,after.st_ctime_ns):status='changing';sha=None
            source={**self.source(path,virtual),'path':str(file)}
            files.append({'path':virtual,'bytes':after.st_size,'sha256':sha,'read_version':version,'status':status,
                          'source':source,'storage':{'node':self.binding['node'],'container':self.binding['container'],'path':str(file)},
                          'hash_status':'computed' if sha else 'not_computed_in_this_page'})
        more=len(entries)>limit
        return {'operation_id':operation_id,'binding_digest':self.binding_digest,'storage_identity':self.storage_identity,'files':files,
                'query':{'root':root,'prefix':prefix,'cursor':cursor,'limit':limit},
                'next_cursor':files[-1]['path'] if more and files else None,'truncated':more,
                'artifact_roots':[{'prefix':name,'path':str(base),'source':{**self.source(path,name or '.'),'path':str(base)},
                                  'read_method':'Participant read by operation_id and virtual path; source-container tools may stream this exact bound directory',
                                  'storage_identity':self.storage_identity} for name,base in roots],
                'limitations':['One page <=512 files; no total analysis/inventory item cap. Prefix/root filtering and cursor continue discovery.',
                               'Inventory observes a potentially changing directory, not a transactional directory snapshot; retention and diagnostic sufficiency are separate.',
                               'Per-page hash budget <=64MiB/file and256MiB; large originals remain normal source-container inputs.']}

    def read(self, operation_id, file, offset=0, limit=16000, expected_sha256=None, expected_read_version=None, full_digest=None, read_timeout_seconds=None):
        """Read an original with an optional relative, monotonic IO budget.

        This source-only budget changes no operation deadline or control authority; it excludes network time.
        Checkpoints cannot cancel an in-flight filesystem read or detect a
        remote user cancel; at most one blocking read can overrun this budget.
        """
        if type(offset)!=int or offset<0 or type(limit)!=int or not 1<=limit<=MAX_READ or (full_digest is not None and type(full_digest)!=bool):
            raise CoreError('input','Expected offset>=0,1<=limit<=1048576 and optional boolean full_digest','participant/read')
        checkpoint=None
        if read_timeout_seconds is not None:
            if (isinstance(read_timeout_seconds,bool) or not isinstance(read_timeout_seconds,(int,float))
                    or not 0<read_timeout_seconds<=60 or not _finite(read_timeout_seconds)):
                raise CoreError('input','read_timeout_seconds must be finite and in (0,60]','participant/read')
            read_started=time.monotonic()
            read_deadline=read_started+read_timeout_seconds
            def checkpoint(*, acknowledgement=False):
                observed_monotonic=time.monotonic()
                if observed_monotonic>=read_deadline:
                    raise CoreError('read_timeout','Source read exceeded its caller budget; no complete original/digest returned','participant/read')
                if acknowledgement:
                    return {'requested_seconds':read_timeout_seconds,'enforced':True,
                            'io_elapsed_seconds':observed_monotonic-read_started}
            checkpoint()
        path=self.path(operation_id);target=self._original(operation_id,file)
        if checkpoint is not None:checkpoint()
        from .file_snapshot import read_file_snapshot
        compute=(target.stat().st_size<=64*1024*1024 or expected_sha256 is not None) if full_digest is None else full_digest
        snapshot=read_file_snapshot(target,offset,limit,expected_sha256=expected_sha256,
                                    full_digest=compute,expected_read_version=expected_read_version,checkpoint=checkpoint)
        data=snapshot.pop('raw')
        try:content,encoding=data.decode('utf-8'),'utf-8'
        except UnicodeDecodeError:content,encoding=base64.b64encode(data).decode(),'base64'
        reply={**snapshot,'operation_id':operation_id,'path':file,'storage_identity':self.storage_identity,
                'source':{**self.source(path,file),'path':str(target)},'content':content,'encoding':encoding}
        if checkpoint is not None:reply['read_budget']=checkpoint(acknowledgement=True)
        return reply

    def space(self, path=None, operation_id=None):
        original = Path(path or self.root)
        target = original.resolve()
        if not target.is_relative_to(self.root) or not target.is_dir():
            raise CoreError('scope', 'Space observation limited to existing endpoint directories', 'participant/space')
        cursor = original
        while cursor != self.root and cursor != cursor.parent:
            if cursor.is_symlink():
                raise CoreError('scope', 'Symlink output directory rejected', 'participant/space')
            cursor = cursor.parent
        if operation_id is not None:
            allowed = [base.resolve() for _, base in self._roots(operation_id)]
            if not any(target.is_relative_to(base) for base in allowed):
                raise CoreError('scope', 'Output directory is not bound to this operation', 'participant/space')
        probe = target / ('.participant-space-' + secrets.token_hex(8))
        try:
            with probe.open('xb') as stream:
                stream.write(b'writable'); stream.flush(); os.fsync(stream.fileno())
            writable = True
        finally:
            probe.unlink(missing_ok=True)
        usage = shutil.disk_usage(target)
        return {'operation_id': operation_id, 'node': self.binding['node'], 'container': self.binding['container'], 'path': str(target),
                'free_bytes': usage.free, 'writable': writable, 'observed_at': time.time()}


def worker(root, operation_id):
    store = ParticipantStore(root)
    path = store.path(operation_id)
    with file_lock(path / '.worker.lock', nonblocking=True):
        manifest = load_json(path / 'request.json')
        dispatch = None
        for _ in range(200):
            dispatch = load_json(path / 'dispatch.json')
            saved = dispatch.get('identity')
            if saved and _matches(saved, identity(os.getpid())):
                break
            time.sleep(.025)
        else:
            raise CoreError('state_unknown', 'No durable worker ownership grant', 'participant/worker')
        source = load_json(path / 'executor-source.json')
        verify_source(source)
        if Path(__file__).resolve() != Path(source['snapshot_path']) / 'agent_tuner' / 'participant.py':
            raise CoreError('state_unknown', 'Worker is not executing original snapshot', 'participant/worker')
        if digest(manifest) != dispatch['manifest_digest'] or store.binding_digest != dispatch['binding_digest']:
            raise CoreError('state_unknown', 'Original participant binding changed', 'participant/worker')
        if (path / 'child-intent.json').exists():
            raise CoreError('state_unknown', 'Original child intent exists; no launch replay', 'participant/worker')
        state = {'operation_id': operation_id, 'manifest_digest': digest(manifest), 'status': 'starting',
                 'deadline': manifest['deadline'], 'resource_state': 'held', 'worker': identity(os.getpid()),
                 'executor_source': source, 'updated_at': time.time()}
        atomic_json(path / 'state.json', state)
        child = None
        cookie = None
        try:
            if (path / 'stop.json').exists() or _remaining(manifest,dispatch)<=0:
                state['status'] = 'stopped'
                return
            store._validate(manifest, path)
            store.device_preflight(manifest, path)
            from .candidate_identity import witness
            witness(manifest,path)
            timeout = shutil.which('timeout')
            if not timeout:
                raise CoreError('environment', 'GNU timeout required for independent child deadline', 'participant/worker')
            cookie = secrets.token_hex(24)
            env = dict(os.environ)
            env.update(manifest.get('env', {}))
            env['AIT_EXPERIMENT_COOKIE'] = cookie
            env['ASCEND_RT_VISIBLE_DEVICES'] = ','.join(map(str, manifest.get('devices', [])))
            selected_source = manifest.get('source_binding')
            if selected_source:
                prefix = selected_source.get('snapshot_path', selected_source.get('path'))
                env['PYTHONPATH'] = prefix + (os.pathsep + env['PYTHONPATH'] if env.get('PYTHONPATH') else '')
            remaining = _remaining(manifest,dispatch)
            if remaining<=0:
                state['status']='deadline';return
            state['effective_timeout_seconds']=remaining
            state['coordinator_deadline']=manifest.get('coordinator_deadline')
            state['dispatch_clock']={k:dispatch.get(k) for k in ('received_at','received_monotonic','received_boot_id')}
            argv = [timeout, '--signal=TERM', '--kill-after=2', str(max(.01, remaining)) + 's'] + manifest['argv']
            atomic_json(path / 'child-intent.json', {'operation_id': operation_id, 'manifest_digest': digest(manifest),
                        'cookie': cookie, 'argv': argv, 'deadline': manifest['deadline'], 'at': time.time()})
            if (path / 'stop.json').exists() or _remaining(manifest,dispatch)<=0:
                atomic_json(path/'child-not-submitted.json',{
                    'operation_id':operation_id,'manifest_digest':digest(manifest),
                    'child_intent_digest':digest(load_json(path/'child-intent.json')),
                    'worker':state['worker'],'source_digest':source['source_digest'],
                    'reason':'cancelled_before_popen','at':time.time()})
                state['status'] = 'stopped'
                return
            with (path / 'stdout.log').open('ab', buffering=0) as out, (path / 'stderr.log').open('ab', buffering=0) as err:
                child = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=out, stderr=err,
                                         cwd=manifest.get('cwd', str(path)), env=env, start_new_session=True, close_fds=True)
            launch=load_json(path/'child-intent.json')
            spawned={'pid':child.pid,'child_intent_digest':digest(launch),
                     'popen_returned_at':time.time(),'observation':None}
            state['child_spawn']=spawned
            atomic_json(path/'child-spawn.json',spawned)
            atomic_json(path/'state.json',state)
            def checkpoint_child(current):
                stable=('pid','start_id','boot_id','container_identity')
                if spawned['observation'] is None or (
                        not all(spawned['observation'].get(k) is not None for k in stable)
                        and all(current.get(k) is not None for k in stable)):
                    spawned['observation']=current
                    atomic_json(path/'child-spawn.json',spawned)
                    atomic_json(path/'state.json',state)
            observed = _await_child_identity(child,cookie,lambda:_remaining(manifest,dispatch),
                        checkpoint_child,stopped=lambda:(path/'stop.json').exists())
            spawned.update(observation=observed,verified_at=time.time())
            atomic_json(path/'child-spawn.json',spawned)
            state.update(status='running', child=observed, submitted_at=time.time(), updated_at=time.time())
            atomic_json(path / 'state.json', state)
            while child.poll() is None and _remaining(manifest,dispatch)>0 and not (path / 'stop.json').exists():
                time.sleep(.05)
            if manifest['kind']=='measurement' and (path/'stop.json').exists() and child.poll() is None:
                # The original context reads this same stop file. Let it cancel
                # requests and flush Profile before signalling the timeout group.
                until_mono=time.monotonic()+min(max(0.,_remaining(manifest,dispatch)),manifest.get('stop_grace_seconds',60.))
                until=time.time()+max(0.,until_mono-time.monotonic())
                state.update(cooperative_stop_until=until,updated_at=time.time())
                atomic_json(path/'state.json',state)
                while child.poll() is None and time.monotonic()<until_mono:
                    time.sleep(.05)
            state['status'] = 'stopped' if (path / 'stop.json').exists() else 'deadline' if _remaining(manifest,dispatch)<=0 else 'exited'
            state['returncode'] = child.poll()
        except Exception as exc:
            state.update(status='unknown' if isinstance(exc, CoreError) and exc.category == 'state_unknown' else 'failed',
                         error=exc.as_dict() if isinstance(exc, CoreError) else {'type': type(exc).__name__, 'fact': str(exc)})
        finally:
            previous=load_json(path/'state.json') if (path/'state.json').exists() else {}
            launch=load_json(path/'child-intent.json') if (path/'child-intent.json').exists() else None
            proof = stop_owned(state.get('child'), cookie,launch_intent=launch,spawned=_saved_child_spawn(path,state),
                child_poll=child.poll if child is not None else None,
                no_submission=bool(_no_submission_proof(path,manifest,dispatch,state,launch)),
                prior_foreign=previous.get('cleanup',{}).get('foreign_observations',[]),
                foreign_proofs=store._foreign_proofs(operation_id),
                checkpoint=lambda fact:_save_cleanup(path,state,fact,pending=True)) if cookie else {'released': True, 'method': 'No child submission'}
            if child:
                try:
                    child.wait(timeout=3)
                    state['returncode'] = child.returncode
                except subprocess.TimeoutExpired:
                    pass
            if not proof['released']:state['status']='unknown'
            _save_cleanup(path,state,proof)


class ParticipantClient:
    """Bounded transport. Lost responses are never automatically retried."""
    def __init__(self, endpoint, token_file, timeout=10., expected_storage_identity=None):
        parsed = urlsplit(endpoint)
        if parsed.scheme != 'http' or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in ('','/'):
            raise CoreError('scope', 'Participant endpoint must be a credential-free task HTTP base URL', 'participant/connect')
        self.endpoint = endpoint.rstrip('/')
        self._opener = build_opener(ProxyHandler({}))
        self.token_file = Path(token_file)
        self.timeout = timeout
        self.storage_identity = expected_storage_identity

    def call(self, action, payload=None):
        requested_read_budget=payload.get('read_timeout_seconds') if action=='read' and payload is not None else None
        if requested_read_budget is not None:
            if (type(requested_read_budget) not in (int,float)
                    or not 0<requested_read_budget<=60 or not _finite(requested_read_budget)):
                raise CoreError('input','read_timeout_seconds must be finite and in (0,60]','participant/read')
        if action!='binding' and self.storage_identity is None:
            self.call('binding')
        if payload is not None:
            payload={**payload}
            if self.storage_identity is not None:payload['_storage_identity']=self.storage_identity
        try:token = self.token_file.read_text().strip()
        except (OSError,UnicodeError):
            raise CoreError('environment','Participant capability is unavailable or unreadable','participant/'+action,
                            [str(self.token_file)]) from None
        req = Request(self.endpoint + '/' + action, data=None if payload is None else canonical(payload),
                      headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'},
                      method='GET' if payload is None else 'POST')
        try:
            try:response = self._opener.open(req, timeout=self.timeout)
            except HTTPError as exc:response = exc
            with response:
                http_status = getattr(response,'status',None)
                reply = json.load(response)
        except (ValueError,UnicodeError):
            raise CoreError('transport_unknown','Participant HTTP response was not structured','participant/'+action) from None
        except (OSError,URLError,TimeoutError,HTTPException):
            raise CoreError('transport_unknown','Participant did not return a complete response; observe original operation before submission','participant/'+action) from None
        if not isinstance(reply,dict):
            raise CoreError('transport_unknown','Participant HTTP response was not an object','participant/'+action)
        if 'error' in reply:
            err = reply['error']
            if not isinstance(err,dict):
                raise CoreError('transport_unknown','Participant HTTP error was not structured','participant/'+action)
            raise CoreError(err.get('category', 'participant_error'), err.get('fact', 'Participant failed'), err.get('affected_action', action), err.get('refs', []))
        if not isinstance(http_status,int) or not 200<=http_status<300:
            raise CoreError('transport_unknown','Participant returned HTTP '+str(http_status)+' without a structured error; original operation remains unconfirmed','participant/'+action)
        observed=reply.get('storage_identity')
        if not isinstance(observed,dict) or not observed.get('store_id'):
            raise CoreError('state_unknown','Endpoint lacks persistent storage identity; use original source for legacy roots','participant/'+action)
        if self.storage_identity is not None and observed!=self.storage_identity:
            raise CoreError('state_unknown','Endpoint address now resolves to different persistent operation storage','participant/'+action)
        if requested_read_budget is not None:
            acknowledgement=reply.get('read_budget')
            if not isinstance(acknowledgement,dict):
                raise CoreError('state_unknown','Participant did not confirm the requested source read budget; a legacy handler may have ignored it','participant/read')
            bound=acknowledgement.get('requested_seconds')
            elapsed=acknowledgement.get('io_elapsed_seconds')
            if (acknowledgement.get('enforced') is not True
                    or type(bound) not in (int,float) or not 0<bound<=60 or not _finite(bound)
                    or bound!=requested_read_budget
                    or type(elapsed) not in (int,float) or not 0<=elapsed<=requested_read_budget
                    or not _finite(elapsed)):
                raise CoreError('evidence','Source read budget acknowledgement differs from the request or exceeds its declared bound','participant/read')
        self.storage_identity=observed
        return reply



def _verified_endpoint_source(root, source):
    if not isinstance(source,dict) or not source.get('snapshot_path'):
        raise CoreError('state_unknown','Original endpoint source reference is incomplete','participant/serve')
    snapshots=root/'endpoint-sources';snapshot=Path(source['snapshot_path'])
    if snapshots.is_symlink() or not snapshot.resolve().is_relative_to(snapshots.resolve()):
        raise CoreError('evidence','Endpoint source is outside its original snapshot directory','participant/serve')
    verify_source(source)
    return source


def _original_endpoint_sources(root):
    """Only persisted store/accepted-operation references may repair a lost index."""
    metadata_path=root/'endpoint.json'
    if not metadata_path.exists():
        if any((root/name).exists() for name in ('operations','operation-receipts','server-handle.json','connection-history','.endpoint.lock')):
            raise CoreError('state_unknown','Original endpoint identity is missing from a used store','participant/serve')
        return []
    metadata=load_json(metadata_path)
    if metadata.get('schema')!=2 or not metadata.get('storage_identity'):
        raise CoreError('state_unknown','Original endpoint store identity is unavailable; use original compatible source','participant/serve')
    refs=[]
    if metadata.get('endpoint_source'):
        return [_verified_endpoint_source(root,metadata['endpoint_source'])]
    for operation in sorted((root/'operations').glob('*')):
        request_path=operation/'request.json'
        if request_path.is_symlink() or not request_path.is_file():continue
        request=load_json(request_path);reference=request.get('source_binding')
        if not reference:continue
        receipt_path=root/'operation-receipts'/operation.name
        dispatch_path=operation/'dispatch.json'
        receipts=[load_json(path) for path in (receipt_path,dispatch_path) if path.is_file() and not path.is_symlink()]
        if not any(receipt.get('operation_id')==request.get('operation_id')
                   and receipt.get('manifest_digest')==digest(request)
                   and receipt.get('storage_identity')==metadata['storage_identity'] for receipt in receipts):continue
        if request.get('storage_identity',metadata['storage_identity'])!=metadata['storage_identity']:continue
        # Child source_binding is not automatically the endpoint implementation.
        # The original worker's bound executor snapshot must identify the same
        # package content before this legacy reference can repair the endpoint.
        state_path=operation/'state.json'
        if state_path.is_symlink() or not state_path.is_file():continue
        state=load_json(state_path);executor=state.get('executor_source')
        if (state.get('operation_id')!=request.get('operation_id') or state.get('manifest_digest')!=digest(request)
                or not isinstance(executor,dict) or executor.get('source_digest')!=reference.get('source_digest')):continue
        verify_source(executor)
        refs.append(_verified_endpoint_source(root,reference))
    if len({digest(ref) for ref in refs})>1:
        raise CoreError('state_unknown','Accepted original operations disagree about endpoint source; no current-source substitution','participant/serve')
    return refs


def _load_or_create_endpoint_source(root, binding_file, token_file, reconnect_until):
    source_path=root/'endpoint-source.json';refs=_original_endpoint_sources(root)
    if reconnect_until is not None and not (root/'endpoint.json').exists():
        raise CoreError('state_unknown','Read/control reconnect requires the existing original endpoint store','participant/serve')
    if source_path.exists():
        if source_path.is_symlink():raise CoreError('evidence','Endpoint source index cannot be a symlink','participant/serve')
        source=_verified_endpoint_source(root,load_json(source_path))
        if refs and any(digest(ref)!=digest(source) for ref in refs):
            raise CoreError('state_unknown','Endpoint source index differs from original bound reference','participant/serve')
        return source
    if refs:
        # Restore only the index bytes from a checked original reference, never recapture.
        source=refs[0];atomic_json(source_path,source);return source
    if (root/'endpoint.json').exists():
        raise CoreError('state_unknown','Original endpoint-source index and bound reference are missing; current code cannot replace them','participant/serve')
    inputs={Path(binding_file).resolve(),Path(token_file).resolve()}
    if any(path.resolve() not in inputs for path in root.iterdir()):
        raise CoreError('state_unknown','Endpoint directory contains unbound prior material; use a fresh root or a verified original source reference','participant/serve')
    source=capture_source(root/'endpoint-sources');atomic_json(source_path,source);return source


def _server_source(root, binding_file, token_file, host, port, deadline, reconnect_until=None):
    """Run the HTTP server itself from retrievable original bytes, as the workers do."""
    root=Path(root).resolve()
    source_path = root / 'endpoint-source.json'
    source=_load_or_create_endpoint_source(root,binding_file,token_file,reconnect_until)
    marker = os.environ.get('AIT_PARTICIPANT_SERVER_SOURCE')
    if marker != str(source_path):
        env = dict(os.environ)
        env['AIT_PARTICIPANT_SERVER_SOURCE'] = str(source_path)
        env['PYTHONPATH'] = source['snapshot_path'] + (os.pathsep + env['PYTHONPATH'] if env.get('PYTHONPATH') else '')
        argv = [sys.executable, '-B', '-m', 'agent_tuner.participant', 'serve', '--root', str(root),
                '--binding', str(binding_file), '--token-file', str(token_file), '--host', host,
                '--port', str(port), '--deadline', str(deadline)]
        if reconnect_until is not None:argv+=['--reconnect-until',str(reconnect_until)]
        os.execvpe(sys.executable, argv, env)
    source = load_json(source_path)
    verify_source(source)
    if Path(__file__).resolve() != Path(source['snapshot_path']) / 'agent_tuner' / 'participant.py':
        raise CoreError('evidence', 'Endpoint server is not importing saved original source', 'participant/serve')
    return source


def serve(root, binding_file, token_file, host, port, deadline, reconnect_until=None):
    root = Path(root).resolve()
    root.mkdir(parents=True, exist_ok=True)
    source = _server_source(root, binding_file, token_file, host, port, deadline,reconnect_until)
    store = ParticipantStore.create(root, load_json(binding_file), deadline,reconnect_until,endpoint_source=source)
    secret_path = Path(token_file)
    if not secret_path.is_file() or secret_path.stat().st_mode & 0o077:
        raise CoreError('scope', 'Capability file must be private to current user (mode 0600)', 'participant/serve')
    token = secret_path.read_text().strip()
    if len(token) < 32:
        raise CoreError('input', 'Capability token is too short', 'participant/serve')

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def _reply(self, status, body):
            data = canonical(body)
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def _run(self):
            supplied = self.headers.get('Authorization', '')
            if not hmac.compare_digest(supplied, 'Bearer ' + token):
                self._reply(401, {'error': {'category': 'authorization', 'fact': 'Participant capability required'}})
                return
            try:
                route = urlsplit(self.path)
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 <= length <= MAX_BODY:
                    raise CoreError('input', 'HTTP body exceeds finite limit', 'participant')
                payload = json.loads(self.rfile.read(length)) if length else {k: v[-1] for k, v in parse_qs(route.query).items()}
                if not isinstance(payload, dict):
                    raise CoreError('input', 'HTTP payload must be an object', 'participant')
                action = route.path.strip('/')
                if action!='binding' and payload.pop('_storage_identity',None)!=store.storage_identity:
                    raise CoreError('state_unknown','Request does not bind original persistent operation storage','participant/'+action)
                if reconnect_until is not None and action in ('submit','input-stage'):
                    raise CoreError('scope','Reconnected channel permits original read/control only; no new input or launch','participant/'+action)
                if action in ('binding', 'inspect'):
                    sampled_epoch=time.time();sampled_monotonic=time.monotonic()
                    sampled_identity=identity(os.getpid())
                    reply = {'binding': store.binding, 'binding_digest': store.binding_digest,
                             'observed_identity': sampled_identity, 'deadline': store.endpoint['deadline'],
                             'connection_deadline':reconnect_until if reconnect_until is not None else deadline,
                             'reconnect_read_control_only':reconnect_until is not None,
                             'implementation_sha256': _hash_file(__file__), 'source_binding': source,
                             'source_files': {name: row['sha256'] for name,row in verify_source(source)['files'].items() if name.endswith('.py')},
                             'node_root': str(store.root), 'net_namespace': os.readlink('/proc/self/ns/net'),
                             'python_executable': sys.executable, 'python_executables': [sys.executable],
                             'observed_at': sampled_epoch, 'monotonic_at':sampled_monotonic,'boot_id':sampled_identity.get('boot_id')}
                    if action == 'inspect':
                        reply.update(store.inspect(payload))
                        reply['inspection_observed_at']=reply['observed_at']
                        reply['observed_at']=sampled_epoch
                elif action == 'input-stage':
                    from .staged_inputs import handle
                    reply=handle(store,action,payload)
                elif action == 'submit':
                    reply = store.submit(payload)
                elif action == 'observe':
                    reply = store.observe(payload['operation_id'])
                elif action == 'stop':
                    reply = store.stop(payload['operation_id'], payload.get('reason', ''), payload.get('foreign_proofs'))
                elif action == 'ready':
                    reply = store.ready(payload['operation_id'], payload['url'], payload.get('model_path'), payload.get('expected_model_name'))
                elif action == 'finalize':
                    reply = store.finalize(payload['operation_id'])
                elif action == 'read':
                    reply = store.read(payload['operation_id'], payload['file'], int(payload.get('offset', 0)),
                                       int(payload.get('limit', 16000)), payload.get('expected_sha256'),
                                       payload.get('expected_read_version'),payload.get('full_digest'),
                                       payload.get('read_timeout_seconds'))
                elif action == 'artifacts':
                    reply = store.artifacts(payload['operation_id'],payload.get('root'),payload.get('prefix',''),payload.get('cursor'),payload.get('limit',512))
                elif action == 'space':
                    reply = store.space(payload.get('path'), payload.get('operation_id'))
                else:
                    raise CoreError('input', 'Unknown participant operation', 'participant')
                self._reply(200, {**reply,'storage_identity':store.storage_identity})
            except CoreError as exc:
                self._reply(409, {'error': exc.as_dict()})
            except (KeyError, TypeError, ValueError) as exc:
                self._reply(400, {'error': {'category': 'input', 'fact': type(exc).__name__ + ': ' + str(exc)}})
            except Exception as exc:
                self._reply(500, {'error': {'category': 'state_unknown', 'fact': type(exc).__name__ + ': ' + str(exc)}})

        do_GET = _run
        do_POST = _run

    with ThreadingHTTPServer((host, port), Handler) as server:
        server.daemon_threads = True
        server.timeout = .2
        session={'identity': identity(os.getpid()), 'host': host,'port':server.server_port,
                 'deadline':deadline,'connection_deadline':reconnect_until if reconnect_until is not None else deadline,
                 'reconnect_read_control_only':reconnect_until is not None,'binding_digest':store.binding_digest,
                 'storage_identity':store.storage_identity,'at':time.time()}
        atomic_json(root/'connection-history'/(str(time.time_ns())+'.json'),session)
        atomic_json(root / 'server-handle.json',session)
        while time.time() < session['connection_deadline']:
            server.handle_request()


def main(argv=None):
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest='command', required=True)
    server = sub.add_parser('serve')
    for name in ('root', 'binding', 'token-file', 'host', 'port', 'deadline'):
        server.add_argument('--' + name, required=True, type=int if name == 'port' else float if name == 'deadline' else str)
    server.add_argument('--reconnect-until',type=float)
    run = sub.add_parser('worker')
    run.add_argument('--root', required=True)
    run.add_argument('--operation-id', required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == 'serve':
            serve(args.root, args.binding, args.token_file, args.host, args.port, args.deadline,args.reconnect_until)
        else:
            worker(args.root, args.operation_id)
    except CoreError as exc:
        print(json.dumps({'error': exc.as_dict()}, ensure_ascii=False))
        return 2
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
