import { randomUUID } from 'node:crypto';
import { json, many, one } from '../database/index.js';
import { bindingAccess, credentialFree, displayStatus, mayWrite, project, projects, projectRoles, taskAccess, visibleTask } from './access.js';
import { ensure, forbid, hidden } from './errors.js';
import { event, job, notify } from './journal.js';
import { checkArtifactRefs, docSave, artifactList } from './artifacts.js';
import { recordGitCommits, taskGitCommits } from './repositories.js';
import { checkpointArchive, deliveryManifest } from './delivery.js';
import { checkpointBody, queueCheckpointLocalization } from './checkpoint-language.js';
import { canReadCompiled } from './knowledge.js';
import { taskCreationForm, workflow } from '../contracts/index.js';
import workPolicy from '../contracts/work-policy.json' with {type:'json'};

export const templates = {
  general:{label:'通用任务',criteria:['验证目标结果并提供可查证的成果']},
  deployment:{label:'模型部署',criteria:['记录模型、镜像、依赖和启动命令','提供健康与回归验证，记录回滚方式']},
  benchmark:{label:'性能基线',criteria:['记录卡型、版本、压测配置与负载','提供原始输出、指标和对照条件']},
  accuracy:{label:'精度回归',criteria:['记录数据、样本数、评测口径与版本','提供可复核原始结果与异常样本']},
  incident:{label:'故障排查',criteria:['归档复现条件和脱敏证据','验证恢复结果并记录遗留风险']},
  handoff:{label:'技术交接',criteria:['归档已验证结果、产物和剩余问题','接收者核对目标、资源状态和下一步']},
};
const taskClosed = status => ['done','cancelled'].includes(status);
const shortTask = ({rank, personal, legacy_private_project_id, ...task}) => task;
export const canManageTask = (actor,task) => actor.role!=='viewer'&&task.rank>=2&&
  (task.rank>=4||task.owner_id===actor.id||task.assignee_id===actor.id);
const canReopenReview = (actor,task) => task.status==='in_review'&&Boolean(task.active_run_id)&&canManageTask(actor,task);
function cleanContinuation(value) {
  credentialFree(value.collaboration);
  for(const field of Object.values(value.execution_context??{})) credentialFree(field);
}
const cleanCheckpoint = value => {
  credentialFree(value.summary); credentialFree(value.stage);
  ensure(!value.summary.includes('\0'),'INVALID_INPUT','摘要包含无效控制字符',400);
  for(const line of [...value.decisions,...value.blockers,...value.next_actions]) credentialFree(line);
  cleanContinuation(value);
  if(value.turn) {
    credentialFree(value.turn.task_point);
    credentialFree(value.turn.goal_ref);
  }
};
const writeResult = (taskId,data,bindingId) => ({task_id:taskId,data,operation_binding_id:bindingId});

const projectOption = (actor,p) => ({
  id:p.id,name:p.name,personal:p.personal,owner_id:p.owner_id,goal_hint:p.goal.slice(0,160),
  can_create_task:actor.role!=='viewer'&&p.rank>=2,
});
const normalizeName = name => name.normalize('NFKC').toLowerCase().trim();

export async function projectList(cx,actor,input) {
  const options=(await projects(cx,actor)).map(p=>projectOption(actor,p));
  const team=options.filter(p=>!p.personal&&p.can_create_task);
  const keyword=normalizeName(input.query??'');
  return {
    projects:options.filter(p=>normalizeName(p.name).includes(keyword)),
    writable_team_count:team.length,
    default_team_project:team.length===1?team[0]:null,
    task_form:taskCreationForm,
    next:team.length===0?'暂无可创建任务的团队项目，请联系项目维护者授权。':
      '使用项目名称供用户确认。task_create 可传 project_name 或项目列表返回的 project_id。',
  };
}

export async function orgContext(cx,actor,input) {
  const catalog=await projects(cx,actor);
  const selected=input.project_id&&catalog.find(p=>p.id===input.project_id.toLowerCase());
  const allowed=(selected?[selected]:catalog).map(p=>({...p,...projectOption(actor,p)}));
  const queue=await taskSearch(cx,actor,{filters:{mine:true},limit:6});
  const claimable=await taskSearch(cx,actor,{filters:{claimable:true,project_id:selected?.id},limit:12});
  const pendingHandoffs=await many(`SELECT h.id,h.task_id,h.from_member,h.created_at,
    t.title,t.number,t.version AS task_version
    FROM handoffs h JOIN tasks t ON t.id=h.task_id JOIN (${projectRoles}) a ON a.project_id=t.project_id
    JOIN bindings b ON b.id=h.binding_id AND b.state<>'revoked'
    WHERE ${visibleTask} AND h.to_member=$1 AND h.state='pending' AND h.run_id=t.active_run_id
    AND ($2::uuid IS NULL OR t.project_id=$2)
    ORDER BY h.created_at DESC,h.id DESC LIMIT 20`,[actor.id,selected?.id??null],cx);
  return {member:{id:actor.id,name:actor.name,role:actor.role},projects:allowed,
    claimable_tasks:claimable.items.map(t=>({id:t.id,number:t.number,title:t.title,project_id:t.project_id,
      project_name:t.project_name,status:t.status,assignee_id:t.assignee_id,version:t.version})),
    claimable_next_cursor:claimable.next_cursor,
    tasks:queue.items,pending_handoffs:pendingHandoffs,workflow_version:'1.1',instructions:workflow,templates,
    project_filter:input.project_id?(selected?'matched':'unavailable'):null,
    next:input.project_id&&!selected?'项目筛选未匹配可访问项目，已返回有权查看的项目。按项目名称选择。':
      '查可领取的新任务读 claimable_tasks。tasks 是日常本人相关任务列表。创建任务可用 project_list 按名称选择项目。查询不会关联当前会话。'};
}

