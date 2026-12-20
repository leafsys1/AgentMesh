"""Compare relocated implementation paths only with producer-bound byte evidence."""
from copy import deepcopy
from pathlib import Path
import os
from .core import CoreError, atomic_json, digest, load_json
from .evidence import file_digest

KEYS = {'PYTHONPATH','ASCEND_CUSTOM_OPP_PATH'}
RECEIPT = 'implementation-identity.json'


def validate_keys(member):
    keys = member.get('implementation_env', [])
    if not isinstance(keys,list) or any(not isinstance(k,str) or k not in KEYS or
            k not in member.get('env',{}) for k in keys) or len(keys)!=len(set(keys)):
        raise CoreError('input','implementation_env must name distinct implementation paths in participant.env','prepare')
    return keys


def artifact_files(member):
    files = member.get('implementation_files', {})
    if not isinstance(files,dict):
        raise CoreError('input','implementation_files must map labels to path and sha256','prepare')
    for label, spec in files.items():
        if (not isinstance(label,str) or not label or not isinstance(spec,dict)
                or set(spec) != {'path','sha256'} or not isinstance(spec['path'],str)
                or not Path(spec['path']).is_absolute() or not isinstance(spec['sha256'],str)
                or len(spec['sha256']) != 71 or not spec['sha256'].startswith('sha256:')
                or any(c not in '0123456789abcdef' for c in spec['sha256'][7:])):
            raise CoreError('input','Bind each implementation file to an absolute path and sha256:<hex>','prepare')
    return files


def path_identity(path):
    """Hash all bytes and relative names. A symlink or unreadable tree needs a pinned package instead."""
    p=Path(path)
    if not p.is_absolute() or p.is_symlink() or p==Path(p.anchor):
        raise CoreError('evidence','Expected an absolute implementation file or private package directory','identity')
    if p.is_file():
        return {'file':file_digest(p)}
    if not p.is_dir():
        raise CoreError('evidence','Implementation path unavailable: '+str(p),'identity')
    entries=[]
    def fail(exc):
        raise exc
    for base, dirs, files in os.walk(p, onerror=fail):
        for name in sorted(dirs+files):
            item=Path(base)/name
            if item.is_symlink() or not (item.is_file() or item.is_dir()):
                raise CoreError('evidence','Pin a self-contained package for '+str(item),'identity')
            entries.append((item.relative_to(p).as_posix(),file_digest(item) if item.is_file() else 'directory'))
    return {'tree':digest(sorted(entries))}


def witness(manifest, directory):
    keys=validate_keys(manifest)
    files = artifact_files(manifest)
    if keys or files:
        observed = {}
        for label, spec in files.items():
            path = Path(spec['path'])
            if not path.is_file() or file_digest(path) != spec['sha256']:
                raise CoreError('evidence','Implementation bytes differ before launch: '+label,'identity')
            observed[label] = dict(spec)
        values={k:[path_identity(p) for p in manifest['env'][k].split(os.pathsep)] for k in keys}
        atomic_json(directory/RECEIPT,{'operation_id':manifest['operation_id'],'manifest_digest':digest(manifest),
                                       'paths':{k:manifest['env'][k] for k in keys},'contents':values,'files':observed})


def implementation_use(store, specification):
    """Bind reviewed artifacts to their producers. File identity cannot establish branch execution."""
    refs = specification.get('comparability_evidence',[])
    missing = []
    required = 0
    bound = []
    for eid in specification['baseline'] + specification['candidate']:
        record = store.read(eid)
        config = record['request']['config']
        if not config.get('implementation_comparison'):
            continue
        covered = {}
        collected = None
        for ref in refs:
            pid = ref.get('implementation_participant')
            if not pid or not ref.get('operation_id') or ref.get('experiment_id')!=eid:
                continue
            path = ref['path']
            if path.startswith('collections/'):
                if collected is None:
                    from .collection import collection_sources
                    collected, _, _ = collection_sources(store.path(eid), record)
                source = collected.get(path, {})
            else:
                source = record.get('artifact_sources', {}).get(path, {})
            if (source.get('materialized') and source.get('participant_id')==pid
                    and source.get('operation_id')==ref.get('operation_id')
                    and source.get('sha256')==ref.get('sha256') and source.get('remote_relative')!=RECEIPT):
                covered.setdefault((pid, ref['operation_id']), []).append(path)
        for group in config['service_groups']:
            for member in group['participants']:
                if not (member.get('implementation_files') or member.get('implementation_env')):
                    continue
                required += 1
                pid = member['id']
                op = record.get('participants',{}).get(pid,{}).get('operation_id')
                item = {'experiment_id': eid, 'participant_id': pid}
                paths = covered.get((pid, op))
                if paths:
                    bound.append({**item, 'operation_id': op, 'paths': sorted(set(paths))})
                else:
                    missing.append(item)
    return {'required_participants': required, 'missing': missing, 'bound_references': bound,
            'scope': 'participant_artifacts_only'}


def comparable_config(store,eid):
    record=store.read(eid)
    config=deepcopy(record['request']['config'])
    for group in config.get('service_groups',[]):
        for member in group['participants']:
            keys=validate_keys(member)
            files = artifact_files(member)
            if not keys and not files:continue
            pid=member['id']; entry=record.get('participants',{}).get(pid,{})
            rel='raw/participants/'+pid+'/'+RECEIPT
            p=store.path(eid)/rel
            source=record.get('artifact_sources',{}).get(rel,{})
            if (not entry.get('manifest') or not source.get('materialized') or not p.is_file() or p.is_symlink()
                    or source.get('operation_id')!=entry.get('operation_id') or file_digest(p)!=source.get('sha256')):
                raise CoreError('evidence','Missing or changed implementation receipt: '+rel,'compare')
            manifest=entry['manifest'];receipt=load_json(p)
            if (digest(manifest)!=entry.get('manifest_digest') or manifest['request_digest']!=digest(record['request'])
                    or receipt.get('manifest_digest')!=digest(manifest) or receipt.get('operation_id')!=entry['operation_id']
                    or manifest.get('implementation_env',[])!=keys or set(receipt.get('contents',{}))!=set(keys)):
                raise CoreError('evidence','Implementation receipt does not bind this launch','compare')
            if files:
                if manifest.get('implementation_files')!=files or receipt.get('files')!=files:
                    raise CoreError('evidence','Implementation files do not bind this launch','compare')
                member['implementation_files']={label:spec['sha256'] for label,spec in files.items()}
            for key in keys:
                actual=member['env'][key]
                if receipt['paths'].get(key)!=actual or manifest['env'].get(key)!=actual:
                    raise CoreError('evidence','Implementation path does not match request','compare')
                member['env'][key]={'ordered_package_contents':receipt['contents'][key]}
    return config
