import { many,one } from '../database/index.js';
import { orgAdmin,seedMember } from '../auth/index.js';
import { credentialFree,mayWrite,project,projectRoles,taskAccess,visibleTask } from './access.js';
import { ensure,forbid,hidden } from './errors.js';
import { event,notify } from './journal.js';
import { canManageTask,expectVersion,reopenReview } from './tasks.js';
import {readJumpPassword,readResourcePassword,saveJumpPassword,saveResourcePassword,
  readResourcePrivateKey,saveResourcePrivateKey,readJumpPrivateKey,saveJumpPrivateKey,
  readResourceKeyPassphrase,saveResourceKeyPassphrase,readJumpKeyPassphrase,saveJumpKeyPassphrase} from './resource-passwords.js';
import {resourceHealthRows} from './resource-probe.js';

export async function directory(cx,actor) {
  const list=await many('SELECT id,name,role,active FROM members WHERE active ORDER BY name,id LIMIT 200',[],cx);
  return {members:list};
}

export async function memberCreate(cx,actor,params) {
  orgAdmin(actor);
  ensure(actor.role==='owner'||params.role!=='admin','FORBIDDEN','只有组织所有者可创建管理员',403);
  const person=await seedMember(cx,params);
  ensure(person,'ACCOUNT_EXISTS','该账号已存在');
  return {data:{member:person}};
}

export async function groupList(cx,actor) {
  orgAdmin(actor);
  return many(`SELECT g.id,g.name,g.all_members,ARRAY(SELECT gm.member_id FROM group_members gm
    JOIN members m ON m.id=gm.member_id AND m.deleted_at IS NULL WHERE gm.group_id=g.id
    ORDER BY gm.member_id) AS members FROM groups g ORDER BY g.name`,[],cx);
}

export async function groupSave(cx,actor,params) {
  orgAdmin(actor);
  // Group membership and policy grants must not change during a disclosure.
  await cx.query('SELECT singleton FROM resource_credential_policy WHERE singleton FOR UPDATE');
  let group;
  if(params.group_id) {
    group=await one("UPDATE groups SET name=$2 WHERE id=$1 AND NOT all_members RETURNING *",[params.group_id,credentialFree(params.name)],cx);
    if(!group) throw hidden();
  } else {
    group=await one('INSERT INTO groups(name) VALUES($1) ON CONFLICT DO NOTHING RETURNING *',[credentialFree(params.name)],cx);
    ensure(group,'GROUP_EXISTS','群组名称已使用');
  }
  const members=await many('SELECT id FROM members WHERE active AND id=ANY($1::text[])',[params.members],cx);
  ensure(members.length===new Set(params.members).size,'INVALID_MEMBER','请选择有效组织成员',400);
  await cx.query('DELETE FROM group_members WHERE group_id=$1',[group.id]);
  for(const member of members) await cx.query('INSERT INTO group_members VALUES($1,$2)',[group.id,member.id]);
  return {data:{group}};
}
export async function projectEdit(cx,actor,params) {
  const access=await project(cx,actor,params.project_id,true);
  ensure(access.rank>=4,'FORBIDDEN','需要项目维护权限',403);
  const p=await one('SELECT * FROM projects WHERE id=$1 FOR UPDATE',[access.id],cx);
  ensure(p.version===params.expected_version,'VERSION_CONFLICT','项目设置已变化');
  if(params.member_id || params.group_id) {
    ensure(!p.personal,'FORBIDDEN','个人项目权限限于本人',403);
    if(params.member_id) {
      ensure(params.member_id!==p.owner_id,'INVALID_MEMBER','项目所有者保留维护权限',400);
      ensure(await one('SELECT id FROM members WHERE active AND id=$1',[params.member_id],cx),'INVALID_MEMBER','请选择有效成员',400);
      if(params.role) await cx.query(`INSERT INTO project_members VALUES($1,$2,$3)
        ON CONFLICT(project_id,member_id) DO UPDATE SET role=EXCLUDED.role`,[p.id,params.member_id,params.role]);
      else await cx.query('DELETE FROM project_members WHERE project_id=$1 AND member_id=$2',[p.id,params.member_id]);
    } else {
      ensure(await one('SELECT id FROM groups WHERE id=$1',[params.group_id],cx),'INVALID_GROUP','请选择有效群组',400);
      if(params.role) await cx.query(`INSERT INTO project_groups VALUES($1,$2,$3)
        ON CONFLICT(project_id,group_id) DO UPDATE SET role=EXCLUDED.role`,[p.id,params.group_id,params.role]);
      else await cx.query('DELETE FROM project_groups WHERE project_id=$1 AND group_id=$2',[p.id,params.group_id]);
    }
  }
  const updated=await one('UPDATE projects SET name=COALESCE($2,name),goal=COALESCE($3,goal),version=version+1 WHERE id=$1 RETURNING *',
    [p.id,credentialFree(params.name)??null,credentialFree(params.goal)??null],cx);
  return {data:{project:updated}};
}
export async function projectDetail(cx,actor,id) {
  const p=await project(cx,actor,id);
  const members=await many(`SELECT m.id,m.name,m.role,pm.role AS project_role FROM members m JOIN project_members pm ON pm.member_id=m.id
    WHERE pm.project_id=$1 AND m.active ORDER BY m.name`,[id],cx);
  const groups=await many('SELECT g.id,g.name,g.all_members,pg.role FROM groups g JOIN project_groups pg ON pg.group_id=g.id WHERE pg.project_id=$1',
    [id],cx);
  return {project:p,members,groups};
}

