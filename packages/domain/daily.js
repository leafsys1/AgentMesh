import {createHash} from 'node:crypto';
import {json,many,one} from '../database/index.js';
import reportDraft from '../contracts/report-draft.json' with {type:'json'};
import {credentialFree,mayWrite,project,projectRoles,taskVisibleToGroup,visibleTask} from './access.js';
import {ensure} from './errors.js';
import {event} from './journal.js';

export const noDailySources='选择的日期无agent上报记忆，日报生成失败，请手工填写';
export const noKnowledgeSources='选择的日期无 Agent 上报记忆或任务记录，无法整理知识。';
const noSources=kind=>kind==='report'?noDailySources:noKnowledgeSources;
const beijingDay=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
const beijingHour=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Shanghai',hour:'2-digit',hourCycle:'h23'});
export const dailyDate=now=>beijingDay.format(now);
export const dueDailyKinds=now=>Number(beijingHour.format(now))>=18?['report']:[];

const allowedInputs=(flag,source)=>`${source}->>'${flag}'='true'`;
const sourceBounds=`x.stamp>=$2::date::timestamp AT TIME ZONE 'Asia/Shanghai'
  AND x.stamp<($2::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai'`;

async function inputs(cx,actor,{day,kind,project_id,group_id},refs=null) {
  const flag=kind==='report'?'allow_report_derivation':'allow_wiki_derivation';
  return many(`WITH candidates AS (
    SELECT c.id,c.task_id,c.member_id,c.binding_id,c.created_at AS stamp,'checkpoint' AS kind,
      c.body||jsonb_build_object('source',c.source) AS content,0 AS generation FROM checkpoints c
      WHERE c.source='mcp' AND ${allowedInputs(flag,'c.use_policy')}
        AND ($4::uuid[] IS NULL OR c.id=ANY($4))
    UNION ALL
    SELECT k.id,k.task_id,k.member_id,k.binding_id,COALESCE(c.created_at,k.created_at),'memory',
      jsonb_build_object('title',k.title,'summary',left(k.body,4500),'audience',k.visibility,'references',k.source_refs),k.generation
      FROM knowledge k LEFT JOIN checkpoints c ON c.id=k.checkpoint_id
      WHERE k.kind='memory' AND k.state<>'withdrawn' AND length(btrim(k.body))>0
        AND (c.id IS NULL OR ${allowedInputs(flag,'c.use_policy')})
        AND NOT EXISTS(SELECT 1 FROM artifact_versions a JOIN bindings ab ON ab.id=a.binding_id AND ab.state='revoked'
          WHERE a.id::text IN (SELECT jsonb_array_elements_text(k.source_refs)))
        AND ($4::uuid[] IS NULL OR k.id=ANY($4))
    UNION ALL
    SELECT v.id,v.task_id,v.member_id,v.binding_id,v.created_at,'artifact',
      jsonb_build_object('title',v.filename,'summary',left(v.inline_text,4500),'version',v.version,'type',v.kind),v.version
      FROM artifact_versions v WHERE EXISTS (SELECT 1 FROM events e WHERE e.task_id=v.task_id AND e.source='mcp'
        AND e.kind IN ('artifact_saved','artifact_committed','artifact_reference_registered') AND e.refs->>'artifact_id'=v.id::text)
        AND ($4::uuid[] IS NULL OR v.id=ANY($4))
  ) SELECT x.*,t.number,t.title AS task_title,t.goal,t.acceptance,t.visibility,t.project_id
    FROM candidates x JOIN tasks t ON t.id=x.task_id JOIN (${projectRoles}) a ON a.project_id=t.project_id
    JOIN bindings b ON b.id=x.binding_id AND b.state<>'revoked'
    WHERE ${visibleTask} AND ${sourceBounds} AND ${allowedInputs(flag,'b.policy')}
    AND ($3::uuid IS NOT NULL AND t.project_id=$3 AND t.visibility='project' OR $3::uuid IS NULL AND x.member_id=$1)
    AND (x.kind<>'memory' OR (${allowedInputs('allow_memory_derivation','b.policy')} AND
      (x.content->>'audience'='task' OR (x.member_id=$1 AND $3::uuid IS NULL AND ($5='report' OR t.visibility='private')))))
    AND (x.kind<>'artifact' OR ${allowedInputs('allow_selected_artifacts','b.policy')})
    AND ($4::uuid[] IS NULL OR x.id=ANY($4))
    AND ($6::uuid IS NULL OR (${taskVisibleToGroup('$6')} AND
      (x.kind<>'memory' OR x.content->>'audience'='task')))
    ORDER BY x.stamp DESC,x.id LIMIT 240`,[actor.id,day,project_id??null,refs,kind,group_id??null],cx);
}

