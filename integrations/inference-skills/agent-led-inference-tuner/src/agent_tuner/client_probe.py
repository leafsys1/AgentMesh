"""Offline AISBench API and request-body preflight in the selected client Python."""
import asyncio
import importlib.metadata
import json
import sys
from pathlib import Path
from .core import canonical
from .workload import PHASE_KEYS, generation_options


def aisbench_api():
    from mmengine.config import ConfigDict
    from ais_bench.benchmark.tasks.base import BaseTask
    from ais_bench.benchmark.registry import TASKS
    from ais_bench.benchmark.models import VLLMCustomAPIChat
    from ais_bench.benchmark.models.output import RequestOutput
    return ConfigDict, BaseTask, TASKS, VLLMCustomAPIChat, RequestOutput


def verify_fields(body, expected):
    missing = [k for k,v in expected.items() if k not in body or canonical(body[k]) != canonical(v)]
    if missing:
        raise ValueError('AISBench did not preserve requested fields: '+str(missing))


async def inspect_request(request):
    _, base_task, registry, model_type, output_type = aisbench_api()
    for obj, name in ((registry,'register_module'),(registry,'build'),(base_task,'run'),
                      (model_type,'generate'),(model_type,'parse_stream_response')):
        if not callable(getattr(obj,name,None)):
            raise RuntimeError('Missing AISBench API: '+name)
    protocol = request['protocol']
    exact = protocol.get('output',{}).get('exact_output_tokens')
    seen = set()
    for _, key in PHASE_KEYS:
        for spec in protocol.get(key,[]):
            options = {'temperature':0, 'ignore_eos':exact is not None, **generation_options(protocol,spec)}
            n = spec['max_tokens']
            key_bytes = canonical([n, options])
            if key_bytes in seen:
                continue
            seen.add(key_bytes)
            model = model_type(path='',model='client-preflight',url='http://127.0.0.1/',stream=True,
                               retry=1,max_out_len=n,generation_kwargs=options)
            # Build the body locally. Do not call generate, stream_infer or any HTTP method.
            body = await model.get_request_body('client preflight',n,output_type(perf_mode=True))
            verify_fields(body,{**options,'max_tokens':n,'model':'client-preflight','stream':True})
    return {'version':importlib.metadata.version('ais_bench_benchmark'), 'request_shapes':len(seen)}


if __name__=='__main__':
    print(json.dumps(asyncio.run(inspect_request(json.loads(Path(sys.argv[1]).read_bytes())))))
