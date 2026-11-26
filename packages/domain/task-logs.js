import {many} from '../database/index.js';
import {logPageSize,readLogPage} from './log-pagination.js';
import {projectRoles,taskAccess,visibleTask} from './access.js';
import {checkpointBody} from './checkpoint-language.js';

export async function taskLogs(cx,actor,{day,task_id,before,page,limit=logPageSize}) {
  if(task_id) await taskAccess(cx,actor,task_id);
  const scoped=`FROM checkpoints c JOIN members m ON m.id=c.member_id
    JOIN tasks t ON t.id=c.task_id JOIN (${projectRoles}) a ON a.project_id=t.project_id
    JOIN bindings b ON b.id=c.binding_id AND b.state<>'revoked'
    WHERE ${visibleTask} AND c.created_at>=$2::date::timestamp AT TIME ZONE 'Asia/Shanghai'
    AND c.created_at<($2::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai'`;
  const sql=`SELECT c.id,c.task_id,c.epoch,${checkpointBody('c')} AS body,c.created_at,c.source,m.name AS author_name,t.number,t.title,
    CASE WHEN c.body->'display_zh' IS NOT NULL THEN jsonb_build_object('stage',c.body->>'stage','summary',c.body->>'summary') END AS original_text
    ${scoped} AND ($3::uuid IS NULL OR t.id=$3)`;
  const scope=[actor.id,day];
  const values=[...scope,task_id??null];
  const tasks=await many(`SELECT DISTINCT t.id,t.number,t.title ${scoped} ORDER BY t.number DESC LIMIT 200`,scope,cx);
  if(page!==undefined){
    const result=await readLogPage(cx,sql,values,{page,limit,order:'created_at DESC,id DESC'});
    return {entries:result.records,tasks,pagination:result.pagination};
  }
  const rows=await many(`WITH visible AS (${sql}) SELECT * FROM visible
    WHERE $4::uuid IS NULL OR (created_at,id)<(SELECT v.created_at,v.id FROM visible v WHERE v.id=$4)
    ORDER BY created_at DESC,id DESC LIMIT $5`,[...values,before??null,limit+1],cx);
  const entries=rows.slice(0,limit);
  return {entries,tasks,next_cursor:rows.length>limit?entries.at(-1).id:null};
}