async function targetFor(cx,task,id) {
  const row=await one('SELECT id,name,role FROM members WHERE id=$1 AND active',[id],cx);
  if(!row) throw hidden();
  const target=await taskAccess(cx,row,task.id);
  return {row,rank:target.rank};
}

export async function taskEdit(cx,actor,params) {
  const task=await taskAccess(cx,actor,params.task_id,{write:true,lock:true});
  if(!canManageTask(actor,task)) throw forbid();
  expectVersion(task,params.expected_version);
  if(params.action==='reopen_review') {
    const refs=await reopenReview(cx,task);
    await event(cx,actor,'task_reopen_review',task.id,refs);
    return {task_id:task.id,data:{task_status:'in_progress',task_version:task.version+1}};
  }
  if(params.action==='assign') {
    if(task.owner_id!==actor.id&&task.rank<4) throw forbid();
    ensure(task.status==='ready'&&!task.active_run_id,'INVALID_STATE','已有执行责任的任务通过交接转移');
    if(params.assignee_id) {
      const {row,rank}=await targetFor(cx,task,params.assignee_id);
      mayWrite(row,rank);
    }
    await cx.query('UPDATE tasks SET assignee_id=$2,version=version+1,updated_at=now() WHERE id=$1',[task.id,params.assignee_id??null]);
    await notify(cx,task.id,params.assignee_id,'assigned','assigned:'+task.id+':'+(task.version+1));
  } else if(params.action==='cancel'||params.action==='release') {
    ensure(!['done','cancelled'].includes(task.status),'INVALID_STATE','该任务已经关闭');
    if(params.action==='release') ensure(task.active_run_id && task.status!=='in_review','INVALID_STATE','当前没有可释放的执行责任');
    if(task.active_run_id) {
      ensure(params.reconciled===true,'RECONCILIATION_REQUIRED','请先核对实际执行和外部作业');
      await cx.query('UPDATE runs SET released_at=now(),release_reason=$2 WHERE id=$1',[task.active_run_id,params.action]);
    }
    await cx.query("UPDATE handoffs SET state='cancelled',resolved_at=now() WHERE task_id=$1 AND state='pending'",[task.id]);
    await cx.query('UPDATE tasks SET active_run_id=NULL,status=$2,version=version+1,updated_at=now() WHERE id=$1',
      [task.id,params.action==='cancel'?'cancelled':'ready']);
  }
  await event(cx,actor,'task_'+params.action,task.id,{reason:credentialFree(params.reason)??null});
  return {task_id:task.id,data:{task_version:task.version+1}};
}

