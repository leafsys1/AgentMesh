"""Launch contracts for the installed vLLM CLI and Ascend PD proxy."""
import hashlib
import json
from pathlib import Path
import sys
from types import ModuleType
from urllib.parse import urlsplit
from .core import CoreError
from .layout import arguments, _fixed, group_entry

MODEL_MODULE = 'vllm.entrypoints.cli.main'
ROUTER_MODULE = 'agent_tuner.vllm_ascend'


def model_command(python, group, member, params, entry, served_name):
    role = group['role']
    count = len(group['participants'])
    normalized = {k.replace('-', '_'): v for k, v in params.items()}
    if len(params) != len(normalized) or {'model', 'model_path', 'config'} & normalized.keys():
        raise CoreError('input', 'Use the bound model path and explicit vLLM arguments', 'prepare')
    params = normalized
    _fixed(params, 'served_model_name', served_name)
    if count == 1:
        for key, value in [('nnodes', 1), ('node_rank', 0)]:
            if key in params:
                _fixed(params, key, value)
    if count > 1:
        master = urlsplit('//' + group['rendezvous'])
        if not master.hostname or not master.port:
            raise CoreError('input', 'vLLM group needs a master host and port', 'prepare')
        _fixed(params, 'nnodes', count)
        _fixed(params, 'node_rank', member['rank'])
        _fixed(params, 'master_addr', master.hostname)
        _fixed(params, 'master_port', master.port)
    _fixed(params, 'headless', member['rank'] != 0)
    if member['rank'] == 0:
        params.setdefault('host', '0.0.0.0')
        _fixed(params, 'port', urlsplit(entry['url']).port)
    transfer = params.get('kv_transfer_config')
    if role in ('prefill', 'decode'):
        modes = {'prefill': ('kv_producer','kv_both'), 'decode': ('kv_consumer','kv_both')}
        if not isinstance(transfer, dict) or not transfer.get('kv_connector') or transfer.get('kv_role') not in modes[role]:
            raise CoreError('input', 'PD needs a compatible kv_transfer_config on each role', 'prepare')
    cli_params = {}
    for key, value in params.items():
        if value is False:
            if key == 'headless':
                continue
            # vLLM BooleanOptionalAction may default to True. Dropping an
            # explicit False would silently benchmark a different setting.
            inverse = key[3:] if key.startswith('no_') else 'no_'+key
            if inverse in params:
                raise CoreError('input', 'Conflicting Boolean options for '+key, 'prepare')
            cli_params[inverse] = True
        else:
            cli_params[key] = json.dumps(value, separators=(',', ':')) if isinstance(value, dict) else value
    return [python, '-m', MODEL_MODULE, 'serve', member['model_path'], *arguments(cli_params)], params


def proxy_command(binding, config):
    script = binding.get('vllm_router_script') or {}
    if not script.get('path') or not script.get('sha256'):
        raise CoreError('adapter_gap', 'Bind the installed Ascend PD proxy path and SHA256 on its participant', 'prepare')
    p = config['router']
    params = dict(p.get('params', {}))
    if config['mode'] != 'pd':
        raise CoreError('adapter_gap', 'Use the joint rank-zero endpoint or a project router', 'prepare')
    for role, prefix in [('prefill','prefiller'),('decode','decoder')]:
        origins = [urlsplit(group_entry(g)['url']) for g in config['service_groups'] if g['role']==role]
        _fixed(params, prefix+'_hosts', [u.hostname for u in origins])
        _fixed(params, prefix+'_ports', [u.port for u in origins])
    _fixed(params, 'port', urlsplit(p['url']).port)
    params.setdefault('host','0.0.0.0')
    return [binding.get('python_executable','python3'), '-m', ROUTER_MODULE, script['path'], script['sha256'], *arguments(params)]


def main():
    path = Path(sys.argv[1])
    if not path.is_absolute():
        raise SystemExit('Bind an absolute path to the installed vLLM proxy')
    source = path.read_bytes()
    if hashlib.sha256(source).hexdigest() != sys.argv[2]:
        raise SystemExit('Installed vLLM proxy differs from its binding')
    sys.argv = [str(path), *sys.argv[3:]]
    sys.path.insert(0, str(path.parent))
    module = ModuleType('__main__')
    module.__file__ = str(path)
    sys.modules['__main__'] = module
    exec(compile(source, str(path), 'exec'), module.__dict__)


if __name__ == '__main__':
    main()
