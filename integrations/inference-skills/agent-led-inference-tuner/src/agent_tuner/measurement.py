"""One bounded AISBench Task, with durable raw evidence and no search policy.

Selected algorithms derive from va-inference-tune-service
b039503a87f79467b9d46370341558e8ac8f4a82 measurement/aisbench.py,
measurement/profiling.py and scripts/aisbench_exact_token_task.py.
The former fixed workload and production/controller assembly are not imported.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
from collections import defaultdict
from copy import deepcopy
import fcntl
import hashlib
import gzip
import importlib.metadata
import json
import math
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import sys
import time
from urllib.request import Request, urlopen

from .core import atomic_json, canonical, digest, identity, load_json, same_process
from .workload import PHASE_KEYS, request_count, generation_options
from .profile_lifecycle import normalize_profile, normalize_request_profile, build_start_body, namespace, assess_completion


class MeasurementError(RuntimeError):
    pass


class ProfileFactConflict(MeasurementError):
    def __init__(self, message, fact_ref):
        super().__init__(message)
        self.fact_ref=fact_ref


class ProfileReadError(MeasurementError):
    def __init__(self, message, read_attempt):
        super().__init__(message)
        self.read_attempt=read_attempt


def _utc(epoch=None):
    from datetime import datetime, timezone
    return datetime.fromtimestamp(time.time() if epoch is None else epoch, timezone.utc).isoformat()


def _append(path, value):
    with Path(path).open('a', encoding='utf-8') as stream:
        stream.write(json.dumps(value, ensure_ascii=False, allow_nan=False) + '\n')
        stream.flush()
        os.fsync(stream.fileno())


def _file(path, base):
    h = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return {'path': str(Path(path).relative_to(base)), 'sha256': 'sha256:' + h.hexdigest(),
            'size_bytes': Path(path).stat().st_size}


def percentile(values, p):
    """Linear interpolation, same convention as the fixed-source reducer."""
    if not values:
        return None
    ordered = sorted(values)
    position = (len(ordered) - 1) * p / 100
    low = int(position)
    return ordered[low] + (ordered[min(low + 1, len(ordered) - 1)] - ordered[low]) * (position - low)


METRIC_SCHEMA = 3
LATENCY_SERIES = ('e2e_latency', 'ttft', 'tpot')
LATENCY_STATS = ('avg', 'p50', 'p90', 'p99')


def builtin_metric_contracts():
    contracts = {'measurement_duration_seconds':('s','window'),
                 'request_throughput_rps':('requests/s','rate'),
                 'output_token_throughput_tps':('tokens/s','rate'),
                 'observed_peak_concurrency':('requests','maximum')}
    for series in LATENCY_SERIES:
        for statistic in LATENCY_STATS:
            contracts[f'{series}_{statistic}_ms'] = ('ms',statistic)
    return contracts


def half_open_peak(rows):
    """Count in-flight attempts on [start, finish). Tied events have one net change."""
    changes = defaultdict(int)
    for row in rows:
        if row['phase'] == 'measurement':
            changes[row['started_epoch']] += 1
            changes[row['finished_epoch']] -= 1
    active = peak = 0
    for stamp in sorted(changes):
        active += changes[stamp]
        peak = max(peak, active)
    return peak


def summarize(rows, *, schema=METRIC_SCHEMA):
    """Keep attempt denominators; transport success and output checks differ."""
    if type(schema) is not int or schema not in (1, 2, METRIC_SCHEMA):
        raise MeasurementError('Unsupported measurement metric schema')
    rows = [r for r in rows if r['phase'] == 'measurement']
    good = [r for r in rows if r['status'] == 'success']
    metrics = {}
    def metric(name, value, unit, statistic, n):
        if value is not None and math.isfinite(value):
            metrics[name] = {'value': value, 'unit': unit, 'statistic': statistic, 'sample_count': n}
    if rows:
        duration = max(r['finished_epoch'] for r in rows) - min(r['started_epoch'] for r in rows)
        metric('measurement_duration_seconds', duration, 's', 'window', len(rows))
        if duration > 0:
            metric('request_throughput_rps', len(good) / duration, 'requests/s', 'rate', len(rows))
            counted = [r for r in good if isinstance(r['output_tokens'], int)]
            if len(counted) == len(good):
                metric('output_token_throughput_tps', sum(r['output_tokens'] for r in counted) / duration,
                       'tokens/s', 'rate', len(rows))
        if schema >= 3:
            peak = half_open_peak(rows)
        else:
            # Schemas 1 and 2 counted starts before finishes at identical timestamps.
            events = sorted([(r['started_epoch'], 1) for r in rows] +
                            [(r['finished_epoch'], -1) for r in rows], key=lambda v: (v[0], -v[1]))
            active = peak = 0
            for _, delta in events:
                active += delta
                peak = max(active, peak)
        metric('observed_peak_concurrency', peak, 'requests', 'maximum', len(rows))
    def latency_series(name, seconds, expected):
        values = [s * 1000 for s in seconds]
        stats = ('p50','p90','p99') if schema == 1 else LATENCY_STATS
        for stat in stats:
            if stat == 'avg':
                value = sum(values)/len(values) if values else None
            else:
                value = percentile(values,int(stat[1:]))
            key = f'{name}_{stat}_ms'
            metric(key, value, 'ms', stat, len(values))
            if schema >= 2 and expected:
                entry = metrics.setdefault(key, {'value':None,'unit':'ms','statistic':stat,'sample_count':0})
                entry['expected_sample_count'] = expected

    for field, name in [('latency_seconds', 'e2e_latency'), ('ttft_seconds', 'ttft')]:
        latency_series(name, [r[field] for r in good if r.get(field) is not None], len(good))
    if schema >= 2:
        # A single-token completion has no decode interval. Unknown token counts
        # remain in the coverage denominator until their eligibility is known.
        eligible = [r for r in good if r.get('output_tokens') is None or r['output_tokens'] > 1]
        times = [(r['latency_seconds']-r['ttft_seconds'])/(r['output_tokens']-1)
                 for r in eligible if r.get('output_tokens') is not None and
                 r.get('latency_seconds') is not None and r.get('ttft_seconds') is not None
                 and r['latency_seconds'] >= r['ttft_seconds']]
        latency_series('tpot', times, len(eligible))
    return metrics


@contextlib.asynccontextmanager
async def _wire_capture(model):
    """Bound buffered wire bytes; fsync runs outside the receiving event loop."""
    raw = await asyncio.to_thread(model.response_path.open, 'xb')
    buf = bytearray()
    async def write(data):
        buf.extend(data)
        if len(buf) >= 65536:
            block = bytes(buf)
            buf.clear()
            # Ensure a cancelled receiver cannot close a file during a pending write.
            job = asyncio.create_task(asyncio.to_thread(raw.write, block))
            try:
                await asyncio.shield(job)
            finally:
                await job
    def finish():
        with raw:
            raw.write(buf)
            start = time.perf_counter()
            raw.flush()
            os.fsync(raw.fileno())
            model.raw_sync_seconds = time.perf_counter()-start
            model.durable_finished_epoch = time.time()
    try:
        yield write
    finally:
        model.persist_wire = asyncio.create_task(asyncio.to_thread(finish))
        if not getattr(model,'defer_persistence',False):
            await asyncio.shield(model.persist_wire)


def _model_class(base):
    class EvidenceModel(base):
        """Use the installed AISBench API adapter, preserving every wire line."""
        async def get_request_body(self, input_data, max_out_len, output, **kwargs):
            body = await super().get_request_body(input_data, max_out_len, output, **kwargs)
            if getattr(self, 'cache_salt', None) is not None:
                body['cache_salt'] = self.cache_salt
            expected = getattr(self, 'requested_generation', {})
            from .client_probe import verify_fields
            verify_fields(body, expected)
            self.wire_body = body
            await asyncio.to_thread(atomic_json, self.payload_path, body)
            return body

        async def stream_infer(self, request_body, output):
            self.http_status = None
            self.observed_usage = {}
            self.finish_reason = None
            self.response_model = None
            self.response_ids = []
            self.first_event_time = self.first_content_time = self.last_content_time = None
            self.stream_end_time = None
            self.saw_done = False
            self.observed_events = 0
            self.raw_sync_seconds = 0.
            await output.record_time_point()
            # Dispatch intent and payload are durable before HTTP. Wire bytes
            # are buffered during receipt, then flushed/fsynced once on exit;
            # a crash keeps the intent charged and cannot invent completion.
            async with _wire_capture(self) as raw:
                try:
                    self.wire_sent_time, self.wire_sent_epoch = time.perf_counter(), time.time()
                    async with self.session.post(self.url, json=request_body, headers=self.headers) as response:
                        self.http_status = response.status
                        if response.status != 200:
                            body = await response.read()
                            await raw(body)
                            output.success = False
                            output.error_info = f'HTTP {response.status}: ' + body[:4000].decode(errors='replace')
                            return
                        async for line in response.content:
                            received = time.perf_counter()
                            await raw(line)
                            text = line.decode('utf-8', errors='strict').strip()
                            if not text or text.startswith((':', 'id:', 'event:')):
                                continue
                            text = text.removeprefix('data:').strip()
                            if text == '[DONE]':
                                self.stream_end_time = received
                                self.saw_done = True
                                break
                            event = json.loads(text)
                            if not isinstance(event, dict) or event.get('error'):
                                raise MeasurementError('service stream error: ' + str(event))
                            if self.first_event_time is None:
                                self.first_event_time = received
                            self.observed_events += 1
                            if isinstance(event.get('id'),str) and event['id'] not in self.response_ids:self.response_ids.append(event['id'])
                            if event.get('model'):
                                self.response_model = event['model']
                            usage = event.get('usage')
                            if isinstance(usage, dict):
                                self.observed_usage.update(usage)
                            for choice in event.get('choices', []):
                                if choice.get('finish_reason') is not None:
                                    self.finish_reason = choice['finish_reason']
                                delta = choice.get('delta', {})
                                if any(delta.get(k) for k in ('content', 'reasoning_content', 'reasoning')):
                                    if self.first_content_time is None:
                                        self.first_content_time = received
                                    self.last_content_time = received
                            await output.record_time_point()
                            await super().parse_stream_response(event, output)
                        else:
                            # EOF without [DONE]. Capture it before leaving the response context.
                            self.stream_end_time = time.perf_counter()
                        output.success = self.observed_events > 0 and (self.saw_done or self.finish_reason is not None)
                        if not output.success:
                            output.error_info = 'incomplete SSE stream: no terminal event'
                finally:
                    # Historical wire scoring includes HTTP response cleanup.
                    self.wire_read_finished_time = time.perf_counter()
                    self.wire_read_finished_epoch = time.time()
                    self.raw_durability = 'request-exit flush/fsync; durable dispatch intent retained before HTTP'
    return EvidenceModel


async def _send(spec, phase, context, model_type, output_type, session):
    exp = context['exp']
    await _journal(context, exp / 'raw' / 'request-attempts.jsonl', {'phase':phase, 'request_id':spec['id'],
            'experiment_id':context['experiment_id'], 'request_digest':context['request_digest'],
            'operation_id':context.get('operation_id'),'producer':context.get('producer'),
            'dispatch_intent_at':_utc(), 'meaning':'durable intent before API adapter or HTTP; may have been dispatched'})
    name = hashlib.sha256((phase + '\0' + spec['id']).encode()).hexdigest()[:24]
    payload_path = exp / 'raw' / 'responses' / (name + '.request.json')
    response_path = exp / 'raw' / 'responses' / (name + '.sse')
    selected = generation_options(context['protocol'], spec)
    options = {'temperature':0, 'ignore_eos':context['exact'] is not None, **selected}
    model = model_type(path='', model=context['model'], url=context['endpoint'] + '/', stream=True,
                       retry=1, max_out_len=spec['max_tokens'], generation_kwargs=options)
    model.requested_generation = deepcopy(selected)
    model.defer_persistence = context['protocol'].get('timing_boundary','wire') == 'wire'
    model.cache_salt = spec.get('cache_salt')
    model.payload_path = payload_path
    model.response_path = response_path
    output = output_type(perf_mode=True)
    output.uuid = spec['id']
    started, monotonic = time.time(), time.perf_counter()
    status, error, timeout = 'failed', '', False
    try:
        await model.generate(spec['prompt'], spec['max_tokens'], output, session=session)
        status = 'success' if output.success else 'cancelled' if context['stopped']() else 'failed'
        error = output.error_info
        timeout = 'Timeout' in error or 'timeout' in error.lower()
    except asyncio.CancelledError:
        status, error = 'cancelled', 'stop requested or original deadline reached'
    except Exception as exc:
        error = f'{type(exc).__name__}: {exc}'
        timeout = isinstance(exc, (TimeoutError, asyncio.TimeoutError))
    client_finished, client_elapsed = time.time(), time.perf_counter()-monotonic
    wire = model.defer_persistence and getattr(model,'wire_read_finished_time',None) is not None
    finished = model.wire_read_finished_epoch if wire else client_finished
    start_clock = model.wire_sent_time if wire else monotonic
    if wire:
        started = model.wire_sent_epoch
    usage = getattr(model, 'observed_usage', {})
    def count(key):
        value = usage.get(key)
        return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None
    first = getattr(model, 'first_content_time', None)
    token_details = usage.get('prompt_tokens_details')
    token_details = token_details if isinstance(token_details, dict) else {}
    row = {'phase': phase, 'request_id': spec['id'], 'status': status,
           'experiment_id':context['experiment_id'],'request_digest':context['request_digest'],
           'operation_id':context.get('operation_id'),'producer':context.get('producer'),
           'input_tokens': count('prompt_tokens'), 'output_tokens': count('completion_tokens'),
           'nonempty': bool(output.content or output.reasoning_content),
           'finish_reason': getattr(model, 'finish_reason', None),
           'response_model': getattr(model, 'response_model', None),
           'response_ids':getattr(model,'response_ids',[]),'error': error,
           'timeout': timeout, 'http_status': getattr(model, 'http_status', None),
           'started_at': _utc(started), 'finished_at': _utc(finished),
           'started_epoch': started, 'finished_epoch': finished,
           'latency_seconds': model.wire_read_finished_time - start_clock if wire else client_elapsed,
           'ttft_seconds': first - start_clock if first is not None else None,
           'raw_response_file': str(response_path.relative_to(exp)),
           'raw_request_file': str(payload_path.relative_to(exp)),
           'cached_tokens': token_details.get('cached_tokens'),
           'aisbench_output': output.to_dict(),
           'raw_sync_seconds': getattr(model, 'raw_sync_seconds', None),
           'wire_read_finished_epoch': getattr(model, 'wire_read_finished_epoch', None),
           'raw_durability': getattr(model, 'raw_durability', None),
           'timing_boundary':'wire' if wire else 'client_complete',
           'timing_definition':('HTTP send through HTTP response context exit' if wire else 'Client generate call through return'),
           'client_generate_finished_epoch':client_finished,
           'scheduled_epoch':context.get('scheduled_epoch'),
           'wire_sent_epoch':getattr(model,'wire_sent_epoch',None)}
    # Keep optional stream observations out of the formal metric set and TPOT denominator.
    if status == 'success' and getattr(model, 'wire_read_finished_time', None) is not None:
        event = getattr(model, 'first_event_time', None)
        last = getattr(model, 'last_content_time', None)
        end = getattr(model, 'stream_end_time', None)
        row['stream_diagnostics'] = {
            'first_data_event_seconds': event - start_clock if event is not None else None,
            'content_span_seconds': last - first if last is not None and first is not None else None,
            'last_content_to_stream_end_seconds': end - last if end is not None and last is not None else None,
        }
    if row['scheduled_epoch'] is not None and row['wire_sent_epoch'] is not None:
        row['arrival_delay_seconds']=row['wire_sent_epoch']-row['scheduled_epoch']
    async def save():
        if getattr(model,'persist_wire',None) is not None:
            await model.persist_wire
        row['raw_sync_seconds'] = getattr(model,'raw_sync_seconds',None)
        row['response_persisted_epoch'] = getattr(model,'durable_finished_epoch',None)
        await _journal(context, exp / 'raw' / 'requests.jsonl', row)
    if '_persistence' in context:
        context['_persistence'].append(asyncio.create_task(save()))
    else:
        await save()
    return row


async def _journal(context, path, value):
    lock = context.get('_journal_lock')
    if lock is None:
        await asyncio.to_thread(_append, path, value)
    else:
        async with lock:
            await asyncio.to_thread(_append, path, value)


async def _phase(specs, phase, context, model_type, output_type):
    import aiohttp
    context = dict(context, _persistence=[], _journal_lock=asyncio.Lock())
    concurrency = 1 if phase=='post' else context['protocol']['concurrency']
    rate = context['protocol'].get('qps') if phase=='measurement' and context['protocol'].get('arrival')=='fixed_qps' else None
    origin, epoch = time.monotonic(), time.time()
    semaphore = asyncio.Semaphore(concurrency)
    def stopped():
        return context['stopped']() or time.time() >= context['deadline']
    timeout = min(float(context['protocol']['timeout_seconds']), max(.001, context['deadline'] - time.time()))
    async with aiohttp.ClientSession(trust_env=False, timeout=aiohttp.ClientTimeout(total=timeout),
                                    connector=aiohttp.TCPConnector(limit=concurrency)) as session:
        async def one(index, spec):
            call_context = context
            if rate is not None:
                offset = index / rate
                await asyncio.sleep(max(0., origin + offset - time.monotonic()))
                call_context = dict(context, scheduled_epoch=epoch+offset)
            async with semaphore:
                if stopped():
                    return None
                return await _send(spec, phase, call_context, model_type, output_type, session)
        tasks = [asyncio.create_task(one(i,spec)) for i,spec in enumerate(specs)]
        while any(not task.done() for task in tasks):
            if stopped():
                for task in tasks:
                    if not task.done():
                        task.cancel()
                break
            await asyncio.sleep(.05)
        values = await asyncio.gather(*tasks, return_exceptions=True)
        persisted = await asyncio.gather(*context['_persistence'], return_exceptions=True)
        errors = [str(value) for value in values+list(persisted) if isinstance(value, BaseException)]
        if errors:
            raise MeasurementError('request persistence/execution failed: ' + '; '.join(errors))
        return [value for value in values if isinstance(value, dict)]


def _profile_post(endpoint, route, body, timeout_seconds=10):
    request = Request(endpoint + route, data=json.dumps(body).encode(),
                      headers={'Content-Type': 'application/json'}, method='POST')
    with urlopen(request, timeout=timeout_seconds) as response:
        return {'http_status': response.status, 'response': response.read(65536).decode(errors='replace'),
                'observed_at': _utc(), 'meaning': 'HTTP acknowledgement; worker coverage requires artifacts'}


def _profile_summary(files=(), *, summaries=(), context=None):
    """Summarize complete preview inputs or verified complete stream results.

    Preview parsing remains an optional projection; it never establishes the
    selected analysis scope. No whole-file/event-count parsing gate is used.
    """
    from .profile_trace import TraceEventScanner
    summary={'method':'incremental Chrome trace summaries v1','trace_event_count':0,
        'event_duration_sum_us':0.,'operator_names':[],'missing':[],'invalid_fields':{},
        'operator_names_truncated':False,'duration_statistics_status':'complete',
        'parsed_timeline_files':0,'analysis_selected_count':0,'analysis_parsed_count':0,
        'analysis_failed_count':0,'analysis_not_attempted_count':0,
        'scope_status':'not_requested','stream_receipts':[],'analysis_scope_issues':[],
        'analysis_unresolved_selection':[],
        'limitations':['Event duration sum includes overlapping/nested events and ranks; not wall-clock share or causal attribution.']}
    inputs=list(summaries);names=set()
    for path in files:
        path=Path(path)
        if path.name!='trace_view.json' and not path.name.endswith(('.trace.json','.trace.json.gz')):
            continue
        scanner=TraceEventScanner()
        try:
            if context is not None:_remaining(context)
            opener=gzip.open if path.suffix=='.gz' else open
            with opener(path,'rb') as stream:
                offset=0
                while True:
                    if context is not None:_remaining(context)
                    block=stream.read(1024*1024)
                    if not block:break
                    scanner.consume(block,offset);offset+=len(block)
            parsed=scanner.finish()
            if parsed['parse_complete']:inputs.append(parsed)
            else:summary['missing'].append(path.name+':'+parsed['error']['kind'])
        except (OSError,ValueError,UnicodeDecodeError,MeasurementError) as exc:
            summary['missing'].append(path.name+':'+type(exc).__name__+': '+str(exc))
    for value in inputs:
        summary['trace_event_count']+=value.get('trace_event_count',0)
        summary['parsed_timeline_files']+=value.get('parsed_timeline_files',
            1 if value.get('parse_complete') is True else int(bool(value.get('trace_event_count'))))
        duration=value.get('event_duration_sum_us')
        if summary['event_duration_sum_us'] is not None:
            combined=summary['event_duration_sum_us']+duration if duration is not None else None
            if combined is None or not math.isfinite(combined):
                summary['event_duration_sum_us']=None
                summary['duration_statistics_status']='partial'
            else:summary['event_duration_sum_us']=combined
        if value.get('duration_statistics_status')=='partial':
            summary['duration_statistics_status']='partial'
        for name in value.get('operator_names',[]):
            if name in names:continue
            if len(names)<512:names.add(name)
            else:summary['operator_names_truncated']=True
        summary['operator_names_truncated']|=value.get('operator_names_truncated',False)
        for reason,count in value.get('invalid_fields',{}).items():
            summary['invalid_fields'][reason]=summary['invalid_fields'].get(reason,0)+count
        for key in ('analysis_selected_count','analysis_parsed_count','analysis_failed_count','analysis_not_attempted_count'):
            summary[key]+=value.get(key,0)
        for key in ('missing','limitations','analysis_scope_issues','analysis_unresolved_selection'):
            summary[key].extend(item for item in value.get(key,[]) if item not in summary[key])
        summary['stream_receipts'].extend(value.get('stream_receipts',[]))
    summary['operator_names']=sorted(names)
    if summary['parsed_timeline_files']==0:summary['missing'].append('parsed_timeline_events')
    if summary['analysis_selected_count']:
        summary['scope_status']='complete' if (summary['analysis_parsed_count']==summary['analysis_selected_count']
            and not summary['analysis_failed_count'] and not summary['analysis_not_attempted_count']
            and not summary['analysis_scope_issues']) else 'partial'
    if summary['analysis_scope_issues'] and summary['scope_status']=='not_requested':summary['scope_status']='partial'
    return summary


def _source_call(target, action, payload, timeout=10):
    if action=='read':
        # This is a finite cooperative source IO budget, not extra operation
        # time or a remote cancellation/stop authority.
        payload={**payload,'read_timeout_seconds':min(payload.get('read_timeout_seconds',timeout),timeout,60.)}
    # This existing authenticated participant channel does not retry requests.
    from .participant import ParticipantClient
    channel=target['channel']
    if not isinstance(channel.get('storage_identity'),dict):
        raise MeasurementError('Original Profile channel lacks persistent storage identity; use its original bound source')
    return ParticipantClient(channel['url'],channel['token_file'],timeout=timeout,expected_storage_identity=channel.get('storage_identity')).call(action,payload)


def _profile_controls(context):
    targets=context.get('profile_control_targets') or context.get('profile_targets',[])
    if not targets:raise MeasurementError('Profile enabled without selected source participants')
    controls={}
    for target in targets:
        if not all(target.get(k) for k in ['participant_id','group_id','node','container','control_url','operation_id','output_dir','channel']):
            raise MeasurementError('Profile target lacks source/control/operation identity')
        group=target['group_id'];url=target['control_url'].rstrip('/')
        if group in controls and controls[group]['url']!=url:
            raise MeasurementError('One distributed group must have one declared Profile control entry')
        controls.setdefault(group,{'url':url,'targets':[]})['targets'].append(target)
    return controls


def _remaining(context, maximum=10):
    if context.get('_evidence_stop',lambda:False)():raise MeasurementError('Evidence read stopped; original control/cleanup remains separate')
    remaining=context['deadline']-time.time()
    if remaining<=0:raise MeasurementError('Original deadline reached; no new evidence/control request')
    return min(maximum,remaining)


def _remote_space(target, context=None):
    root=target.get('artifact_root',target['output_dir'])
    value=_source_call(target,'space',{'operation_id':target['operation_id'],'path':root},
                       timeout=_remaining(context) if context else 10)
    if any(value.get(k)!=target[k] for k in ['node','container','operation_id']) or value.get('path')!=root:
        raise MeasurementError('Profile space observation belongs to another producer/path')
    if not value.get('writable') or not isinstance(value.get('free_bytes'),int) or value['free_bytes']<256*1024**2:
        raise MeasurementError('Profile source output lacks verified writable space')
    return value


def _read_remote_artifact(target, item, destination, limit=16*1024**2, context=None):
    """Optional bounded copy of a source original, not a source analysis cap."""
    from .remote_io import stream_original
    def verify(source):
        producer=_profile_producer(target,source)
        inventoried=item.get('source',{})
        if any(inventoried.get(k) is not None and producer.get(k)!=inventoried[k]
               for k in ('container_identity','path','participant_id','group_id','role')):
            raise MeasurementError('Profile original producer binding differs')
    completed=[];probe={}
    def call(action,payload):
        reply=_source_call(target,action,payload,timeout=_remaining(context) if context else 10)
        completed.append({'offset':payload.get('offset'),'bytes_read':reply.get('bytes_read'),
                          'full_digest':payload.get('full_digest')})
        if payload.get('full_digest'):probe.update({key:reply.get(key) for key in ('total_bytes','sha256','read_version','source')})
        return reply
    try:
        copied=stream_original(call,target['operation_id'],item['path'],destination,
                               expected_bytes=item.get('bytes'),expected_sha256=item.get('sha256'),
                               max_bytes=limit,verify_source=verify)
        # A successful transfer validated the full-digest probe and producer,
        # even when only a bounded prefix was copied. Failed read_attempts may
        # retain an unvalidated probe, so they never receive this marker.
        copied['source_digest_verified']=True
        return copied
    except Exception as exc:
        destination=Path(destination);partial=destination.with_name('.'+destination.name+'.verified-transfer')
        attempt={'source_artifact_path':item['path'],'source':probe.get('source',item.get('source')),
                 'complete':False,'status':'interrupted','transport_reads':completed,
                 'source_bytes':probe.get('total_bytes',item.get('bytes')),
                 'source_sha256':probe.get('sha256',item.get('sha256')),
                 'copied_range':{'offset':0,'bytes':0},'partial_copy':None,
                 'meaning':'Retained prefix only; no complete-original or control-end claim'}
        if partial.is_file() and not partial.is_symlink():
            attempt['partial_copy']=_file(partial,context['exp']) if context else {'path':str(partial),'size_bytes':partial.stat().st_size}
            attempt['copied_range']['bytes']=attempt['partial_copy']['size_bytes']
        raise ProfileReadError(type(exc).__name__+': '+str(exc),attempt) from exc


def _profile_producer(target, observed):
    keys=('node','container','operation_id','participant_id','group_id','role')
    if not isinstance(observed,dict):
        raise MeasurementError('Profile artifact lacks producer source')
    for key in keys:
        if key in target and key in observed and observed[key]!=target[key]:
            raise MeasurementError('Profile producer '+key+' differs from bound target')
    pin=target.get('channel',{}).get('storage_identity')
    if pin is not None and observed.get('storage_identity')!=pin:
        raise MeasurementError('Profile original persistent storage differs from bound target')
    if any(observed.get(key)!=target.get(key) for key in ('node','container','operation_id')):
        raise MeasurementError('Profile producer operation differs from bound target')
    return {**observed,**{key:target[key] for key in ('participant_id','group_id','role') if key in target}}


def _scan_remote_profile_log(target, context):
    """Analyze one complete observed stderr version without a full local copy."""
    from .remote_io import scan_original
    from .profile_evidence import ProfileLogScanner
    witness=context.get('_profile_log_witness',{})
    prior=[source for source in witness.get('sources',[])
           if source.get('participant_id')==target['participant_id'] and source.get('operation_id')==target['operation_id']]
    watched=[dict(ref,rank_id=record['rank_id'],kind=kind)
             for source in prior for record in source.get('completion_records',[])
             for kind,ref in record.get('log_lines',{}).items()]
    scanner=ProfileLogScanner(target['output_dir'],target.get('expected_ranks',[]),watched_lines=watched)
    completed=[];probe={}
    def call(action,payload):
        reply=_source_call(target,action,payload,timeout=_remaining(context))
        completed.append({'offset':payload.get('offset'),'bytes_read':reply.get('bytes_read'),
                          'full_digest':payload.get('full_digest')})
        if payload.get('full_digest'):probe.update({key:reply.get(key) for key in ('total_bytes','sha256','read_version','source')})
        return reply
    try:
        scan=scan_original(call,target['operation_id'],'stderr.log',scanner.consume,
                           verify_source=lambda observed:_profile_producer(target,observed))
        scan['event_scan']=scanner.finish()
        if witness:scan['witness_digest']=witness['digest']
        return scan
    except Exception as exc:
        attempt={'source_artifact_path':'stderr.log','source':probe.get('source'),
                 'complete':False,'scan_complete':False,'status':'interrupted',
                 'transport_reads':completed,'source_bytes':probe.get('total_bytes'),
                 'source_sha256':probe.get('sha256'),'read_version':probe.get('read_version'),
                 'scanned_range':{'offset':0,'bytes':scanner.offset},'partial_copy':None,
                 'meaning':'Incomplete derived scan only; no uniqueness or control-end claim'}
        raise ProfileReadError(type(exc).__name__+': '+str(exc),attempt) from exc


def _scan_remote_profile_trace(target,item,context,receipt_path,*,parse=False,probe=None,rank_id=None):
    """Persist independently qualified digest, transport and parse observations."""
    from .remote_io import scan_original
    from . import profile_trace
    analysis=context.get('protocol',{}).get('profile',{}).get('analysis',{})
    scanner=profile_trace.TraceEventScanner(
        max_event_bytes=analysis.get('max_event_bytes',4*1024**2),
        max_depth=analysis.get('max_depth',64)) if parse else None
    completed=[];validated_ranges=[];consumed_ranges=[];parsed=None
    selected_probe=deepcopy(probe) if probe is not None else None
    reading=dict(context)
    if parse:
        # Root sets this once for the entire final analysis, never per group.
        reading['deadline']=min(context['deadline'],context.get('_analysis_deadline',context['deadline']))
    def verify(observed):
        producer=_profile_producer(target,observed)
        inventoried=item.get('source',{})
        if any(inventoried.get(key) is not None and producer.get(key)!=inventoried[key]
               for key in ('node','container','container_identity','participant_id',
                           'group_id','role','operation_id','path','storage_identity')):
            raise MeasurementError('Trace original source differs from the bound inventory')
    def call(action,payload):
        nonlocal selected_probe
        actual_timeout=_remaining(reading)
        wire_payload=deepcopy(payload)
        if action=='read':wire_payload['read_timeout_seconds']=actual_timeout
        entry={'action':action,'request':deepcopy(wire_payload),'status':'dispatched'}
        completed.append(entry)
        try:
            reply=_source_call(target,action,wire_payload,timeout=actual_timeout)
        except Exception as exc:
            entry.update(status='failed',error=type(exc).__name__+': '+str(exc))
            raise
        entry.update(status='returned',**{key:reply.get(key) for key in
            ('offset','bytes_read','slice_sha256','total_bytes','sha256','read_version','source')})
        if payload.get('full_digest') is True:
            selected_probe={'request':deepcopy(wire_payload),'response':deepcopy(reply)}
        # A final reply may itself arrive after cancellation/the absolute bound.
        # Record reception, but do not validate/decode/consume it as optional work.
        try:_remaining(reading)
        except Exception:
            entry['post_return_checkpoint']='stopped'
            raise
        entry['post_return_checkpoint']='passed'
        return reply
    def consume(raw,offset):
        # scan_original invokes this only after source/version/slice validation.
        span={'offset':offset,'bytes':len(raw),'slice_sha256':completed[-1].get('slice_sha256')}
        validated_ranges.append(span)
        _remaining(reading)
        scanner.consume(raw,offset)
        consumed_ranges.append(dict(span))
        _remaining(reading)
    receipt={'schema':1,'kind':'trace_scan' if parse else 'trace_digest_observation',
        'status':'not_attempted','source_artifact_path':item['path'],'rank_id':rank_id,
        'source':deepcopy(item.get('source')),'source_bytes':item.get('bytes'),
        'source_sha256':None,'read_version':None,'probe_verified':False,
        'scan_complete':False,'raw_scan_complete':False,'complete':False,'read_bytes':0,
        'termination_reason':None,'parse_status':'not_requested',
        'read_range':{'offset':0,'bytes':0,'range_calls':0},'transport_reads':completed,
        'parse':None,'started_at':_utc(),'deadline':reading['deadline'],
        'reused_probe_ref':(selected_probe or {}).get('receipt_ref'),
        'meaning':'Derived receipt only; control end, steps, export and diagnostic sufficiency remain separate'}
    if parse:
        parser_path=Path(profile_trace.__file__)
        receipt['parser']={'path':str(parser_path),'sha256':'sha256:'+hashlib.sha256(parser_path.read_bytes()).hexdigest(),
            'class':'TraceEventScanner','max_event_bytes':analysis.get('max_event_bytes',4*1024**2),
            'max_depth':analysis.get('max_depth',64)}
    try:
        _remaining(reading)
        if parse and '_analysis_deadline' not in context:
            raise MeasurementError('Stream analysis requires the root shared absolute analysis deadline')
        if parse and item['path'].endswith('.gz'):
            raise MeasurementError('Compressed source stream parsing is unsupported; original retained')
        observed=scan_original(call,target['operation_id'],item['path'],
            consume if scanner is not None else None,verify_source=verify,
            probe=selected_probe,probe_only=not parse,expected_bytes=item.get('bytes'),
            expected_sha256=item.get('sha256'),expected_read_version=item.get('read_version'))
        _remaining(reading)
        if scanner is not None:
            parsed=scanner.finish()
            _remaining(reading)
        receipt.update(observed)
        receipt['probe_verified']=True
        receipt['status']='digest_verified' if not parse else 'scanned'
    except Exception as exc:
        failure_text=(type(exc).__name__+' '+str(exc)+' '+str(getattr(exc,'category',''))).lower()
        termination=('caller_cancelled' if reading.get('_evidence_stop',lambda:False)() else
            'caller_deadline' if time.time()>=reading['deadline'] else
            'read_timeout' if isinstance(exc,TimeoutError) or 'timeout' in failure_text or 'timed out' in failure_text
            else 'source_read_failed')
        source_probe=(selected_probe or {}).get('response',{})
        receipt.update(status='failed' if completed else 'not_attempted',error=type(exc).__name__+': '+str(exc),
            termination_reason=termination,source_syntax_status='not_assessed_incomplete_read',
            error_category=getattr(exc,'category',None),
            source_conflict=(getattr(exc,'category',None)=='evidence_changing'
                or 'source differs from the bound inventory' in str(exc)
                or 'Profile producer' in str(exc)),
            source=deepcopy(source_probe.get('source',item.get('source'))),
            source_bytes=source_probe.get('total_bytes',item.get('bytes')),
            source_sha256=source_probe.get('sha256'),
            read_version=deepcopy(source_probe.get('read_version')))
        if receipt['source_conflict'] and termination=='source_read_failed' and selected_probe is not None:
            # The original selection failed; independently qualify the newly
            # observed full digest against the same original producer/path.
            # This reuses a returned probe and performs no additional RPC.
            try:
                _remaining(reading)
                counter=scan_original(call,target['operation_id'],item['path'],None,
                    verify_source=verify,probe=selected_probe,probe_only=True)
                _remaining(reading)
                receipt['observed_digest']=counter
                receipt['observed_digest_meaning']='Verified same-original observation; not the requested old version or a successful scan'
            except Exception as counter_error:
                receipt['observed_digest_unverified']=type(counter_error).__name__+': '+str(counter_error)
    received_ranges=[{'offset':entry.get('offset'),'bytes':entry.get('bytes_read'),
        'slice_sha256':entry.get('slice_sha256'),'post_return_checkpoint':entry.get('post_return_checkpoint')}
        for entry in completed if entry.get('status')=='returned'
        and entry.get('request',{}).get('full_digest') is False]
    receipt.update(received_ranges=received_ranges,validated_ranges=validated_ranges,
        consumed_ranges=consumed_ranges,
        received_bytes=sum(span['bytes'] for span in received_ranges if type(span.get('bytes')) is int and span['bytes']>=0),
        validated_bytes=sum(span['bytes'] for span in validated_ranges),
        consumed_bytes=sum(span['bytes'] for span in consumed_ranges),
        received_bytes_meaning='Response-declared raw range bytes; source/slice validation is separately recorded',
        transport_range_calls=sum(entry.get('request',{}).get('full_digest') is False for entry in completed))
    receipt['read_bytes']=receipt['validated_bytes']
    receipt['read_range']={'offset':0,'bytes':receipt['validated_bytes'],'range_calls':len(validated_ranges)}
    if scanner is not None:
        if receipt['scan_complete']:
            receipt['parse_status']='complete' if parsed['parse_complete'] else 'invalid_supported_input'
            receipt['status']='parsed' if parsed['parse_complete'] else 'parse_failed'
            receipt['source_syntax_status']='accepted' if parsed['parse_complete'] else 'invalid_supported_input'
            parsed['scanner_finish_status']='completed_with_checkpoints'
        else:
            # No optional finalization after an incomplete read. In particular,
            # EOF from a supplied prefix is never invented as bad source JSON.
            prefix_complete=parsed.get('parse_complete') if parsed is not None else None
            prefix_error=parsed.get('error') if parsed is not None else None
            finish_status=('completed_before_post_finish_checkpoint' if parsed is not None else
                'not_called_after_budget_or_cancel' if receipt.get('termination_reason') in
                ('caller_cancelled','caller_deadline','read_timeout') else 'not_called_after_incomplete_read')
            if parsed is None:
                no_input=receipt['consumed_bytes']==0
                parsed={'schema':None,'trace_event_count':0 if no_input else None,
                    'event_duration_sum_us':0. if no_input else None,'operator_names':[],
                    'invalid_fields':{},'raw_bytes_received':receipt['consumed_bytes'],
                    'duration_statistics_status':'partial','statistics_status':'unavailable_without_finalization'}
            parsed.update(parse_complete=False,prefix_parse_complete=prefix_complete,
                scanner_prefix_error=prefix_error,scanner_finish_status=finish_status,
                parse_scope='incomplete_original_prefix',error={'kind':'incomplete_source_read',
                    'message':'Original read/finalization did not complete within caller bound: '+
                        str(receipt.get('termination_reason'))+'; source JSON validity is not classified',
                    'byte_offset':receipt['consumed_bytes'],'event_index':parsed.get('trace_event_count')})
            receipt['parse_status']='incomplete_source_read'
        receipt['parse']=parsed
    receipt['finished_at']=_utc()
    atomic_json(receipt_path,receipt)
    receipt['receipt_ref']=_file(receipt_path,context['exp'])
    if receipt['probe_verified'] and selected_probe is not None:
        selected_probe['receipt_ref']=receipt['receipt_ref']
    return receipt,selected_probe if receipt['probe_verified'] else None


def _remote_profile_inventory(context):
    """Observe full control evidence; independently analyze a fixed selection."""
    exp=context['exp'];sources=[];all_summary_files=[];stream_summaries=[]
    remaining_read_bytes=64*1024**2;observation=str(time.time_ns())
    analysis=context.get('protocol',{}).get('profile',{}).get('analysis',{})
    stream_enabled=analysis.get('enabled',False)
    rank_map=analysis.get('ranks') or None
    targets=list(context.get('_inventory_targets',context.get('profile_targets',[])))
    controls=context.get('profile_control_targets') or targets
    known_participants={target['participant_id'] for target in controls}
    unresolved_selection=[{'participant_id':participant,'rank_id':rank,'path':None,
        'status':'not_attempted','reason':'Requested participant is outside actual controlled source scope'}
        for participant,ranks in (rank_map or {}).items() if participant not in known_participants for rank in ranks]
    selection_issues=['Requested participant '+participant+' is outside actual controlled source scope'
        for participant in (rank_map or {}) if participant not in known_participants]
    analysis_pass=not context.get('_metadata_only',False)
    heavy=bool(context.get('_export_digests') or analysis_pass)
    for target in targets:
        participant=target['participant_id']
        selected=(participant in rank_map and bool(rank_map[participant])) if rank_map else target.get('analysis_selected',True)
        requested_ranks=list(rank_map.get(participant,[])) if rank_map else list(target.get('expected_ranks',[]))
        actual_ranks=target.get('expected_ranks',[])
        outside_ranks={rank for rank in requested_ranks if actual_ranks and rank not in actual_ranks}
        source={'participant_id':participant,'group_id':target['group_id'],'node':target['node'],
            'container':target['container'],'operation_id':target['operation_id'],'role':target.get('role'),
            'output_dir':target['output_dir'],'analysis_selected':selected,
            'profile_target_selected':target.get('analysis_selected',True),'expected_ranks':target.get('expected_ranks',[]),
            'actual_analysis_mode':'stream' if stream_enabled and selected else 'preview' if not stream_enabled and selected else 'not_selected',
            'artifacts':[],'reads':[],'limitations':[],'observed_scope':[],
            'trace_scans':[],'trace_digest_observations':[],'analysis_scope_issues':[],
            'analysis_selection_spec':{'participant_id':participant,'ranks':requested_ranks,
                'basis':'explicit_ranks' if rank_map else 'default_expected_ranks' if requested_ranks else 'unknown_topology',
                'selection_frozen':True},
            'analysis_selection':[{'rank_id':rank,'path':None,'status':'not_attempted',
                'reason':'Inventory/metadata has not bound a unique requested trace'}
                for rank in requested_ranks] if stream_enabled and selected else []}
        if stream_enabled and selected and not actual_ranks:
            source['analysis_scope_issues'].append('Actual controlled rank topology is unavailable; requested rank membership cannot be qualified')
        if stream_enabled and selected and outside_ranks:
            source['analysis_scope_issues'].append('Requested rank(s) '+str(sorted(outside_ranks))+
                ' are outside actual controlled rank scope '+str(actual_ranks))
        if stream_enabled and selected and not requested_ranks:
            source['analysis_scope_issues'].append('Expected rank topology is unknown; discovered files cannot prove the complete requested scope')
        try:
            token=hashlib.sha256((target['node']+'\0'+participant+'\0'+target['operation_id']).encode()).hexdigest()[:20]+'/'+observation
            files=[];cursor=None;seen_cursors=set();source['inventory_pages']=[]
            root=target.get('artifact_root',target['output_dir'])
            while True:
                payload={'operation_id':target['operation_id'],'root':root,'limit':512}
                if cursor is not None:payload['cursor']=cursor
                inventory=_source_call(target,'artifacts',payload,timeout=_remaining(context))
                source['inventory_limitations']=inventory.get('limitations',[])
                roots=[entry for entry in inventory.get('artifact_roots',[]) if entry.get('path')==root]
                if not roots:raise MeasurementError('Profile output is not a registered source artifact root')
                suffix=target['output_dir'][len(root):].strip('/')
                prefixes=[entry['prefix'].rstrip('/')+'/'+(suffix+'/' if suffix else '') for entry in roots]
                page=inventory.get('files',[])
                if not isinstance(page,list) or len(page)>512:raise MeasurementError('Invalid bounded Profile inventory page')
                page_path=exp/'raw/profile-inventory'/token/(str(len(source['inventory_pages']))+'.json')
                atomic_json(page_path,inventory)
                source['inventory_pages'].append(_file(page_path,exp))
                files.extend(deepcopy(item) for item in page if any(item.get('path','').startswith(prefix) for prefix in prefixes))
                next_cursor=inventory.get('next_cursor')
                if next_cursor is None:
                    source['inventory_complete']=not inventory.get('truncated',False)
                    if inventory.get('truncated'):source['limitations'].append('Inventory incomplete; continue at source with root/prefix/cursor')
                    break
                if not isinstance(next_cursor,str) or next_cursor in seen_cursors or (cursor is not None and next_cursor<=cursor):
                    raise MeasurementError('Profile inventory cursor did not advance')
                seen_cursors.add(next_cursor);cursor=next_cursor
            # Pages above are immutable original inventory observations. Derived
            # full-digest fields below are added only to separate artifact copies.
            source['original_inventory_refs']=deepcopy(source['inventory_pages'])
            source['analysis_entry']={'node':target['node'],'container':target['container'],
                'operation_id':target['operation_id'],'storage_identity':target['channel'].get('storage_identity'),
                'directory':target['output_dir'],'registered_roots':roots,'channel_url':target['channel']['url'],
                'discovery':'artifacts with exact root/prefix and cursor',
                'read':'read exact virtual file, full_digest probe then expected_read_version ranges',
                'copy_policy':'Optional bounded preview only; neither export hash nor selected stream scope is capped by preview bytes'}
            metadata_parents=[]
            for original in sorted(files,key=lambda item:(not bool(re.fullmatch(r'profiler_info(?:_\d+)?\.json',Path(item['path']).name)),item['path'])):
                item=deepcopy(original)
                try:item['source']=_profile_producer(target,item.get('source'))
                except MeasurementError as exc:
                    source['limitations'].append('artifact producer binding mismatch: '+str(item.get('path'))+': '+str(exc));continue
                source['artifacts'].append(item)
                name=Path(item['path']).name
                if not re.fullmatch(r'profiler_info(?:_\d+)?\.json',name) or not item.get('bytes'):continue
                relative='raw/profile-read/'+token+'/'+hashlib.sha256(item['path'].encode()).hexdigest()[:16]+'/'+name
                try:
                    copied=_read_remote_artifact(target,item,exp/relative,4*1024**2,context=context)
                    copied.update(path=relative,source=item['source'],source_artifact_path=item['path'])
                    if copied['complete']:copied['sha256']=copied['source_sha256']
                    source['reads'].append(copied)
                    if copied['complete']:
                        raw=load_json(exp/relative);copied['metadata']=raw
                        parent=str(Path(item['path']).parent)
                        rank=raw.get('rank_id');binding_issue=None
                        named=re.fullmatch(r'profiler_info(?:_(\d+))?\.json',name)
                        native=re.fullmatch(r'.+_(\d+)_\d{17}_ascend_pt',Path(parent).name)
                        facts=context.get('_profile_facts',{}).get(participant,{})
                        workers=[process['identity']['pid'] for process in facts.get('processes',[])
                            if process.get('identity',{}).get('status')=='running']
                        if type(rank) is not int or rank<0:
                            binding_issue='Metadata rank_id is not a nonnegative integer'
                        elif named.group(1) is not None and int(named.group(1))!=rank:
                            binding_issue='Metadata filename rank differs from rank_id'
                        elif native is not None and workers and int(native.group(1)) not in workers:
                            binding_issue='Native metadata directory PID differs from observed worker set'
                        if binding_issue is None:metadata_parents.append((parent,rank))
                        else:source.setdefault('metadata_binding_issues',[]).append(
                            {'path':item['path'],'rank_id':rank,'reason':binding_issue})
                        directories=sorted({part for entry in files for part in Path(entry['path']).parts
                            if re.fullmatch(r'device_\d+',part) and entry['path'].startswith(parent+'/')})
                        source['observed_scope'].append({'metadata':item['source'],'rank_id':raw.get('rank_id'),'device_directories':directories})
                except Exception as exc:
                    if isinstance(exc,ProfileReadError):source.setdefault('read_attempts',[]).append(exc.read_attempt)
                    source['limitations'].append('bounded metadata read failed: '+str(exc))
            timelines=[item for item in source['artifacts'] if (Path(item['path']).name=='trace_view.json'
                or Path(item['path']).name.endswith(('.trace.json','.trace.json.gz')))]
            rank_by_path={}
            for item in timelines:
                matches=[rank for parent,rank in metadata_parents if item['path'].startswith(parent.rstrip('/')+'/')]
                rank_by_path[item['path']]=matches[0] if len(matches)==1 else None
            if stream_enabled and selected:
                if requested_ranks:
                    rows=[]
                    for rank in requested_ranks:
                        matches=[] if rank in outside_ranks else [item for item in timelines if rank_by_path[item['path']]==rank]
                        rows.append({'rank_id':rank,'path':matches[0]['path'] if len(matches)==1 else None,
                            'status':'not_attempted','reason':'Pending final stream analysis' if len(matches)==1
                            else 'Requested rank is outside actual controlled rank scope' if rank in outside_ranks
                            else 'Requested rank does not bind one unique metadata/trace original',
                            'candidate_paths':[item['path'] for item in matches]})
                    source['analysis_selection']=rows
                else:
                    source['analysis_selection']=[{'rank_id':rank_by_path[item['path']],'path':item['path'],
                        'status':'not_attempted','reason':'Pending analysis; complete rank topology unavailable'} for item in timelines]
                    if not timelines:source['analysis_selection']=[{'rank_id':None,'path':None,'status':'not_attempted','reason':'No trace or known rank topology available'}]
                if source.get('inventory_complete') is not True:
                    source['analysis_scope_issues'].append('Selected trace inventory is incomplete')
            probes={};digest_refs={}
            for index,item in enumerate(source['artifacts']):
                if item not in timelines or not heavy:continue
                receipt_path=exp/'raw/profile-analysis'/token/(hashlib.sha256(item['path'].encode()).hexdigest()[:16]+'.digest.json')
                digest_observation,probe=_scan_remote_profile_trace(target,item,context,receipt_path,
                    rank_id=rank_by_path[item['path']])
                source['trace_digest_observations'].append(digest_observation)
                digest_refs[item['path']]=digest_observation['receipt_ref']
                if probe is not None:
                    probes[item['path']]=probe
                    source['artifacts'][index]={**item,'sha256':digest_observation['source_sha256'],
                        'bytes':digest_observation['source_bytes'],'read_version':deepcopy(digest_observation['read_version']),
                        'status':'saved','digest_observation_ref':digest_observation['receipt_ref']}
                elif digest_observation.get('source_conflict'):
                    source['artifacts'][index]={**item,'status':'changing','trace_conflict_ref':digest_observation['receipt_ref']}
            by_path={item['path']:item for item in source['artifacts']}
            if stream_enabled and selected and analysis_pass:
                for row in source['analysis_selection']:
                    if row['path'] is None:continue
                    item=by_path[row['path']]
                    row['digest_observation_ref']=digest_refs.get(row['path'])
                    receipt_path=exp/'raw/profile-analysis'/token/(hashlib.sha256(item['path'].encode()).hexdigest()[:16]+'.scan.json')
                    if row['path'] not in probes:
                        row['reason']='Complete source digest probe unavailable; no stream retry submitted'
                        continue
                    scan,_=_scan_remote_profile_trace(target,item,context,receipt_path,parse=True,
                        probe=probes[row['path']],rank_id=row['rank_id'])
                    source['trace_scans'].append(scan);row['receipt_ref']=scan['receipt_ref']
                    row['status']='parsed' if scan['scan_complete'] and scan.get('parse',{}).get('parse_complete') is True else 'not_attempted' if scan['status']=='not_attempted' else 'failed'
                    row['reason']=scan.get('error') or scan.get('parse',{}).get('error')
                    if row['status']=='parsed':stream_summaries.append(scan['parse'])
                    if scan.get('source_conflict'):
                        item['status']='changing';item['trace_conflict_ref']=scan['receipt_ref']
            elif not stream_enabled and selected and not context.get('_metadata_only',False):
                for original in timelines:
                    item=by_path[original['path']]
                    if not item.get('bytes'):continue
                    if remaining_read_bytes<=0:
                        source['limitations'].append('Optional64MiB preview-copy budget exhausted; original remains available');continue
                    name=Path(item['path']).name
                    relative='raw/profile-read/'+token+'/'+hashlib.sha256(item['path'].encode()).hexdigest()[:16]+'/'+name
                    try:
                        copied=_read_remote_artifact(target,item,exp/relative,min(remaining_read_bytes,16*1024**2),context=context)
                        remaining_read_bytes-=copied['read_bytes']
                        copied.update(path=relative,source=item['source'],source_artifact_path=item['path'])
                        if copied['complete']:copied['sha256']=copied['source_sha256'];all_summary_files.append(exp/relative)
                        source['reads'].append(copied)
                    except Exception as exc:
                        if isinstance(exc,ProfileReadError):source.setdefault('read_attempts',[]).append(exc.read_attempt)
                        source['limitations'].append('bounded preview read failed: '+str(exc))
            source['originals_present']=bool(files)
            source['read_status']='complete_selected_copies' if source['reads'] and all(read['complete'] for read in source['reads']) else 'partial_prefix_copies' if source['reads'] else 'not_read'
            source['diagnostic_sufficiency']='Agent must assess the actual question; inventory, hash and parse completion do not establish causality'
            source['status']='collected' if any(scan['scan_complete'] and scan.get('parse',{}).get('parse_complete') for scan in source['trace_scans']) or any(read['complete'] and read['source_artifact_path'].endswith(('.trace.json','.trace.json.gz','trace_view.json')) for read in source['reads']) else 'partial'
            if context.get('_completion_evidence'):
                source['log_ref']=_scan_remote_profile_log(target,context)
                facts=context.get('_profile_facts',{}).get(participant,{})
                source['worker_pids']=[process['identity']['pid'] for process in facts.get('processes',[])
                    if process.get('identity',{}).get('status')=='running']
        except Exception as exc:
            if isinstance(exc,ProfileReadError):source.setdefault('read_attempts',[]).append(exc.read_attempt)
            source['status']='unknown';source['limitations'].append(type(exc).__name__+': '+str(exc))
            if stream_enabled and selected and source.get('inventory_complete') is not True:
                source['analysis_scope_issues'].append('Source inventory failed: '+type(exc).__name__+': '+str(exc))
        sources.append(source)
    cancelled=context.get('_evidence_stop',lambda:False)()
    summary=_profile_summary([] if cancelled or stream_enabled else all_summary_files,
        summaries=stream_summaries,context=context)
    if stream_enabled:
        rows=[row for source in sources for row in source['analysis_selection']]+unresolved_selection
        summary.update(analysis_selected_count=len(rows),
            analysis_parsed_count=sum(row['status']=='parsed' for row in rows),
            analysis_failed_count=sum(row['status']=='failed' for row in rows),
            analysis_not_attempted_count=sum(row['status']=='not_attempted' for row in rows),
            stream_receipts=[scan['receipt_ref'] for source in sources for scan in source['trace_scans']],
            analysis_scope_issues=selection_issues+[issue for source in sources for issue in source['analysis_scope_issues']],
            analysis_unresolved_selection=unresolved_selection)
        summary['scope_status']=('partial' if summary['analysis_scope_issues'] else 'not_requested') if not rows else 'complete' if (
            summary['analysis_parsed_count']==len(rows) and not summary['analysis_scope_issues']) else 'partial'
    if cancelled:summary['missing'].append('analysis_cancelled; persisted receipts retain actual completed ranges')
    return {'sources':sources,'summary':summary,
        'artifacts':[dict(item,selected_source={key:source[key] for key in ('participant_id','group_id','role','node','container','operation_id')})
            for source in sources for item in source['artifacts']],
        'observed_scope':[dict(item,node=source['node'],container=source['container'],participant_id=source['participant_id'],
            group_id=source['group_id'],role=source['role']) for source in sources for item in source['observed_scope']],
        'coverage_status':'actual_control_sources_inventoried; full-scope export digests and fixed selected analysis are separate'
            if context.get('_completion_evidence') else 'only supplied sources observed; complete controlled coverage is not inferred'}


def _known_fact_difference(expected, observed):
    """Missing fields are unavailable evidence; shared known values may refute."""
    if expected is None or observed is None:return False
    if isinstance(expected,dict):
        return isinstance(observed,dict) and any(key in observed and _known_fact_difference(value,observed[key]) for key,value in expected.items())
    if isinstance(observed,(dict,list)) or observed=='':return False
    return type(expected) is not type(observed) or expected!=observed


def _selected_profile_contract(value, mode):
    """Select a fact-collector capability; request fields grant no capability."""
    legacy=(value.get('status')=='verified'
            and value.get('backend_contract')=='sglang_legacy_v1_source_snapshot'
            and value.get('backend',{}).get('adapter')=='sglang_legacy_v1'
            and value.get('backend',{}).get('profile_v2') is False)
    if mode=='auto_steps':
        return ({'status':'verified','contract_id':'sglang_legacy_v1_source_snapshot',
                 'adapter':'sglang_legacy_v1','profile_v2':False,'issues':[]}
                if legacy else None)
    selected=value.get('verified_contracts',{}).get('time')
    if selected is None and legacy:
        # Compatible, authenticated older inspectors used the same reviewed
        # legacy admission for immediate Time. Their complete fact is retained.
        return {'status':'verified','contract_id':'sglang_legacy_v1_source_snapshot',
                'adapter':'sglang_legacy_v1','profile_v2':False,'issues':[],
                'basis':'original verified legacy inspector; not a request grant'}
    if not isinstance(selected,dict) or selected.get('status')!='verified' or selected.get('profile_v2') is not False or selected.get('issues')!=[]:
        return None
    pair=(selected.get('contract_id'),selected.get('adapter'))
    if pair==('sglang_legacy_v1_source_snapshot','sglang_legacy_v1'):
        return selected if legacy else None
    if pair!=('sglang_time_immediate_v1_source_snapshot','sglang_time_immediate_v1') or value.get('common_issues')!=[]:
        return None
    refs=selected.get('source_refs')
    if (not isinstance(refs,list) or not refs or any(not isinstance(ref,dict)
            or not isinstance(ref.get('path'),str) or not ref['path'].startswith('/')
            or not re.fullmatch(r'sha256:[0-9a-f]{64}',str(ref.get('sha256','')))
            or type(ref.get('bytes')) is not int or ref['bytes']<=0 for ref in refs)
            or len({ref['path'] for ref in refs})!=len(refs)):
        return None
    return selected


def _profile_contract_difference(before, current):
    """Positive source/exec-env counterfacts, not missing capability evidence."""
    old={ref['path']:ref for ref in before.get('source_refs',[]) if isinstance(ref,dict) and ref.get('path')}
    for ref in current.get('source_refs',[]):
        if isinstance(ref,dict) and ref.get('path') in old and _known_fact_difference(
                {k:old[ref['path']].get(k) for k in ('sha256','bytes')},
                {k:ref.get(k) for k in ('sha256','bytes')}):return True
    prior={item.get('identity',{}).get('pid'):item for item in before.get('environment',[]) if isinstance(item,dict)}
    for item in current.get('environment',[]):
        pid=item.get('identity',{}).get('pid') if isinstance(item,dict) else None
        if pid in prior:
            for key in ('profile_v2','rust_server'):
                if _known_fact_difference(prior[pid].get(key,{}).get('value'),item.get(key,{}).get('value')):return True
    return False


def _profile_facts(context, targets, *, baseline=None):
    """Reconcile actual original services, never accept request-side grants."""
    expected=context.get('profile_owner');facts={};mode=context.get('_profile_mode','auto_steps')
    if not isinstance(expected,dict) or any(not expected.get(k) for k in
            ('experiment_id','request_digest','measurement_operation_id','task_id','scope_digest','controller_identity')):
        raise MeasurementError('Profile lacks original Task/controller ownership')
    if any(expected.get(k)!=context.get(k) for k in ('experiment_id','request_digest')) or expected['measurement_operation_id']!=context.get('operation_id'):
        raise MeasurementError('Profile owner differs from original measurement')
    for target in targets:
        value=_source_call(target,'inspect',{'kind':'profiling','operation_id':target['operation_id']},timeout=_remaining(context))
        fact_path=context['exp']/'raw/profile-facts'/(target['participant_id']+'-'+str(time.time_ns())+'.json')
        atomic_json(fact_path,value)
        value={**value,'measurement_fact_ref':_file(fact_path,context['exp'])}
        try:_profile_producer(target,value)
        except MeasurementError as exc:
            source={key:target[key] for key in ('node','container','operation_id','participant_id','group_id','role') if key in target}
            source['storage_identity']=target['channel'].get('storage_identity')
            if _known_fact_difference(source,value):raise ProfileFactConflict(str(exc),value['measurement_fact_ref']) from exc
            raise
        prior=(baseline or {}).get(target['participant_id'],{})
        backend=value.get('backend') or {};before=prior.get('backend') or {}
        current_contract=value.get('verified_contracts',{}).get('time',{}) if mode=='time' else {}
        backend_keys=('module_sha256','version','profile_v2','adapter')
        if (_known_fact_difference(expected,value.get('ownership'))
                or (prior and _known_fact_difference(
                    {'backend_contract':prior.get('backend_contract'),**{key:before.get(key) for key in backend_keys}},
                    {'backend_contract':value.get('backend_contract'),**{key:backend.get(key) for key in backend_keys}}))
                or (prior and mode=='time' and _profile_contract_difference(prior.get('selected_contract',{}),current_contract))
                or (prior and value.get('child',{}).get('observation',{}).get('status')=='running'
                    and _known_fact_difference(prior.get('child',{}).get('saved'),value.get('child',{}).get('observation')))):
            raise ProfileFactConflict('Observed service ownership/backend contradicts the original binding',value['measurement_fact_ref'])
        selected=_selected_profile_contract(value,mode)
        if selected is None or value.get('ownership')!=expected:
            raise MeasurementError(mode+' Profile backend/ownership not established: '+target['participant_id']+': '+str(value.get('issues',[]))+': '+str(current_contract.get('issues',[])))
        value['selected_contract']=deepcopy(selected)
        facts[target['participant_id']]=value
    return facts


def _control_resolved(control):
    # Transport receipts do not prove the complete controlled scope ended.
    # Original-service cleanup is reported independently by the coordinator.
    return _known_start_not_dispatched(control) or _verified_control_end(control)


def _control_error(exc):
    value={'type':type(exc).__name__,'message':str(exc)}
    if hasattr(exc,'code'):value['http_status']=exc.code
    if hasattr(exc,'read'):
        with contextlib.suppress(Exception):value['body']=exc.read(65536).decode(errors='replace')
    return value


def _same_profile_processes(before, current):
    def processes(fact):
        return sorted(tuple(p.get('identity',{}).get(k) for k in ('pid','start_id','boot_id','container_identity')) for p in fact.get('processes',[]))
    return set(before)==set(current) and all(processes(value)==processes(before[pid]) for pid,value in current.items())


def _end_binding(control):
    return {key:control.get(key) for key in ('operation_id','group_id','mode','output_directory',
            'source_operation_ids','control_scope','owner_binding','service_identity_digest')}


def _start_binding(control):
    return {'control':_end_binding(control),'url':control.get('url'),
            'body_digest':digest(control.get('start_request_body'))}


def _known_start_not_dispatched(control):
    proof=control.get('begin_not_dispatched_evidence')
    return (control.get('begin_dispatch_status')=='not_dispatched'
            and isinstance(proof,dict) and proof.get('transport_entered') is False
            and proof.get('binding')==_start_binding(control)
            and proof.get('digest')==digest({k:v for k,v in proof.items() if k!='digest'}))


def _service_identities(facts):
    return {pid:[{key:process['identity'].get(key) for key in
                  ('pid','start_id','boot_id','container_identity')}
                 for process in sorted(value.get('processes',[]),key=lambda p:p['identity']['pid'])]
            for pid,value in facts.items()}


def _native_source_witnesses(sources, facts=None):
    source_keys=('participant_id','group_id','node','container','operation_id','role',
                 'container_identity','storage_identity','inventory_complete','worker_pids',
                 'worker_identities','worker_fact_ref','expected_ranks','completion_records','log_ref')
    snapshots=[]
    for source in sources:
        fact=(facts or {}).get(source['participant_id'],{})
        snapshots.append({**{key:source[key] for key in source_keys if key in source},
                          **{key:fact[key] for key in ('node','container','storage_identity','container_identity') if key in fact}})
    return deepcopy(snapshots)


def _end_evidence(control, sources, facts):
    """Retain the evaluated originals and actual identities, not a success flag."""
    fact_keys=('status','operation_id','node','container','storage_identity','ownership',
               'backend_contract','backend','measurement_fact_ref','common_issues','selected_contract','verified_contracts')
    value=deepcopy({'binding':_end_binding(control),'scope':control['control_scope'],
                   'sources':_native_source_witnesses(sources,facts),
                   'service_facts':{pid:{**{key:fact[key] for key in fact_keys if key in fact},
                                        'identities':_service_identities({pid:fact})[pid]}
                                    for pid,fact in facts.items()}})
    value['digest']=digest(value)
    return value


def _verified_control_end(control):
    evidence=control.get('control_end_evidence')
    try:
        if (not isinstance(evidence,dict) or control.get('control_end_conflicts')
                or evidence.get('digest')!=digest({k:v for k,v in evidence.items() if k!='digest'})
                or evidence['binding']!=_end_binding(control) or evidence['scope']!=control['control_scope']):return False
        facts=evidence['service_facts'];scope=evidence['scope']
        if (set(facts)!={item['participant_id'] for item in scope}
                or {item['operation_id'] for item in scope}!=set(control['source_operation_ids'])
                or digest({pid:fact['identities'] for pid,fact in facts.items()})!=control['service_identity_digest']):return False
        for item in scope:
            fact=facts[item['participant_id']]
            selected=_selected_profile_contract(fact,control.get('mode','auto_steps'))
            if (selected is None or (fact.get('selected_contract') is not None and selected!=fact['selected_contract']) or fact.get('operation_id')!=item['operation_id']
                    or fact.get('ownership')!=control['owner_binding']
                    or not fact.get('measurement_fact_ref',{}).get('sha256')
                    or not fact.get('identities')
                    or any(any(identity.get(key) is None for key in ('pid','start_id','boot_id','container_identity')) for identity in fact['identities'])):return False
        return assess_completion(control,evidence['sources'],scope)['control_end_status']=='verified'
    except (KeyError,TypeError,ValueError):return False


def _changed_end_originals(evidence, sources):
    """Verified whole metadata digests and explicit capture/line counterfacts."""
    originals={}
    for source in evidence.get('sources',[]):
        for record in source.get('completion_records',[]):
            ref=record['metadata_ref']
            originals[(source['participant_id'],source['operation_id'],ref['source']['path'])]=ref
    changed=[]
    for source in sources:
        for read in source.get('reads',[]):
            observed=read.get('source') or {}
            key=(source['participant_id'],source['operation_id'],observed.get('path'))
            if key not in originals:continue
            original=originals[key]
            if any(observed.get(field)!=original['source'].get(field) for field in
                    ('node','container','container_identity','participant_id','group_id','role',
                     'operation_id','path','storage_identity')):continue
            # Complete historical reads remain compatible. A bounded prefix
            # needs the successful collector's full-digest verification marker;
            # its slice SHA and failed read_attempts cannot refute an original.
            complete=read.get('complete') is True
            if not complete and read.get('source_digest_verified') is not True:continue
            sha=read.get('source_sha256') or (read.get('sha256') if complete else None)
            if (isinstance(sha,str) and re.fullmatch(r'(?:sha256:)?[0-9a-f]{64}',sha)
                    and sha.removeprefix('sha256:')!=original['sha256'].removeprefix('sha256:')):
                changed.append({'participant_id':key[0],'operation_id':key[1],'path':key[2],
                                'prior_sha256':original['sha256'],'observed_sha256':sha})
    from .profile_evidence import log_end_conflicts
    return changed+log_end_conflicts(evidence,sources)


def _export_evidence(control, sources):
    value={'binding':_end_binding(control),'scope':deepcopy(control['control_scope']),
           'native_end_digest':control['control_end_evidence']['digest'],
           'sources':_native_source_witnesses(sources)}
    value['digest']=digest(value)
    return value


def _verified_export(control):
    value=control.get('export_evidence')
    try:
        return bool(_verified_control_end(control) and isinstance(value,dict) and not control.get('export_conflicts')
            and value.get('digest')==digest({k:v for k,v in value.items() if k!='digest'})
            and value['binding']==_end_binding(control) and value['scope']==control['control_scope']
            and value['native_end_digest']==control['control_end_evidence']['digest']
            and assess_completion(control,value['sources'],value['scope'])['export_status']=='verified')
    except (KeyError,TypeError,ValueError):return False


def _changed_export_originals(value, sources):
    originals={}
    for source in value.get('sources',[]):
        for record in source.get('completion_records',[]):
            ref=record.get('trace_ref')
            if isinstance(ref,dict):
                originals[(source['participant_id'],source['operation_id'],ref['source']['path'])]=ref
    changed=[]
    for source in sources:
        candidates=[(item,None) for item in source.get('artifacts',[])]
        for receipt in source.get('trace_digest_observations',[])+source.get('trace_scans',[]):
            observation=receipt.get('observed_digest')
            if receipt.get('source_conflict') and isinstance(observation,dict) and observation.get('probe_verified') is True:
                candidates.append(({'source':observation.get('source'),'sha256':observation.get('source_sha256')},receipt.get('receipt_ref')))
        for item,receipt_ref in candidates:
            observed_source=item.get('source') or {}
            key=(source['participant_id'],source['operation_id'],observed_source.get('path'))
            if key not in originals:continue
            original=originals[key];bound=original['source'];observed=item.get('sha256')
            if any(observed_source.get(field)!=bound.get(field) for field in
                    ('node','container','container_identity','participant_id','group_id','role','operation_id','path','storage_identity')):continue
            if isinstance(observed,str) and re.fullmatch(r'sha256:[0-9a-f]{64}',observed) and observed!=original['sha256']:
                change={'participant_id':key[0],'operation_id':key[1],'path':key[2],
                        'prior_sha256':original['sha256'],'observed_sha256':observed}
                if receipt_ref:change['observation_ref']=receipt_ref
                if change not in changed:changed.append(change)
    return changed


def _merge_profile_observations(groups):
    """Keep every group's latest source, selection, receipt and parse outcome."""
    merged={key:[item for value in groups.values() for item in value.get(key,[])]
        for key in ('sources','artifacts','observed_scope')}
    summaries={group:value['summary'] for group,value in groups.items()}
    merged['group_summaries']=summaries
    merged['summary']=_profile_summary(summaries=list(summaries.values()))
    merged['summary']['method']='per-group incremental trace summaries v1'
    merged['coverage_status']='per_group_control_sources_and_separate_fixed_analysis_selection; see group_summaries'
    return merged





