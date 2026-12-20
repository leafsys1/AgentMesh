"""Public operations. Every external action refers to one immutable experiment."""
from __future__ import annotations
import argparse
import importlib.metadata
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from .core import Store, CoreError, atomic_json, digest, load_json


def inspect_facts(root, model_path=None):
    s=Store(root)
    if model_path and model_path not in s.task['allowed']['model_paths']:
        raise CoreError('scope','Model path outside task scope','inspect')
    versions={}
    for name in ['sglang','vllm','vllm-ascend','torch','torch-npu','transformers','ais_bench','ais-bench','pytest']:
        try:versions[name]=importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:versions[name]=None
    facts={'observed_at':time.time(),'hostname':__import__('socket').gethostname(),'versions':versions,'model':None,'unknowns':[]}
    if model_path:
        p=Path(model_path); config=p/'config.json'
        facts['model']={'path':str(p),'config':load_json(config),'config_sha256':__import__('hashlib').sha256(config.read_bytes()).hexdigest(),
            'aggregate_weight_bytes':sum(f.stat().st_size for f in p.glob('*.safetensors')),
            'tokenizer_files':[{'name':f.name,'bytes':f.stat().st_size} for f in p.glob('*token*') if f.is_file()],
            'quantization_description_present':(p/'quant_model_description.json').is_file()}
    for name,argv in [('devices',['npu-smi','info']),('processes',['ps','-eo','pid,pgid,etime,args'])]:
        try:
            r=subprocess.run(argv,capture_output=True,text=True,timeout=15)
            text=r.stdout
            if name=='processes': text='\n'.join(line for line in text.splitlines() if any(x in line.lower() for x in ['sglang','vllm','agent_tuner','ais_bench']))
            facts[name]={'returncode':r.returncode,'stdout':text,'stderr':r.stderr}
        except (OSError,subprocess.TimeoutExpired) as e: facts['unknowns'].append({'fact':name,'reason':str(e)})
    target=Path(root)/'facts'/(str(time.time_ns())+'.json');atomic_json(target,facts)
    return {**facts,'fact_path':str(target),'limitations':['Visibility is not ownership. No other service is stopped. Local node observation only.']}


def estimate(facts, shards):
    model=facts.get('model') or {}; weight=model.get('aggregate_weight_bytes')
    if shards<1: raise CoreError('input','shards must be positive','estimate')
    return {'formula':'aggregate_weight_bytes / shards / 2**30','unit':'GiB per shard (weight bytes only)',
        'value':weight/shards/2**30 if weight is not None else None,'input_weight_bytes':weight,'shards':shards,
        'unknowns':['Replication/sharding imbalance','KV cache','Graph/workspace memory','Communication buffers','Runtime overhead','Performance'],
        'limitation':'Capacity lower bound, not execution approval or throughput prediction.'}


