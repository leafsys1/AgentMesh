"""Reproducible result checks, without choosing experiments or stopping research."""
from __future__ import annotations
import itertools
import json
import math
import statistics
import time
import uuid
from pathlib import Path
from .core import Store, CoreError, atomic_json, digest, load_json
from .evidence import within, file_digest, invalidate_best, decision_digest, _review_evidence, _comparison_evidence


def metric_value(metrics, name, unit=None, statistic=None, min_coverage=1):
    if type(min_coverage) not in (int,float) or not 0 < min_coverage <= 1:
        raise CoreError('input','min_coverage must be in (0,1]','evaluate')
    m = metrics.get(name)
    if not isinstance(m, dict) or not isinstance(m.get('value'), (int, float)) or not math.isfinite(m['value']):
        return None
    if unit is not None and m.get('unit') != unit: return None
    if statistic is not None and m.get('statistic') != statistic: return None
    expected = m.get('expected_sample_count')
    if expected is not None and (expected <= 0 or m.get('sample_count',0) / expected < min_coverage):
        return None
    return m['value']


def check_samples(request, rows):
    protocol = request['protocol']
    planned = {x['id'] for x in protocol['requests']}
    input_requirement = protocol.get('input', {})
    if not isinstance(input_requirement, dict):
        raise CoreError('input', 'Protocol input requirement must be an object', 'evaluate')
    exact_input = input_requirement.get('exact_input_tokens')
    if exact_input is not None and (type(exact_input) is not int or exact_input < 1):
        raise CoreError('input', 'exact_input_tokens must be a positive integer', 'evaluate')
    actual = {}; duplicates = []; unexpected = []
    for row in rows:
        if row.get('phase') != 'measurement': continue
        rid = row.get('request_id')
        if rid not in planned: unexpected.append(rid)
        if rid in actual: duplicates.append(rid)
        actual[rid] = {key:row.get(key) for key in ('status','timeout','nonempty','input_tokens','output_tokens','finish_reason','response_model')}
    missing = sorted(planned-actual.keys())
    failed = set(); timeouts = set(); invalid = set(); unknown = set()
    invalid_input = set(); unknown_input = set()
    output = protocol.get('output', {})
    for rid, row in actual.items():
        if exact_input is not None:
            observed_input = row.get('input_tokens')
            if type(observed_input) is not int or observed_input < 0:
                unknown_input.add(rid)
            elif observed_input != exact_input:
                invalid_input.add(rid)
        if row.get('status') != 'success': failed.add(rid)
        if row.get('timeout'): timeouts.add(rid)
        if row.get('status') == 'success':
            if row.get('nonempty') is False: invalid.add(rid)
            if row.get('nonempty') is None: unknown.add(rid)
            count = row.get('output_tokens')
            if not isinstance(count, int): unknown.add(rid)
            elif count < output.get('min_output_tokens', 1): invalid.add(rid)
            exact = output.get('exact_output_tokens')
            if exact is not None and count is not None and count != exact: invalid.add(rid)
            allowed_finish = output.get('allowed_finish_reasons')
            if allowed_finish:
                if row.get('finish_reason') is None: unknown.add(rid)
                elif row['finish_reason'] not in allowed_finish: invalid.add(rid)
            expected_model = output.get('response_model')
            if expected_model:
                if row.get('response_model') is None: unknown.add(rid)
                elif row['response_model'] != expected_model: invalid.add(rid)
    bad = failed | timeouts | invalid | invalid_input | set(missing)
    return {'planned': len(planned), 'completed': len(planned & actual.keys()), 'missing': missing,
            'failed_ids': sorted(failed), 'timeout_ids': sorted(timeouts), 'invalid_output_ids': sorted(invalid),
            'unknown_output_ids': sorted(unknown), 'duplicate_ids': duplicates, 'unexpected_ids': unexpected,
            'invalid_input_ids': sorted(invalid_input), 'unknown_input_ids': sorted(unknown_input),
            'exact_input_tokens': exact_input,
            'error_rate': len(bad & planned)/len(planned) if planned else None,
            'output': 'not_met' if invalid or invalid_input or failed or missing else 'unknown' if unknown or unknown_input else 'met',
            'integrity': 'invalid' if duplicates or unexpected else 'partial' if missing else 'complete'}


