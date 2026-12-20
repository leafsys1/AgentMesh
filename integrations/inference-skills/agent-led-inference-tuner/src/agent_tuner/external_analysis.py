"""One bounded, content-bound offline analysis selected by an Agent.

This is not a scientific-method validator or security sandbox. It freezes the
actual method/input/output and rejects failed or mismatched derivations.
"""
from __future__ import annotations
import importlib.metadata
import json
import math
import subprocess
import sys
import time
import uuid
from pathlib import Path
from .core import CoreError,atomic_json,digest,load_json


# This frozen entry runs in the same isolated interpreter/process as the method.
# It samples distribution metadata before user method code, not in the launcher.
_ENVIRONMENT_RUNNER = r"""import hashlib,importlib.metadata,json,os,runpy,sys
from pathlib import Path
method,input_path,output_path,request_path,evidence_path=map(Path,sys.argv[1:])
request=json.loads(request_path.read_text())
def sha(path):return 'sha256:'+hashlib.sha256(path.read_bytes()).hexdigest()
requirements=request['dependencies'];checks={};problems=[]
if sha(method)!=request['method_sha256'] or sha(input_path)!=request['input_sha256']:
    problems.append('Frozen method or input differs before execution')
for name,wanted in requirements.items():
    try:
        distribution=importlib.metadata.distribution(name)
        metadata=distribution.read_text('METADATA')
        actual=distribution.version
        checks[name]={'version':actual,'location':str(distribution.locate_file('')),
            'metadata_text_sha256':None if metadata is None else 'sha256:'+hashlib.sha256(metadata.encode()).hexdigest(),
            'status':'matched' if actual==wanted else 'version_mismatch'}
        if actual!=wanted:problems.append('Dependency version differs: '+name)
    except importlib.metadata.PackageNotFoundError:
        checks[name]={'version':None,'status':'unavailable'}
        problems.append('Dependency unavailable: '+name)
    except Exception as exc:
        checks[name]={'version':None,'status':'unverified','error':type(exc).__name__}
        problems.append('Dependency could not be verified: '+name)
evidence={'schema':1,'status':'failed' if problems else 'verified','phase':'before_method_in_same_process',
    'input_digest':request['input_digest'],'dependencies':checks,'requirements':requirements,
    'method_sha256':request['method_sha256'],'input_sha256':request['input_sha256'],
    'process_id':os.getpid(),'python':{'executable':sys.executable,'version':sys.version,
        'prefix':sys.prefix,'base_prefix':sys.base_prefix,'flags':{'isolated':sys.flags.isolated,
        'ignore_environment':sys.flags.ignore_environment,'no_user_site':sys.flags.no_user_site,
        'safe_path':getattr(sys.flags,'safe_path',None)}},'sys_path':list(sys.path),'problems':problems,
    'metadata_hash_meaning':'SHA256 of UTF8 text returned by Distribution.read_text(METADATA)',
    'meaning':'Distribution metadata observed in the isolated method interpreter before method code; does not attest arbitrary later sys.path/import mutations'}
temporary=evidence_path.with_name(evidence_path.name+'.tmp')
with temporary.open('x',encoding='utf-8') as stream:
    json.dump(evidence,stream,sort_keys=True,ensure_ascii=False);stream.write('\n');stream.flush();os.fsync(stream.fileno())
os.replace(temporary,evidence_path)
if problems:raise SystemExit(78)
sys.argv=[str(method),str(input_path),str(output_path)]
runpy.run_path(str(method),run_name='__main__')
"""