export async function question(cx,actor,params) {
  const task=await taskAccess(cx,actor,params.task_id,{write:true,lock:true});
  if(params.target_id) await targetFor(cx,task,params.target_id);
  const cleanBody=credentialFree(params.body);
  // Guard: A2A workflow agents must NOT bypass tuning_ask / self-healing gates by spamming legacy task_discuss(kind="question") emails!
  if(actor.source==='mcp'&&params.kind==='question') {
    const activeWf=await one(
      `SELECT id FROM tuning_workflows WHERE task_id=$1 AND status NOT IN ('completed','cancelled') LIMIT 1`,
      [task.id],
      cx,
    ).catch(()=>null);
    ensure(
      !activeWf,
      'USE_TUNING_ASK_FOR_A2A',
      `该任务属于运行中的 A2A 协作工作流（workflow_id=${activeWf?.id}），禁止通过旧版 task_discuss(kind="question") 向负责人邮箱群发「待回答问题」！请先按自主排障原则自行修复问题；分支间协作请调用 tuning_ask(to_branch="lead")；仅在穷尽至少 2 种本质不同自愈方案后仍确属外部物理/权限边界时，由主控调用 tuning_ask(from_branch="lead", to_branch="human", kind="escalation", attempted_fixes=[...]) 升级人工确认（若仅需留档记录请改用 kind="comment" 或 tuning_report_milestone）。`,
      400,
    );
  }
  const row=await one('INSERT INTO questions(task_id,author_id,target_id,body,kind) VALUES($1,$2,$3,$4,$5) RETURNING *',
    [task.id,actor.id,params.target_id??null,cleanBody,params.kind],cx);
  await event(cx,actor,params.kind,task.id,{question_id:row.id});
  if(params.kind==='question') {
    await notify(cx,task.id,params.target_id||task.assignee_id||task.owner_id,'question','question:'+row.id,{
      question_id:row.id,
      author_id:actor.id,
      author_name:actor.name||actor.id,
      excerpt:String(cleanBody||'').slice(0,300),
      url:`/tasks/${task.id}?tab=collaboration#q-${row.id}`,
    });
  }
  return {task_id:task.id,data:{question:row}};
}

export async function answer(cx,actor,params) {
  const item=await one('SELECT * FROM questions WHERE id=$1 FOR UPDATE',[params.question_id],cx);
  if(!item) throw hidden();
  const task=await taskAccess(cx,actor,item.task_id,{write:true});
  ensure(item.kind==='question'&&!item.answer,'INVALID_STATE','此问题已处理或属于普通留言');
  if(item.target_id&&item.target_id!==actor.id&&task.rank<4) throw forbid();
  const cleanAnswer=credentialFree(params.body);
  await cx.query('UPDATE questions SET answer=$2,answered_by=$3 WHERE id=$1',[item.id,cleanAnswer,actor.id]);
  await cx.query("UPDATE notifications SET read_at=COALESCE(read_at,now()) WHERE dedupe=$1",['question:'+item.id]);
  await event(cx,actor,'question_answered',task.id,{question_id:item.id});
  await notify(cx,task.id,item.author_id,'answer','answer:'+item.id,{
    question_id:item.id,
    answered_by:actor.id,
    excerpt:String(cleanAnswer||'').slice(0,300),
    url:`/tasks/${task.id}?tab=collaboration#q-${item.id}`,
  });
  return {task_id:task.id,data:{question_id:item.id,answered:true}};
}

const resourceSummary=`id,label,node,cards,tags,verification,checked_at,version,customer,lease_expires_at,notes,
  health_state,health_message,health_checked_at,
  CASE WHEN lease_expires_at<=now() THEN 'reclaimed' ELSE 'available' END AS lease_status`;