def validate_metric_contract(objective):
    from .measurement import builtin_metric_contracts
    contracts = builtin_metric_contracts()
    for rule in objective.get('constraints', []):
        name = rule.get('metric')
        supported = contracts.get(name)
        if not supported or any(rule.get(k) not in (None, v) for k,v in zip(('unit','statistic'),supported)):
            raise CoreError('adapter_gap',f'Built-in scorer cannot provide {name} with the requested unit/statistic. '
                            'Use the project scorer or agree the metric definition before deployment.','prepare')
        if rule.get('op') not in ('<','<=','>','>=','==') or type(rule.get('value')) not in (int,float) or not math.isfinite(rule['value']):
            raise CoreError('input','Target requires a supported comparison and finite threshold','prepare')
        coverage = rule.get('min_coverage',1)
        if type(coverage) not in (float,int) or not 0 < coverage <= 1:
            raise CoreError('input','min_coverage must be in (0,1]','prepare')


def evaluate_thresholds(metrics, objective, output_status):
    ops = {'<=': lambda a,b:a<=b, '>=':lambda a,b:a>=b, '<':lambda a,b:a<b, '>':lambda a,b:a>b, '==':lambda a,b:a==b}
    checks=[]
    for rule in objective.get('constraints', []):
        op=rule.get('op')
        if op not in ops: raise CoreError('input','Unknown objective operator','evaluate')
        coverage = rule.get('min_coverage',1)
        entry = metrics.get(rule['metric'],{})
        value=metric_value(metrics,rule['metric'],rule.get('unit'),rule.get('statistic'),coverage)
        check={'rule':rule,'observed':value,'status':'unknown' if value is None else 'met' if ops[op](value,rule['value']) else 'not_met'}
        if 'expected_sample_count' in entry:
            check.update(sample_count=entry['sample_count'], expected_sample_count=entry['expected_sample_count'],
                         min_coverage=coverage)
        checks.append(check)
    target = 'not_applicable' if not checks else 'not_met' if output_status=='not_met' or any(x['status']=='not_met' for x in checks) else 'unknown' if output_status!='met' or any(x['status']=='unknown' for x in checks) else 'met'
    return {'goal_version': objective.get('version'), 'checks': checks, 'status': target,
            'limitation': 'Meeting a threshold is not a tool decision to stop research.'}



def _records_path(base,record,relative):
    path=within(base,relative)
    if relative=='raw/requests.jsonl':return path,None
    from .collection import collection_sources
    sources,_,errors=collection_sources(base,record)
    source=sources.get(relative);participant=record['request']['config'].get('measurement',{}).get('id')
    if (source is None or source.get('participant_id')!=participant or source.get('role')!='measurement'
            or source.get('remote_relative')!='raw/requests.jsonl' or not source.get('materialized')):
        raise CoreError('evidence','Request records must be the original raw file or an explicitly verified measurement collection copy','evaluate',[str(path)])
    return path,source


def _stream_samples(request,path,binding):
    import hashlib,os
    from .request_evidence import RequestCohort,metric_projection
    cohort=RequestCohort(request,binding);metric_rows=[]
    version=lambda st:(st.st_dev,st.st_ino,st.st_size,st.st_mtime_ns,st.st_ctime_ns)
    before=path.lstat();h=hashlib.sha256();count=0
    with path.open('rb') as stream:
        if version(os.fstat(stream.fileno()))!=version(before):
            raise CoreError('evidence_changing','Request-record identity changed before evaluation','evaluate',[str(path)])
        def rows():
            nonlocal count
            for number,line in enumerate(stream,1):
                h.update(line)
                if not line.strip():continue
                try:value=json.loads(line)
                except ValueError as exc:raise CoreError('evidence','Invalid request JSONL line '+str(number),'evaluate',[str(path)]) from exc
                if not isinstance(value,dict):raise CoreError('evidence','Request JSONL row is not an object','evaluate',[str(path)])
                count+=1
                if cohort.accept(value,number):
                    metric_rows.append(metric_projection(value));yield value
        checks=check_samples(request,rows())
        if version(os.fstat(stream.fileno()))!=version(before) or version(path.lstat())!=version(before):
            raise CoreError('evidence_changing','Request records changed during evaluation; no conclusion published','evaluate',[str(path)])
    return checks,{'sha256':'sha256:'+h.hexdigest(),'bytes':before.st_size,'rows':count,
                  'read_version':list(version(before)),'method':'stream JSONL and hash same bytes; full row bodies not retained',
                  'cohort':cohort.evidence()},metric_rows