async def _protocol(context, model_type, output_type):
    protocol = context['protocol']
    if protocol.get('profile',{}).get('enabled'):
        from .profile_protocol import run_profiled
        rows, state = await run_profiled(context,model_type,output_type,sys.modules[__name__])
    else:
        warmup = protocol.get('warmup_requests',[])
        rows = await _phase(warmup,'warmup',context,model_type,output_type)
        state = {'requested':False,'status':'off','artifacts':[],'limitations':[]}
        if context['stopped']():
            return rows,state
        if (len(rows)!=len(warmup) or {r['request_id'] for r in rows}!={r['id'] for r in warmup}
                or any(r['status']!='success' or r.get('timeout') or not r.get('nonempty') for r in rows)):
            raise MeasurementError('warmup incomplete/failed; no measurement started')
        rows.extend(await _phase(protocol['requests'],'measurement',context,model_type,output_type))
    measured = [r for r in rows if r.get('phase')=='measurement']
    post = protocol.get('post_requests',[])
    if post and not context['stopped']() and len(measured)==len(protocol['requests']) and all(r['status']=='success' for r in measured):
        rows.extend(await _phase(post,'post',context,model_type,output_type))
    return rows,state


def _aisbench_task(context):
    """Use installed AISBench registration and supported direct BaseTask.run API."""
    from .client_probe import aisbench_api
    ConfigDict, BaseTask, TASKS, VLLMCustomAPIChat, RequestOutput = aisbench_api()
    model_type = _model_class(VLLMCustomAPIChat)
    class AgentEvidenceTask(BaseTask):
        name_prefix = 'AgentEvidence'
        log_subdir = 'raw'
        output_subdir = 'raw'
        def run(self, task_state_manager=None):
            return asyncio.run(_protocol(context, model_type, RequestOutput))
        def get_command(self, cfg_path, template):
            raise MeasurementError('This Task uses the official direct run API, through the shared measure entry')
    TASKS.register_module(module=AgentEvidenceTask, force=True)
    config = ConfigDict(models=[{'abbr': 'agent-model', 'model': context['model']}],
                        datasets=[[{'abbr': 'agent-protocol'}]], work_dir=str(context['exp']),
                        cli_args={'mode': 'perf'})
    atomic_json(context['exp'] / 'raw' / 'aisbench-task.json',
                {'package': 'ais_bench_benchmark', 'version': importlib.metadata.version('ais_bench_benchmark'),
                 'task': 'AgentEvidenceTask', 'base': BaseTask.__module__ + '.' + BaseTask.__name__,
                 'model_adapter': VLLMCustomAPIChat.__module__ + '.' + VLLMCustomAPIChat.__name__,
                 'entry': 'registered BaseTask direct run API', 'config': dict(config),
                 'limitations': ['Custom evidence Task; not stock OpenICL performance summarizer']})
    return TASKS.build({'type': 'AgentEvidenceTask', 'cfg': config}).run()


