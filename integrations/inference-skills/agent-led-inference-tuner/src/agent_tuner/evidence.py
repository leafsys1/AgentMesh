"""Persistent references and bounded reads. No model or measurement side effects."""
from __future__ import annotations
import hashlib
import json
import os
import time
import uuid
from pathlib import Path
from .core import Store, CoreError, atomic_json, digest, load_json


def file_digest(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as f:
        for block in iter(lambda: f.read(1024 * 1024), b''):
            h.update(block)
    return 'sha256:'+h.hexdigest()


def within(base, relative):
    base = Path(base).resolve()
    if Path(relative).is_absolute() or '..' in Path(relative).parts:
        raise CoreError('input', 'Evidence path must be relative within the experiment', 'read')
    p = base / relative
    if p.is_symlink() or not p.resolve().is_relative_to(base):
        raise CoreError('evidence', 'Evidence symlink/path escapes experiment', 'read')
    if not p.is_file():
        raise CoreError('evidence', f'Original unavailable: {relative}', 'read', [str(p)])
    return p


def producer_container(relative, task, config):
    if config.get('service_groups'):
        return task.get('controller_binding',{}).get('container','unknown; inspect artifact_sources')
    if relative.startswith('raw/profile/'):
        return config['container']
    if relative.startswith(('raw/', 'measurement-', 'profile-control')):
        return task.get('measurement_binding', {}).get('container', 'unknown')
    if relative.startswith(('source-', 'code-snapshot/', 'service-', 'worker', 'record', 'request')):
        return config['container']
    return 'unknown; inspect original producer metadata'


def index_evidence(root, experiment):
    s = Store(root); r = s.read(experiment); base = s.path(experiment)
    config = r['request']['config']; entries = []
    controller=s.task.get('controller_binding',s.task.get('execution_binding',{}))
    materializations=dict(r.get('artifact_sources',{}))
    from .collection import collection_sources
    appended_sources,appended_remote,collection_errors=collection_sources(base,r)
    materializations.update(appended_sources)
    invalid_collections={Path(error['path']).parent.name for error in collection_errors}
    result_path = base/'measurement-result.json'
    result = load_json(result_path) if result_path.exists() else {}
    producers = result.get('evidence_producers', {})
    from .artifact_provenance import profile_observations,projection_origin,source_record
    profile_reads,profile_originals=profile_observations(result)
    for p in sorted(base.rglob('*')):
        rel = p.relative_to(base).as_posix()
        if not p.is_file() or p.is_symlink() or rel.startswith('evidence-index/') or p.name.endswith('.lock'):
            continue
        checked = within(base, rel)
        before = checked.stat()
        sha = file_digest(checked)
        after = checked.stat()
        if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
            entries.append({'path': rel, 'status': 'changing', 'limitation': 'Retry bounded read of this original'})
            continue
        original=materializations.get(rel,{})
        source,transport,copy_metadata=projection_origin(rel,original,producers,profile_reads)
        parts=Path(rel).parts
        collection_id=parts[1] if len(parts)>3 and parts[0]=='collections' and parts[2]=='artifacts' else None
        unverified_collection=bool(collection_id and (collection_id in invalid_collections or not original))
        if unverified_collection:
            # This is a local storage location, not evidence that the controller
            # produced the damaged/unregistered source artifact.
            source={'node':'unknown','container':'unknown','participant_id':None,'group_id':None,
                    'role':None,'operation_id':None,'path':None}
        if unverified_collection:copy_metadata={}
        qualification=({'status':'collection_invalid' if collection_id in invalid_collections else 'unverified_collection_artifact',
                        'limitation':'Local collection bytes have no currently verified producer binding; only storage and local hash are known.'}
                       if unverified_collection else {})
        entries.append({**qualification,'path':rel,'sha256':sha,'bytes':after.st_size,
                        **copy_metadata,
                        'source':source_record(source,controller.get('node',config.get('node','unknown')),producer_container(rel,s.task,config),str(p)),
                        'transport':None if unverified_collection else transport,
                        'storage':{'node':controller.get('node',config.get('node','unknown')),'path':str(p),
                                   'copied_from_remote':None if unverified_collection else bool(original),'shared_mount':False if original and not unverified_collection else 'not assumed'},
                        'persistent_path':str(p),'read_method':'agent-tuner read --root ROOT --experiment ID --file '+rel,
                        'snapshot_at':time.time(),'mutable_until_terminal':r['phase'] not in ('released','cancelled')})
    for rel,original in materializations.items():
        if original.get('materialized',True):continue
        source,transport,copy_metadata=projection_origin(rel,original,producers,profile_reads)
        entries.append({'path':rel,'sha256':original.get('sha256'),'bytes':original.get('bytes'),
                        **copy_metadata,'status':'transit_copy_retained' if copy_metadata else 'producer_original_retained',
                        'source':source_record(source),'transport':transport,'storage':None,
                        'read_method':'Use original_access for full source analysis; transit preview may be read through its original bound operation and remote_relative. No total analysis cap.',
                        'limitation':'No controller copy. Entry hash/bytes describe the retained transit file; source hash/bytes describe the complete producer original when observed.'})
    represented={(item.get('source',{}).get('node'),item.get('source',{}).get('operation_id'),item.get('source',{}).get('path')) for item in entries}
    for item in profile_originals:
        source={**item.get('source',{}),'bytes':item.get('bytes'),'sha256':item.get('sha256'),'content_kind':'producer_original'}
        key=(source.get('node'),source.get('operation_id'),source.get('path'))
        if key in represented:continue
        represented.add(key)
        entries.append({'path':'producer-originals/'+str(source.get('participant_id'))+'/'+item['path'],
                        'sha256':item.get('sha256'),'bytes':item.get('bytes'),'status':'producer_original_inventoried',
                        'content_kind':'producer_original_snapshot','source':source_record(source),
                        'transport':None,'storage':None,'copy':None,'original_access':item['original_access'],
                        'read_method':'Analyze in recorded source container or use storage-pinned Participant.read with this exact original_access file, version and bounded ranges.',
                        'limitation':'Saved inventory observation; no preview/controller bytes or diagnostic sufficiency claimed.'})
    for item in appended_remote:
        entries.append({**item,'path':'collections/'+item['collection_id']+'/producer-originals/'+item['source']['participant_id']+'/'+item['path'],
                        'limitation':'Producer snapshot only; no local file or new capture is implied.'})
    entries.extend(collection_errors)
    snap = {'schema': 1, 'experiment_id': experiment, 'request_digest': r['request_digest'],
            'collection_errors':collection_errors,'created_at': time.time(), 'verification_type': 'synthetic_process' if s.task.get('test_only') or r['request'].get('synthetic') else 'target_environment_unreviewed',
            'files': entries, 'limitations': ['File identity establishes content, not authorization or physical resource exclusivity.']}
    ref = base / 'evidence-index' / (uuid.uuid4().hex + '.json')
    atomic_json(ref, snap)
    return {**snap, 'index_path': str(ref), 'index_digest': digest(snap)}


def read_evidence(root, experiment, relative=None, expected_sha256=None, offset=0, limit=16000):
    s = Store(root); record = s.read(experiment)
    if relative is None:
        return {'kind': 'saved_record', 'record': record, 'files': [p.relative_to(s.path(experiment)).as_posix() for p in s.path(experiment).rglob('*') if p.is_file() and not p.is_symlink()]}
    p = within(s.path(experiment), relative)
    collection_source=None
    if relative.startswith('collections/'):
        from .collection import collection_sources
        mappings,remote,errors=collection_sources(s.path(experiment),record)
        requested_collection=(s.path(experiment)/Path(*Path(relative).parts[:2])).resolve()
        relevant_errors=[e for e in errors if Path(e['path']).parent.resolve()==requested_collection]
        if relevant_errors and len(Path(relative).parts)>2 and Path(relative).parts[2]=='artifacts':
            raise CoreError('evidence','Collection bindings/content could not be verified','read',[e['path'] for e in relevant_errors])
        collection_source=mappings.get(relative)
    from .file_snapshot import read_file_snapshot
    bound_sha=collection_source.get('sha256') if collection_source else None
    if expected_sha256 and bound_sha and expected_sha256.lower()!=bound_sha.lower():
        raise CoreError('evidence','Requested digest differs from bound collection copy','read',[str(p)])
    observed=read_file_snapshot(p,offset,limit,expected_sha256=expected_sha256 or bound_sha,full_digest=True)
    raw=observed.pop('raw')
    try: content = raw.decode('utf-8'); encoding = 'utf-8'
    except UnicodeDecodeError:
        import base64
        content = base64.b64encode(raw).decode(); encoding = 'base64'
    return {'kind': 'saved_original', 'experiment_id': experiment, 'request_digest': record['request_digest'],
            **observed,'path':str(p),'source':collection_source,'encoding':encoding,'content':content,
            'limitation': 'Saved evidence; this read does not observe current service state.'}


def _legacy_decision_fields(evaluation):
    """Fields used by immutable comparisons written before timing was bound."""
    return {key: evaluation.get(key) for key in (
        'experiment_id','request_digest','goal_digest','evidence_refs','review_ref',
        'sample_checks','validity','output_requirements','metrics','diagnostic','target')}


def decision_digest(evaluation):
    """Use the same boundary-aware identity for both sides of a re-evaluation."""
    fields = _legacy_decision_fields(evaluation)
    fields['timing_boundary'] = evaluation.get('timing_boundary', 'client_complete')
    return digest(fields)


def _check_evidence_refs(base,refs,action='index'):
    """Validate the declared leaves of a known evidence record, not a general graph."""
    if not isinstance(refs,list):raise CoreError('evidence','Evidence references must be a list',action)
    for ref in refs:
        if not isinstance(ref,dict) or not isinstance(ref.get('path'),str) or not isinstance(ref.get('sha256'),str):
            raise CoreError('evidence','Evidence reference lacks path/content binding',action)
        original=within(base,ref['path'])
        if file_digest(original)!=ref['sha256']:
            raise CoreError('evidence','Necessary evidence original content changed',action,[str(original)])


def _review_evidence(base,review,experiment,request_digest,review_ref=None,review_binding=None,action='index'):
    if (not isinstance(review,dict) or review.get('experiment_id')!=experiment
            or review.get('request_digest')!=request_digest):
        raise CoreError('evidence','Late review binding mismatch',action)
    if review_ref is not None:
        if review_ref!='reviews/'+digest(review)+'.json':
            raise CoreError('evidence','Saved late review content changed or differs from its canonical identity',action,[str(Path(base)/str(review_ref))])
        if review_binding is not None:
            if not isinstance(review_binding,dict) or review_binding.get('path')!=review_ref:
                raise CoreError('evidence','Saved review file binding differs from selected review',action)
            _check_evidence_refs(base,[review_binding],action)
    _check_evidence_refs(base,review.get('evidence_refs',[]),action)
    return review


def _evaluation_evidence(base,experiment,evaluation,record=None,comparison_spec=None):
    store=Store(base);record=record or store.read(experiment);directory=store.path(experiment)
    if not isinstance(evaluation,dict):raise CoreError('evidence','Evaluation original is not an object','index')
    if (evaluation.get('experiment_id')!=experiment or evaluation.get('request_digest')!=record['request_digest']
            or not isinstance(evaluation.get('goal'),dict) or evaluation.get('goal_digest')!=digest(evaluation['goal'])):
        raise CoreError('evidence','Evaluation experiment/request/goal binding differs','index')
    _check_evidence_refs(directory,evaluation.get('evidence_refs',[]))
    review_ref=evaluation.get('review_ref')
    if review_ref:
        review=load_json(within(directory,review_ref))
        _review_evidence(directory,review,experiment,record['request_digest'],review_ref,evaluation.get('review_binding'))
        if (evaluation.get('output_requirements')=='met' and (review.get('output_quality')=='not_met'
                or record['request']['protocol'].get('output',{}).get('quality_check_required') and review.get('output_quality')!='met')):
            raise CoreError('evidence','Evaluation output qualification contradicts its required review','index')
    elif evaluation.get('output_requirements')=='met' and record['request']['protocol'].get('output',{}).get('quality_check_required'):
        raise CoreError('evidence','Qualified output lacks its required quality review','index')
    formal=((evaluation.get('validity')=='valid' and not evaluation.get('diagnostic'))
            or evaluation.get('target',{}).get('status')=='met'
            or evaluation.get('eligible_confirmed_best') is True)
    if formal:
        # Consumption verifies the actual necessary cohort, including old
        # derivations. It does not publish a new evaluation or rewrite history.
        from .evaluation import _measurement_facts
        selected=evaluation.get('request_records',{}).get('path')
        if not isinstance(selected,str) or not selected:
            raise CoreError('evidence','Formal evaluation lacks its selected request original','index')
        result,checks,records,metrics,metric_checks=_measurement_facts(directory,record,experiment,selected)
        if (checks.get('identity')!='complete' or checks.get('integrity')!='complete'
                or checks.get('output')!='met' or metric_checks['status']!='complete'):
            issue=next(iter(records['cohort']['issues']),None)
            reason=(('journal line '+str(issue['line'])+': '+issue['reason']) if issue else
                    records.get('cohort_binding_error') or records.get('operation_result_error')
                    or records['operation_binding'].get('reason') or metric_checks.get('reason')
                    or 'sample qualification is incomplete')
            fact=('Formal evaluation request cohort/metrics unsupported: identity='+str(checks.get('identity'))
                  +', integrity='+str(checks.get('integrity'))+', metrics='+metric_checks['status']+'; '+reason)
            raise CoreError('evidence',fact,'index',
                            [str(directory/'measurement-result.json'),str(within(directory,selected))],
                            {'identity':checks.get('identity'),'integrity':checks.get('integrity'),
                             'output':checks.get('output'),'metric_checks':metric_checks,
                             'cohort':records['cohort'],'operation_binding':records['operation_binding']})
        saved_boundary = evaluation.get('timing_boundary', 'client_complete')
        if saved_boundary != metric_checks['timing_boundary']:
            raise CoreError('evidence', 'Saved timing boundary differs from the original measurements; '
                            're-evaluate and compare again', 'index',
                            [str(directory/'measurement-result.json'), str(within(directory,selected))])
        from .evaluation import evaluate_thresholds, metric_value
        saved_metrics = digest(evaluation.get('metrics'))
        allowed_digests = {digest(metrics)}
        if metric_checks.get('verified_legacy_report'):
            allowed_digests.add(metric_checks['reported_digest'])
        if evaluation.get('target',{}).get('status')=='met' and evaluate_thresholds(
                metrics,evaluation['goal'],checks['output'])['status']!='met':
            raise CoreError('evidence','Saved target lacks required metric coverage; re-evaluate originals','index')
        if comparison_spec and metric_value(metrics,comparison_spec['metric'],comparison_spec['unit'],
                comparison_spec['statistic'],comparison_spec.get('min_coverage',1)) is None:
            raise CoreError('evidence','Saved comparison metric lacks the requested coverage','index')
        if (records['sha256']!=evaluation['request_records'].get('sha256')
                or saved_metrics not in allowed_digests):
            raise CoreError('evidence','Formal evaluation metric/request binding differs from necessary originals','index')
    return evaluation


def _comparison_evidence(base,specification):
    if not isinstance(specification,dict):raise CoreError('evidence','Comparison specification is not an object','index')
    refs=specification.get('comparability_evidence',[])
    if not isinstance(refs,list) or not refs:
        raise CoreError('evidence','Bound environment/cache/interference evidence is required','compare')
    for ref in refs:
        if not isinstance(ref,dict) or not isinstance(ref.get('experiment_id'),str):
            raise CoreError('evidence','Comparability evidence lacks original experiment identity','compare')
        _check_evidence_refs(Store(base).path(ref['experiment_id']),[ref],'compare')


def _current_evaluation(base,experiment):
    store=Store(base);directory=store.path(experiment);path=directory/'current-evaluation.json'
    # Index recovery already attempted this intent. Missing completion must not
    # turn an unresolved revised decision back into a valid older pointer.
    for intent in (directory/'evaluation-publications').glob('*/intent.json'):
        done=intent.parent/'complete.json'
        if not done.exists():
            raise CoreError('evidence','Experiment has an unresolved evaluation publication','index',[str(intent)])
        if load_json(done).get('intent_digest')!=digest(load_json(intent)):
            raise CoreError('evidence','Experiment publication completion binding differs','index',[str(intent)])
    current=load_json(path)
    original=within(directory,'evaluations/'+str(current['evaluation_id'])+'.json')
    if digest(load_json(original))!=digest(current):
        raise CoreError('evidence','Current evaluation has no matching immutable original','index',[str(original)])
    return _evaluation_evidence(base,experiment,current)


def _check_comparison_current(base,comparison):
    if not isinstance(comparison,dict):raise CoreError('evidence','Comparison original is not an object','index')
    _comparison_evidence(base,comparison['specification'])
    external=comparison.get('calculation',{}).get('method')=='external_python'
    if external!=bool(comparison.get('analysis_binding')):
        raise CoreError('evidence','External comparison lacks its actual method derivation','index')
    if external:
        from .external_analysis import verify_analysis
        verified=verify_analysis(base,comparison['analysis_binding']);inputs=verified['inputs'];receipt=verified['receipt']
        specification=comparison['specification']
        if (inputs['goal_digest']!=comparison['goal_digest']
                or inputs['metric']!={key:specification[key] for key in ('metric','unit','statistic','direction','min_coverage') if key in specification}
                or [x['experiment_id'] for x in inputs['baseline']]!=specification['baseline']
                or [x['experiment_id'] for x in inputs['candidate']]!=specification['candidate']
                or comparison.get('improvement_confirmed')!=receipt['improvement_confirmed']
                or inputs.get('comparability_evidence')!=specification.get('comparability_evidence')):
            raise CoreError('evidence','External result belongs to different objects, goal, metric or conclusion','index')
        bound={ref['experiment_id']:ref for ref in comparison.get('evaluation_bindings',[])}
        for item in inputs['baseline']+inputs['candidate']:
            ref=bound.get(item['experiment_id'],{});request=Store(base).read(item['experiment_id'])['request']
            if (item['evaluation_sha256']!=ref.get('sha256') or item['decision_digest']!=ref.get('decision_digest')
                    or item['configuration_digest']!=digest(request['config']) or item['protocol_digest']!=digest(request['protocol'])
                    or item['request_digest']!=digest(request)):
                raise CoreError('evidence','External analysis input is not this bound experiment/configuration/workload','index')
    bindings=comparison.get('evaluation_bindings',[])
    expected=comparison['specification']['baseline']+comparison['specification']['candidate']
    if len(bindings)!=len(expected) or {ref.get('experiment_id') for ref in bindings}!=set(expected):
        raise CoreError('evidence','Comparison lacks complete evaluation content bindings; re-evaluate saved originals','index')
    for ref in bindings:
        eid=ref['experiment_id'];store=Store(base)
        p=Path(ref['path']);allowed=store.path(eid)/'evaluations'
        if p.parent.resolve()!=allowed.resolve() or p.is_symlink() or not p.is_file() or file_digest(p)!=ref['sha256']:
            raise CoreError('evidence','Comparison evaluation original unavailable or changed','index',[str(p)])
        original=load_json(p);_evaluation_evidence(base,eid,original,comparison_spec=comparison['specification']);current=_current_evaluation(base,eid)
        # A legacy digest may authenticate only the SHA-bound original checked
        # above. Always compare original and current with the full timing key.
        original_decision = decision_digest(original)
        bound = ref['decision_digest']
        if bound != original_decision and not (
                bound == original.get('decision_digest') == digest(_legacy_decision_fields(original))):
            raise CoreError('evidence','Comparison decision digest differs from its original','index',[str(p)])
        if original.get('experiment_id') != eid or decision_digest(current) != original_decision:
            raise CoreError('evidence','Comparison refers to a superseded decision; compare saved originals again','index',[str(p)])



def _validate_best_claim(base,claim):
    if not isinstance(claim,dict) or not all(k in claim for k in ['experiment_id','comparison_id','goal_digest']):
        raise CoreError('evidence','Confirmed best needs experiment, comparison and goal identity','index')
    comparison_id=claim['comparison_id']
    if not isinstance(comparison_id,str) or len(comparison_id)!=32 or any(c not in '0123456789abcdef' for c in comparison_id):
        raise CoreError('input','Invalid comparison identity','index')
    comparison=load_json(base/'comparisons'/(comparison_id+'.json'))
    if not comparison.get('eligible_confirmed_best') or claim['experiment_id'] not in comparison['specification']['candidate'] or claim['goal_digest']!=comparison['goal_digest']:
        raise CoreError('evidence','Best promotion lacks bound qualified comparison','index')
    _check_comparison_current(base,comparison)
    from .candidate_identity import implementation_use
    if implementation_use(Store(base), comparison['specification'])['missing']:
        raise CoreError('evidence','Code candidate lacks bound loading or dispatch evidence','index')
    if not comparison.get('improvement_confirmed'):
        raise CoreError('evidence','Best promotion has no bound improvement conclusion','index')
    for candidate in comparison['specification']['candidate']:
        current=_current_evaluation(base,candidate)
        if current['validity']!='valid' or current['output_requirements']!='met' or current['diagnostic'] or current['target']['status'] not in ('met','not_applicable'):
            raise CoreError('evidence','Candidate qualification/target is not currently satisfied','index')
    subject=comparison.get('comparison_subject',{})
    store=Store(base)
    if comparison.get('configuration_identity_version')==2:
        from .candidate_identity import comparable_config
        identities={digest(comparable_config(store,eid)) for eid in comparison['specification']['candidate']}
    else:
        identities={digest(store.read(claim['experiment_id'])['request']['config'])}
    if (claim['experiment_id'] not in comparison.get('promotion_experiment_ids',[])
            or subject.get('kind')!='single_configuration'
            or identities!={subject.get('configuration_digest')}):
        raise CoreError('evidence','Best promotion is not bound to this single configuration; compare saved originals again','index')


def _validate_recommendation(base,claim):
    if (not isinstance(claim,dict) or claim.get('kind') not in ('retained_baseline','recommended_configuration')
            or not isinstance(claim.get('reason'),str) or not claim['reason'].strip()
            or not all(k in claim for k in ('experiment_id','evaluation_id','goal_digest'))):
        raise CoreError('evidence','Recommendation needs current experiment/evaluation/goal, kind and reason','index')
    current=_current_evaluation(base,claim['experiment_id'])
    if (any(claim[k]!=current[k] for k in ('evaluation_id','goal_digest')) or current['validity']!='valid'
            or current['output_requirements']!='met' or current['diagnostic']):
        raise CoreError('evidence','Recommendation is not a current valid output-qualified configuration','index')
    # Target and relative improvement remain separate recorded conclusions.
    return current


def read_index(root):
    from .publication import read_index as read
    return read(root)

def update_index(root, expected_version, changes):
    # One short knowledge lock; never acquires a worker or evaluation lock.
    import fcntl
    base = Path(root); lock = base / '.knowledge.lock'
    with lock.open('a+') as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        from .publication import recover_locked,validate_current_locked
        issues=recover_locked(base);validate_current_locked(base,issues)
        p = base / 'knowledge-index.json'
        old = load_json(p) if p.exists() else {'version': 0, 'history': [],**({'validation_issues':issues} if issues else {})}
        if old['version'] != expected_version:
            raise CoreError('conflict', 'Knowledge index version changed; reread original index', 'index')
        forbidden = {'budget', 'resources', 'controller', 'deadline', 'phase'} & changes.keys()
        if forbidden:
            raise CoreError('input', 'Knowledge cannot override execution facts: '+','.join(forbidden), 'index')
        if changes.get('confirmed_best'):_validate_best_claim(base,changes['confirmed_best'])
        if changes.get('recommendation'):_validate_recommendation(base,changes['recommendation'])
        if changes.get('target_conclusion'):
            claim=changes['target_conclusion']
            if not isinstance(claim,dict) or not all(k in claim for k in ['experiment_id','evaluation_id','goal_digest','status']):
                raise CoreError('evidence','Target conclusion requires experiment, current evaluation, goal and status','index')
            current=_current_evaluation(base,claim['experiment_id'])
            if any(claim[k]!=current[k] for k in ['evaluation_id','goal_digest']) or claim['status']!=current['target']['status']:
                raise CoreError('evidence','Target conclusion differs from current bound evaluation','index')
            if claim['status']=='met' and (current['validity']!='valid' or current['output_requirements']!='met'):
                raise CoreError('evidence','Partial or output-unqualified evidence cannot establish target met','index')
        new = {**old, **changes, 'version': old['version']+1}
        new['history'] = old.get('history', []) + [{'version': old['version'], 'digest': digest(old), 'at': time.time()}]
        history = base / 'knowledge-history' / (str(old['version'])+'.json')
        atomic_json(history, old); atomic_json(p, new)
        return new


def _superseded_decisions(base, experiment, evaluation):
    """Verify this experiment's immutable predecessor chain, not a knowledge graph."""
    store=Store(base);directory=store.path(experiment)/'evaluations'
    current=load_json(evaluation);new_decision=decision_digest(current)
    previous=current.get('previous_evaluation');seen=set();affected=[]
    while previous:
        path=Path(previous.get('path',''))
        if (path.is_symlink() or path.parent.resolve()!=directory.resolve() or not path.is_file()
                or file_digest(path)!=previous.get('sha256') or str(path.resolve()) in seen):
            raise CoreError('evidence','Evaluation predecessor binding is unavailable or changed','evaluate',[str(path)])
        seen.add(str(path.resolve()));old=load_json(path)
        if (old.get('experiment_id')!=experiment or old.get('request_digest')!=current.get('request_digest')
                or old.get('evaluation_id')!=previous.get('evaluation_id')
                or path.name!=str(old.get('evaluation_id'))+'.json'):
            raise CoreError('evidence','Evaluation predecessor identity differs','evaluate',[str(path)])
        if decision_digest(old)!=new_decision:
            affected.append({'path':str(path),'relative_path':path.relative_to(store.path(experiment)).as_posix(),
                             'experiment_id':experiment,'evaluation_id':old['evaluation_id'],
                             'decision_digest':decision_digest(old),'sha256':previous['sha256']})
        previous=old.get('previous_evaluation')
    return affected


def _references_evaluation(value, reference):
    # Exact path/structured identity matching avoids matching incidental prose.
    if isinstance(value,str):
        return value in (reference['path'],reference['relative_path'])
    if isinstance(value,dict):
        if (value.get('experiment_id')==reference['experiment_id']
                and value.get('evaluation_id')==reference['evaluation_id']):
            return True
        return any(_references_evaluation(item,reference) for item in value.values())
    return isinstance(value,list) and any(_references_evaluation(item,reference) for item in value)


def _revised_knowledge(root,old,experiment,evaluation,reason,publish_current,withdraw,publication_id):
    """Build one idempotent knowledge revision before publishing any pointer."""
    if old is None:return None
    if any(x.get('publication_id')==publication_id for x in old.get('conclusion_revisions',[])):return None
    base=Path(root)
    superseded=(_superseded_decisions(base,experiment,evaluation)
                if withdraw and isinstance(old.get('hypotheses',[]),list) else [])
    new=json.loads(json.dumps(old));affected={}
    claim=old.get('confirmed_best')
    if withdraw and isinstance(claim,dict):
        impacted=claim.get('experiment_id')==experiment
        comparison_id=claim.get('comparison_id')
        cp=base/'comparisons'/(str(comparison_id)+'.json')
        try:
            if (not isinstance(comparison_id,str) or len(comparison_id)!=32
                    or any(c not in '0123456789abcdef' for c in comparison_id) or cp.is_symlink()):
                raise CoreError('evidence','Best comparison identity/path is unavailable','evaluate',[str(cp)])
            comparison=load_json(cp);spec=comparison.get('specification',{})
            if (not isinstance(spec,dict) or any(not isinstance(spec.get(key),list)
                    or not all(isinstance(eid,str) for eid in spec[key]) for key in ('baseline','candidate'))):
                raise CoreError('evidence','Best comparison has no bound experiment groups','evaluate',[str(cp)])
            impacted=impacted or experiment in spec['baseline']+spec['candidate']
        except (CoreError,OSError,ValueError,KeyError,TypeError,AttributeError) as exc:
            # A broken previous claim cannot freeze publication of another
            # experiment. Withdraw that unusable claim, retain its exact cause,
            # and keep the new evaluation's own publication/evidence intact.
            impacted=True
            affected['unavailable_best_comparison']={'path':str(cp),'reason':str(exc)}
        if impacted:
            affected['confirmed_best']=claim;new['confirmed_best']=None
    target=old.get('target_conclusion')
    if isinstance(target,dict) and target.get('experiment_id')==experiment:
        if withdraw:
            affected['target_conclusion']=target;new['target_conclusion']=None
        elif publish_current is not None and target.get('evaluation_id')!=publish_current['evaluation_id']:
            affected['target_rebound']=target
            new['target_conclusion']={**target,'evaluation_id':publish_current['evaluation_id']}

    recommendation=old.get('recommendation')
    if isinstance(recommendation,dict) and recommendation.get('experiment_id')==experiment:
        if withdraw:
            affected['recommendation']=recommendation;new['recommendation']=None
        elif publish_current is not None and recommendation.get('evaluation_id')!=publish_current['evaluation_id']:
            affected['recommendation_rebound']=recommendation
            new['recommendation']={**recommendation,'evaluation_id':publish_current['evaluation_id']}

    hypotheses=new.get('hypotheses',[])
    if withdraw and isinstance(hypotheses,list):
        for item in hypotheses:
            if not isinstance(item,dict):continue
            references=[ref for ref in superseded if _references_evaluation(item.get('evidence_refs',[]),ref)]
            if references:
                revision={'references':references,'replacement':evaluation,'reason':reason,'publication_id':publication_id,
                                  'replacement_decision_digest':decision_digest(publish_current) if publish_current else None}
                item['evidence_status']='review_required'
                item['superseded_evaluation']={'path':references[0]['path'],'replacement':evaluation,'reason':reason}
                item['evidence_revisions']=item.get('evidence_revisions',[])+[revision]
                affected.setdefault('hypothesis_ids',[]).append(item.get('id','unspecified'))
    if not affected:return None
    new['version']=old['version']+1
    revision={'previous':claim,'affected':affected,'evaluation_path':evaluation,'reason':reason,'at':time.time(),'publication_id':publication_id}
    if withdraw:new['invalidated_conclusion']=revision
    new['latest_conclusion_revision']=revision
    new['conclusion_revisions']=old.get('conclusion_revisions',[])+[revision]
    new['history']=old.get('history',[])+[{'version':old['version'],'digest':digest(old),'at':time.time()}]
    return new


def invalidate_best(root,experiment,evaluation,reason,publish_current=None,withdraw=True):
    from .publication import publish_evaluation
    return publish_evaluation(root,experiment,evaluation,reason,publish_current,withdraw)