def _timing_boundary(protocol, result, rows, schema):
    """Resolve the scoring boundary without rewriting the report or its source rows."""
    def observations():
        if schema >= 3 or 'timing_boundary' in protocol:
            yield 'protocol', protocol.get('timing_boundary', 'wire')
        if schema >= 3 or 'timing_boundary' in result:
            yield 'report', result.get('timing_boundary')
        for i, row in enumerate(rows, 1):
            if row['phase'] == 'measurement' and row.get('status') == 'success':
                if schema >= 3 or 'timing_boundary' in row:
                    yield f'request row {i}', row.get('timing_boundary')

    boundary = None
    for source, value in observations():
        if value not in ('wire', 'client_complete'):
            raise CoreError('evidence', f'Missing or invalid timing boundary in {source}', 'evaluate')
        if boundary is not None and value != boundary:
            raise CoreError('evidence', f'Conflicting timing boundary in {source}: {value} vs {boundary}', 'evaluate')
        boundary = value
    # Only legacy reports can lack all three sources.
    return boundary or 'client_complete'


def _measurement_facts(base,rec,experiment,selected):
    """Read current originals once; do not publish, evaluate, lock or mutate."""
    result_path=within(base,'measurement-result.json'); result=load_json(result_path)
    if result.get('experiment_id')!=experiment or result.get('request_digest')!=rec['request_digest']:
        raise CoreError('evidence','Measurement is bound to a different immutable request','evaluate',[str(result_path)])
    rows_path,expected_source=_records_path(base,rec,selected)
    from .request_evidence import measurement_binding,check_metric_inputs
    from .measurement import METRIC_SCHEMA, half_open_peak, summarize
    binding,operation_check=measurement_binding(rec,experiment)
    checks,records,metric_rows=_stream_samples(rec['request'],rows_path,binding)
    records['operation_binding']=operation_check
    identity_status=records['cohort']['status']
    if operation_check['status']=='invalid':identity_status='invalid'
    elif operation_check['status']!='complete' and identity_status!='invalid':identity_status='unknown'
    checks['identity']=identity_status
    if identity_status=='invalid':checks['integrity']='invalid'
    elif identity_status!='complete' and checks['integrity']=='complete':checks['integrity']='unknown'
    if expected_source and records['sha256']!=expected_source['sha256']:
        raise CoreError('evidence','Selected request copy differs from bound producer original','evaluate',[str(rows_path)])
    records.update(path=selected,source=expected_source)
    schema = result.get('metric_schema', 1)
    if type(schema) is not int or schema not in (1, 2, METRIC_SCHEMA):
        raise CoreError('evidence', 'Unsupported measurement metric schema', 'evaluate')
    boundary = _timing_boundary(rec['request']['protocol'], result, metric_rows, schema)
    input_issues=check_metric_inputs(metric_rows)
    # Preserve the prior schema-1 enrichment to schema 2, including its peak semantics.
    metric={} if input_issues else summarize(metric_rows, schema=max(2, schema))
    reported=result.get('metrics')
    reported_digest = digest(reported) if isinstance(reported,dict) else None
    matches = reported_digest == digest(metric)
    legacy = False
    if not matches and schema==1 and not input_issues and reported_digest:
        legacy = reported_digest == digest(summarize(metric_rows,schema=1))
    metric_checks={'status':'unknown' if input_issues or identity_status=='unknown' or not isinstance(reported,dict) else
                   'complete' if matches or legacy else 'invalid',
                   'input_issues':input_issues,'recomputed_digest':digest(metric),
                   'reported_digest':reported_digest,'verified_legacy_report':legacy,
                   'basis':'production summarize over the same identity-qualified stream as sample checks'}
    metric_checks['reported_schema'] = schema
    metric_checks['timing_boundary'] = boundary
    if 'observed_peak_concurrency' in metric:
        peak = metric['observed_peak_concurrency']['value']
        metric_checks['half_open_peak'] = peak if schema >= 3 else half_open_peak(metric_rows)
    if metric_checks['status']=='invalid':metric_checks['reason']='Reported metrics differ from the qualified request cohort'
    elif metric_checks['status']=='unknown':metric_checks['reason']='Required metric inputs, request identity facts or reported metrics unavailable'
    saved_cohort=result.get('request_evidence')
    if operation_check['status']=='complete' and saved_cohort is not None and saved_cohort!=records['cohort']:
        checks['identity']='invalid';checks['integrity']='invalid'
        records['cohort_binding_error']='Saved measurement cohort differs from the evaluated original'
    if binding['operation_id'] is not None and result.get('operation_id')!=binding['operation_id']:
        if not result.get('operation_id'):
            if checks['identity']!='invalid':checks['identity']='unknown'
            if checks['integrity']=='complete':checks['integrity']='unknown'
            records['operation_result_error']='Measurement result operation is unavailable'
        else:
            checks['identity']='invalid';checks['integrity']='invalid'
            records['operation_result_error']='Measurement result operation differs from original submission'
    return result,checks,records,metric,metric_checks