const taskSearchScope=`${visibleTask} AND ($2::uuid IS NULL OR t.project_id=$2)
    AND ($3::text='' OR strpos(lower(concat_ws(' ',t.title,t.goal,'TASK-'||t.number)),lower($3))>0)
    AND (NOT $4::boolean OR $1 IN(t.owner_id,t.assignee_id,t.reviewer_id))`;

export async function myTaskStatusCounts(cx,actor,input) {
  const rows=await many(`SELECT t.status,count(*)::int AS count
    FROM tasks t JOIN (${projectRoles}) a ON a.project_id=t.project_id
    WHERE ${taskSearchScope} GROUP BY t.status`,[actor.id,input.project_id??null,input.q??'',true],cx);
  return {counts:Object.fromEntries(rows.map(row=>[row.status,row.count]))};
}

export async function taskSearch(cx,actor,input) {
  const f=input.filters || {};
  const canClaim=`($8::boolean AND a.rank>=2 AND t.status='ready' AND t.active_run_id IS NULL
    AND (t.assignee_id IS NULL OR t.assignee_id=$1))`;
  const rows=await many(`SELECT t.id,t.number,t.title,t.goal,t.status,t.visibility,t.version,t.epoch,t.assignee_id,t.reviewer_id,
    t.owner_id,t.active_run_id,t.updated_at,p.name AS project_name,t.project_id,m.name AS assignee_name,${canClaim} AS can_claim,
    CASE WHEN origin.personal AND t.owner_id=$1 THEN 4 ELSE a.rank END AS rank,
    r.stage,r.reported_state,r.last_reported_at,r.update_due_at,r.created_at AS run_started_at,${displayStatus} AS recent_summary,
    (SELECT count(*)::int FROM artifact_versions v LEFT JOIN bindings b ON b.id=v.binding_id
      WHERE v.task_id=t.id AND b.state IS DISTINCT FROM 'revoked') AS artifacts
    FROM tasks t JOIN projects p ON p.id=t.project_id JOIN (${projectRoles}) a ON a.project_id=p.id
    LEFT JOIN members m ON m.id=t.assignee_id LEFT JOIN runs r ON r.id=t.active_run_id
    LEFT JOIN projects origin ON origin.id=t.legacy_private_project_id
    WHERE ${taskSearchScope} AND ($5::text IS NULL OR t.status=$5)
    AND (NOT $9::boolean OR ${canClaim})
    AND ($10::text IS NULL OR ($10='none' AND t.assignee_id IS NULL) OR t.assignee_id=$10)
    AND ($6::bigint IS NULL OR t.number<$6) ORDER BY t.number DESC LIMIT $7`,
    [actor.id,f.project_id ?? null,input.query ?? '',Boolean(f.mine),f.status ?? null,input.cursor ?? null,input.limit+1,
      actor.role!=='viewer',Boolean(f.claimable),f.assignee ?? null],cx);
  const items=rows.slice(0,input.limit).map(row=>({...shortTask(row),can_reopen_review:canReopenReview(actor,row)}));
  return {items,next_cursor:rows.length>input.limit ? items.at(-1).number : null};
}

export async function taskGet(cx,actor,input) {
  const task=await taskAccess(cx,actor,input.task_id);
  const sections=new Set(input.sections || ['overview','progress','runs','artifacts','collaboration','knowledge','sharing','submissions','repositories','capsule']);
  const data={task:shortTask(task),permissions:{write:actor.role!=='viewer' && task.rank>=2,maintain:task.rank>=4,
    review:canReview(actor,task),reopen_review:canReopenReview(actor,task)}};
  const includes=k=>sections.has(k)||sections.has('capsule');
  if(includes('progress')) data.checkpoints=await many(`SELECT c.id,${checkpointBody('c')} AS body,c.epoch,c.run_id,c.member_id,c.created_at,c.source,m.name AS member_name
    FROM checkpoints c JOIN bindings b ON b.id=c.binding_id AND b.state<>'revoked' JOIN members m ON m.id=c.member_id
    WHERE c.task_id=$1 ORDER BY c.created_at DESC,c.id DESC LIMIT 30`,[task.id],cx);
  if(includes('runs')) data.runs=await many(`SELECT r.*,m.name AS member_name
    FROM runs r JOIN members m ON m.id=r.member_id WHERE r.task_id=$1 ORDER BY r.epoch DESC LIMIT 25`,[task.id],cx);
  if(includes('artifacts')) data.artifacts=await artifactList(cx,task.id);
  if(includes('repositories')) data.git_commits=await taskGitCommits(cx,task.id);
  if(includes('collaboration')) {
    data.questions=await many('SELECT q.*,m.name AS author_name FROM questions q JOIN members m ON m.id=q.author_id WHERE task_id=$1 ORDER BY created_at DESC LIMIT 80',[task.id],cx);
    data.handoffs=await many(`SELECT h.id,h.from_member,h.to_member,h.state,h.created_at,h.reconciled,
      CASE WHEN b.state<>'revoked' THEN h.capsule ELSE NULL END AS capsule
      FROM handoffs h JOIN bindings b ON b.id=h.binding_id WHERE h.task_id=$1 ORDER BY h.created_at DESC LIMIT 20`,[task.id],cx);
  }
  if(sections.has('sharing')) data.bindings=await many(`SELECT id,work_session_id,member_id,generation,policy,policy_version,assurance,state,created_at,revoked_at
    FROM bindings WHERE task_id=$1 AND (member_id=$2 OR $3::boolean) ORDER BY created_at DESC LIMIT 40`,[task.id,actor.id,task.rank>=4],cx);
  if(sections.has('knowledge')) {
    data.knowledge=[];
    const knowledge=await many(`SELECT k.id,k.title,k.kind,k.state,k.visibility,k.index_state,k.member_id,k.daily_sources
    FROM knowledge k LEFT JOIN bindings b ON b.id=k.binding_id
    WHERE k.task_id=$1 AND b.state IS DISTINCT FROM 'revoked' AND k.state<>'withdrawn'
    AND (k.member_id=$2 OR (k.visibility='task' AND (k.state='published' OR $3::boolean)))
    AND (NOT $4::boolean OR k.checkpoint_id IS NULL OR k.state='published')
    ORDER BY k.created_at DESC LIMIT 30`,[task.id,actor.id,actor.role!=='viewer'&&task.rank>=3,actor.source==='web'],cx);
    for(const {daily_sources,...row} of knowledge) {
      if(await canReadCompiled(cx,{...row,daily_sources})) data.knowledge.push(row);
    }
  }
  if(sections.has('submissions')) data.submissions=await many(`SELECT s.id,s.task_version,s.epoch,s.member_id,s.created_at,
    CASE WHEN EXISTS(SELECT 1 FROM artifact_versions v JOIN bindings vb ON vb.id=v.binding_id AND vb.state='revoked'
      WHERE v.id::text IN (SELECT item->>'id' FROM jsonb_array_elements(s.snapshot->'artifact_versions') item))
      THEN jsonb_build_object('summary','本提交引用的部分证据已撤回。') ELSE s.snapshot END AS snapshot,
    r.decision,r.note,r.created_at AS review_at,r.member_id AS reviewer
    FROM submissions s JOIN bindings b ON b.id=s.binding_id AND b.state<>'revoked'
    LEFT JOIN reviews r ON r.submission_id=s.id
    WHERE s.task_id=$1 ORDER BY s.created_at DESC LIMIT 12`,[task.id],cx);
  if(sections.has('capsule')) {
    const recent=data.checkpoints[0];
    data.capsule={schema_version:1,task_id:task.id,capsule_version:task.version,goal:task.goal,constraints:task.constraints,
      acceptance:task.acceptance,latest_checkpoint:recent ?? null,
      next_actions:recent?.body?.next_actions ?? [],open_questions:(data.questions || []).filter(q=>q.kind==='question'&&!q.answer),
      artifact_versions:data.artifacts.map(v=>({id:v.id,filename:v.filename,sha256:v.sha256,kind:v.kind})),
      git_commits:data.git_commits.slice(0,12),
      notes:'任务材料来自已提交的工作摘要和成果。运行状态由执行者上报。'};
  }
  return data;
}