def _valid_environment(value,request,expected_executable):
    if (not isinstance(value,dict) or value.get('schema')!=1 or value.get('status')!='verified'
            or value.get('phase')!='before_method_in_same_process'
            or any(value.get(k)!=request[k] for k in ('input_digest','method_sha256','input_sha256'))
            or value.get('requirements')!=request['dependencies']):
        raise CoreError('analysis_failed','Actual isolated method environment was not verified','compare')
    python=value.get('python',{})
    if not isinstance(python,dict) or not isinstance(expected_executable,str) or not Path(expected_executable).is_absolute():
        raise CoreError('analysis_failed','Recorded isolated interpreter identity is unavailable','compare')
    flags=python.get('flags',{})
    if not isinstance(flags,dict):raise CoreError('analysis_failed','Recorded isolated interpreter flags are unavailable','compare')
    if (not isinstance(python.get('executable'),str) or not Path(python['executable']).is_absolute() or Path(python['executable'])!=Path(expected_executable)
            or not python.get('version') or flags.get('isolated')!=1
            or flags.get('ignore_environment')!=1 or flags.get('no_user_site')!=1
            or type(value.get('process_id')) is not int or value['process_id']<=0
            or not isinstance(value.get('sys_path'),list)):
        raise CoreError('analysis_failed','Method was not observed in the required isolated interpreter','compare')
    actual=value.get('dependencies')
    if (not isinstance(actual,dict) or set(actual)!=set(request['dependencies'])
            or any(not isinstance(actual[name],dict) or actual[name].get('status')!='matched'
                   or actual[name].get('version')!=version for name,version in request['dependencies'].items())):
        raise CoreError('analysis_failed','Actual method dependency facts differ from requirements','compare')
    return {name:fact['version'] for name,fact in actual.items()}


def _launcher_dependencies(requirements):
    facts={}
    for name in requirements:
        try:facts[name]={'version':importlib.metadata.version(name),'meaning':'Launcher metadata only, not method qualification'}
        except Exception as exc:facts[name]={'version':None,'observation_error':type(exc).__name__,'meaning':'Launcher metadata only, not method qualification'}
    return facts


def _valid_output(value,inputs):
    if not isinstance(value,dict) or value.get('schema')!=1 or value.get('status')!='complete':
        raise CoreError('analysis_failed','Method did not produce a complete schema-1 result','compare')
    if value.get('input_digest')!=inputs['input_digest'] or value.get('metric')!=inputs['metric']:
        raise CoreError('evidence','External analysis input/metric binding differs','compare')
    decision=value.get('improvement',{})
    effect=decision.get('effect_in_direction')
    if (decision.get('status') not in ('confirmed','not_confirmed','unknown')
            or not isinstance(decision.get('rationale'),str) or not decision['rationale'].strip()
            or not isinstance(decision.get('uncertainty'),dict) or not decision['uncertainty']
            or type(effect) not in (int,float) or not math.isfinite(effect)
            or not isinstance(value.get('assumptions'),list) or not value['assumptions']
            or not all(isinstance(x,str) and x.strip() for x in value['assumptions'])
            or not isinstance(value.get('limitations'),list)):
        raise CoreError('analysis_failed','Method must preserve effect, uncertainty, rationale, assumptions and limitations','compare')
    if decision['status']=='confirmed' and effect<=0:
        raise CoreError('analysis_failed','A nonpositive directional effect cannot establish improvement','compare')
    return decision['status']=='confirmed'


