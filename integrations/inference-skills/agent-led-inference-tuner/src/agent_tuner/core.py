"""Small shared registry; facts and budgets, never experiment selection.

Atomic records are authoritative. Registry binds request IDs to immutable requests.
All cooperating writers use one short flock; worker control uses a separate lock.
"""
from __future__ import annotations
import copy
import fcntl
import hashlib
import json
import math
import os
import secrets
import time
from contextlib import contextmanager
from pathlib import Path

SCHEMA = 1
ACCOUNT_DIMS = ("experiments", "requests", "profile_seconds", "wall_seconds")

class CoreError(RuntimeError):
    def __init__(self, category, fact, affected_action='operation', refs=None, details=None):
        self.category, self.fact, self.affected_action = category, fact, affected_action
        self.refs = refs or []
        self.details = details
        super().__init__(fact)
    def as_dict(self):
        value = {'category':self.category,'fact':self.fact,'affected_action':self.affected_action,'refs':self.refs}
        if self.details is not None:value['details'] = self.details
        return value

def canonical(value):
    return (json.dumps(value,sort_keys=True,separators=(',',':'),ensure_ascii=False,allow_nan=False)+'\n').encode()

def digest(value):
    return 'sha256:'+hashlib.sha256(canonical(value)).hexdigest()

def atomic_json(path, value):
    path=Path(path); path.parent.mkdir(parents=True,exist_ok=True)
    temporary=path.with_name('.'+path.name+'.'+secrets.token_hex(12)+'.tmp')
    try:
        with temporary.open('xb') as f:
            f.write(canonical(value));f.flush();os.fsync(f.fileno())
        os.replace(temporary,path)
        fd=os.open(path.parent,os.O_RDONLY|os.O_DIRECTORY)
        try:os.fsync(fd)
        finally:os.close(fd)
    finally:temporary.unlink(missing_ok=True)

def load_json(path):
    path=Path(path)
    try:
        def pairs(items):
            out={}
            for k,v in items:
                if k in out:raise ValueError('duplicate JSON key: '+k)
                out[k]=v
            return out
        with path.open() as f:
            return json.load(f,object_pairs_hook=pairs,parse_constant=lambda x: (_ for _ in ()).throw(ValueError('nonfinite '+x)))
    except (OSError,ValueError) as exc:
        raise CoreError('state_unknown',f'Cannot read valid state {path}: {exc}','read/recovery',[str(path)]) from exc

def identity(pid):
    pid=int(pid);p=Path('/proc')/str(pid)
    try:
        s=(p/'stat').read_text();fields=s[s.rfind(')')+2:].split()
        namespaces={k:os.readlink(p/'ns'/k) for k in ('pid','mnt')}
        cgroup=(p/'cgroup').read_text()
        boot=Path('/proc/sys/kernel/random/boot_id').read_text().strip()
        try:
            cookie=next((x.split(b'=',1)[1].decode() for x in (p/'environ').read_bytes().split(b'\0') if x.startswith(b'AIT_EXPERIMENT_COOKIE=')),None)
        except PermissionError:cookie=None
        return {'pid':pid,'start_id':fields[19],'boot_id':boot,'status':'zombie' if fields[0] in ('Z','X','x') else 'running','process_group_id':int(fields[2]),'session_id':int(fields[3]),'container_identity':digest({'namespaces':namespaces,'cgroup':cgroup}),'cookie':cookie}
    except (FileNotFoundError,ProcessLookupError):return {'pid':pid,'status':'absent'}
    except (OSError,ValueError,IndexError) as exc:return {'pid':pid,'status':'unknown','detail':str(exc)}

def same_process(saved):
    if not saved or 'pid' not in saved:return False
    now=identity(saved['pid'])
    keys=('pid','start_id','boot_id','container_identity')
    return now.get('status')=='running' and all(now.get(k)==saved.get(k) for k in keys) and (not saved.get('cookie') or now.get('cookie')==saved['cookie'])

@contextmanager
def file_lock(path, nonblocking=False):
    path=Path(path);path.parent.mkdir(parents=True,exist_ok=True)
    with path.open('a+b') as f:
        try:fcntl.flock(f,fcntl.LOCK_EX|(fcntl.LOCK_NB if nonblocking else 0))
        except BlockingIOError as exc:raise CoreError('busy','Another worker owns this lock','control',[str(path)]) from exc
        try:yield f
        finally:fcntl.flock(f,fcntl.LOCK_UN)