def _request_consumption(exp, request, rows, uncertain=False):
    planned = request_count(request['protocol'])
    attempt_path = exp / 'raw' / 'request-attempts.jsonl'
    identities = set()
    missing = []
    if attempt_path.exists():
        for number, line in enumerate(attempt_path.read_text().splitlines(), 1):
            if not line.strip(): continue
            try:
                item = json.loads(line)
                identities.add((item['phase'],item['request_id']))
            except (ValueError,KeyError,TypeError):
                missing.append(f'incomplete dispatch intent line {number}')
        row_ids={(row['phase'],row['request_id']) for row in rows}
        if not row_ids.issubset(identities):
            missing.append('completed rows lack prior durable dispatch intents')
        expected_files={hashlib.sha256((phase+'\0'+rid).encode()).hexdigest()[:24]+'.sse' for phase,rid in identities}
        actual_files={path.name for path in (exp/'raw'/'responses').glob('*.sse')}
        if not actual_files.issubset(expected_files):
            missing.append('response originals lack bound dispatch intents')
    elif uncertain or rows or any((exp/'raw'/'responses').glob('*.sse')):
        missing.append('durable dispatch accounting unavailable after uncertain execution')
    charged=planned if missing else len(identities)
    return charged, {'method':'original reservation charged conservatively' if missing else 'unique durable dispatch intents',
                     'planned':planned, 'observed_dispatch_intents':len(identities), 'completed_request_rows':len(rows),
                     'charged_requests':charged, 'uncertainty':missing,
                     'meaning':'An intent may already have sent HTTP; unrecorded completion never refunds that request.'}


