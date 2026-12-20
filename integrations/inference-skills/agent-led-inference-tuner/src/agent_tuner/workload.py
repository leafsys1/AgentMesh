"""Ordered request phases shared by validation, accounting and reduction."""
PHASE_KEYS = (('warmup','warmup_requests'), ('measurement','requests'), ('post','post_requests'))


# Flat fields cover conventional request inputs. Backend extensions can be
# named explicitly inside generation_kwargs; structural HTTP fields stay owned
# by the measured client so its model, stream and token budget remain bound.
SAMPLING_KEYS = {'temperature', 'top_p', 'top_k', 'min_p', 'seed', 'stop', 'stop_token_ids',
                 'ignore_eos', 'presence_penalty', 'frequency_penalty', 'repetition_penalty',
                 'min_tokens', 'skip_special_tokens', 'include_stop_str_in_output'}
REQUEST_KEYS = {'id', 'prompt', 'max_tokens', 'cache_salt', 'generation_kwargs', 'metadata', 'data_id'}
RESERVED = {'model', 'stream', 'stream_options', 'messages', 'prompt', 'max_tokens',
            'max_completion_tokens', 'cache_salt', 'n', 'best_of'}


def generation_options(protocol, request):
    from .core import CoreError
    if {'sampling_params','sampling','sampling_parameters'} & protocol.keys():
        raise CoreError('adapter_gap','Use generation_kwargs for protocol sampling settings or use the project client','prepare')
    unknown = request.keys() - REQUEST_KEYS - SAMPLING_KEYS
    if unknown:
        raise CoreError('adapter_gap', 'Unconsumed request fields: '+str(sorted(unknown))+
                        '. Put annotations in metadata or use the project client.', 'prepare')
    selected = {}
    for scope in (protocol, request):
        options = scope.get('generation_kwargs', {})
        if not isinstance(options, dict) or any(not isinstance(k,str) or not k for k in options):
            raise CoreError('input','generation_kwargs must be an object with nonempty string keys','prepare')
        flat = {k:scope[k] for k in scope.keys() & SAMPLING_KEYS}
        if RESERVED & options.keys() or flat.keys() & options.keys():
            raise CoreError('input','Duplicate sampling option or override of a bound request field','prepare')
        selected.update(options)
        selected.update(flat)
    exact = protocol.get('output', {}).get('exact_output_tokens')
    if exact is not None and selected.get('ignore_eos', True) is not True:
        raise CoreError('input','ignore_eos conflicts with exact_output_tokens','prepare')
    return selected


def request_count(protocol):
    return sum(len(protocol.get(key, [])) for _,key in PHASE_KEYS)


def timed_protocol(protocol, observed_boundary):
    """Post requests run after formal completion and have no timed workload."""
    timed = dict(protocol, timing_boundary=observed_boundary)
    timed.pop('post_requests', None)
    return timed
