"""Retrievable package snapshots for the implementation actually used to evaluate.

No model, benchmark, scheduler or environment installation is involved. A review
runs in a short process importing the verified saved bytes, not a possibly stale
in-memory import of the editable checkout. This is consistency, not a security
boundary against a user who can also rewrite the tool or its saved records.
"""
from __future__ import annotations
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from .core import CoreError, atomic_json, digest, load_json


def _sha(data):
    return 'sha256:'+hashlib.sha256(data).hexdigest()


def _package_inputs(package):
    paths=sorted(package.rglob('*.py'))
    if any(p.is_symlink() or not p.resolve().is_relative_to(package) for p in paths):
        raise CoreError('evidence','Evaluation package has a symlink or escaping source','evaluate')
    if not paths or not (package/'__init__.py').is_file():
        raise CoreError('evidence','Evaluation package source is unavailable','evaluate')
    return paths


def capture_source(destination):
    """Save current package .py files, including untracked files, and pyproject.

    Returned source_digest identifies the complete content manifest. Git facts
    describe the caller's checkout; they never substitute for saved source.
    """
    package=Path(__file__).resolve().parent
    checkout=package.parent.parent
    paths=_package_inputs(package)
    content={}
    for p in paths:
        before=p.stat(); data=p.read_bytes(); after=p.stat()
        if (before.st_size,before.st_mtime_ns)!=(after.st_size,after.st_mtime_ns):
            raise CoreError('evidence','Evaluation source changed while capturing it','evaluate',[str(p)])
        content['agent_tuner/'+p.relative_to(package).as_posix()]=data
    project=package.parent/'pyproject.toml'
    if not project.is_file():project=checkout/'pyproject.toml'
    if project.is_file():
        if project.is_symlink():raise CoreError('evidence','Project metadata is a symlink','evaluate')
        content['pyproject.toml']=project.read_bytes()
    if paths!=_package_inputs(package) or any(p.read_bytes()!=content['agent_tuner/'+p.relative_to(package).as_posix()] for p in paths):
        raise CoreError('evidence','Evaluation package changed during capture; no evaluation dispatched','evaluate')
    manifest={'schema':1,'kind':'agent_tuner_package_source','files':{
        name:{'sha256':_sha(data),'bytes':len(data)} for name,data in sorted(content.items())},
        'dependencies':'Complete agent_tuner Python package plus Python standard library; pyproject included when present.'}
    source_digest=digest(manifest)
    destination=Path(destination).resolve();destination.mkdir(parents=True,exist_ok=True)
    snapshot=destination/source_digest.split(':',1)[1]
    if not snapshot.exists():
        staging=Path(tempfile.mkdtemp(prefix='.source-',dir=destination))
        try:
            for name,data in content.items():
                p=staging/name;p.parent.mkdir(parents=True,exist_ok=True)
                with p.open('xb') as stream:stream.write(data);stream.flush();os.fsync(stream.fileno())
            atomic_json(staging/'manifest.json',manifest)
            try:os.rename(staging,snapshot)
            except OSError:
                if not snapshot.is_dir():raise
        finally:
            if staging.exists():shutil.rmtree(staging)
    git={'head':None,'dirty':None,'status':None,'limitation':'No enclosing Git checkout was found.'}
    try:
        head=subprocess.run(['git','-C',str(checkout),'rev-parse','HEAD'],capture_output=True,text=True,timeout=5)
        status=subprocess.run(['git','-C',str(checkout),'status','--porcelain=v1','--untracked-files=all'],capture_output=True,text=True,timeout=5)
        if head.returncode==0 and status.returncode==0:
            git={'head':head.stdout.strip(),'dirty':bool(status.stdout),'status':status.stdout.splitlines()}
    except (OSError,subprocess.TimeoutExpired):pass
    binding={'source_digest':source_digest,'snapshot_path':str(snapshot),
             'manifest_path':str(snapshot/'manifest.json'),'manifest_sha256':_sha((snapshot/'manifest.json').read_bytes()),
             'git':git,'python':{'executable':sys.executable,'version':sys.version},
             'limitations':['Package content is retrievable and checked; this is not protection against a writer replacing both code and records.']}
    verify_source(binding)
    return binding


