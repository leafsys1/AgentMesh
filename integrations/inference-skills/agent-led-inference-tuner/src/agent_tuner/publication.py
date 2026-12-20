"""Recoverable current-evaluation/knowledge publication, using existing files/lock.

An intent precedes either pointer; completion follows both. Replaying one intent
is idempotent, and public index reads also reject stale pre-journal conclusions.
"""
from __future__ import annotations
import fcntl
import json
import time
from pathlib import Path
from .core import Store,CoreError,atomic_json,digest,load_json


def _complete(base,directory):
    from .evidence import file_digest,_revised_knowledge
    intent=load_json(directory/'intent.json');path=Path(intent['evaluation_path'])
    done=directory/'complete.json'
    if done.exists():
        if load_json(done).get('intent_digest')!=digest(intent):raise CoreError('evidence','Publication completion binding differs','index')
        return
    if intent.get('experiment_id')!=directory.parent.parent.name:
        raise CoreError('evidence','Publication intent differs from its original experiment directory','index',[str(directory/'intent.json')])
    expected=Store(base).path(intent['experiment_id'])/'evaluations'
    if path.is_symlink() or path.parent.resolve()!=expected.resolve() or file_digest(path)!=intent['evaluation_sha256']:
        raise CoreError('evidence','Pending evaluation publication original changed','index',[str(path)])
    evaluation=load_json(path)
    if evaluation['evaluation_id']!=directory.name or evaluation['experiment_id']!=intent['experiment_id']:
        raise CoreError('evidence','Pending evaluation publication identity differs','index',[str(path)])
    current=Store(base).path(intent['experiment_id'])/'current-evaluation.json'
    if intent['publish_current'] and current.exists():
        value=load_json(current);previous=evaluation.get('previous_evaluation',{}).get('evaluation_id')
        if value.get('evaluation_id') not in (evaluation['evaluation_id'],previous):
            raise CoreError('state_unknown','Pending publication would replace an unrelated current evaluation','index',[str(current)])
    knowledge=base/'knowledge-index.json';old=load_json(knowledge) if knowledge.exists() else None
    revised=_revised_knowledge(base,old,intent['experiment_id'],str(path),intent['reason'],
                               evaluation if intent['publish_current'] else None,intent['withdraw'],directory.name)
    if intent['publish_current']:atomic_json(current,evaluation)
    if revised is not None:
        atomic_json(base/'knowledge-history'/(str(old['version'])+'.json'),old)
        atomic_json(knowledge,revised)
    atomic_json(done,{'intent_digest':digest(intent),'completed_at':time.time(),
                      'knowledge_version':revised['version'] if revised else old['version'] if old else None})


def _issue(experiment,phase,exc,reference=None):
    return {**({'experiment_id':experiment} if experiment else {}),'phase':phase,
            **({'evidence_record':reference} if reference else {}),
            'category':getattr(exc,'category','evidence_unavailable'),'fact':str(exc),
            'refs':list(getattr(exc,'refs',[]))}


def recover_locked(base,experiments=None):
    base=Path(base);selected=None if experiments is None else set(experiments);issues=[];blocked=set()
    for intent in sorted((base/'experiments').glob('*/evaluation-publications/*/intent.json')):
        experiment=intent.parent.parent.parent.name
        if selected is not None and experiment not in selected:continue
        if experiment in blocked:continue
        try:_complete(base,intent.parent)
        except (CoreError,OSError,ValueError,KeyError,TypeError,AttributeError) as exc:
            issue=_issue(experiment,'pending_publication',exc)
            if not issue['refs']:issue['refs']=[str(intent)]
            issues.append(issue);blocked.add(experiment)
    return issues


def _raise_own_pending(issues):
    if issues:
        first=issues[0]
        raise CoreError(first['category'],first['fact'],'evaluate',first['refs'])


def recover_publications(root,experiment=None):
    base=Path(root)
    with (base/'.knowledge.lock').open('a+') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        issues=recover_locked(base,None if experiment is None else [experiment])
        if experiment is not None:_raise_own_pending(issues)
        return issues


