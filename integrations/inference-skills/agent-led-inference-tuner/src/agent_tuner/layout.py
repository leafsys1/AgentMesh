"""Complete service-group proposals. Validation preserves the Agent's layout."""
from __future__ import annotations
import copy
import math
import re
from urllib.parse import urlsplit
from .core import CoreError

API = 2
ROLES = {'joint', 'prefill', 'decode'}

def _error(fact, category='input'):
    raise CoreError(category, fact, 'prepare')

def _identifier(value, field):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,79}', value):
        _error('Invalid '+field)
    return value

def participants(config, include_measurement=True):
    result=[]
    for group in config.get('service_groups', []):
        for member in group.get('participants', []):
            result.append({**copy.deepcopy(member), 'group_id':group['id'], 'role':group['role'], 'kind':config.get('framework','sglang')})
    for member in config.get('auxiliaries', []):
        result.append({**copy.deepcopy(member), 'group_id':member.get('group_id','infrastructure'), 'role':'dependency'})
    if config.get('router'):
        result.append({**copy.deepcopy(config['router']), 'group_id':'client-router', 'role':'router', 'kind':'router'})
    if include_measurement and config.get('measurement'):
        result.append({**copy.deepcopy(config['measurement']), 'group_id':'client-measurement', 'role':'measurement', 'kind':'measurement'})
    return result

def participant_map(config):
    return {p['id']:p for p in participants(config)}

def group_entry(group):
    return next(p for p in group['participants'] if p['rank']==0)

def _url(value, field):
    if not isinstance(value,str):_error(field+' needs explicit URL')
    u=urlsplit(value)
    if u.scheme not in ('http','https') or not u.hostname or u.username or u.password or u.query or u.fragment or u.path not in ('','/'):
        _error(field+' must be a credential-free HTTP origin')
    if u.hostname in ('0.0.0.0','::'):_error(field+' cannot use a wildcard destination')
    try:port=u.port
    except ValueError:_error(field+' has invalid port')
    if port is None or not 1024<=port<=65535:_error(field+' needs explicit port 1024..65535')
    return u

def validate_layout(task, config):
    if not isinstance(config,dict):_error('Complete config is required')
    allowed=task.get('allowed',{});channels=task.get('channels',{})
    groups=config.get('service_groups')
    if not isinstance(groups,list) or not groups:_error('service_groups must be a finite nonempty list')
    mode=config.get('mode')
    if mode not in ('joint','pd'):_error('Explicit mode joint or pd is required')
    group_ids=set();member_ids=set();resources=[];roles=[]
    for group in groups:
        gid=_identifier(group.get('id'),'group id')
        if gid in group_ids:_error('Duplicate group id '+gid)
        group_ids.add(gid);role=group.get('role')
        if role not in ROLES:_error('Unknown model group role '+str(role))
        roles.append(role);members=group.get('participants')
        if not isinstance(members,list) or not members:_error('Group '+gid+' needs participants')
        if any(type(p.get('rank'))!=int for p in members) or sorted(p.get('rank',-1) for p in members)!=list(range(len(members))):
            _error('Each group needs contiguous local framework node ranks starting at zero')
        params=group.get('params',{})
        if not isinstance(params,dict):_error('Group params must be a mapping')
        if len(members)>1 and not group.get('rendezvous'):
            _error('Distributed group '+gid+' needs an explicit rendezvous address')
        if params.get('nnodes',len(members))!=len(members):_error('nnodes disagrees with this group launch participants')
        for p in members:
            if not isinstance(p,dict):_error('Participant must be a mapping')
            pid=_identifier(p.get('id'),'participant id')
            if pid in member_ids:_error('Duplicate participant id '+pid)
            member_ids.add(pid)
            _scope_participant(task,p,model=True)
            from .candidate_identity import artifact_files, validate_keys
            validate_keys(p)
            artifact_files(p)
            devices=p['devices'];resources += [p['node']+':npu:'+str(x) for x in devices]
            if p['rank']==0:_url(p.get('url'),'group '+gid+' rank-zero URL')
            elif p.get('url') is not None:_url(p['url'],'participant URL')
    if mode=='joint' and any(r!='joint' for r in roles):_error('Joint layout cannot silently contain PD model roles')
    if mode=='pd' and (not {'prefill','decode'}<=set(roles) or 'joint' in roles):
        _error('PD requires explicit prefill and decode groups')
    for p in participants(config):
        if p['kind'] in ('sglang','vllm-ascend'):continue
        pid=_identifier(p.get('id'),'participant id')
        if pid in member_ids:_error('Duplicate participant id '+pid)
        member_ids.add(pid);_scope_participant(task,p,model=False)
        if p['kind'] not in ('router','measurement','memfabric_store','synthetic'):
            _error('Adapter for dependency kind '+str(p['kind'])+' is not implemented','adapter_gap')
        if p['kind']=='synthetic' and not task.get('test_only'):_error('Synthetic participant requires an explicit test-only task','scope')
    if len(resources)!=len(set(resources)):_error('Overlapping devices between participants require an implemented shared-resource backend')
    if not set(resources)<=set(allowed.get('resources',[])):_error('Participant resources outside original task scope','scope')
    if 'service' not in allowed.get('actions',[]):_error('Service action outside task scope','scope')
    if not config.get('measurement'):_error('Explicit measurement participant is required')
    entry=config.get('client_entry',{});u=_url(entry.get('url'),'client_entry')
    if entry.get('participant_id') not in member_ids:_error('client_entry must bind its actual serving participant')
    actual=participant_map(config)[entry['participant_id']]
    if actual['kind']=='router':
        _url(actual.get('url'),'router URL')
    elif actual['kind'] not in ('sglang','vllm-ascend') or actual.get('rank')!=0 or actual['role']!='joint':
        _error('Client entry must be a joint rank-zero serving member or the selected router')
    actual_url=_url(actual.get('url'),'bound serving participant URL')
    if (u.scheme,u.hostname.lower(),u.port)!=(actual_url.scheme,actual_url.hostname.lower(),actual_url.port):
        _error('Client entry origin differs from its bound serving participant')
    if mode=='pd' and (not config.get('router') or entry['participant_id']!=config['router']['id']):
        _error('PD client entry must bind its actual PD router')
    dependency_batches(config)
    if 'implementation_comparison' in config and type(config['implementation_comparison']) is not bool:
        _error('implementation_comparison must be true or false')
    if config.get('implementation_comparison') and not any(
            p.get('implementation_files') or p.get('implementation_env')
            for g in groups for p in g['participants']):
        _error('Code comparison requires at least one model participant with implementation_files or implementation_env')
    return resources