def build_parser():
    p=argparse.ArgumentParser(prog='agent-tuner'); sub=p.add_subparsers(dest='operation',required=True)
    def cmd(name,experiment=False):
        c=sub.add_parser(name);c.add_argument('--root',required=True)
        if experiment:c.add_argument('--experiment',required=True)
        return c
    c=cmd('serve-node');c.add_argument('--binding',required=True);c.add_argument('--token-file',required=True);c.add_argument('--host',required=True);c.add_argument('--port',type=int,required=True);c.add_argument('--deadline',type=float,required=True);c.add_argument('--reconnect-until',type=float)
    c=cmd('init');c.add_argument('--task',required=True)
    c=cmd('inspect');c.add_argument('--model-path')
    c=sub.add_parser('estimate');c.add_argument('--facts',required=True);c.add_argument('--shards',type=int,required=True)
    c=sub.add_parser('permutation-resolution', help='Check attainable one-sided p before running experiments')
    c.add_argument('--baseline-count', required=True, type=int)
    c.add_argument('--candidate-count', required=True, type=int)
    c.add_argument('--alpha', required=True, type=float)
    c=cmd('prepare');c.add_argument('--request',required=True)
    c=cmd('preflight-allocation');c.add_argument('--timeout-seconds',type=float,default=10.)
    c=cmd('close-allocation');c.add_argument('--reason',required=True);c.add_argument('--successor-root',required=True)
    cmd('list');cmd('run',True);cmd('measure',True)
    c=cmd('reconcile',True);c.add_argument('--participant');c.add_argument('--intent',choices=['observe','resume','stop'],default='observe');c.add_argument('--reason',default='')
    c=cmd('read',True);c.add_argument('--file');c.add_argument('--sha256');c.add_argument('--offset',type=int,default=0);c.add_argument('--limit',type=int,default=16000)
    cmd('evidence-index',True)
    c=cmd('collect',True);c.add_argument('--participant',dest='participants',action='append');c.add_argument('--file',dest='files',action='append');c.add_argument('--max-total-bytes',type=int,default=16*1024*1024)
    c=cmd('evaluate',True);c.add_argument('--review');c.add_argument('--objective');c.add_argument('--requests-file')
    c=cmd('compare');c.add_argument('--specification',required=True);c.add_argument('--objective')
    c=cmd('index');c.add_argument('--expected-version',type=int);c.add_argument('--changes')
    return p