def _measurement_group_observation(handle):
    saved = handle.get('identity', {})
    current = identity(os.getpid())
    if not saved or saved.get('container_identity') != current.get('container_identity') or saved.get('boot_id') != current.get('boot_id'):
        return {'status': 'unknown', 'fact': 'original measurement namespace/boot cannot be confirmed'}
    observed = identity(saved['pid'])
    if same_process(saved):
        return {'status': 'running', 'identity': observed}
    if observed.get('status') == 'unknown':
        return {'status': 'unknown', 'fact': 'original PID observation unavailable'}
    if saved.get('process_group_id') != saved.get('pid'):
        return {'status': 'unknown', 'fact': 'original measurement lacks its own process group'}
    members = []
    for proc in Path('/proc').iterdir():
        if proc.name.isdigit():
            member = identity(int(proc.name))
            if member.get('status') == 'unknown':
                return {'status':'unknown', 'fact':'process-group inventory incomplete; a live member cannot be excluded', 'unreadable_pid':int(proc.name)}
            if member.get('process_group_id') == saved['process_group_id'] and member.get('status') == 'running':
                members.append(member)
    if members:
        return {'status': 'unknown', 'fact': 'original measurement process group still has running members', 'members': members}
    return {'status': 'terminal', 'method': 'same namespace and boot; original process absent/reused/zombie; independent process group has no live member',
            'original_identity': saved, 'observed_identity': observed, 'observed_at': _utc()}



