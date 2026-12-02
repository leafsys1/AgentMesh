import { db, many } from '../database/index.js';
import { projectRoles, visibleTask } from '../domain/access.js';
import { errorBody } from '../domain/errors.js';
import {logPageSize,readLogPage} from '../domain/log-pagination.js';

const allowedState=new Set(['available','degraded','unavailable','not_configured']);
const code=value=>typeof value==='string'&&/^[A-Z][A-Z0-9_]{0,79}$/.test(value)?value:null;

async function recallLog(meta,result,error) {
  const state=allowedState.has(result?.hindsight?.state)?result.hindsight.state:null;
  const hits=result?.items.length??null;
  const semantic=result?.items.filter(entry=>entry.match==='semantic').length??null;
  const status=error?error.status>=500?'failed':'rejected':hits?'hit':state==='available'?'miss':'unavailable';
  await db.query(`INSERT INTO memory_activity(member_id,token_id,task_id,request_id,operation,channel,result,result_code,
    backend_state,hits,semantic_hits,client_name,client_version)
    VALUES($1,$2,(SELECT id FROM tasks WHERE id=$3),$4,'recall',$5,$6,$7,$8,$9,$10,$11,$12)`,
  [meta.actor.id,meta.actor.token_id??null,result?meta.taskId??null:null,meta.requestId,meta.channel,status,
    code(error?.body.code),state,hits,semantic,meta.client?.name??null,meta.client?.version??null]);
}

export async function observeRecall(meta,recall) {
  let result,error;
  try {
    result=await recall();
    return result;
  } catch(cause) {
    error=errorBody(cause);
    throw cause;
  } finally {
    try {await recallLog(meta,result,error);}
    catch(cause) {console.error('Memory recall activity write',meta.requestId,code(cause.code)||'LOG_ERROR');}
  }
}

export async function recordMemoryJob(cx,job,result) {
  const operation={retain:'retain',forget:'forget',org_retain:'retain',org_forget:'forget',delivery_reconcile:'reconcile'}[job.kind];
  if(!operation) return;
  const status=result.activity??(result.error||result.state==='skipped'?result.state:null);
  if(!status) return;
  const orgAction=['org_retain','org_forget'].includes(job.kind)?job.kind:null;
  await cx.query(`INSERT INTO memory_activity(member_id,task_id,knowledge_id,checkpoint_id,request_id,operation,channel,result,result_code,org_action)
    SELECT coalesce($7,member_id),task_id,id,checkpoint_id,$2,$3,'worker',$4,$5,$6 FROM knowledge WHERE id=$1`,
  [job.payload.knowledge_id,job.id,operation,status,code(result.error),orgAction,orgAction?job.payload.requested_by??null:null]);
}

const members=`SELECT m.id,m.name FROM members m JOIN members viewer ON viewer.id=$1 AND viewer.active
  WHERE m.id=viewer.id OR (m.deleted_at IS NULL AND m.role<>'owner'
    AND (viewer.role='owner' OR (viewer.role='admin' AND m.role<>'admin')))`;

export async function memoryLogFeed(cx,actor,input) {
  const limit=input.limit??logPageSize;
  const sql=`WITH visible_members AS (${members})
    SELECT l.id,l.member_id,m.name AS member_name,l.operation,l.channel,l.result,l.result_code,l.backend_state,
      l.request_id,l.created_at,l.hits,l.semantic_hits,l.client_name,l.client_version,token.label AS token_label,
      CASE WHEN a.rank IS NOT NULL AND ${visibleTask} THEN t.id END AS task_id,
      CASE WHEN a.rank IS NOT NULL AND ${visibleTask} THEN t.number END AS task_number,
      CASE WHEN a.rank IS NOT NULL AND ${visibleTask} THEN l.knowledge_id END AS knowledge_id,
      CASE WHEN a.rank IS NOT NULL AND ${visibleTask} THEN l.checkpoint_id END AS checkpoint_id
    FROM memory_activity l JOIN visible_members m ON m.id=l.member_id
    LEFT JOIN access_tokens token ON token.id=l.token_id
    LEFT JOIN tasks t ON t.id=l.task_id LEFT JOIN (${projectRoles}) a ON a.project_id=t.project_id
    WHERE l.operation<>'knowledge' AND ($2::text IS NULL OR l.member_id=$2) AND ($3::text IS NULL OR l.operation=$3)
      AND ($4::text IS NULL OR l.result=$4) AND ($5::bigint IS NULL OR l.id<$5)`;
  const values=[actor.id,input.member_id??null,input.operation??null,input.result??null,input.before??null];
  const asRecord=row=>({...row,id:String(row.id)});
  if(input.page!==undefined){
    const page=await readLogPage(cx,sql,values,{page:input.page,limit});
    return {...page,records:page.records.map(asRecord)};
  }
  const rows=await many(sql+' ORDER BY l.id DESC LIMIT $6',[...values,limit+1],cx);
  const records=rows.slice(0,limit).map(asRecord);
  return {records,next_cursor:rows.length>limit?records.at(-1).id:null};
}

export const memoryLogMembers=(cx,actor)=>many(`SELECT * FROM (${members}) visible ORDER BY name,id`,[actor.id],cx);

export async function organizationLogFeed(cx,actor,input) {
  const sql=`WITH visible AS (${members})
    SELECT l.id,l.created_at,l.member_id,v.name AS member_name,l.channel,l.org_action AS action,l.result,l.result_code,
      l.knowledge_id,l.request_id,l.hits,l.backend_state,l.client_name,l.client_version
    FROM memory_activity l JOIN visible v ON v.id=l.member_id
    WHERE l.org_action IS NOT NULL AND ($2::text IS NULL OR l.member_id=$2)
      AND ($3::text IS NULL OR l.org_action=$3)
      AND (NOT $4::boolean OR l.result IN ('retry','failed','unavailable','rejected'))
      AND ($5::uuid IS NULL OR l.knowledge_id=$5 OR l.request_id=$5)`;
  return readLogPage(cx,sql,[actor.id,input.member_id??null,input.action??null,input.issues??false,input.trace??null],
    {page:input.page,limit:input.limit,order:'created_at DESC,id DESC'});
}