def _validate_budget_assignment(task):
    limits=task.get('limits',{})
    if not isinstance(limits,dict) or set(limits)-set(ACCOUNT_DIMS):raise CoreError('input','Unsupported task budget dimension','init/reserve')
    for key,value in limits.items():
        if isinstance(value,bool) or not isinstance(value,(int,float)) or not math.isfinite(value) or value<0:raise CoreError('input','Task limits must be finite nonnegative numbers when supplied: '+key,'init/reserve')
    fixed=task.get('fixed_user_limits')
    if fixed is not None:
        if not isinstance(fixed,dict) or set(fixed)-set(limits):raise CoreError('input','fixed_user_limits must name existing budget dimensions','init/reserve')
        for key,cap in fixed.items():
            if isinstance(cap,bool) or not isinstance(cap,(int,float)) or not math.isfinite(cap) or cap<0:raise CoreError('input','Invalid fixed user budget limit '+key,'init/reserve')
            if limits[key]>cap:raise CoreError('scope','Allocation exceeds fixed user limit '+key,'init/reserve')
    revision=task.get('budget_revision')
    if revision is None:return
    if not isinstance(revision,dict) or revision.get('authorization_reference')!=task['scope_source']['reference'] or revision.get('authority_kind') not in ('delegated_finite_integration_budget','user_instruction') or not isinstance(revision.get('reason'),str) or not revision['reason'].strip():
        raise CoreError('scope','Budget revision needs original authorization, delegated finite integration authority and explicit reason','init/reserve')
    before=revision.get('from_limits');after=revision.get('to_limits')
    if not isinstance(before,dict) or not isinstance(after,dict) or after!=limits or set(before)-set(ACCOUNT_DIMS) or set(after)-set(ACCOUNT_DIMS):raise CoreError('scope','Budget revision must bind complete original and new allocation limits','init/reserve')
    for key,value in before.items():
        if isinstance(value,bool) or not isinstance(value,(int,float)) or not math.isfinite(value) or value<0:raise CoreError('input','Original revision limits must be finite and nonnegative: '+key,'init/reserve')
    if not task.get('prior_accounting_roots'):raise CoreError('scope','Explicit budget revision requires a fenced predecessor allocation','init/reserve')

def _validate_budget_edge(successor,predecessor):
    _validate_budget_assignment(successor);_validate_budget_assignment(predecessor)
    fixed=predecessor.get('fixed_user_limits')
    if fixed is not None and successor.get('fixed_user_limits')!=fixed:raise CoreError('scope','Fixed user limits must be inherited unchanged across allocations','reserve')
    revision=successor.get('budget_revision')
    if revision is None:
        if successor['limits']!=predecessor['limits']:raise CoreError('scope','Changed cumulative limits require an explicit authorized budget_revision','reserve')
        return False
    if revision['from_limits']!=predecessor['limits'] or revision['to_limits']!=successor['limits']:raise CoreError('scope','Budget revision limits do not match the actual successor/predecessor edge','reserve')
    return True

