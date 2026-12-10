import { json,many,one } from '../database/index.js';
import { credentialFree,memberOfGroup,project,projectRoles,publicationGroups,taskVisibleToGroup,visibleTask } from './access.js';
import { ensure,forbid,hidden } from './errors.js';

import {compiledSourcesValid,queueDaily,reportSourcesForGroup,scheduledDayLock} from './daily.js';
import {formatDailyReport} from '../knowledge/daily-compilation.js';
async function audience(cx,actor,projectId,{publish=false}={}) {
  if(actor.role==='viewer') throw forbid();
  if(projectId) {
    const allowed=await project(cx,actor,projectId,true);
    if(allowed.personal||(publish&&allowed.rank<3)) throw forbid();
  }
}
async function checkpoints(cx,actor,report,ids=null,{lock=false,group_id}={}) {
  return many(`SELECT c.id,c.task_id,c.body,c.created_at,c.member_id,m.name,t.title,t.number,t.status
    FROM checkpoints c JOIN tasks t ON t.id=c.task_id JOIN members m ON m.id=c.member_id
    JOIN bindings b ON b.id=c.binding_id AND b.state<>'revoked' JOIN (${projectRoles}) a ON a.project_id=t.project_id
    WHERE ${visibleTask} AND c.use_policy->>'allow_report_derivation'='true'
    AND b.policy->>'allow_report_derivation'='true'
    AND (c.created_at AT TIME ZONE $3)::date=$2::date
    AND (($4::uuid IS NULL AND c.member_id=$1) OR (t.project_id=$4 AND t.visibility='project'))
    AND ($5::uuid[] IS NULL OR c.id=ANY($5))
    AND ($6::uuid IS NULL OR ${taskVisibleToGroup('$6')})
    ORDER BY c.created_at,c.id LIMIT 120 ${lock?'FOR SHARE OF c,b,t':''}`,
    [actor.id,report.day,process.env.HUB_TIMEZONE||'Asia/Shanghai',report.project_id||null,ids,group_id??null],cx);
}
async function insertReport(cx,actor,report,body,sources,dailySources=null) {
  await scheduledDayLock(cx,actor,report.day,report.project_id);
  const latest=await one('SELECT COALESCE(max(revision),0)::int AS value FROM reports WHERE member_id=$1 AND project_id IS NOT DISTINCT FROM $2::uuid AND day=$3',
    [actor.id,report.project_id||null,report.day],cx);
  return one(`INSERT INTO reports(member_id,project_id,day,revision,body,sources,daily_sources,draft_group_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
    RETURNING id,day::text AS day,revision,state,draft_group_id`,[actor.id,report.project_id||null,report.day,latest.value+1,body,
    json(sources),dailySources?json(dailySources):null,report.draft_group_id??null],cx);
}
async function metadata(cx,reportId,mode,state='done',extra={}) {
  await cx.query(`INSERT INTO jobs(kind,dedupe,payload,state,finished_at) VALUES('report_synthesize',$1,$2,$3,CASE WHEN $3='done' THEN now() END)
    ON CONFLICT(dedupe) DO UPDATE SET payload=jobs.payload||EXCLUDED.payload`,
    ['report_synthesize:'+reportId,json({report_id:reportId,mode,...extra}),state]);
}
export async function reportGenerate(cx,actor,input) {
  const report={day:input.day,project_id:input.project_id||null,draft_group_id:input.draft_group_id};
  if(report.draft_group_id) await reportGroup(cx,actor,report.draft_group_id);
  if(input.mode!=='manual') return queueDaily(cx,actor,{...report,kind:'report',prompt:input.prompt});
  await audience(cx,actor,report.project_id);
  const body=credentialFree(input.body||'');
  ensure(typeof body==='string'&&body.length<=64000,'INVALID_INPUT','日报正文最多 64000 字符',400);
  const made=await insertReport(cx,actor,report,body,[]);
  await metadata(cx,made.id,'manual');
  return {data:{report:{...made,mode:'manual',generation_state:'done'}}};
}
async function sourcesValid(cx,actor,row,lock=false) {
  if(row.daily_sources&&!await compiledSourcesValid(cx,actor,{kind:'report',day:row.day,project_id:row.project_id},row.daily_sources)) return false;
  if(!row.sources.length) return true;
  const found=await checkpoints(cx,actor,row,row.sources,{lock});
  return found.length===new Set(row.sources).size;
}
export const reportGroups=publicationGroups;