def dependency_batches(config):
    """Finite launch ordering; distributed groups are indivisible submit units.

    Supported edges are infrastructure->infrastructure, model->infrastructure
    or another model group, and router/client->their required services. A
    member cannot wait for its own distributed group's readiness.
    """
    members=participant_map(config);units={};owner={}
    for group in config['service_groups']:
        key='group:'+group['id'];ids=[p['id'] for p in group['participants']]
        units[key]={'id':key,'kind':'group','group_id':group['id'],'members':ids,'depends':set()}
        for pid in ids:owner[pid]=key
    for p in participants(config):
        if p['id'] in owner:continue
        key='participant:'+p['id'];owner[p['id']]=key
        units[key]={'id':key,'kind':p['role'],'members':[p['id']],'depends':set()}
    auxiliary={key for key,unit in units.items() if unit['kind']=='dependency'}
    models={key for key,unit in units.items() if unit['kind']=='group'}
    routers={key for key,unit in units.items() if unit['kind']=='router'}
    for key,unit in units.items():
        if unit['kind']=='group':unit['depends'].update(auxiliary)
        elif unit['kind']=='router':unit['depends'].update(auxiliary|models)
        elif unit['kind']=='measurement':unit['depends'].update(set(units)-{key})
        sources=[members[pid] for pid in unit['members']]
        if unit['kind']=='group':sources+=[next(g for g in config['service_groups'] if g['id']==unit['group_id'])]
        for source in sources:
            deps=source.get('depends_on',[])
            if (not isinstance(deps,list) or any(not isinstance(pid,str) or pid not in owner for pid in deps)
                    or len(deps)!=len(set(deps))):_error('depends_on requires distinct existing participant IDs')
            for pid in deps:
                dependency=owner[pid]
                if dependency==key:_error('Dependency within the same launch group is unsupported; its members must initialize together')
                kind=units[dependency]['kind']
                if (unit['kind']=='dependency' and kind!='dependency') or (unit['kind']=='group' and kind not in ('dependency','group')):
                    _error('Unsupported dependency direction for '+source.get('id',key))
                unit['depends'].add(dependency)
    batches=[];done=set()
    while len(done)<len(units):
        ready=sorted(key for key,unit in units.items() if key not in done and unit['depends']<=done)
        if not ready:_error('Dependency cycle between launch groups/participants')
        batches.append([{k:(sorted(v) if k=='depends' else v) for k,v in units[key].items()} for key in ready]);done.update(ready)
    return batches