// All generated material retains references; recheck when loading or sharing it.
export async function compiledSourcesValid(cx,owner,scope,stored) {
  if(!stored) return true;
  const rows=await inputs(cx,owner,scope,stored.map(ref=>ref.id));
  return stored.every(before=>rows.some(row=>row.id===before.id&&row.generation===before.generation));
}

export async function reportSourcesForGroup(cx,author,day,groupId,refs,projectId) {
  const scope={day,kind:'report',group_id:groupId,project_id:projectId};
  const rows=await inputs(cx,author,scope,refs.map(item=>item.id));
  const generations=new Map(refs.map(item=>[item.id,item.generation]));
  return rows.filter(row=>generations.get(row.id)===row.generation);
}

export const scheduledDayLock=(cx,actor,day,projectId)=>cx.query(
  'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[actor.id+':'+(projectId||'personal')+':'+day]);

const reportResultExists=job=>`EXISTS(SELECT 1 FROM reports r
  WHERE r.id=(${job}.payload->'result_ids'->>0)::uuid
  AND r.member_id=${job}.payload->>'member_id' AND r.state IN ('draft','published'))`;

export async function queueDaily(cx,actor,{kind,day,project_id,draft_group_id,prompt}) {
  mayWrite(actor,2);
  if(project_id) {
    const access=await project(cx,actor,project_id,true);
    ensure(!access.personal&&access.rank>=3,'FORBIDDEN','仅项目审核者和维护者可以整理团队日报',403);
  }
  const requestedPrompt=kind==='report'?credentialFree(prompt??'').trim():'';
  const customPrompt=requestedPrompt&&requestedPrompt!==reportDraft.default_prompt?requestedPrompt:null;
  const payload={kind,day,project_id:project_id??null,member_id:actor.id,trigger:'manual',
    ...(kind==='report'?{format_revision:reportDraft.format_revision}:{}),
    ...(draft_group_id!==undefined?{draft_group_id}:{}),...(customPrompt?{prompt:customPrompt}:{})};
  const keys=['daily',kind,actor.id,day,project_id??'personal'];
  if(customPrompt) keys.push(createHash('sha256').update(customPrompt).digest('hex'));
  const key=keys.join(':');
  const rows=await inputs(cx,actor,payload);
  const failure=rows.length?null:'NO_DAILY_SOURCES';
  let job=await one(`INSERT INTO jobs(kind,dedupe,payload,state,error,finished_at)
    VALUES('daily_compilation',$1,$2,$3,$4,CASE WHEN $4::text IS NOT NULL THEN now() END)
    ON CONFLICT(dedupe) DO UPDATE SET state=EXCLUDED.state,error=EXCLUDED.error,run_after=now(),locked_until=NULL,
      finished_at=EXCLUDED.finished_at,payload=EXCLUDED.payload||jsonb_build_object('schedule_checked',
        jobs.payload->>'trigger'='scheduled' OR COALESCE(jobs.payload->>'schedule_checked'='true',false))
      WHERE jobs.state IN ('failed','skipped') AND EXCLUDED.state='pending'
        OR ($5='report' AND jobs.state='done' AND NOT ${reportResultExists('jobs')})
        OR ($5='report' AND jobs.state='done' AND EXCLUDED.state='pending'
          AND jobs.payload->>'format_revision' IS DISTINCT FROM EXCLUDED.payload->>'format_revision')
    RETURNING id,state,error,payload`,[key,json(payload),failure?'failed':'pending',failure,kind],cx);
  job??=await one('SELECT id,state,error,payload FROM jobs WHERE dedupe=$1',[key],cx);
  if(kind==='report'&&draft_group_id!==undefined&&job.payload.draft_group_id!==draft_group_id) {
    await cx.query("UPDATE jobs SET payload=payload||jsonb_build_object('draft_group_id',$2::uuid) WHERE id=$1",[job.id,draft_group_id]);
    if(job.state==='done'&&job.payload.result_ids?.length) await cx.query(
      "UPDATE reports SET draft_group_id=$3 WHERE id=ANY($1::uuid[]) AND member_id=$2 AND state='draft'",
      [job.payload.result_ids,actor.id,draft_group_id]);
  }
  return {data:{generation:{id:job.id,state:job.state,day,
    item_id:kind==='report'&&job.state==='done'?job.payload.result_ids?.[0]:undefined,
    message:job.error==='NO_DAILY_SOURCES'?noSources(kind):undefined}}};
}

export async function scheduleDaily(cx,now=new Date()) {
  if(!dueDailyKinds(now).length) return;
  const day=dailyDate(now);
  await cx.query(`INSERT INTO jobs(kind,dedupe,payload)
    SELECT 'daily_compilation','daily:report:'||m.id||':'||$1||':personal',
     jsonb_build_object('kind','report','day',$1::text,'project_id',NULL,'member_id',m.id,'trigger','scheduled','format_revision',$2::int)
    FROM members m WHERE m.active AND m.role<>'viewer' ON CONFLICT(dedupe) DO NOTHING`,[day,reportDraft.format_revision]);
  await cx.query(`WITH considered AS (
      SELECT j.id,(j.state='done' AND NOT ${reportResultExists('j')}) AS requeue
      FROM jobs j JOIN members m ON m.id=j.payload->>'member_id'
      WHERE j.kind='daily_compilation' AND j.dedupe='daily:report:'||m.id||':'||$1||':personal'
        AND m.active AND m.role<>'viewer' AND j.payload->>'trigger'='manual'
        AND j.payload->>'schedule_checked' IS DISTINCT FROM 'true'
      ORDER BY j.id FOR UPDATE OF j
    ) UPDATE jobs j SET
      payload=CASE WHEN c.requeue THEN (j.payload-'result_ids'-'draft_group_id'-'model_run')||jsonb_build_object('trigger','scheduled','format_revision',$2::int)
        ELSE j.payload END||'{"schedule_checked":true}'::jsonb,
      state=CASE WHEN c.requeue THEN 'pending' ELSE j.state END,
      run_after=CASE WHEN c.requeue THEN now() ELSE j.run_after END,
      locked_until=CASE WHEN c.requeue THEN NULL ELSE j.locked_until END,
      finished_at=CASE WHEN c.requeue THEN NULL ELSE j.finished_at END,
      error=CASE WHEN c.requeue THEN NULL ELSE j.error END
    FROM considered c WHERE j.id=c.id`,[day,reportDraft.format_revision]);
}

export async function dailyRuns(cx,actor,kind) {
  const rows=await many(`SELECT id,state,error,payload->>'day' AS day,payload->>'trigger' AS trigger,
    finished_at,created_at FROM jobs WHERE kind='daily_compilation' AND payload->>'kind'=$2
    AND payload->>'member_id'=$1 ORDER BY created_at DESC LIMIT 30`,[actor.id,kind],cx);
  return rows.map(row=>({...row,message:row.error==='NO_DAILY_SOURCES'?noSources(kind):null}));
}

const completedNotice=`j.kind='daily_compilation' AND j.finished_at IS NOT NULL
  AND j.payload->>'kind' IN ('report','knowledge') AND j.payload->>'member_id'=$1
  AND (j.state='done' AND (j.payload->>'kind'<>'report' OR ${reportResultExists('j')})
    OR (j.state='failed' AND (j.payload->>'trigger'='manual' OR j.error IS DISTINCT FROM 'NO_DAILY_SOURCES')))`;

export async function dailyNotices(cx,actor) {
  const rows=await many(`SELECT j.id,j.state,j.error,j.payload->>'kind' AS target,j.payload->>'day' AS day,
    j.payload->'result_ids'->>0 AS item_id,j.finished_at AS created_at,
    CASE WHEN r.read_at>=j.finished_at THEN r.read_at END AS read_at
    FROM jobs j LEFT JOIN daily_notice_reads r ON r.job_id=j.id AND r.member_id=$1
    WHERE ${completedNotice} ORDER BY j.finished_at DESC LIMIT 100`,[actor.id],cx);
  return rows.map(({state,error,target,...row})=>({...row,kind:'daily_generation',target,
    title:(target==='report'?'日报':'知识')+(state==='done'?'已生成':'生成失败'),
    message:state==='done'?null:error==='NO_DAILY_SOURCES'?noSources(target):
      error==='DAILY_SOURCE_CHANGED'?'来源已有变动，请重新整理。':'本次生成未完成，请重新提交。'}));
}

export function markAllDailyNotices(cx,actor) {
  return cx.query(`INSERT INTO daily_notice_reads(job_id,member_id)
    SELECT j.id,$1 FROM jobs j WHERE ${completedNotice}
    ON CONFLICT(job_id,member_id) DO UPDATE SET read_at=now()`,[actor.id]);
}

export function markDailyNotice(cx,actor,id) {
  return cx.query(`INSERT INTO daily_notice_reads(job_id,member_id)
    SELECT j.id,$1 FROM jobs j WHERE j.id=$2 AND ${completedNotice}
    ON CONFLICT(job_id,member_id) DO UPDATE SET read_at=EXCLUDED.read_at`,[actor.id,id]);
}

const redact=value=>String(value??'').split(/\r?\n/).filter(line=>{
  try {credentialFree(line);}
  catch {return false;}
  return !/\b(?:sshpass|[A-Z_]*(?:API_KEY|PASSWORD|TOKEN|SECRET)[A-Z_]*\s*=)|(?:口令|授权码)\s*[:=：]|\b(?:cck_|hub_)[a-z\d_.-]{12,}/iu.test(line);
}).join('\n').trim();

function sourcePacket(rows,kind) {
  const best=new Map();
  for(const row of rows) {
    const c=row.content;
    const content=redact(JSON.stringify({
      摘要:c.summary,阶段:c.stage,用户需求:c.user_context,目标阶段:c.turn?.task_point,
      轮次:c.turn?.number,执行状态:c.reported_state,决策:c.decisions,阻塞:c.blockers,下一步:c.next_actions,
      产物:c.title,版本:c.version,类型:c.type
    }).replaceAll('\\n','\n'));
    if(!content||content==='{}') continue;
    const key=row.task_id+':'+content;
    if(!best.has(key)) best.set(key,{row,content});
  }
  const groups=Map.groupBy(best.values(),item=>item.row.task_id);
  if(kind==='report')for(const items of groups.values())items.sort((a,b)=>Number(b.row.kind==='checkpoint')-Number(a.row.kind==='checkpoint'));
  const selected=[];
  const criteriaIncluded=new Set();
  let size=0;
  // Round-robin across tasks so one long Goal cannot consume the whole input.
  while(groups.size&&size<34000&&selected.length<120) {
    for(const [task,items] of groups) {
      const {row,content}=items.shift();
      const criteria=kind==='report'&&!criteriaIncluded.has(task)?redact((row.acceptance||[])
        .map(item=>item.description).filter(Boolean).join('\n')).slice(0,1800):'';
      const packet={ref:row.id,task:'TASK-'+row.number,kind:row.kind,time:row.stamp.toISOString(),
        title:redact(row.task_title).slice(0,180),goal:redact(row.goal).slice(0,1400),
        ...(criteria?{criteria}:{}),detail:content.slice(0,kind==='report'&&row.kind==='checkpoint'?4200:2600)};
      const next=JSON.stringify(packet).length;
      if(size+next<=34000&&selected.length<120) {selected.push({row,packet});size+=next;criteriaIncluded.add(task);}
      if(!items.length)groups.delete(task);
    }
  }
  return selected;
}

export async function prepareDaily(cx,job) {
  const scope=job.payload;
  if(scope.kind==='knowledge'&&scope.trigger==='scheduled') return {skip:true};
  const actor=await one('SELECT id,role,name FROM members WHERE id=$1 AND active AND role<>\'viewer\'',[scope.member_id],cx);
  if(!actor) return {skip:true};
  if(scope.project_id) {
    const access=await project(cx,actor,scope.project_id);
    if(access.rank<3) return {skip:true};
  }
  if(scope.kind==='report'&&scope.trigger==='scheduled'&&await existingDailyReport(cx,actor,scope)) return {skip:true};
  const rows=await inputs(cx,actor,scope);
  const selected=sourcePacket(rows,scope.kind);
  if(!selected.length) return {error:'NO_DAILY_SOURCES'};
  return {scope,actor,selected,material:selected.map(item=>item.packet)};
}

const existingDailyReport=(cx,actor,scope)=>one(`SELECT r.id FROM reports r
  LEFT JOIN jobs j ON j.kind='report_synthesize' AND j.dedupe='report_synthesize:'||r.id::text
  WHERE r.member_id=$1 AND r.project_id IS NOT DISTINCT FROM $2::uuid AND r.day=$3 AND r.state<>'withdrawn'
    AND (r.state='published' OR r.daily_sources IS NOT NULL OR j.payload->>'mode'='manual') LIMIT 1`,[actor.id,scope.project_id,scope.day],cx);

const references=selected=>selected.map(({row})=>({id:row.id,generation:row.generation,task_id:row.task_id}));

export async function finishDaily(cx,job,prepared,output,telemetry=null) {
  const {actor,scope,selected}=prepared;
  const current=await one("SELECT id,payload FROM jobs WHERE id=$1 AND state='working' AND attempts=$2 FOR UPDATE",[job.id,job.attempts],cx);
  if(!current) return false;
  const author=await one("SELECT id FROM members WHERE id=$1 AND active AND role<>'viewer' FOR SHARE",[actor.id],cx);
  if(!author) return false;
  const refs=references(selected);
  const taskIds=[...new Set(refs.map(row=>row.task_id))].sort();
  await cx.query('SELECT id FROM tasks WHERE id=ANY($1) ORDER BY id FOR SHARE',[taskIds]);
  if(!await compiledSourcesValid(cx,actor,scope,refs)) return false;
  if(scope.kind==='report') {
    await scheduledDayLock(cx,actor,scope.day,scope.project_id);
    if(scope.trigger==='scheduled'&&await existingDailyReport(cx,actor,scope)) return false;
    const row=await one(`INSERT INTO reports(member_id,project_id,day,revision,body,sources,daily_sources,draft_group_id)
      SELECT $1,$2,$3,COALESCE(max(revision),0)+1,$4,'[]'::jsonb,$5,(SELECT id FROM groups WHERE id=$6::uuid) FROM reports
      WHERE member_id=$1 AND project_id IS NOT DISTINCT FROM $2::uuid AND day=$3 RETURNING id`,
      [actor.id,scope.project_id,scope.day,credentialFree(output),json(refs),current.payload?.draft_group_id??null],cx);
    await cx.query("UPDATE jobs SET payload=payload||jsonb_build_object('result_ids',jsonb_build_array($2::uuid)) WHERE id=$1",[job.id,row.id]);
  } else {
    const creations=[];
    for(const article of output) {
      const matching=selected.filter(({row})=>'TASK-'+row.number===article.task);
      const used=references(matching);
      if(!used.length) continue;
      const {row}=matching[0];
      const made=await one(`INSERT INTO knowledge(task_id,member_id,kind,title,body,visibility,daily_sources,folder_id)
        VALUES($1,$2,'wiki',$3,$4,$5,$6,(SELECT id FROM knowledge_folders WHERE member_id IS NULL))
        RETURNING id`,[row.task_id,actor.id,credentialFree(article.title),
        credentialFree(article.body),row.visibility==='private'?'private':'task',json({day:scope.day,refs:used})],cx);
      await event(cx,{...actor,source:'web'},'knowledge_compiled',row.task_id,{knowledge_id:made.id});
      creations.push(made.id);
    }
    ensure(creations.length,'INVALID_KNOWLEDGE_OUTPUT','未生成可关联到当日任务的知识文档',422);
    await cx.query("UPDATE jobs SET payload=payload||jsonb_build_object('result_ids',$2::jsonb) WHERE id=$1",[job.id,json(creations)]);
  }
  await cx.query(`UPDATE jobs SET state='done',error=NULL,locked_until=NULL,finished_at=now(),
    payload=CASE WHEN $2::jsonb IS NULL THEN payload ELSE payload||jsonb_build_object('model_run',$2::jsonb) END WHERE id=$1`,
  [job.id,telemetry?json(telemetry):null]);
  return true;
}
