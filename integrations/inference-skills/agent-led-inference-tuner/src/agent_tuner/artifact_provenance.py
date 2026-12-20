"""Distinguish a Profile producer original from preview transit and storage.

These are saved observations, not new collection or a claim of diagnostic
sufficiency. A prefix digest belongs only to that prefix copy.
"""
from __future__ import annotations
from copy import deepcopy


def profile_observations(result):
    reads={};originals=[]
    for group in result.get('profile',{}).get('sources',[]):
        access=deepcopy(group.get('analysis_entry',{}))
        for item in group.get('artifacts',[]):
            original=deepcopy(item)
            original['original_access']={**access,'file':item.get('path')}
            originals.append(original)
        for item in group.get('reads',[]):
            saved=deepcopy(item)
            saved['original_access']={**access,'file':item.get('source_artifact_path')}
            reads[item.get('path')]=saved
    return reads,originals


def projection_origin(relative,projection,producers,profile_reads):
    """One origin mapping for materialized and intentionally unmaterialized data."""
    remote=projection.get('remote_relative',relative)
    read=profile_reads.get(remote) or profile_reads.get(relative)
    produced=producers.get(relative)
    if produced is None and projection.get('role')=='measurement':produced=producers.get(remote)
    source=deepcopy(read.get('source',{})) if read else deepcopy(produced if isinstance(produced,dict) else projection)
    transport=deepcopy(projection.get('transport')) or ({k:projection.get(k) for k in
        ('node','container','container_identity','participant_id','group_id','role','operation_id','path','channel','remote_relative')}
        if projection else None)
    metadata={}
    if read:
        # Full digest/size are from the source hash probe, never the preview.
        source.update(bytes=read.get('source_bytes'),sha256=read.get('source_sha256'),
                      read_version=read.get('read_version'),content_kind='producer_original')
        copy={'bytes':read.get('read_bytes'),'sha256':read.get('slice_sha256'),
              'complete':read.get('complete') is True,'read_range':deepcopy(read.get('read_range')),
              'relative_to':'producer_original','source_bytes':read.get('source_bytes'),
              'source_sha256':read.get('source_sha256'),'read_version':read.get('read_version')}
        metadata={'copy':copy,'original_access':deepcopy(read['original_access']),
                  'analysis_scope':'Saved prefix/full copy only; diagnostic sufficiency is an Agent decision'}
        if transport is not None:
            transport.update(bytes=projection.get('bytes',copy['bytes']),sha256=projection.get('sha256',copy['sha256']),
                             content_kind='transit_copy',complete=copy['complete'],read_range=deepcopy(copy['read_range']))
    elif projection:
        source.setdefault('bytes',projection.get('bytes'));source.setdefault('sha256',projection.get('sha256'))
    return source,transport,metadata


def source_record(source,default_node=None,default_container=None,default_path=None):
    # Keep original storage pin and complete-file content fields with its locator.
    fields=('node','container','container_identity','participant_id','group_id','role','operation_id','path',
            'storage_identity','bytes','sha256','read_version','content_kind')
    out={k:source.get(k) for k in fields}
    out['node']=source.get('node',default_node);out['container']=source.get('container',default_container)
    out['container_identity']=source.get('container_identity',source.get('observed_container_identity'))
    out['path']=source.get('path',default_path)
    return out