// 每个人自己的日报偏好：默认只生成草稿，开启后才在定时整理完成后直接发布。
export async function reportPreference(cx,actor) {
  const row=await one('SELECT auto_publish,publish_group_id FROM member_report_preferences WHERE member_id=$1',[actor.id],cx);
  return {auto_publish:Boolean(row?.auto_publish),publish_group_id:row?.publish_group_id??null};
}

export async function setReportPreference(cx,actor,params) {
  ensure(actor.role!=='viewer','FORBIDDEN','查看者不生成日报',403);
  const autoPublish=Boolean(params.auto_publish);
  let groupId=params.publish_group_id??null;
  if(autoPublish) {
    ensure(groupId,'REPORT_GROUP_REQUIRED','请选择自动发布到的群组',400);
    await reportGroup(cx,actor,groupId);
  } else {
    groupId=groupId??null;
  }
  const row=await one(`INSERT INTO member_report_preferences(member_id,auto_publish,publish_group_id,updated_at)
    VALUES($1,$2,$3,now()) ON CONFLICT(member_id) DO UPDATE SET auto_publish=EXCLUDED.auto_publish,
    publish_group_id=EXCLUDED.publish_group_id,updated_at=now() RETURNING auto_publish,publish_group_id`,
    [actor.id,autoPublish,groupId],cx);
  return {auto_publish:row.auto_publish,publish_group_id:row.publish_group_id??null};
}

// 定时整理生成的草稿：作者开了自动发布就直接发布到其选定的群组；失败只跳过，不影响生成结果。
export async function autoPublishScheduled(cx,reportId) {
  const row=await one('SELECT *,day::text AS day FROM reports WHERE id=$1 FOR UPDATE',[reportId],cx);
  if(!row||row.state!=='draft') return false;
  const preference=await reportPreference(cx,{id:row.member_id});
  if(!preference.auto_publish||!preference.publish_group_id) return false;
  const author=await one('SELECT id,name,role FROM members WHERE id=$1 AND active AND deleted_at IS NULL',[row.member_id],cx);
  if(!author||author.role==='viewer') return false;
  const actor={...author,source:'web'};
  if(!await sourcesValid(cx,actor,row,true)) return false;
  const snapshot=await groupSnapshot(cx,actor,row,preference.publish_group_id);
  await cx.query("UPDATE reports SET state='published',published_group_id=$2,group_snapshot=$3,draft_group_id=NULL WHERE id=$1 AND state='draft'",
    [row.id,preference.publish_group_id,snapshot?json(snapshot):null]);
  return true;
}

async function reportGroup(cx,actor,groupId) {
  const group=(await reportGroups(cx,actor)).find(item=>item.id===groupId);
  ensure(group,'REPORT_GROUP_REQUIRED','请选择你所在的群组或部门全员',400);
}

async function groupSnapshot(cx,actor,row,groupId) {
  await reportGroup(cx,actor,groupId);
  const records=row.daily_sources?
    await reportSourcesForGroup(cx,actor,row.day,groupId,row.daily_sources,row.project_id):
    row.sources.length?await checkpoints(cx,actor,row,row.sources,{lock:true,group_id:groupId}):[];
  const expected=row.daily_sources?.length??row.sources.length;
  ensure(!expected||records.length,'REPORT_GROUP_NO_VISIBLE_SOURCES','日报来源不在所选群组的权限范围内。请另存一份可分享的日报。',403);
  const daily=Boolean(row.daily_sources);
  const reduced=records.length<expected;
  let body=row.body;
  if(reduced) {
    const name=row.author_name??(await one('SELECT name FROM members WHERE id=$1',[actor.id],cx)).name;
    const ordered=[...records].sort((a,b)=>Number((b.stamp??b.created_at)-(a.stamp??a.created_at)));
    const progress=new Map();
    let plan='';
    for(const record of ordered) {
      const detail=record.content??record.body;
      const task='TASK-'+record.number+' '+(record.task_title??record.title);
      if(!progress.has(task)&&detail.summary)progress.set(task,detail.summary.trim());
      if(!plan&&detail.next_actions?.length)plan=detail.next_actions[0];
    }
    body=formatDailyReport(row.day,name,{
      work:[...progress.keys()].join('；'),
      progress:[...progress.values()].filter(Boolean).join('；'),
      plan,
    });
  }
  return {body,reduced,
    sources:daily?[]:records.map(item=>item.id),
    daily_sources:daily?records.map(item=>({id:item.id,task_id:item.task_id,generation:item.generation})):null,
  };
}