def evaluate_result(root, experiment, review=None, objective=None, requests_file=None):
    from .source_snapshot import run_frozen
    return run_frozen('evaluate',root,experiment=experiment,review=review,objective=objective,requests_file=requests_file)


def _evaluate_result(root, experiment, review=None, objective=None, requests_file=None, *, implementation):
    # Serialize derived current pointers separately from the live worker record.
    import fcntl
    base=Store(root).path(experiment)
    with (base/'.evaluation.lock').open('a+') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        return _evaluate_locked(root,experiment,review,objective,requests_file=requests_file,implementation=implementation)


def _evaluate_locked(root, experiment, review=None, objective=None, requests_file=None, *, implementation):
    from .publication import recover_publications
    recover_publications(root,experiment)
    store=Store(root); rec=store.read(experiment); base=store.path(experiment)
    current_path=base/'current-evaluation.json'
    previous=load_json(current_path) if current_path.exists() else None
    if previous is not None and review is None and previous.get('review_ref'):
        # A new parser/compare must not silently forget already supplied quality
        # evidence merely because this invocation adds no new review material.
        review=load_json(within(base,previous['review_ref']))
        _review_evidence(base,review,experiment,rec['request_digest'],previous['review_ref'],previous.get('review_binding'),'evaluate')
    selected=requests_file or (previous or {}).get('request_records',{}).get('path') or 'raw/requests.jsonl'
    result,checks,records,metric,metric_checks=_measurement_facts(base,rec,experiment,selected)
    result_path=within(base,'measurement-result.json');expected_source=records['source']
    goal=objective if objective is not None else store.task.get('objective',{'version':'unspecified'})
    evidence_refs=[{'path':'measurement-result.json','sha256':file_digest(result_path)}, {'path':selected,'sha256':records['sha256']}]
    if expected_source:
        manifest=Path(*Path(selected).parts[:2])/'manifest.json'
        evidence_refs.append({'path':manifest.as_posix(),'sha256':file_digest(within(base,manifest))})
    # Preserve incoming reviews as bound immutable additions; an Agent's opinion
    # cannot replace missing request facts or create formal metrics.
    review_ref=None
    if review is not None:
        _review_evidence(base,review,experiment,rec['request_digest'],action='evaluate')
        review_ref='reviews/'+digest(review)+'.json'
        p=base/review_ref
        if not p.exists(): atomic_json(p,review)
        elif digest(load_json(within(base,review_ref)))!=digest(review):
            raise CoreError('evidence','Saved late review bytes differ from their identity','evaluate',[str(p)])
        if review.get('output_quality')=='not_met': checks['output']='not_met'
        if checks['output']=='met' and rec['request']['protocol'].get('output',{}).get('quality_check_required') and review.get('output_quality')!='met': checks['output']='unknown'
    elif checks['output']=='met' and rec['request']['protocol'].get('output',{}).get('quality_check_required'):
        checks['output']='unknown'
    diagnostic=rec['request']['protocol']['kind']=='diagnostic'
    profile=result.get('profile',{})
    validity='invalid' if checks['integrity']=='invalid' or metric_checks['status']=='invalid' else 'partial' if checks['integrity']!='complete' or metric_checks['status']!='complete' or checks['output']!='met' else 'valid'
    if diagnostic and rec['request']['protocol'].get('profile',{}).get('enabled') and profile.get('status') not in ['complete','collected','valid']:
        validity='partial'
    ev={'schema':1,'evaluation_id':uuid.uuid4().hex,'experiment_id':experiment,'request_digest':rec['request_digest'],
        'created_at':time.time(),'implementation':implementation,'goal':goal,'goal_digest':digest(goal),
        'evidence_refs':evidence_refs,'request_records':records,'review_ref':review_ref,'review_binding':{'path':review_ref,'sha256':file_digest(base/review_ref)} if review_ref else None,'sample_checks':checks,'validity':validity,
        'timing_boundary':metric_checks['timing_boundary'],
        'output_requirements':checks['output'],'metrics':metric,'metric_checks':metric_checks,'diagnostic':diagnostic,
        'comparison':{'status':'noncomparable' if diagnostic else 'not_established','reason':'Diagnostic is not a formal performance result' if diagnostic else 'No bound comparison/stability evidence supplied'},
        'improvement_confirmed':False,'eligible_confirmed_best':False,'target':evaluate_thresholds(metric,goal,checks['output']),
        'limitations':result.get('limitations',[])+['A single point estimate cannot establish improvement.','This evaluation does not verify general semantic quality.']}
    if ev['validity']!='valid' and ev['target']['status']=='met':ev['target']['status']='unknown'
    if diagnostic: ev['target']['status']='not_applicable'
    ev['decision_digest']=decision_digest(ev)
    changed=previous is not None and decision_digest(previous)!=ev['decision_digest']
    if previous is not None:
        old_path=base/'evaluations'/(previous['evaluation_id']+'.json')
        if not old_path.is_file() or digest(load_json(old_path))!=digest(previous):
            raise CoreError('evidence','Previous current evaluation has no matching immutable original','evaluate',[str(old_path)])
        ev['previous_evaluation']={'evaluation_id':previous['evaluation_id'],'path':str(old_path),
            'sha256':file_digest(old_path),'relation':'supersedes_current_decision' if changed else 'retains_decision_with_new_derivation',
            'decision_changed':changed,'previous_goal_digest':previous.get('goal_digest')}
    path=base/'evaluations'/(ev['evaluation_id']+'.json'); atomic_json(path,ev)
    # A valid baseline below the target remains usable comparison evidence.
    # Real goal/constraint/quality revisions change the decision and still
    # withdraw affected conclusions; an equivalent not_met review does not.
    withdraw=changed or ev['validity']!='valid' or ev['output_requirements']!='met'
    invalidate_best(root,experiment,str(path),'Re-evaluation changed applicable facts/decision or no longer qualifies output/evidence/constraints' if withdraw else 'Re-evaluation retains the decision under the new derivation',publish_current=ev,withdraw=withdraw)
    return {**ev,'evaluation_path':str(path)}