def _load_context(context_path):
    original=Path(context_path)
    if original.is_symlink():raise MeasurementError('Measurement context cannot be a symlink')
    path=original.resolve()
    if not path.is_file():raise MeasurementError('Measurement context unavailable')
    value=load_json(path)
    control_digest=digest({k:v for k,v in value.items() if not k.startswith('_')})
    if 'request_ref' in value:
        from .staged_inputs import load_context_request
        try:value['request']=load_context_request(value,path.parent)
        except Exception as exc:raise MeasurementError('Bound measurement input unavailable: '+str(exc)) from exc
    if value.get('schema')!=2:raise MeasurementError('Unsupported measurement context; use original execution source for historical schema')
    if digest(value['request'])!=value.get('request_digest'):raise MeasurementError('Measurement request digest mismatch')
    if value.get('ready_ref') is not None:
        from .staged_inputs import validate_context_ready
        try:validate_context_ready(value,path.parent)
        except Exception as exc:raise MeasurementError('Bound readiness original unavailable: '+str(exc)) from exc
    required=['experiment_id','operation_id','deadline','client_entry','service_ready','model','producer']
    if not all(value.get(key) for key in required):raise MeasurementError('Measurement context lacks required identity/entry/producer')
    if not isinstance(value['deadline'],(int,float)) or not math.isfinite(value['deadline']):raise MeasurementError('Invalid original deadline')
    ready=value['service_ready']
    if ready.get('experiment_id')!=value['experiment_id'] or ready.get('request_digest')!=value['request_digest']:
        raise MeasurementError('Service group readiness binding differs from measurement request')
    from urllib.parse import urlsplit
    url=value['client_entry']['url'].rstrip('/');parsed=urlsplit(url)
    if parsed.scheme not in ['http','https'] or not parsed.hostname or parsed.username or parsed.password:
        raise MeasurementError('Client entry must be an explicit HTTP(S) inference entry without URL credentials')
    normalize_request_profile(value['request'])
    value['_endpoint']=url
    value['_context_digest']=control_digest
    value['_path']=path;value['_exp']=path.parent
    return value