def _scope_participant(task,p,model):
    allowed=task.get('allowed',{});channels=task.get('channels',{})
    for field,scope in (('node','nodes'),('container','containers')):
        if p.get(field) not in allowed.get(scope,[]):_error('Participant outside allowed '+field,'scope')
    channel=channels.get(p.get('channel'))
    if not isinstance(channel,dict) or any(channel.get(k)!=p.get(k) for k in ('node','container')):
        _error('Participant channel does not bind its declared node/container','scope')
    _url(channel.get('url'),'channel URL')
    if model:
        if p.get('model_path') not in allowed.get('model_paths',[]):_error('Model path outside task scope','scope')
        d=p.get('devices')
        if not isinstance(d,list) or not d or any(type(x)!=int or x<0 for x in d) or len(d)!=len(set(d)):
            _error('Model participant requires distinct nonnegative devices')
    elif p.get('devices'):
        _error('CPU dependency/measurement cannot hide model device allocations')
    env=p.get('env',{})
    if not isinstance(env,dict) or any(not isinstance(k,str) or not isinstance(v,str) or k.startswith('AIT_') or '\0' in k+v for k,v in env.items()):
        _error('Environment must be a string mapping without reserved AIT_ keys')
    if not isinstance(p.get('params',{}),dict):_error('Participant params must be a mapping')

def arguments(params):
    argv=[]
    for name,value in params.items():
        if not isinstance(name,str) or not re.fullmatch('[A-Za-z][A-Za-z0-9_-]*',name):_error('Invalid framework parameter')
        if value is None or value is False:continue
        argv.append('--'+name.replace('_','-'))
        if value is True:continue
        values=value if isinstance(value,list) else [value]
        if not values or any(isinstance(v,(dict,list,bool)) or not isinstance(v,(str,int,float)) or (isinstance(v,float) and not math.isfinite(v)) for v in values):
            _error('Unsupported framework parameter value '+name,'adapter_gap')
        argv.extend(str(v) for v in values)
    return argv

def _fixed(params,name,value):
    aliases=(name,name.replace('_','-'))
    for key in aliases:
        if key in params and params[key]!=value:_error('Explicit '+key+' disagrees with its declared group/participant')
        params.pop(key,None)
    params[name]=value