async function assignable(cx,memberId,projectId) {
  if(!memberId) return;
  const member=await one(`SELECT m.id,m.role,p.rank FROM members m JOIN (${projectRoles}) p ON p.project_id=$2
    WHERE m.id=$1 AND m.active`,[memberId,projectId],cx);
  if(!member) throw hidden();
  return member;
}

export async function taskCreate(cx,actor,input) {
  ensure(['project','restricted'].includes(input.visibility),'INVALID_VISIBILITY','工作台仅接收团队任务',400);
  let projectId=input.project_id;
  if(!projectId||input.project_name) {
    const options=(await projects(cx,actor)).map(p=>projectOption(actor,p)).filter(p=>p.can_create_task);
    const name=input.project_name&&normalizeName(input.project_name);
    const candidates=name?options.filter(p=>normalizeName(p.name)===name):options;
    const details={projects:candidates.length?candidates:options};
    if(projectId) {
      ensure(candidates.some(p=>p.id===projectId.toLowerCase()),'PROJECT_UNAVAILABLE',
        '指定的项目名称与 ID 未匹配可创建任务的项目，请重新选择。',409,details);
    } else {
      ensure(candidates.length>0,name?'PROJECT_UNAVAILABLE':'NO_WRITABLE_PROJECT',
        name?'该名称未匹配可创建任务的项目，请从授权项目中选择。':'没有可用于此范围的项目，请联系项目维护者授权。',409,details);
      ensure(candidates.length===1,'PROJECT_SELECTION_REQUIRED','有多个可选项目，请按名称确认任务归属。同名时按项目负责人和目标展示候选项。',409,details);
      projectId=candidates[0].id;
    }
  }
  const p=await project(cx,actor,projectId,true);
  ensure(!p.personal,'PROJECT_UNAVAILABLE','请选择有权访问的团队项目',409);
  ensure(input.visibility!=='restricted'||[input.assignee_id,input.reviewer_id,...input.allowed_members]
    .some(member=>member&&member!==actor.id),'INVALID_VISIBILITY','指定成员任务至少需要一位其他成员',400);
  ensure(input.visibility==='restricted'||input.allowed_members.length===0,'INVALID_VISIBILITY','指定成员仅用于受限任务',400);
  if(input.assignee_id) {
    const member=await assignable(cx,input.assignee_id,p.id);
    mayWrite(member,member.rank);
  }
  if(input.reviewer_id) {
    const member=await assignable(cx,input.reviewer_id,p.id);
    mayWrite(member,member.rank);
  }
  for(const member of new Set(input.allowed_members)) await assignable(cx,member,p.id);
  const acceptance=input.acceptance.map(description=>({id:randomUUID(),description:credentialFree(description)}));
  for(const line of input.constraints) credentialFree(line);
  const task=await one(`INSERT INTO tasks(project_id,title,goal,owner_id,assignee_id,reviewer_id,acceptance,constraints,visibility,status,template,sharing_intent)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'ready',$10,$11) RETURNING *`,
    [p.id,credentialFree(input.title),credentialFree(input.goal),actor.id,input.assignee_id ?? null,input.reviewer_id ?? null,
      json(acceptance),json(input.constraints),input.visibility,input.template,input.sharing_intent],cx);
  if(task.visibility==='restricted') for(const member of new Set(input.allowed_members)) await cx.query('INSERT INTO task_grants VALUES($1,$2)',[task.id,member]);
  await event(cx,actor,'task_created',task.id);
  const binding=await createWorkBinding(cx,actor,task.id,credentialFree(input.native_session_ref)??null);
  if(task.assignee_id && task.assignee_id!==actor.id) await notify(cx,task.id,task.assignee_id,'assigned','assigned:'+task.id+':1');
  return writeResult(task.id,{task,binding,project:{id:p.id,name:p.name},next:'任务待领取，已为创建者建立标准工作关联。要开始执行，按用户要求调用 task_claim。'});
}