def _allocation_count(baseline_count, candidate_count):
    if (any(type(n) is not int or n < 2 for n in (baseline_count, candidate_count))
            or baseline_count + candidate_count > 16):
        raise CoreError('input','Need 2+ independent experiments per group; at most 16 total','compare')
    return math.comb(baseline_count + candidate_count, candidate_count)


def permutation_resolution(baseline_count, candidate_count, alpha):
    """Best possible one-sided p without ties. No power or stopping guarantee."""
    total = _allocation_count(baseline_count, candidate_count)
    if type(alpha) not in (int, float) or not 0 < alpha <= 0.1:
        raise CoreError('input','Supply selected alpha in (0,0.1] and its task rationale','compare')
    return {'permutations': total, 'minimum_attainable_p': 1 / total,
            'alpha': alpha, 'alpha_reachable': 1 / total <= alpha}


def permutation_test(baseline, candidate, direction):
    _allocation_count(len(baseline), len(candidate))
    if direction not in ['maximize','minimize']: raise CoreError('input','Explicit comparison direction required','compare')
    sign=1 if direction=='maximize' else -1
    observed=sign*(statistics.mean(candidate)-statistics.mean(baseline))
    all_values=list(baseline)+list(candidate); total=0; extreme=0
    for subset in itertools.combinations(range(len(all_values)),len(candidate)):
        selected=set(subset)
        c=[v for i,v in enumerate(all_values) if i in selected]
        b=[v for i,v in enumerate(all_values) if i not in selected]
        delta=sign*(statistics.mean(c)-statistics.mean(b))
        total+=1; extreme+=delta>=observed-1e-12
    return {'method':'exact_one_sided_permutation_mean','baseline':baseline,'candidate':candidate,'mean_difference_in_direction':observed,'p_value':extreme/total,'permutations':total,
            'assumptions':['Independent experiments, exchangeable under null, same valid protocol and comparable environment.'],
            'limitation':'Requests within one experiment are not independent experiment repetitions.'}