def publish_evaluation(root,experiment,evaluation,reason,publish_current,withdraw):
    from .evidence import file_digest,_revised_knowledge
    base=Path(root)
    with (base/'.knowledge.lock').open('a+') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX);_raise_own_pending(recover_locked(base,[experiment]))
        value=load_json(evaluation)
        if publish_current is not None and digest(value)!=digest(publish_current):
            raise CoreError('evidence','Publication differs from immutable evaluation','evaluate')
        # Validate ancestry before even creating a recoverable publication intent.
        p=base/'knowledge-index.json';old=load_json(p) if p.exists() else None
        _revised_knowledge(base,old,experiment,evaluation,reason,publish_current,withdraw,value['evaluation_id'])
        directory=Store(base).path(experiment)/'evaluation-publications'/value['evaluation_id'];directory.mkdir(parents=True,exist_ok=True)
        intent={'schema':1,'experiment_id':experiment,'evaluation_path':str(Path(evaluation).resolve()),
                'evaluation_sha256':file_digest(evaluation),'publish_current':publish_current is not None,
                'withdraw':bool(withdraw),'reason':reason}
        if (directory/'intent.json').exists() and load_json(directory/'intent.json')!=intent:
            raise CoreError('evidence','Publication intent identity conflict','evaluate')
        if not (directory/'intent.json').exists():atomic_json(directory/'intent.json',intent)
        _complete(base,directory)



def _equivalent_derivation(base,claim,current):
    from .evidence import within,decision_digest,_superseded_decisions
    store=Store(base);experiment=claim['experiment_id']
    previous=load_json(within(store.path(experiment),'evaluations/'+claim['evaluation_id']+'.json'))
    _superseded_decisions(base,experiment,store.path(experiment)/'evaluations'/(current['evaluation_id']+'.json'))
    return (previous.get('experiment_id')==experiment and previous.get('request_digest')==current['request_digest']
            and previous.get('evaluation_id')==claim['evaluation_id'] and previous.get('goal_digest')==claim['goal_digest']==current['goal_digest']
            and decision_digest(previous)==decision_digest(current))

def _hypothesis_dependencies(base,hypothesis):
    """Route exact formal identities; currentness never replaces cited originals."""
    import re
    base=Path(base).resolve();experiments={};comparisons=set();raw=[];problems=[]
    def evaluation_ref(experiment,evaluation):
        if (not isinstance(experiment,str) or not isinstance(evaluation,str)
                or not re.fullmatch(r'[0-9a-f]{32}',evaluation)):
            problems.append('Malformed formal evaluation identity');return
        experiments.setdefault(experiment,set()).add(evaluation)
    def path_ref(value):
        if not isinstance(value,str):return
        path=Path(value)
        if path.is_absolute():
            try:parts=path.relative_to(base).parts
            except ValueError:return
            if len(parts)==4 and parts[0]=='experiments' and parts[2]=='evaluations':
                if re.fullmatch(r'[0-9a-f]{32}\.json',parts[3]):evaluation_ref(parts[1],Path(parts[3]).stem)
                else:problems.append(value)
            elif len(parts)==2 and parts[0]=='comparisons' and re.fullmatch(r'[0-9a-f]{32}\.json',parts[1]):comparisons.add(parts[1][:-5])
        elif len(path.parts)==2 and path.parts[0]=='evaluations' and re.fullmatch(r'[0-9a-f]{32}\.json',path.name):
            matched=list((base/'experiments').glob('*/evaluations/'+path.name))
            if not matched:problems.append(value)
            for candidate in matched:evaluation_ref(candidate.parent.parent.name,path.stem)
        elif len(path.parts)==2 and path.parts[0]=='comparisons' and re.fullmatch(r'[0-9a-f]{32}\.json',path.name):comparisons.add(path.stem)
    def walk(value):
        if isinstance(value,str):path_ref(value)
        elif isinstance(value,list):
            for item in value:walk(item)
        elif isinstance(value,dict):
            if 'experiment_id' in value and 'evaluation_id' in value:evaluation_ref(value['experiment_id'],value['evaluation_id'])
            if isinstance(value.get('comparison_id'),str):comparisons.add(value['comparison_id'])
            if all(k in value for k in ('experiment_id','path','sha256')):raw.append(value)
            for item in value.values():walk(item)
    walk(hypothesis.get('evidence_refs',[]))
    return experiments,comparisons,raw,problems