const bindingAssurance=actor=>actor.source==='web'?'web_confirmed':'agent_attested';

async function createWorkBinding(cx,actor,taskId,nativeRef) {
  const assurance=bindingAssurance(actor);
  const row=await one(`INSERT INTO bindings(task_id,member_id,native_session_ref,policy,policy_version,assurance)
    VALUES($1,$2,$3,$4,'1.1',$5) RETURNING *`,[taskId,actor.id,nativeRef,json(workPolicy),assurance],cx);
  await event(cx,actor,'binding_confirmed',taskId,{generation:row.generation,assurance},row.id);
  return row;
}

async function applyWorkPolicy(cx,actor,old,nativeRef) {
  const assurance=bindingAssurance(actor);
  const row=await one(`UPDATE bindings SET policy=$2,generation=generation+1,state='active',ended_at=NULL,assurance=$3,
    native_session_ref=COALESCE(native_session_ref,$4) WHERE id=$1 RETURNING *`,[old.id,json(workPolicy),assurance,nativeRef],cx);
  await event(cx,actor,'binding_confirmed',row.task_id,{generation:row.generation,assurance},row.id);
  return row;
}

async function participationBinding(cx,actor,taskId,input) {
  const nativeRef=credentialFree(input.native_session_ref)??null;
  const binding=input.binding_id?await bindingAccess(cx,actor,input.binding_id,taskId,{lock:true}):
    await one(`SELECT * FROM bindings WHERE task_id=$1 AND member_id=$2 AND state='active'
      AND native_session_ref IS NOT DISTINCT FROM $3 ORDER BY created_at DESC,id DESC LIMIT 1 FOR UPDATE`,[taskId,actor.id,nativeRef],cx);
  if(!binding) return createWorkBinding(cx,actor,taskId,nativeRef);
  ensure(!nativeRef||!binding.native_session_ref||binding.native_session_ref===nativeRef,'SESSION_MISMATCH','请使用当前会话的关联，或单独传原生会话标识',409);
  const standard=Object.entries(workPolicy).every(([key,value])=>binding.policy[key]===value);
  return standard&&(!nativeRef||binding.native_session_ref)?binding:applyWorkPolicy(cx,actor,binding,nativeRef);
}

export async function sessionAttach(cx,actor,input) {
  const task=await taskAccess(cx,actor,input.task_id,{write:true,lock:true});
  ensure(!taskClosed(task.status),'TASK_CLOSED','任务已关闭');
  ensure(!task.personal || task.owner_id===actor.id,'FORBIDDEN','无权关联个人项目',403);
  const nativeRef=credentialFree(input.native_session_ref)??null;
  let row;
  if(input.existing_binding_id) {
    const old=await bindingAccess(cx,actor,input.existing_binding_id,task.id,{active:false,lock:true});
    ensure(old.state!=='revoked','CONSENT_REVOKED','已撤回的关联需重新授权并建立新关联');
    ensure(input.expected_generation===old.generation,'VERSION_CONFLICT','共享设置版本已变化',409,{current_generation:old.generation});
    ensure(!nativeRef||!old.native_session_ref||nativeRef===old.native_session_ref,
      'SESSION_MISMATCH','请为新的会话建立自己的任务关联',409);
    row=await applyWorkPolicy(cx,actor,old,nativeRef);
  } else {
    row=nativeRef?await participationBinding(cx,actor,task.id,{native_session_ref:nativeRef}):await createWorkBinding(cx,actor,task.id,null);
  }
  return writeResult(task.id,{binding:row,task_version:task.version,next:'用 task_claim 认领，或 run_join 接续已有工作。'},row.id);
}

export async function sessionStatus(cx,actor,input) {
  if(input.native_session_ref&&!input.binding_id) {
    const bindings=await many(`SELECT b.id,b.work_session_id,b.generation,b.task_id,b.policy,
      CASE WHEN t.visibility='private' THEN 'personal' ELSE 'team' END AS scope,
      t.version AS task_version,t.active_run_id AS run_id,t.epoch,t.title,t.number AS task_number,t.status AS task_status,
      coalesce(rb.role='reporter' AND r.member_id=$1 AND r.released_at IS NULL AND a.rank>=2
        AND t.status IN('in_progress','blocked') AND $4::boolean,false) AS can_report,
      CASE WHEN c.id IS NULL THEN NULL ELSE jsonb_build_object('id',c.id,'created_at',c.created_at,
        'summary',c.body->>'summary','next_actions',c.body->'next_actions') END AS latest_checkpoint
      FROM bindings b JOIN tasks t ON t.id=b.task_id JOIN (${projectRoles}) a ON a.project_id=t.project_id
      LEFT JOIN runs r ON r.id=t.active_run_id
      LEFT JOIN run_bindings rb ON rb.run_id=r.id AND rb.binding_id=b.id
      LEFT JOIN LATERAL (SELECT cp.id,${checkpointBody('cp')} AS body,cp.created_at FROM checkpoints cp
        JOIN bindings cb ON cb.id=cp.binding_id AND cb.state<>'revoked'
        WHERE cp.task_id=t.id ORDER BY cp.created_at DESC,cp.id DESC LIMIT 1) c ON true
      WHERE ${visibleTask} AND b.member_id=$1 AND b.native_session_ref=$2 AND b.state='active'
      AND ($3::uuid IS NULL OR b.task_id=$3)
      ORDER BY b.created_at DESC,b.id DESC LIMIT 20`,
      [actor.id,credentialFree(input.native_session_ref),input.task_id??null,actor.role!=='viewer'],cx);
    return {linked:bindings.length>0,bindings,member_id:actor.id};
  }
  if(input.binding_id) {
    const binding=await bindingAccess(cx,actor,input.binding_id,input.task_id,{active:false});
    const task=await taskAccess(cx,actor,binding.task_id);
    if(input.native_session_ref&&binding.native_session_ref!==credentialFree(input.native_session_ref)) throw hidden();
    const latest=binding.state!=='revoked' ? await one(`SELECT id,${checkpointBody('c')} AS body,created_at FROM checkpoints c
      WHERE task_id=$1 AND binding_id=$2 ORDER BY created_at DESC LIMIT 1`,[task.id,binding.id],cx) : null;
    return {binding,task_version:task.version,run_id:task.active_run_id,epoch:task.epoch,latest_checkpoint:latest ?? null};
  }
  const task=await taskAccess(cx,actor,input.task_id);
  return {task_version:task.version,run_id:task.active_run_id,epoch:task.epoch,
    bindings:await many('SELECT id,work_session_id,generation,policy,state,created_at FROM bindings WHERE task_id=$1 AND member_id=$2 ORDER BY created_at DESC LIMIT 20',[task.id,actor.id],cx)};
}