def verify_source(binding):
    snapshot=Path(binding['snapshot_path'])
    if snapshot.is_symlink() or not snapshot.is_dir():
        raise CoreError('evidence','Saved evaluation source directory unavailable or symlinked','evaluate',[str(snapshot)])
    snapshot=snapshot.resolve();mp=snapshot/'manifest.json'
    if mp.is_symlink() or not mp.is_file() or _sha(mp.read_bytes())!=binding['manifest_sha256']:
        raise CoreError('evidence','Evaluation source manifest changed','evaluate',[str(mp)])
    manifest=load_json(mp)
    if digest(manifest)!=binding['source_digest']:
        raise CoreError('evidence','Evaluation source identity mismatch','evaluate',[str(mp)])
    for name,entry in manifest['files'].items():
        rel=Path(name);p=snapshot/rel
        if rel.is_absolute() or '..' in rel.parts or p.is_symlink() or not p.resolve().is_relative_to(snapshot) or not p.is_file():
            raise CoreError('evidence','Evaluation source path unavailable or escapes snapshot','evaluate',[str(p)])
        data=p.read_bytes()
        if _sha(data)!=entry['sha256'] or len(data)!=entry['bytes']:
            raise CoreError('evidence','Saved evaluation source bytes changed','evaluate',[str(p)])
    actual={'agent_tuner/'+p.relative_to(snapshot/'agent_tuner').as_posix() for p in (snapshot/'agent_tuner').rglob('*.py')}
    if actual!={name for name in manifest['files'] if name.startswith('agent_tuner/')}:
        raise CoreError('evidence','Saved evaluation package file set changed','evaluate',[str(snapshot)])
    return manifest


def run_frozen(operation,root,**arguments):
    """Explicit derivation transport. Snapshot verification precedes any action."""
    if operation not in ['evaluate','compare','collect']:
        raise CoreError('input','Only explicit offline derivation operations may use this source runner','evaluate')
    action='collect' if operation=='collect' else 'evaluate'
    unknown='collection_unknown' if operation=='collect' else 'evaluation_unknown'
    root=Path(root).resolve()
    if operation in ('evaluate','collect'):
        from .core import Store
        destination=Store(root).path(arguments['experiment'])/('collection-sources' if operation=='collect' else 'evaluation-sources')
    else:destination=root/'evaluation-sources'
    try:binding=capture_source(destination)
    except CoreError as exc:
        if operation=='collect':raise CoreError(exc.category,str(exc),'collect',exc.refs) from exc
        raise
    payload={'operation':operation,'root':str(root),'arguments':arguments,'implementation':binding}
    env=dict(os.environ);env['PYTHONPATH']=binding['snapshot_path']+(os.pathsep+env['PYTHONPATH'] if env.get('PYTHONPATH') else '')
    worker_timeout=120
    if operation=='compare':
        method=arguments.get('specification',{}).get('method',{})
        seconds=method.get('timeout_seconds',60) if isinstance(method,dict) else 60
        if type(seconds) in (int,float) and __import__('math').isfinite(seconds) and 0<seconds<=600:
            worker_timeout=max(worker_timeout,seconds+30)
    try:
        completed=subprocess.run([sys.executable,'-B','-m','agent_tuner.source_snapshot','--worker'],
                                 input=json.dumps(payload,allow_nan=False),capture_output=True,text=True,
                                 cwd=binding['snapshot_path'],env=env,timeout=worker_timeout)
    except (OSError,subprocess.TimeoutExpired) as exc:
        raise CoreError(unknown,'Frozen '+operation+' worker did not return; read saved records before retrying',action,[str(binding['snapshot_path'])]) from exc
    try:reply=json.loads(completed.stdout)
    except ValueError as exc:
        raise CoreError(unknown,'Frozen '+operation+' worker returned no valid result; read saved records',action,[str(binding['snapshot_path'])]) from exc
    if completed.returncode or 'error' in reply:
        err=reply.get('error',{})
        raise CoreError(unknown if operation=='collect' and err.get('category')=='evaluation_unknown' else err.get('category',unknown),err.get('fact','Frozen derivation worker failed'),action if operation=='collect' else err.get('affected_action',action),err.get('refs',[]))
    verify_source(binding)
    return reply['result']


def _worker():
    payload=json.load(sys.stdin);binding=payload['implementation']
    verify_source(binding)
    if Path(__file__).resolve()!=Path(binding['snapshot_path'])/'agent_tuner'/'source_snapshot.py':
        raise CoreError('evidence','Evaluator is not importing the verified saved implementation','evaluate')
    if payload['operation']=='collect':
        from .collection import _collect
        fn=_collect
    else:
        from .evaluation import _evaluate_result,_compare_results
        fn=_evaluate_result if payload['operation']=='evaluate' else _compare_results
    result=fn(payload['root'],implementation=binding,**payload['arguments'])
    verify_source(binding)
    print(json.dumps({'result':result},ensure_ascii=False,allow_nan=False))


if __name__=='__main__':
    try:_worker()
    except CoreError as exc:
        print(json.dumps({'error':exc.as_dict()},ensure_ascii=False));sys.exit(2)
    except Exception as exc:
        print(json.dumps({'error':{'category':'evaluation_unknown','fact':str(exc),'affected_action':'evaluate'}}));sys.exit(2)