async function credentialPolicyLock(cx,mode='SHARE') {
  // Also acquired by groupSave: no grant or membership revocation can race a reveal.
  const policy=await one(`SELECT version FROM resource_credential_policy WHERE singleton FOR ${mode}`,[],cx);
  ensure(policy,'RESOURCE_CREDENTIALS_UNAVAILABLE','凭据权限设置不可用',503);
  return policy;
}
async function currentCredentialActor(cx,actor) {
  ensure(actor.source==='web','FORBIDDEN','仅工作台账号可查看凭据',403);
  const member=await one('SELECT id,role FROM members WHERE id=$1 AND active AND deleted_at IS NULL FOR SHARE',[actor.id],cx);
  ensure(member,'UNAUTHENTICATED','组织成员资格已失效',401);
  return {...actor,...member};
}
async function credentialAllowed(cx,actor) {
  if(['owner','admin'].includes(actor.role)) return true;
  return Boolean(await one(`SELECT 1 FROM resource_credential_policy_groups p JOIN groups g ON g.id=p.group_id
    WHERE g.all_members OR EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id=g.id AND gm.member_id=$1) LIMIT 1`,[actor.id],cx));
}
// 员工误登记的资源（含卡片、凭据、预约）由管理员整条删除；未结束的预约需要显式确认。
export async function deleteResource(cx,actor,input) {
  // 只允许组织所有者删除：同为“管理员”的普通 admin 账号不能删。
  ensure(actor.role==='owner','FORBIDDEN','只有组织所有者可以删除计算资源',403);
  const row=await one('SELECT id,label FROM resources WHERE id=$1 FOR UPDATE',[input.resource_id],cx);
  ensure(row,'NOT_FOUND_OR_NOT_VISIBLE','未找到该计算资源',404);
  const live=await one(`SELECT count(*)::int n FROM reservations
    WHERE resource_id=$1 AND released_at IS NULL AND end_at>now()`,[input.resource_id],cx);
  ensure(!live.n||input.force,'RESOURCE_IN_USE','该资源还有未结束的预约，确认后才能删除',409);
  const reservations=await many('DELETE FROM reservations WHERE resource_id=$1 RETURNING id',[input.resource_id],cx);
  await cx.query('DELETE FROM resources WHERE id=$1',[input.resource_id]);
  return {data:{deleted:row.label,reservations:reservations.length}};
}

export async function credentialPolicy(cx,actor) {
  actor=await currentCredentialActor(cx,actor);
  orgAdmin(actor);
  const policy=await credentialPolicyLock(cx);
  const groups=await many('SELECT group_id FROM resource_credential_policy_groups ORDER BY group_id',[],cx);
  return {group_ids:groups.map(group=>group.group_id),version:policy.version};
}
export async function setCredentialPolicy(cx,actor,params) {
  ensure(actor.source==='web','FORBIDDEN','仅工作台账号可管理凭据权限',403);
  orgAdmin(actor);
  const policy=await credentialPolicyLock(cx,'UPDATE');
  ensure(policy.version===params.expected_version,'VERSION_CONFLICT','凭据权限设置已变化，请刷新后重试',409);
  ensure(params.group_ids.length===new Set(params.group_ids).size,'INVALID_GROUP','群组不可重复',400);
  const groups=await many('SELECT id FROM groups WHERE id=ANY($1::uuid[]) ORDER BY id',[params.group_ids],cx);
  ensure(groups.length===params.group_ids.length,'INVALID_GROUP','请选择有效群组',400);
  await cx.query('DELETE FROM resource_credential_policy_groups');
  for(const group of groups) await cx.query('INSERT INTO resource_credential_policy_groups(group_id) VALUES($1)',[group.id]);
  const next=await one('UPDATE resource_credential_policy SET version=version+1 WHERE singleton RETURNING version',[],cx);
  // executeWrite records the policy change in the audit table and only these nonsecret values in its receipt.
  return {data:{group_ids:groups.map(group=>group.id),version:next.version}};
}
const resourceMetadata=(params,previous={})=>{
  const pick=name=>credentialFree(params[name]===undefined?previous[name]??null:params[name]);
  return [pick('ip_address'),pick('port')??22,pick('account_name'),pick('jump_host'),pick('jump_port'),
    pick('jump_account'),pick('customer'),pick('lease_expires_at'),pick('notes')];
};