def execute_analysis(root,specification,evals,requests,goal):
    from .evidence import within,file_digest
    method=specification['method'];reference=method.get('script',{})
    if method.get('kind')!='external_python' or not isinstance(method.get('name'),str) or not method['name'].strip():
        raise CoreError('input','External method requires kind=external_python and a descriptive name','compare')
    seconds=method.get('timeout_seconds',60)
    if type(seconds) not in (int,float) or not math.isfinite(seconds) or not 0<seconds<=600:
        raise CoreError('input','External method timeout_seconds must be finite in (0,600]','compare')
    from .core import Store
    store=Store(root)
    if reference.get('experiment_id') not in specification['baseline']+specification['candidate']:
        raise CoreError('evidence','Analysis source must be an explicitly bound input experiment artifact','compare')
    source=within(store.path(reference['experiment_id']),reference['path'])
    if file_digest(source)!=reference.get('sha256'):
        raise CoreError('evidence','Analysis source hash differs','compare',[str(source)])
    dependencies=method.get('dependencies',{})
    if (not isinstance(dependencies,dict) or any(not isinstance(name,str) or not name.strip()
            or not isinstance(version,str) or not version.strip() for name,version in dependencies.items())):
        raise CoreError('input','Method dependencies must be a nonempty-string package/version map','compare')
    run=Path(root)/'analyses'/uuid.uuid4().hex;run.mkdir(parents=True)
    script=run/'method.py';script.write_bytes(source.read_bytes())
    if file_digest(script)!=reference['sha256']:
        raise CoreError('evidence','Analysis source changed while freezing','compare',[str(source)])
    split=len(specification['baseline']);items=[]
    for ev,request in zip(evals,requests):
        items.append({'experiment_id':ev['experiment_id'],'request_digest':ev['request_digest'],
            'configuration_digest':digest(request['config']),'protocol_digest':digest(request['protocol']),
            'metrics':ev['metrics'],'evaluation_path':ev['evaluation_path'],
            'evaluation_sha256':file_digest(ev['evaluation_path']),'decision_digest':ev['decision_digest'],
            'originals':[{'path':str(store.path(ev['experiment_id'])/ref['path']),'sha256':ref['sha256']} for ref in ev['evidence_refs']]})
    inputs={'schema':1,'goal':goal,'goal_digest':digest(goal),
            'metric':{key:specification[key] for key in ('metric','unit','statistic','direction','min_coverage') if key in specification},
            'baseline':items[:split],'candidate':items[split:],
            'comparability_evidence':specification['comparability_evidence'],
            'allowed_configuration_paths':specification.get('allowed_configuration_paths',[]),
            'allowed_configuration_changes':specification.get('allowed_configuration_changes',[])}
    inputs['input_digest']=digest(inputs);atomic_json(run/'input.json',inputs)
    runner=run/'runner.py';runner.write_text(_ENVIRONMENT_RUNNER,encoding='utf-8')
    environment_request={'schema':1,'input_digest':inputs['input_digest'],'dependencies':dependencies,
                         'method_sha256':file_digest(script),'input_sha256':file_digest(run/'input.json')}
    atomic_json(run/'environment-request.json',environment_request)
    environment_path=run/'execution-environment.json'
    command=[sys.executable,'-I','-B',str(runner),str(script),str(run/'input.json'),str(run/'output.json'),
             str(run/'environment-request.json'),str(environment_path)]
    receipt={'schema':2,'status':'executing','method':method,'input_digest':inputs['input_digest'],
        'source_reference':reference,'started_at':time.time(),
        'launcher':{'python':sys.version,'executable':sys.executable,'dependencies':_launcher_dependencies(dependencies),
                    'meaning':'Launch provenance only; actual isolated method facts are separate'},
        'dependencies':{},'dependency_requirements':dependencies,'timeout_seconds':seconds,'command':command,
        'method_argv':[str(script),str(run/'input.json'),str(run/'output.json')],
        'environment_verification':'Same actual isolated child verifies requirements before executing frozen method',
        'files':{name:file_digest(run/name) for name in ('method.py','input.json','runner.py','environment-request.json')}}
    atomic_json(run/'receipt.json',receipt)
    process=None
    try:
        with (run/'stdout.log').open('wb') as stdout,(run/'stderr.log').open('wb') as stderr:
            process=subprocess.Popen(command,
                cwd=run,stdout=stdout,stderr=stderr,start_new_session=True)
            from .core import identity
            receipt['process_identity']={k:v for k,v in identity(process.pid).items() if k!='cookie'}
            atomic_json(run/'receipt.json',receipt)
            receipt['returncode']=process.wait(timeout=seconds)
        if environment_path.is_symlink():raise CoreError('evidence','Actual environment original cannot be a symlink','compare',[str(environment_path)])
        if environment_path.is_file():receipt['execution_environment']=load_json(environment_path)
        if receipt['returncode']:raise CoreError('analysis_failed','External method or its isolated environment check failed','compare',[str(run)])
        receipt['dependencies']=_valid_environment(receipt.get('execution_environment'),environment_request,command[0])
        if receipt['execution_environment']['process_id']!=process.pid:
            raise CoreError('evidence','Environment evidence belongs to another process','compare',[str(environment_path)])
        output=load_json(run/'output.json');confirmed=_valid_output(output,inputs)
        if any(file_digest(run/name)!=receipt['files'][name] for name in ('method.py','input.json','runner.py','environment-request.json')):
            raise CoreError('evidence','Frozen analysis method/input changed during execution','compare',[str(run)])
        receipt.update(status='complete',improvement_confirmed=confirmed)
    except Exception as exc:
        receipt.update(status='failed',error=exc.as_dict() if isinstance(exc,CoreError) else {'category':'analysis_failed','fact':type(exc).__name__})
        raise CoreError('analysis_failed','Bound external method failed; originals retained','compare',[str(run)]) from exc
    finally:
        if process is not None:
            if process.poll() is None:
                process.kill();process.wait(timeout=5)
                receipt['terminated_by_tool']='Bounded method timeout/failure; direct owned child only'
            from .core import identity
            receipt['returncode']=process.returncode
            receipt['process_after']={k:v for k,v in identity(process.pid).items() if k!='cookie'}
        receipt['finished_at']=time.time()
        if environment_path.is_file() and not environment_path.is_symlink():
            try:receipt['execution_environment']=load_json(environment_path)
            except Exception:receipt['environment_read_error']='Actual child environment evidence is unreadable'
        for name in ('stdout.log','stderr.log','output.json','execution-environment.json'):
            if (run/name).is_file():receipt['files'][name]=file_digest(run/name)
        atomic_json(run/'receipt.json',receipt)
    binding={'receipt_path':str(run/'receipt.json'),'receipt_sha256':file_digest(run/'receipt.json'),'input_digest':inputs['input_digest']}
    return {'method':'external_python','name':method['name'],'result':output,
            'improvement_confirmed':confirmed,'analysis_binding':binding,
            'limitations':['Successful content binding does not establish that the selected scientific method/assumptions are appropriate.',
                'Dependency versions describe distribution metadata before method code in its actual isolated interpreter, not arbitrary later dynamic import changes.']}