def _configuration_projection(config, paths):
    """Mask Agent-declared JSON Pointer variables; retain actual differences."""
    projected=json.loads(json.dumps(config));observed={}
    if len(paths)>32:raise CoreError('input','At most 32 explicit configuration variable paths','compare')
    for path in paths:
        if not isinstance(path,str) or not path.startswith('/') or len(path)>512 or path=='/':
            raise CoreError('input','Configuration variable must be a bounded JSON Pointer','compare')
        raw=path[1:].split('/')
        if len(raw)>16 or any('~' in item.replace('~0','').replace('~1','') for item in raw):
            raise CoreError('input','Invalid configuration JSON Pointer','compare')
        keys=[item.replace('~1','/').replace('~0','~') for item in raw]
        parent=projected
        for key in keys[:-1]:
            try:parent=parent[int(key)] if isinstance(parent,list) and key.isdigit() else parent[key]
            except (KeyError,IndexError,TypeError,ValueError) as exc:
                raise CoreError('input','Configuration variable parent does not exist: '+path,'compare') from exc
        key=keys[-1]
        if isinstance(parent,list):
            if not key.isdigit() or int(key)>=len(parent):
                raise CoreError('input','Configuration variable list index does not exist: '+path,'compare')
            observed[path]={'present':True,'value':parent[int(key)]};parent[int(key)]={'$comparison_variable':path}
        elif isinstance(parent,dict):
            observed[path]={'present':key in parent,'value':parent.get(key)}
            parent[key]={'$comparison_variable':path}
        else:raise CoreError('input','Configuration variable parent is not an object/list: '+path,'compare')
    return projected,observed


def _resource_footprint(config):
    groups=config.get('service_groups',config.get('groups'))
    if isinstance(groups,list):
        return {'service_groups':[{'id':g.get('id',g.get('group_id')),'role':g.get('role'),'params':g.get('params',{}),
                           'participants':[{k:p.get(k) for k in ['id','participant_id','node','container','channel','rank','devices','model_path','params'] if k in p} for p in g.get('participants',[])]} for g in groups]}
    return {key:config.get(key) for key in ['node','container','devices']}


def compare_results(root, specification):
    """Only evaluates an explicitly selected comparison; never selects next run."""
    from .source_snapshot import run_frozen
    return run_frozen('compare',root,specification=specification)


def _comparison_objective(store, specification, ids):
    """Select one explicit goal without mutating Task or silently resolving conflicts.

    A current evaluation is an experiment-local selection. Reusing unanimous
    current goals is useful for a deliberate override followed by comparison;
    a mixed set requires an explicit objective before any new derivation runs.
    """
    if 'objective' in specification:
        goal=specification['objective']
        if not isinstance(goal,dict):
            raise CoreError('input','Comparison objective must be an object','compare')
        return goal,{'mode':'explicit_specification','goal_digest':digest(goal)}
    selected=[]
    for eid in ids:
        base=store.path(eid);current_path=base/'current-evaluation.json'
        if current_path.exists():
            current=load_json(current_path)
            original=within(base,'evaluations/'+current['evaluation_id']+'.json')
            if digest(load_json(original))!=digest(current):
                raise CoreError('evidence','Current evaluation has no matching immutable original','compare',[str(original)])
            goal=current.get('goal')
            if not isinstance(goal,dict) or current.get('goal_digest')!=digest(goal):
                raise CoreError('evidence','Current evaluation goal binding differs','compare',[str(original)])
            selected.append({'experiment_id':eid,'goal':goal,'source':'current_evaluation',
                             'evaluation_path':str(original),'evaluation_sha256':file_digest(original)})
        else:
            selected.append({'experiment_id':eid,'goal':store.task.get('objective',{'version':'unspecified'}),'source':'task_objective'})
    identities={digest(item['goal']) for item in selected}
    if len(identities)!=1:
        raise CoreError('objective_conflict','Selected current/Task objectives differ; explicitly supply one comparison objective; no evaluations were replaced','compare',
                        [str(item.get('evaluation_path','task objective: '+item['experiment_id'])) for item in selected])
    return selected[0]['goal'],{'mode':'unanimous_current_or_task','goal_digest':next(iter(identities)),
                                'inputs':[{k:v for k,v in item.items() if k!='goal'} for item in selected]}