export async function createResource(cx,actor,params) {
  orgAdmin(actor);
  ensure(params.cards.length===new Set(params.cards).size,'INVALID_INPUT','卡号不可重复',400);
  params.cards.forEach(credentialFree);
  params.tags.forEach(credentialFree);
  const row=await one(`INSERT INTO resources(label,node,cards,tags,verification,checked_at,ip_address,port,account_name,
      jump_host,jump_port,jump_account,customer,lease_expires_at,notes)
    VALUES($1,$2,$3,$4,CASE WHEN $5 THEN 'verified' ELSE 'unknown' END,CASE WHEN $5 THEN now() END,
      $6,$7,$8,$9,$10,$11,$12,$13,$14)
    ON CONFLICT DO NOTHING RETURNING ${resourceSummary}`,
  [credentialFree(params.label),credentialFree(params.node),params.cards,params.tags,params.verified===true,...resourceMetadata(params)],cx);
  ensure(row,'RESOURCE_EXISTS','资源名称已存在');
  await saveResourcePassword(cx,row.id,params.password);
  await saveJumpPassword(cx,row.id,params.jump_password);
  await saveResourcePrivateKey(cx,row.id,params.private_key);
  await saveJumpPrivateKey(cx,row.id,params.jump_private_key);
  await saveResourceKeyPassphrase(cx,row.id,params.private_key_passphrase);
  await saveJumpKeyPassphrase(cx,row.id,params.jump_private_key_passphrase);
  return {data:{resource:row}};
}
export async function editResource(cx,actor,params) {
  orgAdmin(actor);
  ensure(params.cards.length===new Set(params.cards).size,'INVALID_INPUT','卡号不可重复',400);
  const current=await one('SELECT * FROM resources WHERE id=$1 FOR UPDATE',[params.resource_id],cx);
  if(!current) throw hidden();
  ensure(current.version===params.expected_version,'VERSION_CONFLICT','资源已更新，请刷新后继续',409);
  const conflict=await one(`SELECT 1 FROM reservations WHERE resource_id=$1 AND released_at IS NULL AND end_at>now()
    AND (NOT cards <@ $2::text[] OR $3::boolean) LIMIT 1`,[current.id,params.cards,current.node!==params.node],cx);
  ensure(!conflict,'RESOURCE_RESERVED','存在未结束的预约，暂不能移除预约卡或改动节点标识',409);
  params.cards.forEach(credentialFree);
  params.tags.forEach(credentialFree);
  const row=await one(`UPDATE resources SET label=$2,node=$3,cards=$4,tags=$5,verification=$6,
    checked_at=CASE WHEN $6='verified' THEN now() ELSE NULL END,version=version+1,
    ip_address=$7,port=$8,account_name=$9,jump_host=$10,jump_port=$11,jump_account=$12,
    customer=$13,lease_expires_at=$14,notes=$15 WHERE id=$1 RETURNING ${resourceSummary}`,
  [current.id,credentialFree(params.label),credentialFree(params.node),params.cards,params.tags,params.verified?'verified':'unknown',
    ...resourceMetadata(params,current)],cx);
  await saveResourcePassword(cx,current.id,params.password);
  await saveJumpPassword(cx,current.id,params.jump_password);
  await saveResourcePrivateKey(cx,current.id,params.private_key);
  await saveJumpPrivateKey(cx,current.id,params.jump_private_key);
  await saveResourceKeyPassphrase(cx,current.id,params.private_key_passphrase);
  await saveJumpKeyPassphrase(cx,current.id,params.jump_private_key_passphrase);
  return {data:{resource:row}};
}

export async function resourceCredentials(cx,actor,id) {
  actor=await currentCredentialActor(cx,actor);
  await credentialPolicyLock(cx);
  ensure(await credentialAllowed(cx,actor),'FORBIDDEN','无权查看计算资源凭据',403);
  const resource=await one(`SELECT id,label,ip_address,port,account_name,jump_host,jump_port,jump_account
    FROM resources WHERE id=$1 FOR SHARE`,[id],cx);
  if(!resource)throw hidden();
  const password=await readResourcePassword(cx,id);
  const jump_password=await readJumpPassword(cx,id);
  const private_key=await readResourcePrivateKey(cx,id);
  const jump_private_key=await readJumpPrivateKey(cx,id);
  const private_key_passphrase=await readResourceKeyPassphrase(cx,id);
  const jump_private_key_passphrase=await readJumpKeyPassphrase(cx,id);
  await cx.query("INSERT INTO audit(actor,action,target,result) VALUES($1,'resource_credentials_view',$2,'committed')",[actor.id,id]);
  return {...resource,password,jump_password,private_key,jump_private_key,private_key_passphrase,jump_private_key_passphrase};
}