def _binding(context):
    return {'schema':2,'experiment_id':context['experiment_id'],'request_digest':context['request_digest'],
            'operation_id':context['operation_id'],'context_digest':context['_context_digest'],'deadline':context['deadline']}


def _check_saved_binding(value,context):
    if any(value.get(key)!=expected for key,expected in _binding(context).items()):
        raise MeasurementError('Saved measurement/context identity changed; no action replayed')


def _read_rows(exp,context,*,include_evidence=False):
    from .request_evidence import RequestCohort
    rows=[];errors=[];path=exp/'raw/requests.jsonl'
    cohort=RequestCohort(context['request'],context)
    if path.exists():
        for number,line in enumerate(path.read_text().splitlines(),1):
            if not line.strip():continue
            try:row=json.loads(line)
            except ValueError:cohort.reject(number,'invalid_json');continue
            if cohort.accept(row,number):rows.append(row)
    for issue in cohort.issues:
        errors.append(f"raw request journal {issue['reason']} at line {issue['line']}; original retained")
    if cohort.unknown_facts:errors.append('raw request journal identity context unavailable; original retained')
    if include_evidence:return rows,errors,cohort.evidence()
    return rows,errors


def _finish_context(context,started,errors,stopped,terminal_proof,recovered=False):
    exp=context['_exp'];request=context['request'];protocol=request['protocol']
    rows,row_errors,request_evidence=_read_rows(exp,context,include_evidence=True);errors=list(errors)+row_errors
    profile=load_json(exp/'profile-state.json') if (exp/'profile-state.json').exists() else {'status':'off'}
    measured=[row for row in rows if row['phase']=='measurement']
    missing=sorted({r['id'] for r in protocol['requests']}-{r['request_id'] for r in measured})
    unresolved_controls=[c.get('operation_id') for c in profile.get('controls',{}).values() if c.get('begin_intent') and not _control_resolved(c)]
    if profile.get('requested'):
        begin,end=profile.get('begin_epoch',0),profile.get('end_epoch',0)
        overlap=[r for r in rows if r['started_epoch']<end and r['finished_epoch']>begin]
        profile['observed_load']={'measurement_requests_overlapping_window':sum(r['phase']=='measurement' for r in overlap),
                                  'warmup_requests_overlapping_window':sum(r['phase']=='warmup' for r in overlap),'declared_concurrency':protocol['concurrency']}
        if not any(r['phase']=='measurement' for r in overlap):profile.setdefault('limitations',[]).append('No measurement request overlaps actual Profile window; no measurement-phase causal claim.')
        if unresolved_controls:
            profile['status']='unknown';profile.setdefault('limitations',[]).append('Profile control remains unresolved; original service owner must reconcile/stop its source operation. No begin/stop replayed by measurement recovery.')
        atomic_json(exp/'profile-state.json',profile)
    charged,accounting=_request_consumption(exp,request,rows,uncertain=bool(errors) or recovered)
    if row_errors:
        charged=max(charged,accounting['planned'],len(rows));accounting['uncertainty'].append('raw request journal incomplete or contaminated');accounting['charged_requests']=charged
    planned_ids={(phase,item['id']) for phase,key in PHASE_KEYS for item in protocol.get(key,[])}
    attempts=exp/'raw/request-attempts.jsonl'
    if attempts.exists():
        try:
            for line in attempts.read_text().splitlines():
                if not line.strip():continue
                intent=json.loads(line)
                if any(intent.get(k)!=context[k] for k in ['experiment_id','request_digest','operation_id']) or (intent.get('phase'),intent.get('request_id')) not in planned_ids:
                    raise ValueError('dispatch intent binding mismatch')
        except (ValueError,TypeError):
            charged=accounting['planned'];accounting['uncertainty'].append('dispatch intent identity/content invalid');accounting['charged_requests']=charged
    files=[p for p in (exp/'raw').rglob('*') if p.is_file() and not p.is_symlink()]
    producer=dict(context['producer'],operation_id=context['operation_id'],observed_container_identity=identity(os.getpid()).get('container_identity'))
    producers={str(p.relative_to(exp)):dict(producer,path=str(p),role='measurement',basis='measurement process wrote local original') for p in files}
    for source in profile.get('sources',[]):
        for read in source.get('reads',[]):producers[read['path']]=dict(read['source'],basis='bounded verified copy of producer original',source_artifact_path=read['source_artifact_path'])
        for attempt in source.get('read_attempts',[]):
            partial=attempt.get('partial_copy')
            if partial and isinstance(attempt.get('source'),dict):
                producers[partial['path']]=dict(attempt['source'],basis='retained incomplete prefix; not a complete original',
                    source_artifact_path=attempt['source_artifact_path'],read_range=attempt['copied_range'],complete=False)
    value={**_binding(context),'status':'unknown' if row_errors or accounting['uncertainty'] or unresolved_controls else 'partial' if recovered else 'stopped' if stopped else 'failed' if errors else 'completed' if not missing else 'partial',
           'started_at':started,'finished_at':_utc(),'planned':len(protocol['requests']),'completed':len(measured),
           'successes':sum(r['status']=='success' for r in measured),'failures':sum(r['status']!='success' for r in measured),
           'timeouts':sum(r.get('timeout',False) for r in measured),'missing':missing,'metric_schema':METRIC_SCHEMA,'metrics':summarize(rows),
           'request_evidence':request_evidence,
           'timing_boundary':protocol.get('timing_boundary','wire'),
           'post_diagnostic':{'planned':len(protocol.get('post_requests',[])), 'completed':sum(r['phase']=='post' for r in rows),
                              'success':sum(r['phase']=='post' and r['status']=='success' and r.get('nonempty') is True for r in rows)},
           'raw_files':[_file(p,exp) for p in sorted(files)],'evidence_producers':producers,'profile':profile,'errors':errors,
           'verification_type':context.get('verification_type',request.get('verification_type','synthetic_process' if request.get('synthetic') else 'target_environment')),
           'resource_state':'released','resource_scope':'measurement_client_only; service/Profile ownership is separate',
           'terminal_proof':terminal_proof,'requests_used':charged,'request_accounting':accounting,
           'profile_seconds':max(0.,float(profile.get('end_epoch',0))-float(profile.get('begin_epoch',profile.get('end_epoch',0)))),
           'profile_accounting':{'known_capture_seconds':max(0.,float(profile.get('end_epoch',0))-float(profile.get('begin_epoch',profile.get('end_epoch',0)))),'unresolved_operation_ids':unresolved_controls,'meaning':'Known windows only; unresolved controls retain source ownership/reservations until original service cleanup proof.'},
           'limitations':['Transport success differs from output qualification.','One run does not establish improvement.','Declared service/PD readiness does not prove per-request route; source route/transfer originals are separately required.']}
    atomic_json(exp/'measurement-result.json',value)
    return value