def render_layout(task,request,bindings):
    """Shell-free plans; actual parser/model/resource checks occur on producers."""
    config=request['config'];validate_layout(task,config);plans={};groups=config['service_groups']
    framework=config.get('framework','sglang')
    if framework not in ('sglang','vllm-ascend'):_error('Unsupported framework '+str(framework),'adapter_gap')
    for group in groups:
        entry=group_entry(group);n=len(group['participants'])
        common=copy.deepcopy(group.get('params',{}))
        for p in group['participants']:
            binding=bindings[p['channel']];params=copy.deepcopy(common);params.update(p.get('params',{}))
            if 'model_path' in params or 'model-path' in params:_error('Model path is declared per participant')
            role=group['role']
            python=binding.get('python_executable','python3')
            if framework=='vllm-ascend':
                from .vllm_ascend import model_command
                served=config.get('served_model_name') or params.get('served_model_name') or p['model_path']
                argv,params=model_command(python,group,p,params,entry,served)
            else:
                _fixed(params,'nnodes',n);_fixed(params,'node_rank',p['rank'])
                if n>1:_fixed(params,'dist_init_addr',group['rendezvous'])
                _fixed(params,'disaggregation_mode',role if role in ('prefill','decode') else 'null')
                params.setdefault('host','0.0.0.0');params.setdefault('port',urlsplit(p.get('url') or entry['url']).port)
                params.setdefault('device','npu')
                argv=[python,'-m','sglang.launch_server','--model-path',p['model_path']]+arguments(params)
            env=copy.deepcopy(group.get('env',{}));env.update(p.get('env',{}));mask=','.join(map(str,p['devices']))
            if env.get('ASCEND_RT_VISIBLE_DEVICES',mask)!=mask:_error('Device mask differs from participant allocation')
            env['ASCEND_RT_VISIBLE_DEVICES']=mask
            kind=framework
            if task.get('test_only') and p.get('synthetic_argv'):
                argv=p['synthetic_argv'];kind='synthetic'
            plans[p['id']]={**p,'group_id':group['id'],'role':role,'kind':kind,'argv':argv,'env':env,'rendered_params':params,
                'framework_launch_count':n,'physical_node_count':len({m['node'] for m in group['participants']}),
                'url':p.get('url'),'depends_on':list(p.get('depends_on',[])),'model_path':p['model_path']}
    for p in config.get('auxiliaries',[]):
        binding=bindings[p['channel']];kind=p['kind'];module={'memfabric_store':'agent_tuner.dependency'}.get(kind)
        if kind=='synthetic' and task.get('test_only'):argv=p['synthetic_argv']
        elif module:
            from .dependency import store_url
            store_url(p.get('env',{}).get('MF_CONFIG_STORE_URL'))
            if p.get('params'): _error('Current MemFabric store adapter takes configuration from its explicit environment, not CLI params','adapter_gap')
            argv=[binding.get('python_executable','python3'),'-m',module]
        else:_error('Auxiliary adapter missing for '+kind,'adapter_gap')
        plans[p['id']]={**p,'argv':argv,'env':p.get('env',{}),'group_id':p.get('group_id','infrastructure'),'role':'dependency','devices':[]}
    if config.get('router'):
        p=config['router'];b=bindings[p['channel']];argv=[b.get('python_executable','python3'),'-m','sglang_router.launch_router']
        if framework=='vllm-ascend':
            from .vllm_ascend import proxy_command
            argv=proxy_command(b,config)
        elif config['mode']=='pd':
            argv+=['--pd-disaggregation']
            for g in groups:
                e=group_entry(g)
                if g['role']=='prefill':
                    port=e.get('params',{}).get('disaggregation_bootstrap_port',g.get('params',{}).get('disaggregation_bootstrap_port'))
                    if type(port)!=int:_error('PD prefill bootstrap port must be explicit')
                    argv+=['--prefill',e['url'],str(port)]
                elif g['role']=='decode':argv+=['--decode',e['url']]
        else:
            argv+=['--worker-urls']+[group_entry(g)['url'] for g in groups]
        router_params=copy.deepcopy(p.get('params',{}));router_params.setdefault('host','0.0.0.0');router_params.setdefault('port',urlsplit(p['url']).port)
        if framework=='sglang':argv+=arguments(router_params)
        kind='router'
        if task.get('test_only') and p.get('synthetic_argv'):argv=p['synthetic_argv'];kind='synthetic'
        router_env=copy.deepcopy(p.get('env',{}));router_env.setdefault('SPT_NOENV','1')
        if not router_env['SPT_NOENV']:_error('Router process identity requires a nonempty SPT_NOENV; setproctitle otherwise overwrites proc environ','adapter_gap')
        plans[p['id']]={**p,'kind':kind,'role':'router','group_id':'client-router','devices':[],'argv':argv,'env':router_env,
                         'depends_on':list(dict.fromkeys([m['id'] for g in groups for m in g['participants']]+p.get('depends_on',[])))}
    return plans

def device_preflight_text(text,selected):
    """Translate driver card/chip process rows to explicit physical allocations."""
    mapping={};card=None;process_table=False;busy=[];unmapped=False
    for line in text.splitlines():
        if 'Process id' in line:process_table=True;continue
        if not process_table:
            match=re.match(r'\|\s*(\d+)\s+Ascend',line)
            if match:card=int(match[1]);continue
            match=re.match(r'\|\s*(\d+)\s+(\d+)\s*\|\s*[0-9A-Fa-f]+:',line)
            if match and card is not None:mapping[(card,int(match[1]))]=int(match[2])
        else:
            match=re.match(r'\|\s*(\d+)\s+(\d+)\s*\|\s*(\d+)\s*\|',line)
            if match:
                physical=mapping.get((int(match[1]),int(match[2])))
                if physical is None:unmapped=True
                elif physical in selected:busy.append({'physical_device':physical,'reported_pid':int(match[3])})
    if not mapping or not set(selected)<=set(mapping.values()) or unmapped:
        raise CoreError('environment','Cannot map selected devices and process rows from actual npu-smi output','preflight')
    if busy:raise CoreError('busy','Selected physical devices have reported processes: '+str(busy),'preflight')
    return {'selected':selected,'physical_mapping':[{'card':c,'chip':h,'physical':v} for (c,h),v in sorted(mapping.items())],
            'reported_conflicts':busy,'limitation':'Driver observation is not an external resource reservation.'}