export function expectVersion(task, version) {
  ensure(task.version===version,'VERSION_CONFLICT','任务已更新，请读取最新版本',409,{current_version:task.version});
}

async function openRun(cx,actor,task,binding) {
  const epoch=task.epoch+1;
  const run=await one(`INSERT INTO runs(task_id,binding_id,member_id,epoch,source) VALUES($1,$2,$3,$4,$5) RETURNING *`,
    [task.id,binding.id,actor.id,epoch,actor.source],cx);
  await cx.query("INSERT INTO run_bindings VALUES ($1,$2,$3,'reporter')",[task.id,run.id,binding.id]);
  await cx.query("UPDATE tasks SET active_run_id=$2,assignee_id=$3,epoch=$4,status='in_progress',version=version+1,updated_at=now() WHERE id=$1",
    [task.id,run.id,actor.id,epoch]);
  return run;
}

export async function taskClaim(cx,actor,input) {
  const task=await taskAccess(cx,actor,input.task_id,{write:true,lock:true});
  ensure(!task.active_run_id,'CLAIM_CONFLICT','任务已有主执行责任人');
  expectVersion(task,input.expected_version);
  ensure(task.status==='ready','INVALID_STATE','仅待领取任务可认领');
  ensure(!task.assignee_id||task.assignee_id===actor.id,'FORBIDDEN','任务已指派给其他成员',403);
  const binding=await participationBinding(cx,actor,task.id,input);
  const run=await openRun(cx,actor,task,binding);
  await event(cx,actor,'task_claimed',task.id,{run_id:run.id,epoch:run.epoch},binding.id);
  return writeResult(task.id,{binding,run,task_version:task.version+1},binding.id);
}

function activeGuard(task,run,epoch) {
  ensure(run && task.active_run_id===run.id && run.epoch===epoch && !run.released_at,'STALE_EPOCH','执行责任已变化，请读取任务当前阶段');
}

export async function checkRun(cx,actor,task,runId,bindingId,epoch) {
  const run=await one('SELECT * FROM runs WHERE id=$1 AND task_id=$2',[runId,task.id],cx);
  activeGuard(task,run,epoch ?? task.epoch);
  const editor=await one("SELECT 1 FROM run_bindings WHERE run_id=$1 AND binding_id=$2 AND role='reporter'",[runId,bindingId],cx);
  ensure(run.member_id===actor.id&&editor,'FORBIDDEN','只有当前主执行者的报告关联可上报',403);
  ensure(['in_progress','blocked'].includes(task.status),'INVALID_STATE','当前阶段不接受执行报告');
  return run;
}
export async function runJoin(cx,actor,input) {
  const run=await one('SELECT * FROM runs WHERE id=$1',[input.run_id],cx);
  if(!run) throw hidden();
  const task=await taskAccess(cx,actor,run.task_id,{lock:true});
  activeGuard(task,run,input.expected_epoch);
  ensure(['in_progress','blocked'].includes(task.status),'INVALID_STATE','当前阶段不可接续执行');
  const role=run.member_id===actor.id && actor.role!=='viewer' && task.rank>=2 && input.requested_role==='reporter'?'reporter':'observer';
  ensure(input.binding_id||(role==='reporter'&&actor.source==='mcp'),
    'FORBIDDEN','只有当前执行人的 Agent 可以在接续时自动关联会话',403);
  const binding=input.binding_id?await bindingAccess(cx,actor,input.binding_id,task.id,{lock:true}):
    input.native_session_ref?await participationBinding(cx,actor,task.id,input):await createWorkBinding(cx,actor,task.id,null);
  if(input.binding_id&&input.native_session_ref)
    ensure(binding.native_session_ref===credentialFree(input.native_session_ref),'SESSION_MISMATCH','会话标识与该关联不一致',409);
  if(role==='reporter') {
    const previous=await many(`SELECT rb.binding_id,old.assurance,old.native_session_ref,old.state
      FROM run_bindings rb JOIN bindings old ON old.id=rb.binding_id
      WHERE rb.run_id=$1 AND rb.binding_id<>$2 AND rb.role='reporter' AND old.member_id=$3`,[run.id,binding.id,actor.id],cx);
    if(previous.length||input.replace_binding_id) {
      const old=previous[0];
      const webClaim=actor.source==='mcp'&&binding.assurance==='agent_attested'&&run.source==='web'&&
        !input.replace_binding_id&&previous.length===1&&old.binding_id===run.binding_id&&
        old.assurance==='web_confirmed'&&!old.native_session_ref&&old.state==='active';
      ensure(webClaim||(input.reconciled===true&&previous.some(row=>row.binding_id===input.replace_binding_id)),'REPORTER_TRANSFER_REQUIRED',
        '请核对旧会话及远端作业后明确接管上报',409,{previous_binding_ids:previous.map(row=>row.binding_id)});
      await cx.query("UPDATE run_bindings SET role='observer' WHERE run_id=$1 AND binding_id=ANY($2::uuid[])",
        [run.id,previous.map(row=>row.binding_id)]);
      await event(cx,actor,'run_reporter_transferred',task.id,{run_id:run.id,epoch:run.epoch,
        previous_binding_ids:previous.map(row=>row.binding_id)},binding.id);
    }
  } else ensure(!input.replace_binding_id,'FORBIDDEN','仅当前执行人可以转移上报关联',403);
  const joined=await one(`INSERT INTO run_bindings VALUES($1,$2,$3,$4) ON CONFLICT(run_id,binding_id)
    DO UPDATE SET role=CASE WHEN run_bindings.role='reporter' THEN 'reporter' ELSE EXCLUDED.role END RETURNING role`,
    [task.id,run.id,binding.id,role],cx);
  return writeResult(task.id,{task_id:task.id,binding,run_id:run.id,epoch:run.epoch,role:joined.role},binding.id);
}

