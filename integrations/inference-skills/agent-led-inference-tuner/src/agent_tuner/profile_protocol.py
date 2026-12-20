"""Optional profiling lifecycle for a bounded measurement."""
import asyncio
import contextlib
from copy import deepcopy
import time


async def run_profiled(context, model_type, output_type, backend):
    targets=context.get('profile_control_targets') or context.get('profile_targets',[])
    rows=[];profile=backend.normalize_profile(context['protocol'].get('profile',{}),
        known_group_ids={target.get('group_id') for target in targets})
    group_bounds=profile.get('seconds_by_group',{})
    state={'requested':bool(profile.get('enabled')),'status':'off','artifacts':[],'limitations':[],
           'selected_targets':[{k:t.get(k) for k in ['participant_id','group_id','role','node','container','operation_id','output_dir']} for t in context.get('profile_targets',[])]}
    state['mode']=profile['mode']
    state['steps_required']=profile['mode']=='auto_steps'
    state['steps_status']='not_requested' if profile['mode']=='time' else 'unknown'
    exp=context['exp'];state_path=exp/'profile-state.json';began=[];timers=[];stop_event=asyncio.Event()
    active_context=dict(context);latest={};latest_by_group={};observation_locks={};unsafe_control=asyncio.Event()
    active_context['_profile_mode']=profile['mode']
    load_context=dict(context,stopped=lambda:context['stopped']() or unsafe_control.is_set())
    def save():backend.atomic_json(state_path,state)
    async def observe(group, control_window=True, closing=False, analysis=False, exporting=False):
        control=state['controls'][group]
        if analysis and not backend._verified_export(control) and not context['stopped']() and time.time()<context['deadline']:
            await observe(group,control_window=False,closing=True,exporting=True)
        elif exporting and not backend._verified_control_end(control) and not context['stopped']() and time.time()<context['deadline']:
            # Persist native end, then export, before selected analysis can
            # consume its separate finite budget or receive cancellation.
            await observe(group,control_window=False,closing=True)
        async with observation_locks.setdefault(group,asyncio.Lock()):
            reading=dict(active_context)
            reading['_inventory_targets']=[t for t in active_context['_inventory_targets'] if t['group_id']==group]
            reading['_control_window']=control_window
            reading['_metadata_only']=not analysis
            reading['_export_digests']=exporting
            analysis_spec=profile.get('analysis',{})
            if analysis and analysis_spec.get('enabled'):
                if 'analysis_deadline' not in state:
                    state['analysis_started_epoch']=time.time()
                    state['analysis_deadline']=min(context['deadline'],state['analysis_started_epoch']+analysis_spec['seconds'])
                    state['analysis_budget_meaning']='One selected-analysis budget across groups, clamped to original absolute deadline; no sampling or operation extension'
                    save()
                reading['_analysis_deadline']=state['analysis_deadline']
            if backend._verified_control_end(control):reading['_profile_log_witness']=control['control_end_evidence']
            # Internal timer finalization is not user cancellation. Post-analysis
            # always retains the real cancel check and original absolute bound.
            reading['_evidence_stop']=lambda:context['stopped']() or (control_window and stop_event.is_set() and not closing)
            if control_window:reading['deadline']=min(context['deadline'],control['observation_deadline'])
            inventory=await asyncio.to_thread(backend._remote_profile_inventory,reading)
            from .profile_evidence import enrich_sources
            subset=[s for s in inventory['sources'] if s['group_id']==group]
            for source in subset:
                original=active_context.get('_profile_facts',{}).get(source['participant_id'])
                if original:
                    source['worker_identities']=backend._service_identities({source['participant_id']:original})[source['participant_id']]
                    source['worker_fact_ref']=original['measurement_fact_ref']
            enriched=enrich_sources(control,subset)
            completion=backend.assess_completion(control,enriched,control['control_scope'])
            had_end_proof=backend._verified_control_end(control)
            if had_end_proof:
                changed=backend._changed_end_originals(control['control_end_evidence'],subset)
                if changed:control.setdefault('control_end_conflicts',[]).append({
                    'observed_at':backend._utc(),'kind':'changed_original','originals':changed,
                    'affected_evidence':control['control_end_evidence']['digest']})
            if completion['control_end_status']=='verified':
                try:
                    before=active_context['_profile_facts']
                    current=await asyncio.to_thread(backend._profile_facts,reading,[t for t in active_context['_inventory_targets'] if t['group_id']==group],baseline=before)
                    selected_before={pid:before[pid] for pid in current}
                    if not backend._same_profile_processes(selected_before,current):
                        if had_end_proof:control.setdefault('control_end_conflicts',[]).append({
                            'observed_at':backend._utc(),'kind':'changed_service_identities',
                            'observed_identities':backend._service_identities(current),
                            'fact_refs':{pid:value['measurement_fact_ref'] for pid,value in current.items()},
                            'affected_evidence':control['control_end_evidence']['digest']})
                        raise backend.MeasurementError('Original controlled process identities changed during capture')
                    if not control.get('control_end_evidence'):
                        control['control_end_evidence']=backend._end_evidence(control,enriched,current)
                except Exception as exc:
                    if had_end_proof and isinstance(exc,backend.ProfileFactConflict):control.setdefault('control_end_conflicts',[]).append({
                        'observed_at':backend._utc(),'kind':'changed_service_facts','reason':str(exc),
                        'fact_ref':exc.fact_ref,'affected_evidence':control['control_end_evidence']['digest']})
                    completion['control_end_status']='unknown';completion['issues'].append('Current original-service reconciliation failed: '+str(exc))
            control.setdefault('completion_observations',[]).append(deepcopy({'observed_at':backend._utc(),**completion}))
            control['completion']=completion
            # A failed optional read is not counterevidence to the saved,
            # scope/identity/original-bound native end witness.
            completion['control_end_status']='verified' if backend._verified_control_end(control) else 'unknown'
            if completion['control_end_status']=='verified':completion['control_end_evidence_digest']=control['control_end_evidence']['digest']
            if control.get('export_evidence'):
                changed=backend._changed_export_originals(control['export_evidence'],subset)
                if changed:control.setdefault('export_conflicts',[]).append({'observed_at':backend._utc(),
                    'originals':changed,'affected_evidence':control['export_evidence']['digest']})
            if completion['control_end_status']=='verified' and completion['export_status']=='verified' and not control.get('export_evidence'):
                control['export_evidence']=backend._export_evidence(control,enriched)
            completion['export_status']='verified' if backend._verified_export(control) else 'partial'
            if completion['export_status']=='verified':completion['export_evidence_digest']=control['export_evidence']['digest']
            for source in enriched:
                source.pop('log_text',None)
                inventory['sources'][inventory['sources'].index(next(s for s in inventory['sources'] if s['participant_id']==source['participant_id']))]=source
            latest_by_group[group]=inventory
            latest.clear();latest.update(backend._merge_profile_observations(latest_by_group))
            state.update(latest);save()
    async def stop_profile(group_id,control):
        if control.get('end_intent'):return
        if backend._known_start_not_dispatched(control):
            control.setdefault('end_epoch',time.time());control['end_kind']='not_started'
            control['stop_not_submitted']='Bound live START preparation/dispatch evidence proves no HTTP START was sent'
            save();return
        if backend._verified_control_end(control):
            control.setdefault('end_epoch',time.time());control['end_kind']='native_end_evidence';save();return
        stopping=dict(active_context,deadline=min(context['deadline'],control['capture_deadline']) if profile['mode']=='auto_steps' else context['deadline'])
        if time.time()>=stopping['deadline']:
            unsafe_control.set()
            control['stop_not_submitted']='original deadline; normal owner service cleanup required';control.setdefault('end_epoch',time.time());save();return
        if active_context.get('_completion_evidence'):
            try:
                current=await asyncio.to_thread(backend._profile_facts,stopping,[t for t in active_context['_inventory_targets'] if t['group_id']==group_id],baseline=active_context['_profile_facts'])
                if not backend._same_profile_processes({pid:active_context['_profile_facts'][pid] for pid in current},current):raise backend.MeasurementError('Original controlled process identities changed before STOP')
            except Exception as exc:
                unsafe_control.set()
                control['stop_not_submitted']='original ownership/backend no longer verified';control['stop_verification_error']=backend._control_error(exc);control.setdefault('end_epoch',time.time());save();return
        if time.time()>=stopping['deadline']:
            unsafe_control.set()
            control['stop_not_submitted']='control verification exhausted original capture bound; original service cleanup required';control.setdefault('end_epoch',time.time());save();return
        requested_timeout=profile.get('stop_timeout_seconds')
        if requested_timeout is None:requested_timeout=60
        control['end_request_timeout_seconds_requested']=requested_timeout
        started=time.monotonic();dispatched=[False];actual_timeout=[None]
        def dispatch():
            actual_timeout[0]=backend._remaining(stopping,requested_timeout)
            dispatched[0]=True
            return backend._profile_post(control['url'],'/stop_profile',{},timeout_seconds=actual_timeout[0])
        try:
            control.update(end_intent=backend._utc(),end_epoch=time.time(),end_dispatch_status='not_dispatched');save()
            control['end_request_timeout_seconds']=backend._remaining(stopping,requested_timeout)
            # Crash after this intent leaves a conservative possible dispatch;
            # a live exception before the transport is known not dispatched.
            control['end_dispatch_status']='possibly_dispatched';save()
            control['end']=await asyncio.to_thread(dispatch)
            control['end_dispatch_status']='acknowledged'
        except Exception as exc:
            control['end_error']=type(exc).__name__+': '+str(exc);control['end_error_detail']=backend._control_error(exc)
            control['end_dispatch_status']='acknowledged' if dispatched[0] and getattr(exc,'code',None) is not None else 'possibly_dispatched' if dispatched[0] else 'not_dispatched'
            unsafe_control.set()
        control['end_request_timeout_seconds']=actual_timeout[0]
        control['end_control_elapsed_seconds']=time.monotonic()-started
        control['capture_window_seconds']=max(0.,control['end_epoch']-control['begin_epoch']);save()
    async def bounded_profile(group_id,control):
        try:
            until=control['observation_deadline'] if profile['mode']=='auto_steps' else control['capture_deadline']
            while not stop_event.is_set() and not context['stopped']() and time.time()<until:
                if profile['mode']=='auto_steps':
                    await observe(group_id)
                    if backend._verified_control_end(control):break
                delay=.05 if profile['mode']=='time' else min(1.,max(.001,until-time.time()))
                with contextlib.suppress(asyncio.TimeoutError):await asyncio.wait_for(stop_event.wait(),timeout=delay)
            if stop_event.is_set():return # finalizer checks evidence before STOP
            await stop_profile(group_id,control)
        except (Exception,asyncio.CancelledError) as exc:
            unsafe_control.set()
            control['timer_error']=backend._control_error(exc);control.setdefault('end_epoch',time.time())
            with contextlib.suppress(Exception):save()
            raise
    try:
        warmup=context['protocol'].get('warmup_requests',[])
        try:warmup_rows=await backend._phase(warmup,'warmup',context,model_type,output_type)
        except Exception as exc:
            state.update(status='not_started',reason='warmup raised before profiling',warmup_error=type(exc).__name__+': '+str(exc))
            if profile.get('enabled'):save()
            raise
        rows.extend(warmup_rows)
        if context['stopped']():
            state.update(status='not_started',reason='stop or original deadline reached during/before warmup')
            if profile.get('enabled'):save()
            return rows,state
        if (len(warmup_rows)!=len(warmup) or {r['request_id'] for r in warmup_rows}!={r['id'] for r in warmup}
                or any(r['status']!='success' or r.get('timeout') or not r.get('nonempty') for r in warmup_rows)):
            state.update(status='not_started',reason='declared warmup incomplete or failed')
            if profile.get('enabled'):save()
            raise backend.MeasurementError('warmup incomplete/failed; no profile or measurement started')
        if profile.get('enabled'):
            controls=backend._profile_controls(context);state['controls']={}
            all_targets=[t for item in controls.values() for t in item['targets']]
            analysis_ids={t['participant_id'] for t in context.get('profile_targets',[])}
            selected_targets=[t for t in all_targets if t['participant_id'] in analysis_ids]
            inventory_targets=all_targets
            active_context['_inventory_targets']=[dict(t,artifact_root=t['output_dir']) for t in inventory_targets]
            state['actual_control_scope']=context.get('profile_control_scope',{})
            state['source_space']=[]
            try:
                if any(not t.get('expected_ranks') for t in all_targets):raise backend.MeasurementError('Profile actual controlled rank topology is not established')
                if any(len({t['output_dir'] for t in item['targets']})!=1 for item in controls.values()):raise backend.MeasurementError('Distributed Profile requires the same registered output directory string across controlled sources')
                rank_selection=profile.get('analysis',{}).get('ranks',{})
                observed={t['participant_id']:set(t.get('expected_ranks',[])) for t in all_targets}
                if any(pid not in observed or not set(ranks).issubset(observed[pid]) for pid,ranks in rank_selection.items()):
                    raise backend.MeasurementError('Requested analysis rank is outside the actual controlled topology')
                active_context['_profile_facts']=await asyncio.to_thread(backend._profile_facts,active_context,all_targets)
                for target in inventory_targets:state['source_space'].append(backend._remote_space(target,context))
            except Exception as exc:
                state.update(status='rejected',reason='Only requested Profile refused; original measurement remains available',error=backend._control_error(exc));save()
                controls={}
            active_context['_completion_evidence']=bool(controls)
            for group_id,item in controls.items():
                if context['stopped']():
                    state.update(status='not_started' if not began else 'partial',reason='stop or deadline before Profile control submission');save();return rows,state
                if (group_bounds and state.get('global_capture_deadline') is not None
                        and time.time()>=state['global_capture_deadline']):
                    state.setdefault('not_started_controls',[]).append({'group_id':group_id,'observed_at':backend._utc(),
                        'reason':'Original global Profile capture bound reached before START'})
                    unsafe_control.set();save();break
                target=next((t for t in item['targets'] if t['participant_id'] in analysis_ids),item['targets'][0])
                control={'group_id':group_id,'url':item['url'],'operation_id':context['operation_id']+':profile:'+group_id,
                         'mode':profile['mode'],'requested_steps':profile['num_steps'],
                         'begin_dispatch_status':'not_dispatched','end_dispatch_status':'not_dispatched',
                         'source_operation_ids':[t['operation_id'] for t in item['targets']],
                         'begin_intent':backend._utc(),'begin_epoch':time.time(),'output_directory':target['output_dir']}
                control['control_scope']=deepcopy(context.get('profile_control_scope',{}).get(group_id,[]))
                control['owner_binding']=deepcopy(context.get('profile_owner'))
                control['service_identity_digest']=backend.digest(backend._service_identities({t['participant_id']:active_context['_profile_facts'][t['participant_id']] for t in item['targets']}))
                bound=group_bounds.get(group_id,profile['seconds'])
                control['requested_capture_seconds']=bound
                control['capture_deadline']=min(context['deadline'],control['begin_epoch']+bound)
                if group_bounds:
                    if 'global_capture_deadline' not in state:
                        state['global_capture_deadline']=min(context['deadline'],control['begin_epoch']+profile['seconds'])
                        state['global_capture_bound_meaning']='Planned capture/observation and new-group START bound from first dispatch; HTTP initialization/STOP/flush may overrun and remain actual charged facts, not exact device stop time'
                    control['global_capture_deadline']=state['global_capture_deadline']
                    control['capture_deadline']=min(control['capture_deadline'],state['global_capture_deadline'])
                control['effective_capture_seconds']=max(0.,control['capture_deadline']-control['begin_epoch'])
                # Reserve bounded transport time for ownership recheck/STOP;
                # this is control overhead, never a sampling-step policy.
                reserve_basis=control['effective_capture_seconds'] if group_bounds else profile['seconds']
                control['observation_deadline']=control['capture_deadline']-min(10.,reserve_basis/2)
                # One framework control per distributed group; all selected
                # source nodes must have the same declared output directory.
                if len({t['output_dir'] for t in item['targets']})!=1:
                    raise backend.MeasurementError('Distributed Profile group requires one output_dir string across nodes; sources remain node-qualified')
                control['output_directory']=target['output_dir'].rstrip('/')+'/'+backend.namespace(control['operation_id'])
                for source in active_context['_inventory_targets']:
                    if source['group_id']==group_id:source['output_dir']=control['output_directory']
                state['actual_control_scope']=context.get('profile_control_scope',{})
                state['controls'][group_id]=control;state['status']='unknown';began.append((group_id,control))
                start_bound=dict(context,deadline=control['capture_deadline']) if profile['mode']=='auto_steps' else context
                dispatched=[False];actual_timeout=[None]
                def dispatch_start():
                    actual_timeout[0]=backend._remaining(start_bound,min(10.,bound) if profile['mode']=='auto_steps' else 10.)
                    if context['stopped']():raise backend.MeasurementError('Profile START cancelled before actual HTTP dispatch')
                    if group_bounds and time.time()>=state['global_capture_deadline']:
                        raise backend.MeasurementError('Global Profile capture bound reached before actual HTTP START dispatch')
                    dispatched[0]=True
                    return backend._profile_post(item['url'],'/start_profile',body,timeout_seconds=actual_timeout[0])
                try:
                    save()
                    body=backend.build_start_body(profile,control['operation_id'],control['output_directory'])
                    control['start_request_body']=body;save()
                    backend._remaining(start_bound,min(10.,bound) if profile['mode']=='auto_steps' else 10.)
                    # A crash after this save is a possible dispatch; only a
                    # live check which did not enter HTTP can establish none.
                    control['begin_dispatch_status']='possibly_dispatched';save()
                    control['begin']=await asyncio.to_thread(dispatch_start)
                    control['begin_dispatch_status']='acknowledged'
                except Exception as exc:
                    control['begin_error']=backend._control_error(exc)
                    control['begin_dispatch_status']='acknowledged' if dispatched[0] and getattr(exc,'code',None) is not None else 'possibly_dispatched' if dispatched[0] else 'not_dispatched'
                    if not dispatched[0]:
                        proof={'binding':backend._start_binding(control),'transport_entered':False,
                               'observed_at':backend._utc(),'reason':str(exc)}
                        proof['digest']=backend.digest(proof);control['begin_not_dispatched_evidence']=proof
                        state.setdefault('not_started_controls',[]).append({'group_id':group_id,
                            'observed_at':proof['observed_at'],'reason':str(exc),'evidence_digest':proof['digest']})
                    if actual_timeout[0] is not None:control['begin_request_timeout_seconds']=actual_timeout[0]
                    if not dispatched[0]:unsafe_control.set()
                    with contextlib.suppress(Exception):save()
                    raise
                if actual_timeout[0] is not None:control['begin_request_timeout_seconds']=actual_timeout[0]
                save();timers.append(asyncio.create_task(bounded_profile(group_id,control)))
        if not load_context['stopped']():rows.extend(await backend._phase(context['protocol']['requests'],'measurement',load_context,model_type,output_type))
    except Exception as exc:
        state.update(status='partial' if began else 'not_started',error=type(exc).__name__+': '+str(exc))
        if profile.get('enabled'):save()
        raise
    finally:
        if began:
            stop_event.set()
            if timers:
                outcomes=await asyncio.gather(*timers,return_exceptions=True)
                for outcome in outcomes:
                    if isinstance(outcome,BaseException):
                        unsafe_control.set();state['limitations'].append('Profile observer: '+str(outcome))
            # Observe small completion evidence before STOP, using the original
            # deadline; never wait for trace copies on cancellation.
            for group_id,control in began:
                if (profile['mode']=='auto_steps' and not context['stopped']() and not unsafe_control.is_set()
                        and not backend._verified_control_end(control)
                        and time.time()<min(context['deadline'],control['observation_deadline'])):
                    await observe(group_id,closing=True)
            for group_id,control in began:await stop_profile(group_id,control)
            active=[c for _,c in began if not backend._known_start_not_dispatched(c)]
            state['begin_epoch']=min(c['begin_epoch'] for c in active) if active else time.time()
            state['end_epoch']=max(c['end_epoch'] for c in active) if active else state['begin_epoch']
            state['capture_window_seconds']=max(0.,state['end_epoch']-state['begin_epoch'])
            if group_bounds:
                state['global_capture_overrun_seconds']=max(0.,state['end_epoch']-state['global_capture_deadline']) if active else 0.
                for _,control in began:
                    control['capture_bound_overrun_seconds']=max(0.,control['end_epoch']-control['capture_deadline']) if not backend._known_start_not_dispatched(control) else 0.
            state['capture_window_meaning']='first begin dispatch to last explicit stop dispatch or native end observation; per-group windows retained; not device sample time or proof of steps'
            for group_id,_control in began:
                if time.time()>=context['deadline'] or context['stopped']() or unsafe_control.is_set():break
                await observe(group_id,control_window=False,analysis=True)
            state.update(latest)
            state.setdefault('sources',[])
            state['status']='partial'
            state['control_end_status']='verified' if all(c.get('completion',{}).get('control_end_status')=='verified' for _,c in began) else 'unknown'
            state['steps_required']=profile['mode']=='auto_steps'
            state['steps_status']='not_requested' if profile['mode']=='time' else 'met' if all(c.get('completion',{}).get('steps_status')=='met' for _,c in began) else 'not_met' if any(c.get('completion',{}).get('steps_status')=='not_met' for _,c in began) else 'unknown'
            state['export_status']='verified' if all(backend._verified_export(c) for _,c in began) else 'partial'
            state['status']='collected' if state['control_end_status']=='verified' and state['export_status']=='verified' else 'partial'
            if state.get('not_started_controls'):
                state.update(status='partial',control_end_status='unknown',steps_status='not_requested' if profile['mode']=='time' else 'unknown',export_status='partial')
            if profile.get('analysis',{}).get('enabled'):
                scope=state.get('summary',{}).get('scope_status')
                state['analysis_status']='parsed_selected_originals' if scope=='complete' else 'partial_or_not_read'
                if scope!='complete':state['status']='partial'
            else:
                state['analysis_status']='parsed_events' if state.get('summary',{}).get('parsed_timeline_files',0)>0 else 'unparsed_or_not_read'
                state['analysis_scope']='complete preview inputs only; full selected-source analysis not requested'
            state['affected_load_cancelled_for_unresolved_control']=unsafe_control.is_set()
            state['limitations'].append('One control per selected group; artifacts may include more ranks than selected. Node/source identity retained; HTTP success does not establish full coverage or causal attribution.')
            state['finished_at']=backend._utc();save()
    return rows,state