async function sharedSourcesValid(cx,row,snapshot) {
  const owner={id:row.member_id};
  if(snapshot.daily_sources) return compiledSourcesValid(cx,owner,{
    kind:'report',day:row.day,project_id:row.project_id,group_id:row.published_group_id,
  },snapshot.daily_sources);
  if(!snapshot.sources.length) return true;
  const allowed=await checkpoints(cx,owner,row,snapshot.sources,{group_id:row.published_group_id});
  return allowed.length===new Set(snapshot.sources).size;
}

// 固定并发的 map：结果顺序与输入一致。
async function mapLimit(items,limit,worker) {
  const results=new Array(items.length);
  let next=0;
  const runners=Array.from({length:Math.min(limit,items.length)||1},async()=>{
    while(next<items.length) {
      const index=next++;
      results[index]=await worker(items[index],index);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function reportList(cx,actor,{archive=false,day}={}) {
  const items=await many(`SELECT r.id,r.member_id,m.name AS author_name,r.project_id,r.day::text AS day,r.revision,
    r.body,r.sources,r.daily_sources,r.state,r.created_at,r.published_group_id,g.name AS group_name,r.group_snapshot,
    CASE WHEN r.member_id=$1 THEN r.draft_group_id END AS draft_group_id,
    CASE WHEN r.member_id=$1 THEN planned.name END AS draft_group_name,
    COALESCE(j.payload->>'mode',CASE WHEN r.daily_sources IS NOT NULL THEN 'codex' ELSE 'template' END) AS mode,COALESCE(j.state,'done') AS generation_state
    FROM reports r JOIN members m ON m.id=r.member_id
    LEFT JOIN (${projectRoles}) a ON a.project_id=r.project_id LEFT JOIN groups g ON g.id=r.published_group_id
    LEFT JOIN groups planned ON planned.id=r.draft_group_id
    LEFT JOIN jobs j ON j.dedupe='report_synthesize:'||r.id::text AND j.kind='report_synthesize'
    WHERE r.state<>'withdrawn' AND ((r.member_id=$1 AND (r.project_id IS NULL OR a.rank IS NOT NULL))
    OR (r.state='published' AND ((r.published_group_id IS NULL AND r.project_id IS NOT NULL AND a.rank IS NOT NULL)
      OR (g.id IS NOT NULL AND r.group_snapshot IS NOT NULL AND ${memberOfGroup('g','$1')}))))
    AND ($2::boolean = (r.state='draft' AND r.daily_sources IS NULL
       AND COALESCE(j.payload->>'mode','template') IN ('template','dsh','hindsight')))
    AND ($3::date IS NULL OR r.day=$3)
    ORDER BY r.day DESC,r.created_at DESC LIMIT 100`,[actor.id,archive,day??null],cx);
  // 每份日报的来源校验是一次独立只读查询；串行等于把往返次数乘上日报条数，
  // 这里限制并发数并发执行，顺序仍按列表顺序返回。
  const checked=await mapLimit(items,12,async row=>{
    const {daily_sources,group_snapshot,...view}=row;
    if(row.member_id!==actor.id&&group_snapshot) {
      if(await sharedSourcesValid(cx,row,group_snapshot)) return {...view,body:group_snapshot.body,sources:[],
        source_count:group_snapshot.daily_sources?.length??group_snapshot.sources.length,shared_variant:group_snapshot.reduced};
      return null;
    }
    if(await sourcesValid(cx,actor,row)) return {...view,source_count:daily_sources?.length??row.sources.length,
      restricted_share:Boolean(group_snapshot?.reduced)};
    return row.member_id===actor.id?{...view,body:'',sources:[],state:'withdrawn',generation_state:'skipped'}:null;
  });
  return checked.filter(Boolean);
}
export async function reportUpdate(cx,actor,input) {
  ensure(['edit','publish','delete'].includes(input.action),'INVALID_INPUT','不支持的日报操作',400);
  const row=await one('SELECT *,day::text AS day FROM reports WHERE id=$1 AND member_id=$2 FOR UPDATE',[input.report_id,actor.id],cx);
  if(!row) throw hidden();
  // A member can remove their own report after losing project access.
  if(input.action!=='delete') await audience(cx,actor,row.project_id,{publish:input.action==='publish'});
  const meta=await one("SELECT * FROM jobs WHERE dedupe=$1 AND kind='report_synthesize' FOR UPDATE",['report_synthesize:'+row.id],cx);
  if(row.state==='withdrawn') throw hidden();
  if(input.expected_body!==undefined) ensure(row.body===input.expected_body,'VERSION_CONFLICT','日报已被更新，请刷新后重新操作');
  if(input.action==='delete') {
    await cx.query("UPDATE reports SET state='withdrawn',body='',sources='[]'::jsonb,daily_sources=NULL,group_snapshot=NULL,published_group_id=NULL WHERE id=$1",[row.id]);
    await cx.query("UPDATE jobs SET payload=payload||'{\"cancelled\":true}'::jsonb,state='skipped',finished_at=now(),locked_until=NULL WHERE dedupe=$1",['report_synthesize:'+row.id]);
    return {data:{report_id:row.id,state:'deleted'}};
  }
  const canAssignLegacyGroup=row.state==='published'&&!row.project_id&&!row.published_group_id&&input.action==='publish';
  ensure(row.state==='draft'||canAssignLegacyGroup||(row.state==='published'&&input.action==='edit'),'INVALID_STATE','当前日报不能执行此操作');
  ensure(await sourcesValid(cx,actor,row,true),'CONSENT_REVOKED','日报的来源范围已变化，请重新生成');
  if(input.action==='edit') {
    ensure(typeof input.body==='string'&&input.body.length<=64000,'INVALID_INPUT','请填写日报正文，最多 64000 字符',400);
    const body=credentialFree(input.body);
    if(row.state==='published') {
      const made=await insertReport(cx,actor,{...row,draft_group_id:row.published_group_id??row.draft_group_id},body,row.sources,row.daily_sources);
      await metadata(cx,made.id,'manual');
      return {data:{report_id:made.id,state:'draft',revision:made.revision}};
    }
    await cx.query('UPDATE reports SET body=$2 WHERE id=$1',[row.id,body]);
    await metadata(cx,row.id,'manual','done',{cancelled:true});
    await cx.query("UPDATE jobs SET state='done',finished_at=now(),locked_until=NULL,error=NULL WHERE dedupe=$1",['report_synthesize:'+row.id]);
  } else {
    ensure(input.confirm===true,'CONFIRMATION_REQUIRED','请明确确认发布到所选受众');
    ensure(!meta||['done','skipped'].includes(meta.state),'GENERATION_PENDING','请等待生成完成或先编辑保存正文');
    ensure(row.body.trim().length>0,'INVALID_STATE','请先填写日报正文');
    const groupId=input.group_id;
    const snapshot=row.project_id&&!groupId?null:await groupSnapshot(cx,actor,row,groupId);
    await cx.query("UPDATE reports SET state='published',published_group_id=$2,group_snapshot=$3,draft_group_id=NULL WHERE id=$1",
      [row.id,groupId??null,snapshot?json(snapshot):null]);
  }
  return {data:{report_id:row.id,state:input.action==='publish'?'published':'draft'}};
}