export async function runReport(cx,actor,input) {
  const run=await one('SELECT task_id FROM runs WHERE id=$1',[input.run_id],cx);
  if(!run) throw hidden();
  const task=await taskAccess(cx,actor,run.task_id,{write:true,lock:true});
  const binding=await bindingAccess(cx,actor,input.binding_id,task.id,{lock:true});
  const currentRun=await checkRun(cx,actor,task,input.run_id,binding.id,input.epoch);
  ensure(input.expected_generation===undefined||input.expected_generation===binding.generation,
    'STALE_BINDING','会话授权已变更，旧摘要不能自动补传',409);
  const report=input.preserve_state?{...input.checkpoint,
    reported_state:currentRun.reported_state==='created'?'working':currentRun.reported_state,
  }:input.checkpoint;
  cleanCheckpoint(report);
  ensure(input.selected_documents.reduce((size,doc)=>size+Buffer.byteLength(doc.content,'utf8'),0)<=65536,
    'PAYLOAD_TOO_LARGE','附带文档总字节数超过 64 KiB',413);
  await checkArtifactRefs(cx,task.id,report.evidence_refs);
  if(report.kind==='correction') {
    const old=await one(`SELECT 1 FROM checkpoints c JOIN bindings b ON b.id=c.binding_id AND b.state<>'revoked'
      WHERE c.id=$1 AND c.task_id=$2`,[report.corrects_checkpoint_id ?? null,task.id],cx);
    ensure(old,'INVALID_REFERENCE','请选择当前任务中可见的更正对象',400);
  }
  if(input.selected_documents.length||input.git_commits?.length)
    ensure(binding.policy.allow_selected_artifacts,'CONSENT_REQUIRED','当前关联未授权提交产物或代码版本');
  const manifest=deliveryManifest(report,input,binding);
  const checkpoint=await one(`INSERT INTO checkpoints(task_id,run_id,binding_id,binding_generation,member_id,epoch,body,use_policy,source,delivery_manifest)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id,created_at`,
    [task.id,input.run_id,binding.id,binding.generation,actor.id,input.epoch,json(report),json(binding.policy),actor.source,manifest?json(manifest):null],cx);
  const artifacts=[];
  for(const doc of input.selected_documents) artifacts.push(await docSave(cx,actor,task,binding,input.run_id,doc,checkpoint.id));
  if(manifest?.archive) artifacts.push(await docSave(cx,actor,task,binding,input.run_id,checkpointArchive(report),checkpoint.id));
  const commits=await recordGitCommits(cx,actor,task,input.git_commits,binding);
  await cx.query(`UPDATE runs SET reported_state=$2,stage=$3,last_reported_at=now(),update_due_at=$4 WHERE id=$1`,
    [input.run_id,report.reported_state,report.stage,report.update_due_at ?? null]);
  const blocked=input.preserve_state?task.status==='blocked':report.kind==='blocked'||
    ['paused','waiting_input','waiting_resource','waiting_external','failed'].includes(report.reported_state);
  await cx.query('UPDATE tasks SET status=$2,version=version+1,updated_at=now() WHERE id=$1',[task.id,blocked?'blocked':'in_progress']);
  await event(cx,actor,'run_reported',task.id,{run_id:input.run_id,epoch:input.epoch,checkpoint_id:checkpoint.id},binding.id);
  if(binding.policy.allow_wiki_derivation||binding.policy.allow_memory_derivation) await job(cx,'derive','checkpoint:'+checkpoint.id,{checkpoint_id:checkpoint.id});
  const localizationQueued=await queueCheckpointLocalization(cx,task,binding,checkpoint,report);
  // 暂停/阻塞的任务每次检查点都会命中这里；按「任务+日期」去重，避免同一件事反复提醒。
  if(blocked&&!input.preserve_state) await notify(cx,task.id,task.owner_id,'blocker',
    'blocker:'+task.id+':'+new Intl.DateTimeFormat('sv-SE',{timeZone:process.env.HUB_TIMEZONE||'Asia/Shanghai',
      year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()));
  return writeResult(task.id,{checkpoint,artifacts,git_commits:commits,task_version:task.version+1,
    ...(localizationQueued?{checkpoint_localization:'queued'}:{}),next:'保留最新任务版本。达到全部验收条件后才提交审核。'});
}

export async function taskSubmit(cx,actor,input) {
  const task=await taskAccess(cx,actor,input.task_id,{write:true,lock:true});
  const binding=await bindingAccess(cx,actor,input.binding_id,task.id,{lock:true});
  await checkRun(cx,actor,task,input.run_id,input.binding_id,input.epoch);
  expectVersion(task,input.expected_version);
  for (const value of [input.summary,input.environment,input.source_revision,...input.limitations,...input.next_actions]) credentialFree(value);
  const ids=new Set(input.acceptance_results.map(row=>row.criterion_id));
  ensure(ids.size===task.acceptance.length && ids.size===input.acceptance_results.length && task.acceptance.every(c=>ids.has(c.id)),
    'MISSING_ACCEPTANCE','请逐条填写当前任务的验收结果',400);
  const artifactIds=new Set(input.artifact_versions);
  for (const entry of input.acceptance_results) {
    if (entry.result === 'waived') {
      ensure(Boolean(entry.waiver_by) && String(entry.waiver_reason || '').trim().length >= 4,
        'WAIVER_REASON_REQUIRED','人工豁免验收项必须登记豁免人及明确豁免原因',400);
    } else {
      ensure(entry.result==='pass' && entry.evidence_refs.length>0 && entry.evidence_refs.every(id=>artifactIds.has(id)),
        'MISSING_ACCEPTANCE','提交审核要求每项通过并引用已选的成果版本',400);
    }
    credentialFree(entry.note);
  }
  const evidence=await checkArtifactRefs(cx,task.id,input.artifact_versions,{committed:true});
  if(input.git_commits?.length) ensure(binding.policy.allow_selected_artifacts,'CONSENT_REQUIRED','当前关联未授权提交代码版本');
  const commits=await recordGitCommits(cx,actor,task,input.git_commits,binding);
  const snapshot={acceptance:task.acceptance,results:input.acceptance_results,artifact_versions:evidence,summary:input.summary,
    environment:input.environment,source_revision:input.source_revision,limitations:input.limitations,next_actions:input.next_actions};
  const submission=await one(`INSERT INTO submissions(task_id,run_id,binding_id,member_id,epoch,task_version,snapshot)
    VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,epoch,task_version,created_at`,
    [task.id,input.run_id,input.binding_id,actor.id,input.epoch,task.version+1,json(snapshot)],cx);
  await cx.query("UPDATE runs SET reported_state='completed' WHERE id=$1",[input.run_id]);
  await cx.query("UPDATE tasks SET status='in_review',version=version+1,updated_at=now() WHERE id=$1",[task.id]);
  await event(cx,actor,'submitted',task.id,{submission_id:submission.id},input.binding_id);
  await notify(cx,task.id,task.reviewer_id || task.owner_id,'review','review:'+submission.id);
  return writeResult(task.id,{submission,git_commits:commits,task_status:'in_review'});
}

export async function reopenReview(cx,task) {
  ensure(task.status==='in_review'&&task.active_run_id,'INVALID_STATE','仅待审核任务可以回退到推进中');
  const submission=await one(`SELECT s.id FROM submissions s
    WHERE s.task_id=$1 AND s.task_version=$2 AND s.run_id=$3 AND s.epoch=$4
      AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.submission_id=s.id)`,
    [task.id,task.version,task.active_run_id,task.epoch],cx);
  ensure(submission,'VERSION_CONFLICT','送审状态已变化，请刷新任务');
  const run=await one(`UPDATE runs SET reported_state='working'
    WHERE id=$1 AND task_id=$2 AND epoch=$3 AND released_at IS NULL RETURNING id`,
    [task.active_run_id,task.id,task.epoch],cx);
  ensure(run,'STALE_EPOCH','执行责任已变化，请刷新任务');
  await cx.query("UPDATE tasks SET status='in_progress',version=version+1,updated_at=now() WHERE id=$1",[task.id]);
  await cx.query("UPDATE notifications SET read_at=now() WHERE dedupe=$1 AND read_at IS NULL",['review:'+submission.id]);
  return {submission_id:submission.id,run_id:run.id};
}

function canReview(actor, task, submittedBy) {
  if (actor.role === 'viewer') return false;
  if (task.owner_id === actor.id) return true;
  return !task.personal && actor.id !== submittedBy && (task.reviewer_id === actor.id || task.rank >= 3);
}

export async function reviewSubmission(cx,actor,input) {
  const item=await one('SELECT * FROM submissions WHERE id=$1',[input.submission_id],cx);
  if(!item) throw hidden();
  const task=await taskAccess(cx,actor,item.task_id,{lock:true});
  ensure(canReview(actor, task, item.member_id), 'FORBIDDEN', '仅任务归属人或其他授权审核者可以审核此提交', 403);
  expectVersion(task,input.expected_version);
  ensure(task.status==='in_review'&&task.version===item.task_version,'VERSION_CONFLICT','此提交已不在当前审核阶段');
  const binding=await one('SELECT state FROM bindings WHERE id=$1',[item.binding_id],cx);
  ensure(binding?.state!=='revoked','CONSENT_REVOKED','提交来源已撤回');
  await checkArtifactRefs(cx,task.id,item.snapshot.artifact_versions.map(v=>v.id),{committed:true});
  const row=await one('INSERT INTO reviews(submission_id,member_id,decision,note) VALUES($1,$2,$3,$4) RETURNING *',
    [item.id,actor.id,input.decision,credentialFree(input.note)],cx);
  const status=input.decision==='accepted'?'done':'ready';
  await cx.query('UPDATE runs SET released_at=now(),release_reason=$2 WHERE id=$1',[item.run_id,input.decision]);
  await cx.query('UPDATE tasks SET status=$2,active_run_id=NULL,version=version+1,updated_at=now() WHERE id=$1',[task.id,status]);
  await event(cx,actor,'reviewed',task.id,{submission_id:item.id,review_id:row.id,decision:row.decision});
  await notify(cx,task.id,item.member_id,'review_result','review_result:'+row.id);
  return writeResult(task.id,{review:row,task_status:status});
}

export async function sessionDetach(cx,actor,input) {
  const known=await bindingAccess(cx,actor,input.binding_id,null,{active:false});
  const task=await taskAccess(cx,actor,known.task_id,{lock:true});
  const binding=await bindingAccess(cx,actor,known.id,task.id,{active:false,lock:true});
  ensure(binding.generation===input.expected_generation,'VERSION_CONFLICT','关联版本变化，请重新读取');
  const revoked=input.mode==='revoke_sharing';
  ensure(binding.state!=='revoked' && (binding.state==='active'||revoked),'INVALID_STATE','该关联已停止或撤回');
  const changed=await one(`UPDATE bindings SET generation=generation+1,state=$2,ended_at=COALESCE(ended_at,now()),
    revoked_at=CASE WHEN $2='revoked' THEN now() ELSE revoked_at END WHERE id=$1 RETURNING id,state,generation,revoked_at`,
    [binding.id,revoked?'revoked':'stopped'],cx);
  if(revoked) {
    const entries=await many(`UPDATE knowledge SET state='withdrawn',generation=generation+1,index_state=
      CASE WHEN index_state IN('pending','indexed','working','failed') THEN 'quarantined' ELSE index_state END
      WHERE binding_id=$1 RETURNING id,generation,index_state`,[binding.id],cx);
    for(const entry of entries) if(entry.index_state==='quarantined') await job(cx,'forget','forget:'+entry.id+':'+entry.generation,{knowledge_id:entry.id,generation:entry.generation});
    await cx.query('UPDATE tasks SET acl_generation=acl_generation+1 WHERE id=$1',[task.id]);
  }
  await event(cx,actor,revoked?'sharing_revoked':'sharing_stopped',task.id,{binding_id:binding.id});
  return writeResult(task.id,{binding:changed,server_access_revoked:revoked},binding.id);
}

export async function taskHandoff(cx,actor,input) {
  if(input.action==='propose') {
    const task=await taskAccess(cx,actor,input.task_id,{write:true,lock:true});
    const binding=await bindingAccess(cx,actor,input.binding_id,task.id,{lock:true});
    expectVersion(task,input.expected_version);
    const run=await checkRun(cx,actor,task,task.active_run_id,binding.id,task.epoch);
    ensure(input.to_member!==actor.id,'INVALID_INPUT','请选择其他成员接手',400);
    const target=await assignable(cx,input.to_member,task.project_id);
    mayWrite(target,target.rank);
    await taskAccess(cx,target,task.id);
    ensure(!await one("SELECT 1 FROM handoffs WHERE task_id=$1 AND state='pending'",[task.id],cx),'HANDOFF_EXISTS','已存在待处理交接');
    await checkArtifactRefs(cx,task.id,input.capsule.evidence_refs);
    for(const value of [input.capsule.summary,...input.capsule.next_actions,...input.capsule.open_questions]) credentialFree(value);
    cleanContinuation(input.capsule);
    const row=await one(`INSERT INTO handoffs(task_id,run_id,binding_id,from_member,to_member,capsule,reconciled)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,state,reconciled`,
      [task.id,run.id,binding.id,actor.id,input.to_member,json(input.capsule),input.reconciled],cx);
    await cx.query('UPDATE tasks SET version=version+1,updated_at=now() WHERE id=$1',[task.id]);
    await event(cx,actor,'handoff_proposed',task.id,{handoff_id:row.id},binding.id);
    await notify(cx,task.id,input.to_member,'handoff','handoff:'+row.id);
    return writeResult(task.id,{handoff:row,task_version:task.version+1},binding.id);
  }
  const item=await one('SELECT task_id FROM handoffs WHERE id=$1',[input.handoff_id],cx);
  if(!item) throw hidden();
  const task=await taskAccess(cx,actor,item.task_id,{write:true,lock:true});
  expectVersion(task,input.expected_version);
  const row=await one(`SELECT h.*,b.state AS binding_state FROM handoffs h JOIN bindings b ON b.id=h.binding_id WHERE h.id=$1 FOR UPDATE OF h`,
    [input.handoff_id],cx);
  ensure(row.state==='pending','INVALID_STATE','交接已处理');
  if(input.action==='cancel') ensure(row.from_member===actor.id||task.rank>=4,'FORBIDDEN','仅发起者或项目维护者可取消',403);
  else ensure(row.to_member===actor.id,'FORBIDDEN','仅接收者可处理交接',403);
  let run,binding;
  if(input.action==='accept') {
    const old=await one('SELECT * FROM runs WHERE id=$1',[row.run_id],cx);
    activeGuard(task,old,task.epoch);
    ensure(row.binding_state!=='revoked','CONSENT_REVOKED','交接来源已撤回');
    ensure(row.reconciled && ['in_progress','blocked'].includes(task.status) &&
      ['paused','completed','failed','cancelled'].includes(old.reported_state),
      'RECONCILIATION_REQUIRED','请先让旧执行者记录暂停或结束并核对外部工作');
    binding=await participationBinding(cx,actor,task.id,input);
    await cx.query("UPDATE runs SET released_at=now(),release_reason='handoff' WHERE id=$1",[row.run_id]);
    run=await openRun(cx,actor,task,binding);
  } else await cx.query('UPDATE tasks SET version=version+1,updated_at=now() WHERE id=$1',[task.id]);
  const state={accept:'accepted',reject:'rejected',cancel:'cancelled'}[input.action];
  await cx.query('UPDATE handoffs SET state=$2,resolved_at=now() WHERE id=$1',[row.id,state]);
  await event(cx,actor,'handoff_'+state,task.id,{handoff_id:row.id,run_id:run?.id},binding?.id);
  return writeResult(task.id,{handoff:{id:row.id,state},run,binding,task_version:task.version+1},binding?.id);
}