class Store:
    def __init__(self,root):
        self.root=Path(root).resolve()
        self.task=load_json(self.root/'task.json')
        if self.task.get('schema')!=SCHEMA:raise CoreError('input','Unsupported task schema','read')
        self.scope_digest=digest(self.task)
        _validate_budget_assignment(self.task)
        self._registry()
    @classmethod
    def create(cls,root,task):
        root=Path(root).resolve();root.mkdir(parents=True,exist_ok=True)
        if task.get('schema')!=SCHEMA or not task.get('task_id') or not task.get('scope_source',{}).get('reference'):
            raise CoreError('input','Task needs schema=1, task_id and original scope_source.reference','init')
        task=copy.deepcopy(task);task.setdefault('limits',{})
        _validate_budget_assignment(task)
        with file_lock(root/'.registry.lock'):
            if (root/'task.json').exists():
                if load_json(root/'task.json')!=task:raise CoreError('input','Immutable task already differs','init')
                if not (root/'registry.json').exists():raise CoreError('state_unknown','Task exists without registry; do not reset','init')
            else:
                if (root/'registry.json').exists():raise CoreError('state_unknown','Orphan registry; do not reset','init')
                atomic_json(root/'task.json',task)
                atomic_json(root/'registry.json',{'schema':SCHEMA,'scope_digest':digest(task),'requests':{}})
        return cls(root)
    def allocation_fence(self):
        path=self.root/'allocation-closed.json'
        if not path.exists():return None
        value=load_json(path)
        if value.get('schema')!=SCHEMA or value.get('scope_digest')!=self.scope_digest or value.get('root')!=str(self.root):
            raise CoreError('state_unknown','Allocation fence identity/schema mismatch','dispatch',[str(path)])
        return value
    def assert_allocation_open(self):
        value=self.allocation_fence()
        if value:
            raise CoreError('allocation_closed','This allocation is fenced; new dispatch is forbidden. Read/observe and original cleanup remain available.','run',[str(self.root/'allocation-closed.json'),value.get('successor_root')])
    def _assert_local_allocation(self):
        if self.task.get('test_only'):return
        import socket
        binding=self.task.get('controller_binding',self.task.get('execution_binding',{}))
        actual=identity(os.getpid())
        if binding.get('container_identity')!=actual.get('container_identity') or binding.get('hostname')!=socket.gethostname():
            raise CoreError('scope','Allocation closure requires the original frozen service container namespace','close-allocation')
    def _verify_close_participants(self,record,here):
        if record.get('execution_api')==2:
            from .runtime import verify_participant_release
            return verify_participant_release(self,record)
        eid=record['experiment_id'];path=self.path(eid);service=record.get('service')
        launch=record['operations'].get('service_launch')
        if service:
            if service.get('container_identity')!=here.get('container_identity') or service.get('boot_id')!=here.get('boot_id'):
                raise CoreError('state_unknown','Original service namespace/boot cannot be observed for closure','close-allocation',[eid])
            if not service.get('cookie') or not launch or launch.get('cookie')!=service['cookie']:
                raise CoreError('state_unknown','Original service cookie/operation binding is incomplete','close-allocation',[eid])
            observed=identity(service['pid'])
            if observed.get('status')=='unknown':raise CoreError('state_unknown','Original service process is unknown','close-allocation',[eid])
            if observed.get('status')=='running' and all(observed.get(k)==service.get(k) for k in ('pid','start_id','boot_id','container_identity')):
                raise CoreError('busy','Original service is still live despite the recorded cleanup flag','close-allocation',[eid])
            # The recorded timeout root may have exited while its tagged descendants remain.
            from .runtime import _members
            if _members(service['cookie']):raise CoreError('busy','Original service cookie still has live process members','close-allocation',[eid])
        elif launch and not (launch.get('state')=='cancelled' and launch.get('not_submitted')):
            raise CoreError('state_unknown','Service operation has no independently reconcilable process handle','close-allocation',[eid])
        names=('measurement-intent.json','measurement-handle.json','measurement-result.json')
        present=[(path/name).exists() for name in names]
        with file_lock(path/'.measurement.lock',nonblocking=True):
            if not any(present):return {'service':'observed terminal or never submitted','measurement':'no intent or handle; never started'}
            if not all(present):raise CoreError('state_unknown','Measurement intent/handle lacks corresponding original terminal result','close-allocation',[eid])
            intent,handle,result=[load_json(path/name) for name in names]
            expected=eid+':measurement:1'
            for value in (intent,handle,result):
                if value.get('experiment_id')!=eid or value.get('request_digest')!=record['request_digest'] or value.get('operation_id')!=expected:
                    raise CoreError('state_unknown','Original measurement terminal binding mismatch','close-allocation',[eid])
            proof=result.get('terminal_proof',{});saved=handle.get('identity',{});proof_identity=proof.get('identity') or proof.get('original_identity') or {}
            keys=('pid','start_id','boot_id','container_identity')
            if result.get('resource_state')!='released' or result.get('status') in ('unknown','state_unknown','running','intent') or not proof.get('measurement_client_terminal') or not proof.get('method') or not proof.get('observed_at') or not saved or any(not saved.get(k) or proof_identity.get(k)!=saved.get(k) for k in keys):
                raise CoreError('state_unknown','Measurement has no bound original terminal proof; cross-namespace PID guesses are forbidden','close-allocation',[eid])
            actual=record['budget'].get('actual') or {}
            for key,field in (('requests','requests_used'),('profile_seconds','profile_seconds')):
                observed_amount=result.get(field)
                if observed_amount is not None and (not isinstance(observed_amount,(int,float)) or isinstance(observed_amount,bool) or not math.isfinite(observed_amount) or observed_amount<0 or actual.get(key,-1)<observed_amount):
                    raise CoreError('state_unknown','Original budget settlement is below measurement consumption','close-allocation',[eid])
            return {'service':'observed terminal or never submitted','measurement':'original terminal result and process proof bound; long lock available','measurement_result_digest':digest(result)}
    def close_allocation(self,reason,successor_root):
        if not isinstance(reason,str) or not reason.strip():raise CoreError('input','Closure reason required','close-allocation')
        successor=Path(successor_root).resolve()
        if successor==self.root:raise CoreError('input','Successor must be a different allocation root','close-allocation')
        self._assert_local_allocation()
        # Same order as dispatch: allocation gate, then registry. No model/measurement is held by this lock.
        with file_lock(self.root/'.allocation.lock'):
            with file_lock(self.root/'.registry.lock'):
                previous=self.allocation_fence()
                if previous:
                    if previous.get('successor_root')!=str(successor):raise CoreError('input','Allocation already closed for another successor','close-allocation')
                    return previous
                registry=self._registry();records=[self._read(x['experiment_id'],registry) for x in registry['requests'].values()]
                totals={k:0 for k in ACCOUNT_DIMS};bound={}
                here=identity(os.getpid())
                for record in records:
                    eid=record['experiment_id'];budget=record['budget']
                    if budget['reserved'] and not budget['released']:
                        raise CoreError('state_unknown','Unreleased reservation prevents allocation closure','close-allocation',[eid])
                    if record['phase'] not in ('prepared','cancelled','released'):
                        raise CoreError('state_unknown','Unknown or incomplete experiment prevents allocation closure','close-allocation',[eid])
                    if not budget['reserved'] and record['operations']:
                        raise CoreError('state_unknown','Unreserved experiment has unresolved operation facts','close-allocation',[eid])
                    controller=record.get('controller')
                    if controller:
                        if controller.get('container_identity')!=here.get('container_identity') or controller.get('boot_id')!=here.get('boot_id'):
                            raise CoreError('state_unknown','Cannot confirm old controller in this namespace/boot','close-allocation',[eid])
                        observed=identity(controller['pid'])
                        if observed.get('status')=='unknown' or (observed.get('status')=='running' and all(observed.get(k)==controller.get(k) for k in ('pid','start_id','boot_id','container_identity'))):
                            raise CoreError('busy','Original controller is live or unknown; closure cannot transfer its resources','close-allocation',[eid])
                    with file_lock(self.path(eid)/'.worker.lock',nonblocking=True):pass
                    participant_proof=self._verify_close_participants(record,here)
                    if budget['reserved']:
                        proof=record.get('cleanup',{})
                        if not proof.get('service_released') or not proof.get('measurement_terminal'):
                            raise CoreError('state_unknown','Released record lacks original cleanup proof','close-allocation',[eid])
                        actual=budget.get('actual')
                        if not isinstance(actual,dict):raise CoreError('state_unknown','Released record lacks actual consumption','close-allocation',[eid])
                        for k in totals:
                            amount=actual.get(k)
                            if isinstance(amount,bool) or not isinstance(amount,(int,float)) or not math.isfinite(amount) or amount<0:
                                raise CoreError('state_unknown','Invalid original actual consumption '+k,'close-allocation',[eid])
                            totals[k]+=amount
                    bound[eid]={'record_digest':digest(record),'request_digest':record['request_digest'],'participant_closure':participant_proof}
                fence={'schema':SCHEMA,'root':str(self.root),'scope_digest':self.scope_digest,'registry_digest':digest(registry),'records':bound,'consumed_at_close':totals,'reason':reason,'successor_root':str(successor),'closed_at':time.time(),'closed_by':here,'meaning':'Original allocation accepts no new dispatch; originals remain read-only accounting evidence. No experiment is adopted.'}
                atomic_json(self.root/'allocation-closed.json',fence)
                return fence
    def carry_accounting(self):
        totals={k:0 for k in ACCOUNT_DIMS};roots=[];seen=set();active=set();revision_edges=set()
        source=self.task['scope_source']['reference'];accepted_sources={source,*self.task['scope_source'].get('supersedes',[])};binding=self.task.get('controller_binding',self.task.get('execution_binding',{}))
        def visit(root,successor,successor_task):
            root=Path(root).resolve()
            if root==self.root or root in active:raise CoreError('input','Prior allocation accounting contains a cycle','reserve')
            if root in seen:return
            active.add(root);prior=Store(root);fence=prior.allocation_fence()
            if not fence or fence.get('successor_root')!=str(successor):raise CoreError('allocation_open','Prior accounting root is not fenced for this successor','reserve',[str(root)])
            if prior.task['scope_source']['reference'] not in accepted_sources:
                raise CoreError('scope','Prior allocation differs in original scope source','reserve',[str(root)])
            if _validate_budget_edge(successor_task,prior.task):
                revision_edges.add((str(successor),str(root)))
            # A fenced original contains terminal proof in its original namespace.
            # Reading its accounting is not adoption by the successor controller.
            registry=prior._registry()
            if digest(registry)!=fence['registry_digest']:raise CoreError('state_unknown','Fenced prior registry changed','reserve',[str(root)])
            consumed={k:0 for k in totals};record_refs=[]
            for entry in registry['requests'].values():
                record=prior._read(entry['experiment_id'],registry);eid=record['experiment_id']
                if digest(record)!=fence.get('records',{}).get(eid,{}).get('record_digest'):
                    raise CoreError('state_unknown','Fenced prior original record changed','reserve',[str(prior.path(eid)/'record.json')])
                budget=record['budget']
                if budget['reserved']:
                    if not budget['released'] or not isinstance(budget.get('actual'),dict):raise CoreError('state_unknown','Prior reservation remains unresolved','reserve',[eid])
                    for k in consumed:
                        amount=budget['actual'].get(k)
                        if isinstance(amount,bool) or not isinstance(amount,(int,float)) or not math.isfinite(amount) or amount<0:raise CoreError('state_unknown','Invalid original prior consumption','reserve',[eid])
                        consumed[k]+=amount;totals[k]+=amount
                record_refs.append({'experiment_id':eid,'record_path':str(prior.path(eid)/'record.json'),'record_digest':digest(record),'request_digest':record['request_digest']})
            roots.append({'root':str(root),'scope_digest':prior.scope_digest,'fence_path':str(root/'allocation-closed.json'),'consumed':consumed,'records':record_refs})
            predecessors=prior.task.get('prior_accounting_roots',[])
            if not isinstance(predecessors,list):raise CoreError('input','prior_accounting_roots must be a list','reserve')
            for predecessor in predecessors:visit(predecessor,root,prior.task)
            active.remove(root);seen.add(root)
        predecessors=self.task.get('prior_accounting_roots',[])
        if not isinstance(predecessors,list) or not all(isinstance(x,str) and Path(x).is_absolute() for x in predecessors):raise CoreError('input','prior_accounting_roots must contain absolute root paths','reserve')
        for predecessor in predecessors:visit(predecessor,self.root,self.task)
        return {'consumed':totals,'roots':roots,'budget_revision_edges':[{'successor_root':a,'predecessor_root':b} for a,b in sorted(revision_edges)],'basis':'Original released records read directly from fenced predecessor allocations; no supplied balance is trusted.'}
    def _registry(self):
        if digest(load_json(self.root/'task.json'))!=self.scope_digest:raise CoreError('state_unknown','Immutable task source changed','read')
        r=load_json(self.root/'registry.json')
        if r.get('schema')!=SCHEMA or r.get('scope_digest')!=self.scope_digest or not isinstance(r.get('requests'),dict):
            raise CoreError('state_unknown','Registry identity/schema mismatch','read')
        return r
    def _id(self,experiment_id):
        if not isinstance(experiment_id,str) or not experiment_id.startswith('exp-') or len(experiment_id)!=28 or any(x not in '0123456789abcdef' for x in experiment_id[4:]):
            raise CoreError('input','Invalid experiment ID','read')
        return experiment_id
    def path(self,experiment_id):return self.root/'experiments'/self._id(experiment_id)
    def _read(self,experiment_id,registry=None):
        registry=registry or self._registry();self._id(experiment_id)
        bound=[x for x in registry['requests'].values() if x['experiment_id']==experiment_id]
        if len(bound)!=1:raise CoreError('state_unknown','Experiment not bound by registry','read',[experiment_id])
        record=load_json(self.path(experiment_id)/'record.json');request=load_json(self.path(experiment_id)/'request.json')
        if record.get('schema')!=SCHEMA or record.get('experiment_id')!=experiment_id or digest(request)!=bound[0]['request_digest'] or record.get('request_digest')!=digest(request) or record.get('request')!=request or record.get('scope_digest')!=self.scope_digest:
            raise CoreError('state_unknown','Experiment immutable binding mismatch','read',[experiment_id])
        return record
    def read(self,experiment_id):
        with file_lock(self.root/'.registry.lock'):return self._read(experiment_id)
    def list(self):
        with file_lock(self.root/'.registry.lock'):
            r=self._registry();return [self._read(x['experiment_id'],r) for x in r['requests'].values()]
    def _validate_request(self,request):
        if request.get('schema')!=SCHEMA or request.get('scope_digest')!=self.scope_digest or not request.get('request_id'):
            raise CoreError('input','Request schema/scope/request_id mismatch','prepare')
        if not request.get('question') or not request.get('reason'):raise CoreError('input','Question and choice reason required','prepare')
        config=request.get('config',{});allowed=self.task.get('allowed',{})
        if request.get('execution_api')==2:
            from .layout import validate_layout
            resources=validate_layout(self.task,config)
        else:
            if self.task.get('layout_api')==2:raise CoreError('input','This task requires complete service_groups and execution_api=2','prepare')
            for field,scope in (('node','nodes'),('container','containers'),('model_path','model_paths')):
                if config.get(field) not in allowed.get(scope,[]):raise CoreError('scope','Outside task allowed '+field,'prepare')
            devices=config.get('devices')
            if not isinstance(devices,list) or not devices or any(type(x)!=int or x<0 for x in devices) or len(set(devices))!=len(devices):
                raise CoreError('input','Devices must be distinct nonnegative integers','prepare')
            resources=[config['node']+':npu:'+str(x) for x in devices]
            if not set(resources)<=set(allowed.get('resources',[])):raise CoreError('scope','Requested resources outside user scope','prepare')
            if 'service' not in allowed.get('actions',[]):raise CoreError('scope','Service action outside scope','prepare')
        protocol=request.get('protocol',{})
        if protocol.get('kind') not in ('benchmark','diagnostic') or protocol.get('arrival') not in ('closed_loop','fixed_qps'):raise CoreError('adapter_gap','Unsupported measurement kind/arrival','prepare')
        if not isinstance(protocol.get('concurrency'),int) or isinstance(protocol['concurrency'],bool) or protocol['concurrency']<1:raise CoreError('input','Positive concurrency required','prepare')
        if protocol.get('arrival') == 'fixed_qps':
            qps = protocol.get('qps')
            if type(qps) not in (float,int) or not math.isfinite(qps) or qps <= 0:
                raise CoreError('input','fixed_qps requires a positive finite qps','prepare')
        elif 'qps' in protocol:
            raise CoreError('input','Set arrival=fixed_qps to use qps','prepare')
        if protocol.get('timing_boundary','wire') not in ('wire','client_complete'):
            raise CoreError('input','Unknown timing_boundary','prepare')
        if request.get('execution_api') == 2 and protocol['kind']=='benchmark':
            from .evaluation import validate_metric_contract
            validate_metric_contract(self.task.get('objective',{}))
        post=protocol.get('post_requests',[])
        if not isinstance(post,list):raise CoreError('input','post_requests must be an ordered list','prepare')
        rows=protocol.get('requests',[]);warmup=protocol.get('warmup_requests',[])
        if not isinstance(rows,list) or not rows or not isinstance(warmup,list):raise CoreError('input','Finite nonempty request list required','prepare')
        from .workload import generation_options
        ids=[]
        for row in rows+warmup+post:
            if not isinstance(row,dict) or not isinstance(row.get('prompt'),str) or not row.get('id') or type(row.get('max_tokens'))!=int or row['max_tokens']<1:raise CoreError('input','Every request needs ID,prompt,positive max_tokens','prepare')
            if 'cache_salt' in row and not isinstance(row['cache_salt'],str):raise CoreError('input','cache_salt must be text','prepare')
            generation_options(protocol,row)
            ids.append(row['id'])
        if len(ids)!=len(set(ids)):raise CoreError('input','Request IDs must be unique','prepare')
        for value in (protocol.get('timeout_seconds'),request.get('limits',{}).get('wall_seconds'),request.get('limits',{}).get('readiness_seconds')):
            if isinstance(value,bool) or not isinstance(value,(int,float)) or not math.isfinite(value) or value<=0:raise CoreError('input','Positive finite deadlines required','prepare')
        if request['limits']['readiness_seconds']>request['limits']['wall_seconds']:raise CoreError('input','Readiness exceeds experiment deadline','prepare')
        if 'benchmark' not in allowed.get('actions',[]):raise CoreError('scope','Benchmark action outside scope','prepare')
        profile=protocol.get('profile',{})
        from .profile_lifecycle import normalize_request_profile, ProfileError
        try: normalize_request_profile(request)
        except ProfileError as exc: raise CoreError('adapter_gap',str(exc),'prepare') from exc
        if profile.get('enabled'):
            if config.get('framework')=='vllm-ascend':
                raise CoreError('adapter_gap','Use the task-bound vLLM profiling controller for its installed start/stop contract','prepare')
            if 'profile' not in allowed.get('actions',[]):raise CoreError('scope','Profile action outside scope','prepare')
            if not isinstance(profile.get('seconds'),(int,float)) or not math.isfinite(profile['seconds']) or profile['seconds']<=0:raise CoreError('input','Finite Profile window required','prepare')
        if 'synthetic' in request and not self.task.get('test_only'):raise CoreError('scope','Synthetic command only allowed in explicit test-only task','prepare')
        return resources
    def _preparation(self,request,registry):
        result={'configuration':'complete_snapshot','external_actions':'not_started','capability_check':'runtime preflight required','parent_status':'none','changes':[]}
        parent=request.get('parent_experiment')
        if not parent:return result
        parent_root=Path(request.get('parent_task_root',str(self.root))).resolve()
        permitted={self.root}|{Path(x).resolve() for x in self.task.get('prior_accounting_roots',[])}
        if parent_root not in permitted:
            result.update(parent_status='not_resolved',parent_limitation='Parent is outside this allocation and its declared predecessors; full request remains self-contained')
            return result
        try:
            previous=self._read(parent,registry) if parent_root==self.root else Store(parent_root)._read(parent)
        except CoreError as exc:
            result.update(parent_status='unavailable',parent_limitation=str(exc));return result
        result.update(parent_status='bound_original',parent_experiment=parent,parent_root=str(parent_root),parent_request_digest=previous['request_digest'])
        absent=object()
        def walk(before,after,field):
            if isinstance(before,dict) and isinstance(after,dict):
                for key in sorted(set(before)|set(after)):walk(before.get(key,absent),after.get(key,absent),field+'.'+key)
            elif before!=after:
                result['changes'].append({'field':field,'before':None if before is absent else before,'before_present':before is not absent,'after':None if after is absent else after,'after_present':after is not absent})
        for key in ('config','protocol','limits'):walk(previous['request'].get(key,{}),request.get(key,{}),key)
        return result
    def prepare(self,request):
        request=copy.deepcopy(request);resources=self._validate_request(request);rd=digest(request)
        with file_lock(self.root/'.registry.lock'):
            self.assert_allocation_open()
            registry=self._registry();old=registry['requests'].get(request['request_id'])
            if old:
                if old['request_digest']!=rd:raise CoreError('input','Stable request ID reused with changed content','prepare')
                return self._read(old['experiment_id'],registry)
            eid='exp-'+hashlib.sha256((self.task['task_id']+'\0'+request['request_id']).encode()).hexdigest()[:24]
            path=self.path(eid)
            if path.exists():raise CoreError('state_unknown','Orphan experiment directory; inspect rather than recreate','prepare',[str(path)])
            path.mkdir(parents=True)
            profile=request['protocol'].get('profile',{})
            from .workload import request_count
            reservation={'experiments':1,'requests':request_count(request['protocol']),'profile_seconds':profile.get('seconds',0) if profile.get('enabled') else 0,'wall_seconds':request['limits']['wall_seconds']}
            preparation=self._preparation(request,registry)
            record={'schema':SCHEMA,'preparation':preparation,'experiment_id':eid,'request_digest':rd,'scope_digest':self.scope_digest,'request':request,'phase':'prepared','evidence_phase':'unreviewed','operations':{},'controller':None,'deadline':None,'budget':{'reservation':reservation,'reserved':False,'actual':None,'released':False},'resources':resources,'evidence':[],'created_at':time.time(),'updated_at':time.time(),'revision':0}
            record['execution_api']=request.get('execution_api',1)
            if record['execution_api']==2:record.update(participants={},groups={})
            atomic_json(path/'request.json',request);atomic_json(path/'record.json',record)
            registry['requests'][request['request_id']]={'experiment_id':eid,'request_digest':rd}
            atomic_json(self.root/'registry.json',registry)
            return record
    def update(self,experiment_id,callback):
        with file_lock(self.root/'.registry.lock'):
            if self.allocation_fence():raise CoreError('allocation_closed','Fenced original records are read-only; no control or accounting rewrite','update')
            old=self._read(experiment_id);record=copy.deepcopy(old);result=callback(record)
            if result is not None:record=result
            for key in ('schema','experiment_id','request_digest','scope_digest','request','resources','created_at'):
                if record.get(key)!=old.get(key):raise CoreError('input','Immutable record field changed: '+key,'update')
            record['revision']=old['revision']+1;record['updated_at']=time.time()
            atomic_json(self.path(experiment_id)/'record.json',record);return record
    def reserve(self,experiment_id):
        with file_lock(self.root/'.registry.lock'):
            self.assert_allocation_open()
            registry=self._registry();records=[self._read(x['experiment_id'],registry) for x in registry['requests'].values()]
            record=next(x for x in records if x['experiment_id']==experiment_id)
            if record['budget']['reserved']:return record
            self._validate_request(record['request'])
            carry=self.carry_accounting()
            totals=dict(carry['consumed'])
            for other in records:
                budget=other['budget']
                if not budget['reserved']:continue
                if not budget['released'] and set(record['resources'])&set(other['resources']):raise CoreError('busy','Conflicting resources still held by '+other['experiment_id'],'run',[other['experiment_id']])
                amount=budget['actual'] if budget['released'] else budget['reservation']
                for k in totals:totals[k]+=amount.get(k,0)
            for k,limit in self.task['limits'].items():
                if totals[k]+record['budget']['reservation'].get(k,0)>limit:raise CoreError('budget','Cumulative consumed + unresolved reservation exceeds '+k,'run')
            record['budget']['reserved']=True;record['deadline']=time.time()+record['request']['limits']['wall_seconds'];record['reserved_at']=time.time();record['phase']='reserved';record['prior_accounting']=carry
            record['revision']+=1;record['updated_at']=time.time();atomic_json(self.path(experiment_id)/'record.json',record)
            return record
    def settle(self,experiment_id,actual,release=False):
        def apply(record):
            budget=record['budget']
            if not budget['reserved']:raise CoreError('state_unknown','Cannot settle unreserved experiment','settle')
            if not release:record['phase']='cleanup_pending';return
            proof=record.get('cleanup',{})
            if not proof.get('service_released') or not proof.get('measurement_terminal'):raise CoreError('state_unknown','Both service and measurement release proof required','settle')
            if budget['released']:
                if budget['actual']!=actual:raise CoreError('input','Settled budget cannot be rewritten','settle')
                return
            for k in budget['reservation']:
                v=actual.get(k)
                if isinstance(v,bool) or not isinstance(v,(int,float)) or not math.isfinite(v) or v<0:raise CoreError('input','Invalid actual consumption '+k,'settle')
            budget['actual']=actual;budget['released']=True;record['phase']='released'
        return self.update(experiment_id,apply)