def measure_context(context_path):
    """Run one immutable coordinator-submitted measurement; no root Store writes."""
    context=_load_context(context_path);exp=context['_exp'];result_path=exp/'measurement-result.json'
    with (exp/'.measurement.lock').open('a') as lock:
        try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:return {**_binding(context),'status':'running','fact':'Original measurement owns the lock'}
        binding_path=exp/'measurement-context-binding.json'
        if binding_path.exists():_check_saved_binding(load_json(binding_path),context)
        else:atomic_json(binding_path,_binding(context))
        if result_path.exists():
            result=load_json(result_path);_check_saved_binding(result,context);return result
        intent_path=exp/'measurement-intent.json';handle_path=exp/'measurement-handle.json'
        if intent_path.exists():
            _check_saved_binding(load_json(intent_path),context)
            return {**_binding(context),'status':'unknown','fact':'Original measurement intent exists; do not replay','refs':[str(intent_path)]}
        if handle_path.exists() or (exp/'profile-state.json').exists() or ((exp/'raw').exists() and any((exp/'raw').rglob('*'))):
            raise MeasurementError('Original measurement state exists without its dispatch intent; no action replayed')
        if (exp/'stop.json').exists() or time.time()>=context['deadline']:raise MeasurementError('Original stop/deadline prevents new measurement')
        if os.getpgrp()!=os.getpid():os.setsid()
        atomic_json(intent_path,{**_binding(context),'at':_utc()})
        atomic_json(handle_path,{**_binding(context),'identity':identity(os.getpid()),'container_hostname':socket.gethostname(),'producer':context['producer']})
        (exp/'raw/responses').mkdir(parents=True,exist_ok=True)
        for journal in ['request-attempts.jsonl','requests.jsonl']:
            with (exp/'raw'/journal).open('x') as stream:stream.flush();os.fsync(stream.fileno())
        interrupted=[False];previous={}
        def on_signal(_signum,_frame):interrupted[0]=True
        for sig in (signal.SIGTERM,signal.SIGINT):previous[sig]=signal.signal(sig,on_signal)
        stopped=lambda:interrupted[0] or (exp/'stop.json').exists() or time.time()>=context['deadline']
        started=_utc();errors=[]
        actual={'exp':exp,'experiment_id':context['experiment_id'],'request_digest':context['request_digest'],'operation_id':context['operation_id'],
                'protocol':context['request']['protocol'],'endpoint':context['_endpoint'],'model':context['model'],'ready':context['service_ready'],
                'producer':context['producer'],'profile_targets':context.get('profile_targets',[]),'deadline':context['deadline'],'stopped':stopped,
                'profile_control_targets':context.get('profile_control_targets',[]),
                'profile_control_scope':context.get('profile_control_scope',{}),'profile_owner':context.get('profile_owner'),
                'exact':context['request']['protocol'].get('output',{}).get('exact_output_tokens')}
        try:
            if not stopped():
                with (exp/'raw/aisbench.log').open('a',encoding='utf-8') as log:
                    with contextlib.redirect_stdout(log),contextlib.redirect_stderr(log):_aisbench_task(actual)
        except Exception as exc:errors.append(type(exc).__name__+': '+str(exc))
        finally:
            for sig,handler in previous.items():signal.signal(sig,handler)
        return _finish_context(context,started,errors,stopped(),{'measurement_client_terminal':True,'method':'All owned async requests awaited; original AIS Task returned','identity':identity(os.getpid()),'observed_at':_utc()})