def execute(a):
    op=a.operation
    if op=='permutation-resolution':
        from .evaluation import permutation_resolution
        return permutation_resolution(a.baseline_count, a.candidate_count, a.alpha)
    if op=='serve-node':
        from .participant import serve
        serve(a.root,a.binding,a.token_file,a.host,a.port,a.deadline,reconnect_until=a.reconnect_until)
        return {'status':'node_endpoint_stopped','root':a.root}
    # Control and measurement of an existing experiment use its retrievable
    # original source, while evaluation may intentionally use a newer parser.
    if op in ['run','measure','reconcile']:
        st=Store(a.root)
        if op=='run':st.assert_allocation_open()
        record=st.read(a.experiment)
        snapshot=st.path(a.experiment)/'code-snapshot'
        if snapshot.is_dir() and Path(__file__).resolve().parent != (snapshot/'agent_tuner').resolve():
            manifest=load_json(st.path(a.experiment)/'source-manifest.json')
            import hashlib
            actual={p.relative_to(snapshot).as_posix() for p in snapshot.rglob('*.py')}
            if actual!=set(manifest['files']) or any(p.is_symlink() for p in snapshot.rglob('*')) or any('sha256:'+hashlib.sha256((snapshot/name).read_bytes()).hexdigest()!=sha for name,sha in manifest['files'].items()):
                raise CoreError('state_unknown','Original execution source differs; refuse recovery','reconcile')
            env=dict(os.environ);env['PYTHONPATH']=str(snapshot)+(os.pathsep+env['PYTHONPATH'] if env.get('PYTHONPATH') else '')
            env['AIT_CONTAINER_NAME']=st.task.get('measurement_binding',{}).get('container','unknown') if op=='measure' or (op=='reconcile' and a.participant=='measurement') else st.task.get('execution_binding',{}).get('container','unknown')
            command=[sys.executable,'-m','agent_tuner.cli',op,'--root',str(st.root),'--experiment',a.experiment]
            if op=='reconcile':
                command+=['--intent',a.intent,'--reason',a.reason]
                if a.participant:command+=['--participant',a.participant]
            os.execvpe(sys.executable,command,env)

    if op=='init':
        s=Store.create(a.root,load_json(a.task));return {'task':s.task,'scope_digest':s.scope_digest}
    if op=='preflight-allocation':
        from .runtime import preflight_allocation
        return preflight_allocation(a.root,a.timeout_seconds)
    if op=='close-allocation':return Store(a.root).close_allocation(a.reason,a.successor_root)
    if op=='prepare':return Store(a.root).prepare(load_json(a.request))
    if op=='collect':
        from .collection import collect_evidence
        value=collect_evidence(a.root,a.experiment,a.participants,a.files,a.max_total_bytes)
        summary={key:value[key] for key in ('schema','collection_id','experiment_id','request_digest','status',
                 'collection_path','collection_relative','implementation','parameters','selected_files','errors',
                 'bytes_materialized','bytes_downloaded','copy_bytes_reserved','all_requested_files_verified',
                 'inventory_complete_claimed','limitations') if key in value}
        summary['participants']={pid:{'status':item.get('status'),'operation_id':item.get('operation_id'),
                                      'inventory_files':len(item.get('inventory',{}).get('files',[])),
                                      'possibly_truncated':item.get('possibly_truncated')}
                                 for pid,item in value['participants'].items()}
        summary['full_manifest']='Use normal read with collection_relative; no original record was rewritten.'
        return summary
    if op=='list':return Store(a.root).list()
    if op=='inspect':return inspect_facts(a.root,a.model_path)
    if op=='estimate':return estimate(load_json(a.facts),a.shards)
    if op=='reconcile' and a.participant=='measurement' and Store(a.root).read(a.experiment).get('execution_api',1)==1:
        from .measurement import reconcile_measurement
        return reconcile_measurement(a.root,a.experiment,a.intent,a.reason)
    if op in ['run','reconcile']:
        from . import runtime
        if op=='reconcile' and a.participant:
            if a.intent!='observe':raise CoreError('adapter_gap','Use experiment-wide controlled stop/resume; participant selection is observe-only','reconcile')
            value=runtime.reconcile(a.root,a.experiment,'observe')
            value['observation']['participants']={k:v for k,v in value['observation']['participants'].items() if k==a.participant}
            return value
        return runtime.run(a.root,a.experiment) if op=='run' else runtime.reconcile(a.root,a.experiment,a.intent,a.reason)
    if op=='measure':
        from .runtime import reconcile
        return {'fact':'The original coordinator owns the predeclared measurement; this call only observes and never starts a second client.',**reconcile(a.root,a.experiment,'observe')}
    if op in ['read','evidence-index','index']:
        from . import evidence
        if op=='read':return evidence.read_evidence(a.root,a.experiment,a.file,a.sha256,a.offset,a.limit)
        if op=='evidence-index':return evidence.index_evidence(a.root,a.experiment)
        if a.changes is None:
            return evidence.read_index(a.root)
        if a.expected_version is None:raise CoreError('input','--expected-version required for index update','index')
        return evidence.update_index(a.root,a.expected_version,load_json(a.changes))
    from . import evaluation
    if op=='evaluate':return evaluation.evaluate_result(a.root,a.experiment,load_json(a.review) if a.review else None,load_json(a.objective) if a.objective else None,requests_file=a.requests_file)
    if op=='compare':
        specification=load_json(a.specification)
        if a.objective:
            goal=load_json(a.objective)
            if 'objective' in specification and digest(specification['objective'])!=digest(goal):
                raise CoreError('input','CLI objective conflicts with specification.objective','compare')
            specification={**specification,'objective':goal}
        return evaluation.compare_results(a.root,specification)
    raise CoreError('input','Unknown public operation',op)


def main(argv=None):
    args=build_parser().parse_args(argv)
    try:result=execute(args)
    except CoreError as e:
        result={'status':'blocked','category':getattr(e,'category','tool_error'),'fact':str(e),'affected_action':getattr(e,'affected_action',args.operation),'refs':getattr(e,'refs',[]),
                'task_finished':False,'next_decision':'Agent chooses evidence, repair, recovery, another experiment or concrete blocker.'}
        if e.details is not None:result['details']=e.details
        print(json.dumps(result,ensure_ascii=False,default=str));return 2
    except Exception as e:
        print(json.dumps({'status':'unknown','category':'unclassified_error','exception_type':type(e).__name__,'fact':str(e),'affected_action':args.operation,
                          'task_finished':False,'next_decision':'Reconcile original record before retrying external actions.'},ensure_ascii=False));return 3
    print(json.dumps(result,ensure_ascii=False,default=str));return 0

if __name__=='__main__':raise SystemExit(main())