def validate_current_locked(base,publication_issues=None):
    """Reconcile only conclusions and formal references they actually depend on."""
    from .evidence import (_validate_best_claim,_validate_recommendation,_current_evaluation,
                           _superseded_decisions,_references_evaluation,decision_digest,
                           _check_comparison_current,_check_evidence_refs,_evaluation_evidence,within)
    base=Path(base);path=base/'knowledge-index.json'
    if not path.exists():return
    old=load_json(path);new=json.loads(json.dumps(old));affected={};issues=list(publication_issues or []);cache={}
    def check(reference):
        key=digest(reference)
        if key not in cache:
            try:
                if reference['kind']=='evaluation':value=_current_evaluation(base,reference['experiment_id'])
                elif reference['kind']=='cited_evaluation':
                    eid=reference['experiment_id'];evaluation_id=reference['evaluation_id']
                    if not isinstance(evaluation_id,str) or len(evaluation_id)!=32 or any(c not in '0123456789abcdef' for c in evaluation_id):
                        raise CoreError('evidence','Invalid cited evaluation identity','index')
                    original=within(Store(base).path(eid),'evaluations/'+evaluation_id+'.json')
                    value=load_json(original)
                    if not isinstance(value,dict) or value.get('evaluation_id')!=evaluation_id:
                        raise CoreError('evidence','Cited evaluation original identity differs','index',[str(original)])
                    _evaluation_evidence(base,eid,value)
                elif reference['kind']=='comparison':
                    cid=reference['comparison_id']
                    if not isinstance(cid,str) or len(cid)!=32 or any(c not in '0123456789abcdef' for c in cid):raise CoreError('evidence','Invalid comparison reference','index')
                    value=load_json(base/'comparisons'/(cid+'.json'));_check_comparison_current(base,value)
                else:raise CoreError('evidence','Unknown necessary evidence record','index')
                cache[key]=(value,None)
            except (CoreError,OSError,ValueError,KeyError,TypeError,AttributeError) as exc:cache[key]=(None,exc)
        return cache[key]
    def note(reference,exc):
        issue=_issue(reference.get('experiment_id'),'necessary_evidence',exc,reference)
        if issue not in issues:issues.append(issue)
        return issue
    # Previously withdrawn claims keep their precise unresolved cause visible.
    # Restoring evidence clears the issue, but never automatically re-promotes.
    for previous in old.get('validation_issues',[]):
        reference=previous.get('evidence_record')
        if isinstance(reference,dict):
            _,error=check(reference)
            if error is not None:note(reference,error)
    for key,validate in [('confirmed_best',_validate_best_claim),('recommendation',_validate_recommendation)]:
        if not old.get(key):continue
        claim=old[key]
        reference=({'kind':'comparison','comparison_id':claim.get('comparison_id') if isinstance(claim,dict) else None} if key=='confirmed_best'
                   else {'kind':'evaluation','experiment_id':claim.get('experiment_id') if isinstance(claim,dict) else None})
        try:
            current,error=check(reference)
            if error is not None:raise error
            if key=='recommendation' and claim.get('evaluation_id')!=current['evaluation_id'] and _equivalent_derivation(base,claim,current):
                claim={**claim,'evaluation_id':current['evaluation_id']}
                affected['recommendation_rebound']=old[key];new[key]=claim
            validate(base,claim)
        except (CoreError,OSError,ValueError,KeyError,TypeError,AttributeError) as exc:
            _,source_error=check(reference)
            if source_error is not None:note(reference,source_error)
            affected[key]={'previous':old[key],'reason':str(exc)};new[key]=None
    target=old.get('target_conclusion')
    if target:
        reference={'kind':'evaluation','experiment_id':target.get('experiment_id') if isinstance(target,dict) else None}
        try:
            current,error=check(reference)
            if error is not None:raise error
            if (target['goal_digest']!=current['goal_digest'] or target['status']!=current['target']['status']
                    or target['status']=='met' and (current['validity']!='valid' or current['output_requirements']!='met')):
                raise CoreError('evidence','Target conclusion is not the current bound decision','index')
            if target['evaluation_id']!=current['evaluation_id']:
                if not _equivalent_derivation(base,target,current):raise CoreError('evidence','Target conclusion belongs to different decision inputs','index')
                new['target_conclusion']={**target,'evaluation_id':current['evaluation_id']};affected['target_rebound']=target
        except (CoreError,OSError,ValueError,KeyError,TypeError,AttributeError) as exc:
            _,source_error=check(reference)
            if source_error is not None:note(reference,source_error)
            affected['target_conclusion']={'previous':target,'reason':str(exc)};new['target_conclusion']=None
    for hypothesis in new.get('hypotheses',[]):
        if not isinstance(hypothesis,dict):continue
        experiments,comparisons,raw,problems=_hypothesis_dependencies(base,hypothesis);hyp_issues=[]
        for comparison_id in sorted(comparisons):
            reference={'kind':'comparison','comparison_id':comparison_id};_,error=check(reference)
            if error is not None:hyp_issues.append(note(reference,error))
        for ref in raw:
            try:_check_evidence_refs(Store(base).path(ref['experiment_id']),[ref])
            except (CoreError,OSError,ValueError,KeyError,TypeError,AttributeError) as exc:
                issue=_issue(ref['experiment_id'],'hypothesis_reference',exc);hyp_issues.append(issue)
                if issue not in issues:issues.append(issue)
        if problems:
            issue={'phase':'hypothesis_reference','category':'evidence','fact':'Formal evaluation reference is unavailable or malformed','refs':problems}
            hyp_issues.append(issue)
            if issue not in issues:issues.append(issue)
        for experiment in sorted(experiments):
            for evaluation_id in sorted(experiments[experiment]):
                cited={'kind':'cited_evaluation','experiment_id':experiment,'evaluation_id':evaluation_id}
                _,error=check(cited)
                if error is not None:hyp_issues.append(note(cited,error))
            reference={'kind':'evaluation','experiment_id':experiment};current,error=check(reference)
            if error is not None:
                hyp_issues.append(note(reference,error));continue
            original=Store(base).path(experiment)/'evaluations'/(current['evaluation_id']+'.json')
            try:superseded=_superseded_decisions(base,experiment,original)
            except (CoreError,OSError,ValueError,KeyError,TypeError,AttributeError) as exc:
                hyp_issues.append(note(reference,exc));continue
            refs=[ref for ref in superseded if _references_evaluation(hypothesis.get('evidence_refs',[]),ref)]
            if not refs:continue
            already=False
            for revision in hypothesis.get('evidence_revisions',[]):
                replacement=Path(revision.get('replacement') or '')
                try:equivalent=revision.get('replacement_decision_digest')==decision_digest(current) or replacement.is_file() and decision_digest(load_json(replacement))==decision_digest(current)
                except (OSError,ValueError,KeyError,TypeError):equivalent=False
                if equivalent and {x.get('evaluation_id') for x in refs}.issubset({x.get('evaluation_id') for x in revision.get('references',[])}):already=True
            if already:continue
            revision={'references':refs,'replacement':str(original),'reason':'Index consumption found superseded cited decisions',
                      'replacement_decision_digest':decision_digest(current),'publication_id':'read-currentness:'+current['evaluation_id']}
            hypothesis['evidence_status']='review_required';hypothesis['evidence_revisions']=hypothesis.get('evidence_revisions',[])+[revision]
            hypothesis['superseded_evaluation']={'path':refs[0]['path'],'replacement':str(original),'reason':revision['reason']}
            affected.setdefault('hypothesis_ids',[]).append(hypothesis.get('id','unspecified'))
        if hyp_issues:
            ordered=sorted({digest(issue):issue for issue in hyp_issues}.values(),key=digest)
            if hypothesis.get('evidence_issues')!=ordered or hypothesis.get('evidence_status')!='review_required':
                hypothesis['evidence_status']='review_required';hypothesis['evidence_issues']=ordered
                affected.setdefault('hypothesis_ids',[]).append(hypothesis.get('id','unspecified'))
    issues=sorted({digest(issue):issue for issue in issues}.values(),key=digest)
    if issues!=old.get('validation_issues',[]):
        new['validation_issues']=issues;affected['validation_issues_changed']=True
    if not affected:return
    new['version']=old['version']+1
    revision={'reason':'Normal index currentness verification','affected':affected,'at':time.time()}
    new['latest_conclusion_revision']=revision;new['conclusion_revisions']=old.get('conclusion_revisions',[])+[revision]
    new['history']=old.get('history',[])+[{'version':old['version'],'digest':digest(old),'at':time.time()}]
    atomic_json(base/'knowledge-history'/(str(old['version'])+'.json'),old);atomic_json(path,new)


def read_index(root):
    base=Path(root)
    with (base/'.knowledge.lock').open('a+') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX);issues=recover_locked(base);validate_current_locked(base,issues)
        path=base/'knowledge-index.json'
        if path.exists():return load_json(path)
        return {'version':0,'experiments':Store(base).list(),**({'validation_issues':issues} if issues else {}),
                'limitation':'No Agent knowledge index yet; execution records are authoritative.'}