def _compare_results(root, specification, *, implementation):
    s=Store(root); groups=[]; evals=[]; ids=[]
    if specification.get('direction') not in ('maximize','minimize'):
        raise CoreError('input','Explicit comparison direction required','compare')
    external=isinstance(specification.get('method'),dict) and specification['method'].get('kind')=='external_python'
    if 'method' in specification and not external and specification.get('method')!={'kind':'screening'}:
        raise CoreError('input','Unknown comparison method; use the default repeat test, screening or external_python','compare')
    method=specification.get('method',{})
    screening=isinstance(method,dict) and method.get('kind')=='screening'
    for key in ['baseline','candidate']:
        group_ids=specification.get(key)
        if not isinstance(group_ids,list) or len(group_ids)<(1 if external or screening else 2) or not all(isinstance(eid,str) for eid in group_ids):
            raise CoreError('input','Provide independent baseline and candidate IDs in the counts required by the comparison method','compare')
        for eid in group_ids:
            if eid in ids:raise CoreError('input','Repeated experiment cannot count as independent repeat','compare')
            s.read(eid);ids.append(eid)
    goal,objective_selection=_comparison_objective(s,specification,ids)
    ids=[]
    for key in ['baseline','candidate']:
        group=[]
        for eid in specification[key]:
            if eid in ids: raise CoreError('input','Repeated experiment cannot count as independent repeat','compare')
            ids.append(eid); ev=_evaluate_result(root,eid,objective=goal,implementation=implementation);evals.append(ev)
            if ev['validity']!='valid' or ev['output_requirements']!='met' or (ev['diagnostic'] and not screening):
                raise CoreError('noncomparable','Require valid, output-qualified results and formal runs for confirmation','compare')
            value=metric_value(ev['metrics'],specification['metric'],specification['unit'],specification['statistic'],specification.get('min_coverage',1))
            if value is None: raise CoreError('evidence','Metric unit/statistic missing or mismatched','compare')
            group.append(value)
        groups.append(group)
    requests=[s.read(e)['request'] for e in ids]
    variables=specification.get('allowed_configuration_changes',[])
    if not isinstance(variables,list) or not all(isinstance(key,str) for key in variables):
        raise CoreError('input','allowed_configuration_changes must be a list of parameter names','compare')
    declared_paths=specification.get('allowed_configuration_paths',[])
    if not isinstance(declared_paths,list):raise CoreError('input','allowed_configuration_paths must be a list of JSON Pointers','compare')
    paths=list(dict.fromkeys(declared_paths+['/params/'+key.replace('~','~0').replace('/','~1') for key in variables]))
    from .candidate_identity import comparable_config
    configs=[];differences=[]; candidate_views={}
    for eid,q in zip(ids,requests):
        semantic=comparable_config(s,eid)
        candidate_views[eid]=digest(semantic)
        projected,observed=_configuration_projection(semantic,paths)
        configs.append(projected);differences.append({'experiment_id':eid,'declared_variables':observed,'actual_resources':_resource_footprint(q['config'])})
    if len({digest(c) for c in configs})!=1:
        raise CoreError('noncomparable','Model/topology/environment or undeclared configuration differences','compare')
    if len({e['goal_digest'] for e in evals})!=1:
        raise CoreError('noncomparable','Goal version differs','compare')
    if len({ev.get('timing_boundary','client_complete') for ev in evals})!=1:
        raise CoreError('noncomparable','Actual timing boundaries differ','compare')
    peak = 'observed_peak_concurrency'
    uses_peak = specification['metric'] == peak or any(r['metric'] == peak for r in goal.get('constraints', []))
    if uses_peak and any(ev['metric_checks']['reported_schema'] >= 3 for ev in evals):
        if any(ev['metric_checks'].get('half_open_peak') != ev['metrics'][peak]['value'] for ev in evals):
            raise CoreError('noncomparable', 'Legacy peak changes under half-open intervals', 'compare')
    from .workload import timed_protocol
    fingerprints={digest(timed_protocol(q['protocol'], ev.get('timing_boundary','client_complete'))) for q,ev in zip(requests,evals)}
    if len(fingerprints)!=1: raise CoreError('noncomparable','Protocol differs','compare')
    # These are explicit evidence refs, not a confidence/approved boolean. The
    # Agent must preserve actual cache, version and interference observations.
    _comparison_evidence(root,specification)
    if external:
        from .external_analysis import execute_analysis
        calc=execute_analysis(root,specification,evals,requests,goal)
    elif screening:
        sign=1 if specification['direction']=='maximize' else -1
        calc={'method':'screening','baseline':groups[0],'candidate':groups[1],
              'mean_difference_in_direction':sign*(statistics.mean(groups[1])-statistics.mean(groups[0])),
              'limitation':'Descriptive candidate selection; no statistical confirmation.'}
    else:
        alpha=specification.get('alpha')
        resolution = permutation_resolution(len(groups[0]), len(groups[1]), alpha)
        calc = permutation_test(*groups, specification['direction'])
        calc.update(resolution)
        if not resolution['alpha_reachable']:
            calc['limitation'] += ' No allocation at these group sizes can reach the selected alpha.'
    split=len(specification['baseline'])
    baseline_constraints_met=all(x['target']['status'] in ['met','not_applicable'] for x in evals[:split])
    candidate_constraints_met=all(x['target']['status'] in ['met','not_applicable'] for x in evals[split:])
    # Statistical improvement and target satisfaction answer different questions.
    # An output-qualified low baseline can demonstrate improvement, and a real
    # improvement can remain insufficient for the selected delivery objective.
    confirmed=calc['improvement_confirmed'] if external else not screening and calc['mean_difference_in_direction']>0 and calc['p_value']<=alpha
    candidate_digests=sorted({candidate_views[eid] for eid in ids[split:]})
    homogeneous=len(candidate_digests)==1
    from .candidate_identity import implementation_use
    use = implementation_use(s,specification)
    eligible=confirmed and candidate_constraints_met and homogeneous and not use['missing']
    subject={'kind':'single_configuration' if homogeneous else 'heterogeneous_candidate_group',
             'configuration_digest':candidate_digests[0] if homogeneous else None,
             'candidate_configuration_digests':candidate_digests,'experiment_ids':specification['candidate']}
    out={'schema':1,'comparison_id':uuid.uuid4().hex,'created_at':time.time(),'implementation':implementation,'specification':specification,'calculation':calc,
         'comparison':'comparable_under_documented_assumptions','improvement_confirmed':confirmed,
         'eligible_confirmed_best':eligible,'implementation_use':use,'goal':goal,'goal_digest':digest(goal),'objective_selection':objective_selection,
         'baseline_constraints_met':baseline_constraints_met,'candidate_constraints_met':candidate_constraints_met,
         'hard_constraints_met':candidate_constraints_met,'hard_constraints_scope':'candidate_group',
         'comparison_subject':subject,'promotion_experiment_ids':specification['candidate'] if eligible else [],
         'configuration_differences':differences,'resource_interpretation':'Absolute metrics compared under explicit declared variables; no automatic efficiency conversion or equal-resource assumption.',
         'evaluation_refs':[e['evaluation_path'] for e in evals],
         'evaluation_bindings':[{'experiment_id':e['experiment_id'],'path':e['evaluation_path'],'sha256':file_digest(e['evaluation_path']),'decision_digest':e['decision_digest']} for e in evals],
         'limitations':['Content bindings do not establish that comparability interpretation is correct; independent review is needed for final promotion.',
                        'A heterogeneous candidate-group statistic does not verify any individual configuration; it has no single-configuration promotion eligibility.']}
    if use['required_participants']:
        out['limitations'].append('Bound participant artifacts do not prove individual branch execution. Review the actual workload paths before attribution.')
    out['configuration_identity_version']=2
    if external:out['analysis_binding']=calc['analysis_binding']
    atomic_json(Path(root)/'comparisons'/(out['comparison_id']+'.json'),out)
    return out