def reconcile_context(context_path,intent='observe'):
    """Observe or finalize dead original client from journals; never send HTTP."""
    if intent not in ['observe','recover']:raise MeasurementError('Context reconciliation supports observe or recover')
    context=_load_context(context_path);exp=context['_exp']
    with (exp/'.measurement.lock').open('a') as lock:
        try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:return {**_binding(context),'status':'running','fact':'Original measurement still owns long lock'}
        binding=exp/'measurement-context-binding.json'
        if not binding.exists():return {**_binding(context),'status':'unknown','fact':'Original measurement binding missing; no record fabricated'}
        _check_saved_binding(load_json(binding),context)
        result_path=exp/'measurement-result.json'
        if result_path.exists():
            result=load_json(result_path);_check_saved_binding(result,context);return result
        ip=exp/'measurement-intent.json';hp=exp/'measurement-handle.json'
        if not ip.exists():return {**_binding(context),'status':'not_started','fact':'No original dispatch intent; recovery sends nothing'}
        original=load_json(ip);_check_saved_binding(original,context)
        if not hp.exists():return {**_binding(context),'status':'unknown','fact':'Original measurement intent has no process handle'}
        handle=load_json(hp);_check_saved_binding(handle,context);observation=_measurement_group_observation(handle)
        if intent=='observe' or observation['status']!='terminal':return {**_binding(context),'status':observation['status'],'observation':observation}
        return _finish_context(context,original['at'],['Original measurement ended before terminal result; existing originals recovered without requests/Profile replay'],False,dict(observation,measurement_client_terminal=True),recovered=True)


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--context-file',required=True)
    parser.add_argument('--reconcile-context',choices=['observe','recover']);args=parser.parse_args()
    try:result=reconcile_context(args.context_file,args.reconcile_context) if args.reconcile_context else measure_context(args.context_file)
    except Exception as exc:result={'status':'unknown','category':'measurement','fact':type(exc).__name__+': '+str(exc),'affected_action':'measurement','context_file':args.context_file}
    print(json.dumps(result,ensure_ascii=False))


if __name__=='__main__':main()
