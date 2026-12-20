"""Explicit, per-service ModelSlim metadata-name hook for a checked SGLang build.

No installed file or model is edited. This module is the multiprocessing main
module, so spawn re-executes the guarded bootstrap in each scheduler process.
Importing it as an ordinary library does not patch anything.
"""
from __future__ import annotations
import hashlib
import json
import os
import sys
import time
from collections import Counter
from pathlib import Path
from .core import CoreError,Store,atomic_json,canonical,digest,identity,load_json

EXPECTED_SOURCES={
 'srt/layers/quantization/modelslim/modelslim.py':'6a4e09aa0c24468ecea54456090ee4a3b8728911e350048ebd069f3e1438e14e',
 'srt/layers/quantization/base_config.py':'ba6c629d2dfa48eced91a393f71b07ffe51794d74725cd77ee1676ff45e1026f',
 'srt/model_loader/loader.py':'548d7ead2f1e165dc2e152ac48afdb51f1e26021208988ecb37dbba8021146a5',
 'srt/models/utils.py':'97b2e65b34010250771a063d8cfdcc8471f8fa01e6dde7670c381d26601bf951',
 'srt/models/glm5_next.py':'b031a26f96296c3ac54c0b4d175b8211a7dca23d97786a5e77e7948cc90e1e80',
}
ENV_CONTEXT='AIT_SERVICE_COMPAT_CONTEXT'

def file_hash(path):
    h=hashlib.sha256()
    with Path(path).open('rb') as f:
        for block in iter(lambda:f.read(1024*1024),b''):h.update(block)
    return 'sha256:'+h.hexdigest()

def _version_binding():
    import sglang
    base=Path(sglang.__file__).resolve().parent
    found={name:file_hash(base/name).removeprefix('sha256:') for name in EXPECTED_SOURCES}
    if found!=EXPECTED_SOURCES:raise CoreError('adapter_gap','ModelSlim compatibility is unverified for the installed framework source hashes','compatibility')
    from sglang.version import __version__
    return {'sglang_version':__version__,'source_root':str(base),'source_sha256':found,'boundary':'Exact observed framework source build; metadata names only, no numerical or ROT operation change.'}

def map_description(description,mapper):
    if not isinstance(description,dict) or not all(isinstance(k,str) for k in description):raise CoreError('adapter_gap','ModelSlim description must be a string-keyed dictionary','compatibility')
    names=list(description);mapped_names=mapper.apply_list(names)
    if len(mapped_names)!=len(names) or not all(isinstance(k,str) for k in mapped_names):raise CoreError('adapter_gap','Weight mapper drops or invalidates a description name','compatibility')
    if len(set(mapped_names))!=len(mapped_names):raise CoreError('adapter_gap','Weight mapper causes description key collisions','compatibility')
    mapped=dict(zip(mapped_names,description.values()))
    changed=[(old,new) for old,new in zip(names,mapped_names) if old!=new]
    summary={'input_keys':len(names),'mapped_keys':len(mapped),'renamed_keys':len(changed),'dropped_keys':0,'collisions':0,
             'input_digest':digest(description),'mapped_digest':digest(mapped),'rename_examples':[{'from':a,'to':b} for a,b in changed[:32]],
             'value_histogram_digest':digest(dict(sorted(Counter(digest(v) for v in description.values()).items()))),
             'metadata_preserved':[k for k in names if k in ('metadata','optional','version','group_size','model_quant_type','is_rot_used','packed_modules_mapping','ignore')],
             'meaning':'Existing framework WeightsMapper.apply_list changes top-level names only. Every value object is preserved; no recursive metadata/tensor transformation.'}
    return mapped,summary