def verify_analysis(root,binding):
    from .evidence import file_digest
    path=Path(binding['receipt_path']);base=Path(root).resolve()/'analyses'
    if (path.is_symlink() or not path.is_file() or path.name!='receipt.json'
            or path.parent.parent.resolve()!=base or file_digest(path)!=binding.get('receipt_sha256')):
        raise CoreError('evidence','External analysis receipt unavailable or changed','index',[str(path)])
    receipt=load_json(path)
    if receipt.get('status')!='complete' or receipt.get('returncode')!=0:
        raise CoreError('evidence','External analysis did not complete successfully','index',[str(path)])
    for name,sha in receipt['files'].items():
        p=path.parent/name
        if name not in ('method.py','input.json','output.json','stdout.log','stderr.log','runner.py','environment-request.json','execution-environment.json') or p.is_symlink() or not p.is_file() or file_digest(p)!=sha:
            raise CoreError('evidence','External analysis original unavailable or changed','index',[str(p)])
    if receipt.get('schema')==2:
        required={'method.py','input.json','output.json','stdout.log','stderr.log','runner.py','environment-request.json','execution-environment.json'}
        if not required.issubset(receipt['files']):
            raise CoreError('evidence','Actual method environment/source originals are incomplete','index')
        environment_request=load_json(path.parent/'environment-request.json')
        if (environment_request.get('dependencies')!=receipt.get('method',{}).get('dependencies',{})
                or environment_request.get('input_digest')!=receipt.get('input_digest')
                or environment_request.get('method_sha256')!=receipt['files']['method.py']
                or environment_request.get('input_sha256')!=receipt['files']['input.json']):
            raise CoreError('evidence','Actual environment request differs from frozen method/input','index')
        observed=load_json(path.parent/'execution-environment.json')
        if observed!=receipt.get('execution_environment') or _valid_environment(observed,environment_request,receipt.get('command',[None])[0])!=receipt.get('dependencies'):
            raise CoreError('evidence','Actual method environment evidence differs from receipt','index')
        if observed.get('process_id')!=receipt.get('process_identity',{}).get('pid'):
            raise CoreError('evidence','Environment proof belongs to another process','index')
    elif receipt.get('schema')!=1 or receipt.get('method',{}).get('dependencies'):
        raise CoreError('evidence','Legacy analysis lacks actual child dependency proof; re-analyze saved originals without remeasurement','index')
    inputs=load_json(path.parent/'input.json');supplied=inputs.pop('input_digest',None)
    if digest(inputs)!=supplied or supplied!=binding.get('input_digest') or supplied!=receipt.get('input_digest'):
        raise CoreError('evidence','External analysis input identity changed','index')
    inputs['input_digest']=supplied
    confirmed=_valid_output(load_json(path.parent/'output.json'),inputs)
    if confirmed!=receipt['improvement_confirmed']:
        raise CoreError('evidence','External analysis conclusion differs from receipt','index')
    return {'receipt':receipt,'inputs':inputs}