export async function reservations(cx,actor) {
  // The actor's cached role is only a hint; use current membership for list fields.
  const membership=actor.source==='web'?await one(`SELECT m.role,
    (m.role IN ('owner','admin') OR EXISTS (SELECT 1 FROM resource_credential_policy_groups p
      JOIN groups g ON g.id=p.group_id WHERE g.all_members OR EXISTS
      (SELECT 1 FROM group_members gm WHERE gm.group_id=g.id AND gm.member_id=m.id))) AS can_copy
    FROM members m WHERE m.id=$1 AND m.active AND m.deleted_at IS NULL FOR SHARE OF m`,[actor.id],cx):null;
  if(actor.source==='web') ensure(membership,'UNAUTHENTICATED','组织成员资格已失效',401);
  const adminFields=membership&&['admin','owner'].includes(membership.role)?
    `,ip_address,port,account_name,jump_host,jump_port,jump_account,
    EXISTS(SELECT 1 FROM resource_passwords p WHERE p.resource_id=r.id) AS has_password,
    EXISTS(SELECT 1 FROM resource_jump_passwords p WHERE p.resource_id=r.id) AS has_jump_password,
    EXISTS(SELECT 1 FROM resource_private_keys p WHERE p.resource_id=r.id) AS has_private_key,
    EXISTS(SELECT 1 FROM resource_jump_private_keys p WHERE p.resource_id=r.id) AS has_jump_private_key,
    EXISTS(SELECT 1 FROM resource_private_key_passphrases p WHERE p.resource_id=r.id) AS has_key_passphrase,
    EXISTS(SELECT 1 FROM resource_jump_private_key_passphrases p WHERE p.resource_id=r.id) AS has_jump_key_passphrase`:'';
  // This hint is not an authorization decision: every reveal rechecks in its transaction.
  const canCopy=Boolean(membership?.can_copy);
  const resources=await many(`SELECT ${resourceSummary}${adminFields} FROM resources r ORDER BY label`,[],cx);
  const cards=await resourceHealthRows(cx,actor.source==='web'?resources:[]);
  return {resources:resources.map(resource=>({...resource,...(actor.source==='web'?{can_copy_credentials:canCopy}:{}),cards_status:cards.filter(card=>card.resource_id===resource.id)
      .map(({resource_id,...card})=>card)})),
    reservations:await reservationRows(cx,actor,actor.source==='web'?'current':'mcp'),
    observations:await many(`SELECT * FROM (
      SELECT DISTINCT ON(t.id) c.id,c.created_at,c.body->'execution_context'->>'target' AS node,
        c.body->'execution_context'->>'devices' AS devices,c.body->'execution_context'->'card_ids' AS card_ids,
        t.id AS task_id,t.title AS task_title,m.name AS member_name
      FROM checkpoints c JOIN tasks t ON t.id=c.task_id JOIN (${projectRoles}) a ON a.project_id=t.project_id
      JOIN bindings b ON b.id=c.binding_id JOIN members m ON m.id=c.member_id
      WHERE b.state<>'revoked' AND ${visibleTask} AND NULLIF(c.body->'execution_context'->>'target','') IS NOT NULL
      ORDER BY t.id,c.created_at DESC,c.id DESC
    ) observed ORDER BY created_at DESC,id DESC LIMIT 60`,[actor.id],cx)};
}