def prepare_context(exp,record,original_argv,cookie,test_only=False):
    exp=Path(exp).resolve();request=record['request']
    if request['config'].get('compatibility',{}).get('modelslim_weight_name_mapper') is not True:raise CoreError('input','Compatibility must be explicitly selected in the immutable request','compatibility')
    if request['config']['params'].get('quantization')!='modelslim':raise CoreError('adapter_gap','Weight-name compatibility only supports explicit modelslim quantization','compatibility')
    source=Path(request['config']['model_path'])/'quant_model_description.json'
    if source.stat().st_size>64*1024**2:raise CoreError('adapter_gap','Quantization description exceeds bounded metadata capture','compatibility')
    raw=source.read_bytes();description=json.loads(raw)
    if not isinstance(description,dict):raise CoreError('input','Quantization description must be an object','compatibility')
    if description.get('ignore'):raise CoreError('adapter_gap','Nonempty ignore metadata is outside this compatibility validation','compatibility')
    directory=exp/'service-compat';directory.mkdir(exist_ok=True)
    original=directory/'original-quant-description.json'
    if original.exists() and original.read_bytes()!=raw:raise CoreError('state_unknown','Original quantization metadata snapshot differs','compatibility')
    if not original.exists():
        with original.open('xb') as f:f.write(raw);f.flush();os.fsync(f.fileno())
    value={'schema':1,'experiment_id':record['experiment_id'],'request_digest':record['request_digest'],'experiment_path':str(exp),
           'source_description':str(source),'original_description_copy':str(original),'original_description_sha256':'sha256:'+hashlib.sha256(raw).hexdigest(),
           'original_description_digest':digest(description),'original_keys':len(description),'original_sglang_argv':original_argv,
           'cookie':cookie,'deadline':record['deadline'],'enabled':{'modelslim_weight_name_mapper':True},'test_only':bool(test_only),
           'framework_binding':_version_binding(),'prepared_at':time.time()}
    atomic_json(directory/'context.json',value)
    return directory/'context.json'

def _load_context():
    path=Path(os.environ[ENV_CONTEXT]).resolve();context=load_json(path);exp=Path(context['experiment_path'])
    if path!=exp/'service-compat'/'context.json' or context.get('schema')!=1:raise CoreError('input','Invalid service compatibility context location/schema','compatibility')
    request=load_json(exp/'request.json')
    if digest(request)!=context['request_digest'] or request['config'].get('compatibility',{}).get('modelslim_weight_name_mapper') is not True:raise CoreError('state_unknown','Compatibility context does not bind the original selected request','compatibility')
    if not context.get('cookie') or os.environ.get('AIT_EXPERIMENT_COOKIE')!=context['cookie']:raise CoreError('scope','Compatibility bootstrap lacks original service nonce','compatibility')
    if time.time()>=context['deadline']:raise CoreError('budget','Original deadline expired before compatibility bootstrap','compatibility')
    if file_hash(context['source_description'])!=context['original_description_sha256'] or file_hash(context['original_description_copy'])!=context['original_description_sha256']:raise CoreError('state_unknown','Original quantization metadata changed','compatibility')
    if _version_binding()!=context['framework_binding']:raise CoreError('adapter_gap','Framework binding changed after compatibility preparation','compatibility')
    return context

