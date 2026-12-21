import {processOrganizationIndex} from '../../packages/domain/organization-knowledge.js';
import { provisionAgent } from '../../packages/domain/agent-runtime.js';
import { readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
const monotonic=()=>performance.now();
import nodemailer from 'nodemailer';
import { db, json, many, one, transaction } from '../../packages/database/index.js';
import { taskAccess } from '../../packages/domain/access.js';
import {sourceCurrent} from '../../packages/domain/memory-source.js';
import { job as enqueue, notify } from '../../packages/domain/journal.js';
import { objectPath } from '../../packages/domain/artifacts.js';
import { finishDaily,prepareDaily,scheduleDaily } from '../../packages/domain/daily.js';
import { compileDaily } from '../../packages/knowledge/daily-compilation.js';
import { localizeCheckpointJob } from '../../packages/domain/checkpoint-language.js';
import { renderKnowledgePreview } from '../../packages/knowledge/office-preview.js';
import * as memory from '../../packages/knowledge/gateway.js';
import { recordMemoryJob } from '../../packages/knowledge/activity.js';
import { checkpointMemory, restoreCheckpointDelivery, scheduleDeliveryRepairs } from '../../packages/domain/delivery.js';
import { HubError } from '../../packages/domain/errors.js';
import { scheduleGitHubSync,syncGitHub } from '../../packages/domain/github-monitor.js';
import { probeOne,scheduleResourceProbes } from '../../packages/domain/resource-probe.js';
import { scheduleGitHubFeed,syncGitHubFeed } from '../../packages/domain/github-feed.js';
import { finishResult,prepareResult } from '../../packages/domain/results.js';
import { autoPublishScheduled } from '../../packages/domain/reports.js';
import { runTuningDispatchCycle, syncLiveAsyncSessionsCycle } from '../../packages/domain/tuning-worker.js';

const shutdown=new AbortController();
for(const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>shutdown.abort());
const objects=path.resolve(process.env.HUB_OBJECT_DIR || '.run/objects');

async function claim(lane) {
  return transaction(cx=>one(`UPDATE jobs SET state='working',attempts=attempts+1,
    locked_until=now()+CASE WHEN kind='result_compile' THEN interval '20 minutes'
      WHEN kind='agent_provision' THEN interval '10 minutes'
      WHEN kind IN ('daily_compilation','checkpoint_localize','github_sync','resource_probe','github_feed') THEN interval '5 minutes' ELSE interval '3 minutes' END
    WHERE id=(SELECT id FROM jobs WHERE (CASE WHEN kind IN ('daily_compilation','knowledge_preview','checkpoint_localize','github_sync','result_compile','agent_provision','resource_probe','github_feed') THEN kind ELSE 'upkeep' END)=$1
      AND (run_after<=now() OR run_after>now()+interval '1 hour') AND
      (state IN('pending','retry') OR (state='working' AND locked_until<now()))
      ORDER BY LEAST(run_after,now()),created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`,[lane],cx));
}

async function derive(job) {
  return transaction(async cx=>{
    // Take the task lock before the binding, matching checkpoint and revocation writes.
    const task=await one(`SELECT t.id FROM checkpoints c JOIN tasks t ON t.id=c.task_id
      WHERE c.id=$1 FOR KEY SHARE OF t`,[job.payload.checkpoint_id],cx);
    if(!task) return {state:'skipped'};
    const source=await one(`SELECT c.*,t.title,t.visibility,b.state AS binding_state,b.policy,t.project_id,m.active
      FROM checkpoints c JOIN tasks t ON t.id=c.task_id JOIN bindings b ON b.id=c.binding_id
      JOIN members m ON m.id=c.member_id WHERE c.id=$1 FOR SHARE OF b`,[job.payload.checkpoint_id],cx);
    if(!source||source.binding_state==='revoked'||!source.active) return {state:'skipped'};
    try { await taskAccess(cx,{id:source.member_id},source.task_id); }
    catch(error) { if(error.status===404) return {state:'skipped'}; throw error; }
    if(source.use_policy.allow_memory_derivation&&source.policy.allow_memory_derivation) {
      const item=await one(`INSERT INTO knowledge(task_id,binding_id,checkpoint_id,member_id,kind,title,body,source_refs,visibility,index_state,hindsight_layout)
        VALUES($1,$2,$3,$4,'memory',$5,$6,$7,$8,$9,'task') ON CONFLICT(checkpoint_id,kind) DO NOTHING RETURNING id,generation`,
        [source.task_id,source.binding_id,source.id,source.member_id,(source.title+' · '+source.body.stage).slice(0,160),
          checkpointMemory(source.body,source.delivery_manifest),json(source.body.evidence_refs),
          source.visibility==='private'?'private':'task',memory.configured?'pending':'not_configured'],cx);
      if(item&&memory.configured) await enqueue(cx,'retain','retain:'+item.id+':'+item.generation,
        {knowledge_id:item.id,generation:item.generation});
    }
    return {state:'done'};
  });
}

const operationState=result=>result?.status??result?.operation?.status;
const pendingOperation=result=>['pending','processing','queued','running'].includes(operationState(result));

async function promoteUnsubmittedSource(source,job){
  return transaction(async cx=>{
    const moved=await one(`UPDATE knowledge SET hindsight_layout='task_with_legacy'
      WHERE id=$1 AND generation=$2 AND hindsight_layout='source' AND state<>'withdrawn'
      AND EXISTS(SELECT 1 FROM jobs WHERE id=$3 AND attempts=$4 AND state='working')
      RETURNING id`,[source.id,source.generation,job.id,job.attempts],cx);
    if(!moved)return null;
    await cx.query('UPDATE jobs SET remote_operation_id=NULL WHERE id=$1',[job.id]);
    return sourceCurrent(cx,source.id,source.generation);
  });
}

async function retain(job) {
  const {knowledge_id:id,generation}=job.payload;
  if(!memory.configured) return {state:'skipped'};
  let source=await sourceCurrent(db,id,generation);
  if(!source) return {state:'skipped'};
  let base=memory.memoryPath(source);
  let status=await memory.hindsight(base+'/operations/'+(job.remote_operation_id||job.id),{missing:true});
  if(!memory.isTaskBank(source)&&(!status||operationState(status)==='not_found')){
    source=await promoteUnsubmittedSource(source,job);
    if(!source)return {state:'skipped'};
    base=memory.memoryPath(source);
    status=await memory.hindsight(base+'/operations/'+job.id,{missing:true});
  }
  const state=operationState(status);
  if(!status||state==='not_found') {
    const response=await memory.hindsight(base+'/memories',{method:'POST',body:{
      async:true, operation_id:job.id,
      items:[{
        content:source.body,document_id:source.id,context:'用户已授权的工作摘要。结论的验证状态以来源为准。',
        ...memory.memoryDocumentScope(source),
        metadata:{source:'team-agent-hub',task_id:source.task_id,
          ...(source.checkpoint_id?{checkpoint_id:source.checkpoint_id}:{}),
          ...(source.delivery_manifest?{agentmesh_delivery:json(source.delivery_manifest)}:{})},
      }],
    }});
    if(response.operation_id!==job.id) {
      if(typeof response.operation_id==='string') await db.query('UPDATE jobs SET remote_operation_id=$2 WHERE id=$1',[job.id,response.operation_id]);
      else throw new HubError('HINDSIGHT_PROTOCOL','Hindsight 未返回可核对的操作号',503);
    }
    return {state:'retry',delay:20,activity:'submitted'};
  }
  if(pendingOperation(status)) return {state:'retry',delay:25};
  if(state!=='completed') {
    await db.query("UPDATE knowledge SET index_state='failed' WHERE id=$1 AND generation=$2 AND state<>'withdrawn'",[id,generation]);
    return {state:'failed',error:'HINDSIGHT_OPERATION_FAILED'};
  }
  return transaction(async cx=>{
    const current=await sourceCurrent(cx,id,generation);
    if(!current) return {state:'skipped'};
    const saved=await one("UPDATE knowledge SET index_state='indexed' WHERE id=$1 AND generation=$2 AND state<>'withdrawn' RETURNING id",[id,generation],cx);
    return saved?{state:'done',activity:'indexed'}:{state:'skipped'};
  });
}

async function forget(job) {
  const {knowledge_id:id,generation}=job.payload;
  const item=await one("SELECT id,task_id,hindsight_layout FROM knowledge WHERE id=$1 AND generation=$2 AND state='withdrawn'",[id,generation]);
  if(!item) return {state:'skipped'};
  if(await one("SELECT 1 FROM hindsight_source_moves WHERE knowledge_id=$1 AND state='copying' AND import_attempted",[id]))
    return {state:'retry',delay:45};
  const base=memory.memoryPath(item);
  const previous=await one("SELECT id,remote_operation_id,state FROM jobs WHERE kind='retain' AND payload->>'knowledge_id'=$1 ORDER BY created_at DESC LIMIT 1",[id]);
  if(previous) {
    if(previous.state==='working') return {state:'retry',delay:30};
    const op=previous.remote_operation_id||previous.id;
    const paths=item.hindsight_layout==='task_with_legacy'?[base,memory.sourcePath(id)]:[base];
    for(const path of paths){
      if(pendingOperation(await memory.hindsight(path+'/operations/'+op,{missing:true})))return {state:'retry',delay:45};
    }
  }
  await memory.hindsight(memory.isTaskBank(item)?base+'/documents/'+encodeURIComponent(id):base,{method:'DELETE',missing:true});
  if(item.hindsight_layout==='task_with_legacy')await memory.hindsight(memory.sourcePath(id),{method:'DELETE',missing:true});
  await db.query("UPDATE knowledge SET index_state='removed' WHERE id=$1 AND generation=$2 AND state='withdrawn'",[id,generation]);
  return {state:'done',activity:'removed'};
}

async function deliveryReconcile(job) {
  if(!memory.configured)return {state:'skipped'};
  const source=await sourceCurrent(db,job.payload.knowledge_id,job.payload.generation);
  if(!source)return {state:'skipped'};
  const id=job.payload.knowledge_id;
  const document=await memory.hindsight(memory.memoryPath(source)+'/documents/'+encodeURIComponent(id),{missing:true});
  const repaired=await transaction(cx=>restoreCheckpointDelivery(cx,job.payload,document));
  return repaired?{state:'done',activity:'recovered'}:{state:'skipped'};
}

async function mail(job) {
  const notice=await one(`SELECT n.id,n.member_id,n.task_id,n.kind,n.dedupe,n.payload,m.name,m.role,m.email,
      t.title AS task_title,t.number AS task_number,
      LEFT(q.body, 500) AS question_body,q.id AS question_id
    FROM notifications n
    JOIN members m ON m.id=n.member_id AND m.active
    LEFT JOIN tasks t ON t.id=n.task_id
    LEFT JOIN questions q ON (n.dedupe='question:'||q.id::text OR n.dedupe='answer:'||q.id::text)
    WHERE n.id=$1`,[job.payload.notice_id]);
  if(!notice) return {state:'skipped'};
  const repo=notice.payload?.repository;
  if(!notice.task_id&&!repo) return {state:'skipped'};
  if(notice.task_id) {
    try { await taskAccess(db,{...notice,id:notice.member_id},notice.task_id); }
    catch(error) { if(error.status===404) return {state:'skipped'}; throw error; }
  }
  // 通知邮件优先用自己的发信账号；没有配置时复用成员密码邮件的管理员发信账号，
  // 两套都没配才退回“仅预览”。原来只看通知账号，导致通知邮件从未真正发出。
  const smtpUrl=process.env.HUB_SMTP_URL||process.env.HUB_ADMIN_SMTP_URL;
  const smtpFrom=process.env.HUB_SMTP_FROM||process.env.HUB_ADMIN_SMTP_FROM;
  if(!smtpUrl||!smtpFrom||!notice.email) return {state:'preview'};
  // A previous worker may have sent the email immediately before it exited.
  if(job.attempts>1) return {state:'delivery_unknown',error:'SMTP_OUTCOME_UNKNOWN'};
  const transport=nodemailer.createTransport(smtpUrl,{connectionTimeout:10000,socketTimeout:15000});
  const base=(process.env.HUB_WEB_URL||'').replace(/\/+$/,'');
  const taskTag=notice.task_number?`TASK-${notice.task_number} ${notice.task_title||''}`.trim():(notice.task_title||'团队任务');
  let subject='团队工作台有待处理事项';
  let text='请登录团队工作台查看通知。\n'+base+'/tasks/'+notice.task_id;
  if(repo) {
    subject=notice.payload?.kind==='pull'?'仓库有新的 PR 评论':'仓库有新的 Issue 评论';
    text=[notice.payload?.repository+' #'+notice.payload?.number+' '+notice.payload?.title,
      '评论人：'+(notice.payload?.author||'未知'),
      (notice.payload?.excerpt||'').slice(0,400),
      '查看：'+base+'/repositories?repository='+encodeURIComponent(repo)].join('\n');
  } else if(notice.kind==='question') {
    const qBody=String(notice.payload?.excerpt||notice.question_body||'').trim();
    const qUrl=notice.payload?.url||`/tasks/${notice.task_id}?tab=collaboration${notice.question_id?'#q-'+notice.question_id:''}`;
    subject=`[AgentMesh] 待回答问题 · ${taskTag}`;
    text=[`任务：${taskTag}`,
      qBody?`问题内容：\n${qBody}`:'（请进入任务「协作」页签查看具体问题并回复）',
      `直达回答入口：${base}${qUrl}`].join('\n\n');
  } else if(notice.kind==='answer') {
    const aBody=String(notice.payload?.excerpt||'').trim();
    const aUrl=notice.payload?.url||`/tasks/${notice.task_id}?tab=collaboration${notice.question_id?'#q-'+notice.question_id:''}`;
    subject=`[AgentMesh] 问题已获答复 · ${taskTag}`;
    text=[`任务：${taskTag}`,
      aBody?`答复摘要：\n${aBody}`:'请进入任务「协作」页签查看回复。',
      `查看详情：${base}${aUrl}`].join('\n\n');
  } else if(String(notice.kind||'').startsWith('tuning_')) {
    const msg=String(notice.payload?.message||notice.payload?.summary||'').trim();
    const tUrl=notice.payload?.url||(notice.payload?.workflow_id?`/tuning/${notice.payload.workflow_id}`:`/tasks/${notice.task_id}`);
    const kindTitle=notice.kind==='tuning_human_escalation'?'待人工确认/裁决'
      :notice.kind==='tuning_delegation_invite'?'子任务委派邀请'
      :notice.kind==='tuning_oversight_invite'?'独立监管邀请'
      :notice.kind==='tuning_oversight_finding'?'监管批判/阻断'
      :'A2A 协作任务提醒';
    subject=`[AgentMesh] ${kindTitle} · ${taskTag}`;
    text=[`任务：${taskTag}`,
      msg?`详情：\n${msg}`:'请进入 A2A 协作任务工作台查看详情。',
      `直达工作台：${base}${tUrl}`].join('\n\n');
  } else if(notice.task_id) {
    subject=`[AgentMesh] 任务提醒 · ${taskTag}`;
    text=[`任务：${taskTag}`,'请登录团队工作台查看详情：'+base+'/tasks/'+notice.task_id].join('\n\n');
  }
  try {
    await transport.sendMail({from:smtpFrom,to:notice.email,subject,text,
      messageId:'<'+notice.id+'@team-agent-hub>'});
    return {state:'sent'};
  } catch(error) {
    return {state:error.responseCode>=500?'failed':'delivery_unknown',error:'SMTP_'+(error.responseCode||'UNKNOWN')};
  } finally { transport.close(); }
}

async function housekeeping() {
  const expired=await transaction(cx=>many(`UPDATE uploads SET state='expired' WHERE state IN('open','stored') AND expires_at<=now() RETURNING id`,[],cx));
  for(const row of expired) await unlink(objectPath(row.id)).catch(()=>{});
  for(const entry of (await readdir(objects).catch(()=>[])).filter(name=>/^[a-f0-9-]{36}\.[a-f0-9-]{36}\.part$/.test(name))) {
    const file=path.join(objects,entry);
    if(Date.now()-(await stat(file).catch(()=>({mtimeMs:Date.now()}))).mtimeMs>3600000) await unlink(file).catch(()=>{});
  }
  await transaction(async cx=>{
    await cx.query('DELETE FROM web_sessions WHERE expires_at<=now()');
    for(const due of await many(`SELECT r.id,r.task_id,r.member_id,r.update_due_at FROM runs r JOIN tasks t ON t.active_run_id=r.id
      WHERE r.released_at IS NULL AND r.update_due_at<=now() AND t.status IN('in_progress','blocked') LIMIT 100`,[],cx)) {
      await notify(cx,due.task_id,due.member_id,'update_due','update_due:'+due.id+':'+due.update_due_at.toISOString());
    }
  });
  if(memory.configured) await scheduleDeliveryRepairs(db);
  // 先留痕再自愈：这样审计里能同时看到“当时有多少未来排期”和“救回了多少”。
  await watchdog();
  await transaction(async cx=>{
    await scheduleDaily(cx);
    await scheduleResourceProbes(cx);
    await scheduleGitHubFeed(cx);
    // 时钟回拨或异常调度会把 run_after 写到很远的未来，任务会一直没人领取；
    // 超过 10 分钟的排期直接拉回现在，让它按正常节奏补跑。
    const rescued=await many(`UPDATE jobs SET run_after=now()
      WHERE state IN('pending','retry') AND run_after>now()+interval '10 minutes'
      RETURNING kind`,[],cx);
    if(rescued.length) await noteOnce(cx,'job_schedule_rescued','rescued:'+rescued.length+' kinds:'+
      [...new Set(rescued.map(row=>row.kind))].sort().join(','));
  });
}

// 同一个告警每小时最多记一条，避免本身成为噪声。
async function noteOnce(cx,action,detail) {
  const seen=await one(`SELECT 1 FROM audit WHERE action=$1 AND created_at>now()-interval '1 hour'`,[action],cx).catch(()=>null);
  if(seen) return false;
  await cx.query('INSERT INTO audit(actor,action,result) VALUES(NULL,$1,$2)',[action,detail]).catch(()=>{});
  return true;
}

// 采集停摆和排期漂移都不会自己喊出来，这里主动记一条审计，供人和巡检发现。
async function watchdog() {
  await transaction(async cx=>{
    const stale=await one(`SELECT count(*)::int n,to_char(min(health_checked_at),'MM-DD HH24:MI') oldest
      FROM resources WHERE ip_address IS NOT NULL
        AND (health_checked_at IS NULL OR health_checked_at<now()-interval '15 minutes')`,[],cx);
    if(stale?.n) await noteOnce(cx,'resource_probe_stale','stale:'+stale.n+' oldest:'+(stale.oldest||'never'));
    const skew=await one(`SELECT count(*)::int n FROM jobs
      WHERE state IN('pending','retry') AND run_after>now()+interval '1 hour'`,[],cx);
    if(skew?.n) await noteOnce(cx,'job_schedule_skew','future:'+skew.n);
  });
}

async function dailyCompilation(job) {
  try {
    const prepared=await prepareDaily(db,job);
    if(prepared.skip) return {state:'skipped'};
    if(prepared.error) return {state:'failed',error:prepared.error};
    const {output,telemetry}=await compileDaily(prepared);
    const applied=await transaction(cx=>finishDaily(cx,job,prepared,output,telemetry));
    // 定时整理出来的草稿，作者若选择自动发布就直接发出去；发布失败不影响生成。
    if(applied&&prepared.scope?.kind==='report'&&job.payload.trigger==='scheduled') {
      const saved=await one('SELECT payload FROM jobs WHERE id=$1',[job.id],db);
      const reportId=saved?.payload?.result_ids?.[0];
      if(reportId) await transaction(cx=>autoPublishScheduled(cx,reportId)).catch(error=>{
        console.error('Daily auto publish failed',error.code||error.name);
        return false;
      });
    }
    return {state:applied?'done':'skipped',...(applied?{}:{error:'DAILY_SOURCE_CHANGED',telemetry})};
  } catch(error) {
    return {state:'failed',error:String(error.code||error.name).slice(0,80),telemetry:error.modelRun};
  }
}
async function resultCompilation(job) {
  let prepared;
  try{
    prepared=await prepareResult(db,job);
    if(!prepared)return {state:'skipped',error:'RESULT_SOURCE_CHANGED'};
    if(prepared.completed)return {state:'done'};
    if(!prepared.material.sources.length){
      const applied=await transaction(cx=>finishResult(cx,job,prepared,null));
      return applied?{state:'failed',error:'RESULT_NO_READABLE_DATA'}:{state:'skipped',error:'RESULT_SOURCE_CHANGED'};
    }
    const {output,telemetry}=await compileDaily({scope:{kind:'result'},actor:prepared.actor,material:prepared.material});
    const applied=await transaction(cx=>finishResult(cx,job,prepared,output));
    return {state:applied?'done':'skipped',error:applied?null:'RESULT_SOURCE_CHANGED',telemetry};
  }catch(error){
    if(prepared&&!prepared.completed)await transaction(cx=>finishResult(cx,job,prepared,null)).catch(()=>{});
    return {state:'failed',error:String(error.code||error.name).slice(0,80),telemetry:error.modelRun};
  }
}
const handlers={derive,retain,forget,org_retain:processOrganizationIndex,org_forget:processOrganizationIndex,delivery_reconcile:deliveryReconcile,email:mail,
  report_synthesize:()=>({state:'skipped'}),daily_compilation:dailyCompilation,
  result_compile:resultCompilation,agent_provision:provisionAgent,
  checkpoint_localize:job=>localizeCheckpointJob(db,job),
  github_sync:job=>syncGitHub(db,job.payload.repository,shutdown.signal),
  github_feed:job=>syncGitHubFeed(db,job.payload.repository),
  resource_probe:async job=>{
    const result=await probeOne(db,job.payload.resource_id);
    const error=result.state==='unreachable'?'RESOURCE_UNREACHABLE':result.state==='unknown'?'RESOURCE_PROBE_UNPARSED':null;
    return {state:result.state==='skipped'?'skipped':'done',...(error?{error}:{})};
  },
  knowledge_preview:job=>renderKnowledgePreview(db,job)};
async function handle(job) {
  let result;
  try {
    result=handlers[job.kind]?await handlers[job.kind](job):{state:'failed',error:'UNSUPPORTED_JOB'};
  } catch(error) {
    const code=error.code||error.name;
    const delay=Math.min(900,20*2**Math.min(job.attempts,6));
    result={state:'retry',delay,error:String(code).slice(0,80)};
    if(job.kind==='retain'&&job.payload.knowledge_id) await db.query(`UPDATE knowledge SET index_state='pending'
      WHERE id=$1 AND generation=$2 AND state<>'withdrawn'`,[job.payload.knowledge_id,job.payload.generation]);
    console.error('Job delayed',job.kind,code);
  }
  await transaction(async cx=>{
    const saved=await one(`UPDATE jobs SET state=$2,locked_until=NULL,error=$3,run_after=now()+$4::int*interval '1 second',
      payload=CASE WHEN $6::jsonb IS NULL THEN payload ELSE payload||jsonb_build_object('model_run',$6::jsonb) END,
      finished_at=CASE WHEN $2='retry' THEN NULL ELSE now() END WHERE id=$1 AND attempts=$5 AND state='working' RETURNING id`,
    [job.id,result.state,result.error||null,result.delay||0,job.attempts,result.telemetry?json(result.telemetry):null],cx);
    if(saved) await recordMemoryJob(cx,job,result);
  });
}

console.log('Team Agent Hub worker listening for durable jobs');
async function runLane(lane) {
  // 巡检节流用单调时钟：系统时间被回拨时 Date.now() 会倒退，按它节流会让巡检停摆几个小时
  // （2026-12-11 时钟回拨后采集因此停了 7 小时）。monotonic 不受系统时钟影响。
  let upkeep=0;
  while(!shutdown.signal.aborted) {
    try {
      if(lane==='tuning_dispatch') {
        const worked=await runTuningDispatchCycle(shutdown.signal);
        if(worked) continue;
        if(monotonic()>upkeep) {upkeep=monotonic()+20000; await syncLiveAsyncSessionsCycle();}
      } else {
        if(lane==='upkeep'&&monotonic()>upkeep) {upkeep=monotonic()+60000; await housekeeping();}
        if(lane==='github_sync'&&monotonic()>upkeep) {upkeep=monotonic()+60000; await scheduleGitHubSync(db);}
        const work=await claim(lane);
        if(work) {await handle(work); continue;}
      }
    } catch(error) { console.error('Worker cycle',error.code||error.name); }
    try {await sleep(2000,undefined,{signal:shutdown.signal});}
    catch(error) {if(error.name!=='AbortError') throw error;}
  }
}
try {await Promise.all(['upkeep','daily_compilation','knowledge_preview','checkpoint_localize','github_sync','github_feed','resource_probe','result_compile','agent_provision','tuning_dispatch'].map(runLane));}
finally {await db.end();}