function reservationRows(cx,actor,mode,before=null){
  const fields=mode==='mcp'?'':',m.name AS member_name,s.label AS resource_label';
  const joins=mode==='mcp'?'':'JOIN members m ON m.id=r.member_id JOIN resources s ON s.id=r.resource_id';
  // 到期按查询时刻生效。released_at 和 evidence 只记录人工操作，保留历史原值。
  const scope=mode==='history'?'true':'r.released_at IS NULL AND r.end_at>now()';
  return many(`SELECT r.id,r.resource_id,r.cards,r.start_at,r.end_at,r.released_at,
    CASE WHEN ${visibleTask} AND a.rank IS NOT NULL THEN r.evidence END AS evidence,
    CASE WHEN ${visibleTask} AND a.rank IS NOT NULL THEN t.id END AS task_id,
    CASE WHEN ${visibleTask} AND a.rank IS NOT NULL THEN r.member_id END AS member_id${fields}
    FROM reservations r JOIN tasks t ON t.id=r.task_id ${joins}
    LEFT JOIN (${projectRoles}) a ON a.project_id=t.project_id
    WHERE ${scope} AND ($2::uuid IS NULL OR (r.start_at,r.id)<(SELECT start_at,id FROM reservations WHERE id=$2))
    ORDER BY r.start_at DESC,r.id DESC ${mode==='history'?'LIMIT 61':mode==='mcp'?'LIMIT 160':''}`,[actor.id,before],cx);
}

export async function reservationHistory(cx,actor,before){
  const rows=await reservationRows(cx,actor,'history',before);
  const reservations=rows.slice(0,60);
  return {reservations,next_cursor:rows.length>60?reservations.at(-1).id:null};
}
export async function reserve(cx,actor,params) {
  const task=await taskAccess(cx,actor,params.task_id,{write:true,lock:true});
  const resource=await one(`SELECT ${resourceSummary}, $2::timestamptz>now() AS valid_end
    FROM resources WHERE id=$1 FOR UPDATE`,[params.resource_id,params.end_at],cx);
  if(!resource) throw hidden();
  ensure(resource.lease_status!=='reclaimed','RESOURCE_RECLAIMED','资源租赁已到期并标记为已回收',409);
  ensure(new Date(params.start_at)<new Date(params.end_at),'INVALID_WINDOW','预约结束时间必须晚于开始时间',400);
  ensure(resource.valid_end,'INVALID_WINDOW','预约结束时间必须晚于当前时间',400);
  ensure(!resource.lease_expires_at||new Date(params.end_at)<=new Date(resource.lease_expires_at),
    'RESOURCE_LEASE_WINDOW','预约结束时间不能晚于资源租赁到期时间',400);
  const cards=[...new Set(params.cards)];
  ensure(cards.every(card=>resource.cards.includes(card)),'INVALID_CARD','选择的卡不在此资源内',400);
  const duplicate=await one(`SELECT id FROM reservations
    WHERE resource_id=$1 AND member_id=$2 AND task_id=$3 AND released_at IS NULL AND end_at>now()
      AND cards && $4::text[] AND tstzrange(start_at,end_at,'[)') && tstzrange($5,$6,'[)')
    LIMIT 1`,[resource.id,actor.id,task.id,cards,params.start_at,params.end_at],cx);
  ensure(!duplicate,'RESOURCE_CONFLICT','你已为此任务预约了所选时段内的部分或全部卡');
  const row=await one('INSERT INTO reservations(resource_id,task_id,member_id,cards,start_at,end_at) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
    [resource.id,task.id,actor.id,cards,params.start_at,params.end_at],cx);
  await event(cx,actor,'resource_reserved',task.id,{reservation_id:row.id});
  return {task_id:task.id,data:{reservation:row}};
}
export async function releaseReservation(cx,actor,params) {
  const item=await one('SELECT * FROM reservations WHERE id=$1 FOR UPDATE',[params.reservation_id],cx);
  if(!item) throw hidden();
  const task=await taskAccess(cx,actor,item.task_id,{write:true});
  if(item.member_id!==actor.id&&task.rank<4) throw forbid();
  ensure(!item.released_at,'INVALID_STATE','预约已释放');
  const updated=await cx.query(`UPDATE reservations SET released_at=statement_timestamp(),evidence=$2
    WHERE id=$1 AND end_at>statement_timestamp()`,[item.id,credentialFree(params.evidence)]);
  ensure(updated.rowCount,'INVALID_STATE','预约已到期自动结束，无需释放');
  await event(cx,actor,'resource_released',task.id,{reservation_id:item.id});
  return {task_id:task.id,data:{reservation_id:item.id}};
}