def install_hook():
    context=_load_context()
    from sglang.srt.layers.quantization.modelslim.modelslim import ModelSlimConfig
    from sglang.srt.layers.quantization.base_config import QuantizationConfig
    original=ModelSlimConfig.apply_weight_name_mapper
    if original is not QuantizationConfig.apply_weight_name_mapper and not getattr(original,'_agent_tuner_modelslim_mapper',False):raise CoreError('adapter_gap','ModelSlim already implements a different mapper hook; do not overwrite it','compatibility')
    directory=Path(context['experiment_path'])/'service-compat';process=identity(os.getpid());sequence=[0]
    if not getattr(original,'_agent_tuner_modelslim_mapper',False):
        def apply_weight_name_mapper(self,hf_to_sglang_mapper):
            mapper_fields={k:dict(getattr(hf_to_sglang_mapper,k)) for k in ('orig_to_new_substr','orig_to_new_prefix','orig_to_new_suffix')}
            mapper_digest=digest(mapper_fields)
            prior=getattr(self,'_agent_tuner_mapper_digest',None)
            if prior:
                if prior!=mapper_digest:raise CoreError('adapter_gap','Same ModelSlim instance received a different mapping','compatibility')
                return
            if getattr(self,'ignore',[]):raise CoreError('adapter_gap','Nonempty cached ignore list is not covered by this narrow hook','compatibility')
            mapped,summary=map_description(self.quant_description,hf_to_sglang_mapper)
            self.quant_description=mapped;self._agent_tuner_mapper_digest=mapper_digest
            sequence[0]+=1
            proof={'experiment_id':context['experiment_id'],'request_digest':context['request_digest'],'process':identity(os.getpid()),'at':time.time(),
                   'original_description_sha256':context['original_description_sha256'],'mapper':mapper_fields,'mapper_digest':mapper_digest,
                   'summary':summary,'hook':'ModelSlimConfig.apply_weight_name_mapper','scope':'quant_description top-level keys; metadata values/packed mapping preserved',
                   'framework_binding':context['framework_binding']}
            atomic_json(directory/('mapped-'+str(os.getpid())+'-'+str(sequence[0])+'.json'),proof)
        apply_weight_name_mapper._agent_tuner_modelslim_mapper=True
        ModelSlimConfig.apply_weight_name_mapper=apply_weight_name_mapper
    atomic_json(directory/('installed-'+str(os.getpid())+'-'+str(process['start_id'])+'.json'),
                {'experiment_id':context['experiment_id'],'request_digest':context['request_digest'],'process':process,'at':time.time(),'main_module_name':__name__,'framework_binding':context['framework_binding'],'hook_installed':True})
    return context

def _spawn_metadata_probe(context_path):
    context=load_json(context_path)
    from sglang.srt.layers.quantization.modelslim.modelslim import ModelSlimConfig
    from sglang.srt.models.glm5_next import Glm5NextForConditionalGeneration
    if not getattr(ModelSlimConfig.apply_weight_name_mapper,'_agent_tuner_modelslim_mapper',False):raise AssertionError('Spawn child did not bootstrap the explicit hook')
    instance=ModelSlimConfig.__new__(ModelSlimConfig)
    instance.quant_description=load_json(context['original_description_copy']);instance.ignore=[];instance.packed_modules_mapping={'model':{'fused':['a','b']}}
    instance.quant_description['packed_modules_mapping']=instance.packed_modules_mapping
    instance.apply_weight_name_mapper(Glm5NextForConditionalGeneration.hf_to_sglang_mapper)
    if instance.quant_description['packed_modules_mapping'] is not instance.packed_modules_mapping:raise AssertionError('Nested packed mapping value changed')
    atomic_json(Path(context['experiment_path'])/'service-compat'/('spawn-proof-'+str(os.getpid())+'.json'),{'pid':os.getpid(),'hook_present':True,'mapped_keys':len(instance.quant_description),'kind':'real_python_spawn_metadata_only','no_model_instantiated':True})

def main(context):
    if sys.argv[1:]==['--agent-tuner-spawn-proof']:
        if not context['test_only']:raise CoreError('scope','Metadata probe is only available for an explicit test-only context','compatibility')
        import multiprocessing as mp
        child=mp.get_context('spawn').Process(target=_spawn_metadata_probe,args=(os.environ[ENV_CONTEXT],))
        child.start();child.join(90)
        if child.is_alive():child.terminate();child.join();raise RuntimeError('Metadata spawn proof exceeded finite timeout')
        if child.exitcode!=0:raise RuntimeError('Metadata spawn proof child failed: '+str(child.exitcode))
        print(json.dumps({'status':'passed','pid':os.getpid(),'child_pid':child.pid,'verification_type':'real_python_spawn_metadata_only'}));return
    original=context['original_sglang_argv']
    if sys.argv[1:]!=original[1:]:raise CoreError('state_unknown','Thin launcher argv differs from original rendered SGLang argv','compatibility')
    sys.argv=list(original)
    from sglang.cli.main import main as sglang_main
    sglang_main()

# Spawn re-executes this module as __mp_main__ before unpickling its target.
# Normal imports, unrelated SGLang services and all other Python programs are untouched.
if __name__ in ('__main__','__mp_main__'):
    _context=install_hook()
    if __name__=='__main__':main(_context)
