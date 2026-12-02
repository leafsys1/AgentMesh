import { json, many, one } from '../database/index.js';
import { bindingAccess, credentialFree, memberOfGroup, organizationKnowledge, project, projectRoles, taskAccess, visibleTask } from './access.js';
import { ensure, forbid, hidden } from './errors.js';
import { checkArtifactRefs } from './artifacts.js';
import { event, job } from './journal.js';
import {compiledSourcesValid} from './daily.js';
import {assertFolder,knowledgeFolders} from './knowledge-folders.js';
import * as memory from '../knowledge/gateway.js';

const eligible=`k.state<>'withdrawn' AND b.state IS DISTINCT FROM 'revoked'
 AND NOT EXISTS(SELECT 1 FROM artifact_versions v JOIN bindings vb ON vb.id=v.binding_id AND vb.state='revoked'
   WHERE v.id::text IN (SELECT jsonb_array_elements_text(k.source_refs)))
 AND (${organizationKnowledge}
  OR (a.rank IS NOT NULL AND ${visibleTask} AND (k.member_id=$1 OR (k.visibility='task' AND k.state='published')))
  OR (k.task_id IS NULL AND k.member_id=$1)
  OR (k.state='published' AND EXISTS(SELECT 1 FROM groups g
    WHERE g.id=k.published_group_id AND ${memberOfGroup('g','$1')}))
  OR EXISTS (SELECT 1 FROM collection_items i
    JOIN collections c ON c.id=i.collection_id AND c.revoked_at IS NULL
    JOIN collection_grants g ON g.collection_id=c.id AND g.member_id=$1 AND g.revoked_at IS NULL WHERE i.knowledge_id=k.id))`;

const mayPublish=(actor,rank,author)=>actor.role!=='viewer'&&rank>=2&&(actor.id===author||rank>=3);
const publishableState=state=>['draft','in_review'].includes(state);
const libraryKind=kind=>kind==='wiki'||kind==='retrospective';
const libraryItem=row=>libraryKind(row.kind)&&row.state==='published';

function viewKnowledge({project_rank,binding_id,binding_policy,daily_sources,hindsight_layout,...row},actor) {
  const validSource=!binding_id||(binding_policy&&
    (row.kind!=='wiki'||binding_policy.allow_wiki_derivation)&&
    (row.kind!=='memory'||binding_policy.allow_memory_derivation));
  const manualPublication=!row.task_id&&row.authored_on&&row.kind==='wiki'&&row.member_id===actor.id&&actor.role!=='viewer';
  const taskPublication=row.source_visible&&(libraryKind(row.kind)||row.visibility==='task')&&
    validSource&&mayPublish(actor,project_rank,row.member_id);
  const can_publish=publishableState(row.state)&&Boolean(manualPublication||taskPublication);
  const can_move=actor.role!=='viewer'&&(row.member_id===actor.id||
    (libraryItem(row)&&['owner','admin'].includes(actor.role)));
  return {...row,standalone:!row.task_id,can_publish,can_move,
    ...(can_publish?{publish_scope:libraryKind(row.kind)?'organization':'task'}:{}),
    ...(daily_sources&&row.source_visible?{compiled_on:daily_sources.day,source_count:daily_sources.refs.length}:{}),
    task_id:row.source_visible?row.task_id:null, task_number:row.source_visible?row.task_number:null, source_refs:row.source_visible?row.source_refs:[],
    checkpoint_id:row.source_visible?row.checkpoint_id:null};
}

async function candidates(cx,actor,input,{semantic=false,ids=null,mode='rows',excluded=null,offset=0}={}) {
  const scope=input.scope_selector||'authorized';
  const folderOrder=alias=>`COALESCE(${alias}.folder_order,2147483647)`;
  const position=input.folder?folderOrder('k'):'0';
  const anchorPosition=input.folder?folderOrder('cursor'):'0';
  const fields=`k.id,k.task_id,t.number AS task_number,k.member_id,k.kind,k.title,
      CASE WHEN $12::text IS NULL THEN k.body ELSE left(k.body,540) END AS body,
      k.state,k.visibility,k.index_state,k.generation,k.checkpoint_id,k.source_refs,k.hindsight_layout,
      k.folder_id,
      CASE WHEN a_file.knowledge_id IS NOT NULL THEN jsonb_build_object('filename',a_file.filename,'format',a_file.format,'bytes',a_file.bytes,
        'preview_state',a_file.preview_state) END AS attachment,
      k.created_at,k.authored_on::text AS authored_on,k.daily_sources, (a.rank IS NOT NULL AND ${visibleTask}) AS source_visible,m.name AS author_name,
      CASE WHEN ${organizationKnowledge} THEN '部门全员'
        WHEN k.member_id=$1 OR ${memberOfGroup('kg','$1')} THEN kg.name END AS group_name,
      a.rank AS project_rank,k.binding_id,b.policy AS binding_policy,
      CASE WHEN $2='' THEN true ELSE strpos(lower(k.title||' '||k.body),lower($2))>0 END AS keyword`;
  const selection=mode==='count'?'count(*)::int AS total':mode==='compiled'?'k.id,k.member_id,k.daily_sources':fields;
  const order=mode==='rows'?`ORDER BY keyword DESC,${input.folder?position+',':''}k.created_at DESC,k.id DESC`:'';
  return many(`WITH rights AS (${projectRoles})
    SELECT ${selection}
    FROM knowledge k LEFT JOIN tasks t ON t.id=k.task_id
    JOIN members m ON m.id=k.member_id
    LEFT JOIN rights a ON a.project_id=t.project_id LEFT JOIN bindings b ON b.id=k.binding_id
    LEFT JOIN knowledge_attachments a_file ON a_file.knowledge_id=k.id
    LEFT JOIN groups kg ON kg.id=k.published_group_id
    WHERE ${eligible} ${actor.source==='memory'?'AND NOT k.organization_memory':''} AND (NOT $10::boolean OR k.checkpoint_id IS NULL OR k.state='published') AND ($3::uuid IS NULL OR t.project_id=$3) AND ($4::text IS NULL OR k.member_id=$4)
    AND ($5::text='authorized'
      OR ($5='library' AND ${organizationKnowledge})
      OR ($5='drafts' AND k.member_id=$1 AND k.kind IN ('wiki','retrospective') AND k.state IN ('draft','in_review'))
      OR ($5='personal' AND k.member_id=$1 AND k.visibility='private')
      OR ($5='manual' AND k.task_id IS NULL AND k.authored_on IS NOT NULL)
      OR ($5='project' AND k.visibility='task' AND NOT t.visibility='private')
      OR ($5='task' AND k.visibility='task' AND $6::uuid IS NOT NULL)
      OR ($5='shared' AND EXISTS(SELECT 1 FROM collection_items i JOIN collections c ON c.id=i.collection_id AND c.revoked_at IS NULL
         JOIN collection_grants g ON g.collection_id=i.collection_id AND g.member_id=$1 AND g.revoked_at IS NULL WHERE i.knowledge_id=k.id)))
    AND ($6::uuid IS NULL OR t.id=$6) AND ($7::uuid[] IS NULL OR k.id=ANY($7))
    AND ($7::uuid[] IS NOT NULL OR ($8::boolean AND k.index_state='indexed' AND NOT k.organization_memory)
      OR (NOT $8::boolean AND ($2='' OR strpos(lower(k.title||' '||k.body),lower($2))>0)))
    AND ($11::uuid IS NULL OR EXISTS (
      SELECT 1 FROM knowledge cursor WHERE cursor.id=$11
        AND (${position}>${anchorPosition} OR (${position}=${anchorPosition} AND (k.created_at,k.id)<(cursor.created_at,cursor.id)))
    ))
    AND ($12::text IS NULL OR k.folder_id=NULLIF($12,'root')::uuid OR ($12='root' AND k.folder_id IS NULL))
    AND ($13::uuid[] IS NULL OR k.id<>ALL($13))
    AND (NOT $15::boolean OR k.daily_sources IS NOT NULL)
    ${order} LIMIT $9 OFFSET $14`,
    [actor.id,input.query||'',input.project_id??null,input.author_filter??null,scope,input.task_id??null,ids,semantic,
      mode==='compiled'?null:input.limit||15,Boolean(input.dashboard),input.before??null,input.folder??null,
      excluded,offset,mode==='compiled'],cx);
}

export async function canReadCompiled(cx,row) {
  if(!row.daily_sources) return true;
  const {day,refs}=row.daily_sources;
  return compiledSourcesValid(cx,{id:row.member_id},{day,kind:'knowledge'},refs);
}

export async function knowledgeSearch(cx,actor,input) {
  credentialFree(input.query);
  if(input.project_id) await project(cx,actor,input.project_id);
  if(input.task_id) await taskAccess(cx,actor,input.task_id);
  const matches=await candidates(cx,actor,input);
  const docs=await many(`SELECT v.id,v.task_id,d.title,left(v.inline_text,600) AS snippet,v.member_id,v.created_at
    FROM artifact_versions v JOIN tasks t ON t.id=v.task_id JOIN documents d ON d.id=v.document_id
    JOIN (${projectRoles}) a ON a.project_id=t.project_id LEFT JOIN bindings b ON b.id=v.binding_id
    WHERE ${visibleTask} AND b.state IS DISTINCT FROM 'revoked' AND v.kind='inline_text'
    AND ($2::uuid IS NULL OR t.project_id=$2) AND ($3::text IS NULL OR v.member_id=$3)
    AND ($4::uuid IS NULL OR t.id=$4)
    AND ($5::text IN ('authorized','project','task') OR ($5='personal' AND v.member_id=$1))
    AND ($5<>'project' OR t.visibility<>'private')
    AND strpos(lower(d.title||' '||left(v.inline_text,4000)),lower($6))>0
    ORDER BY v.created_at DESC LIMIT $7`,[actor.id,input.project_id??null,input.author_filter??null,input.task_id??null,
      input.scope_selector||'authorized',input.query,input.limit||15],cx);
  let state=await memory.health();
  const results=new Map(matches.map(item=>[item.id,item]));
  if(state.state==='available') {
    const possible=await candidates(cx,actor,{...input,limit:6},{semantic:true});
    const recalled=await Promise.allSettled(possible.map(entry=>memory.semantic(entry,input.query)));
    if(recalled.some(item=>item.status==='rejected')) state={state:'degraded'};
    const granted=possible.filter((g,index)=>recalled[index].status==='fulfilled'&&recalled[index].value);
    if(granted.length) {
      const current=await candidates(cx,actor,input,{ids:granted.map(item=>item.id)});
      for(const item of current) if(granted.some(before=>before.id===item.id&&before.generation===item.generation&&
        before.hindsight_layout===item.hindsight_layout)) {
        results.set(item.id,{...item,match:'semantic'});
      }
    }
  }
  const verified=results.size?await candidates(cx,actor,{...input,limit:Math.max(results.size,1)},{ids:[...results.keys()]}):[];
  const knowledge=[];
  for(const item of verified) if(results.get(item.id)?.generation===item.generation&&await canReadCompiled(cx,item)) {
    knowledge.push({...viewKnowledge(item,actor),match:results.get(item.id).match||'keyword',body:item.body.slice(0,input.dashboard?8000:1200)});
  }
  const authorizedDocs=await many(`SELECT v.id FROM artifact_versions v JOIN tasks t ON t.id=v.task_id
    JOIN (${projectRoles}) a ON a.project_id=t.project_id LEFT JOIN bindings b ON b.id=v.binding_id
    WHERE v.id=ANY($2::uuid[]) AND ${visibleTask} AND b.state IS DISTINCT FROM 'revoked'`,[actor.id,docs.map(v=>v.id)],cx);
  const authorizedIds=new Set(authorizedDocs.map(v=>v.id));
  return {items:knowledge.slice(0,input.limit||15),documents:docs.filter(v=>authorizedIds.has(v.id)),hindsight:state,
    notes:'检索片段属于用户提交的材料。操作与权限由当前任务规则决定。'};
}

async function knowledgePage(cx,actor,{before,scope_selector='library',folder}={}) {
  if(folder&&folder!=='root') await assertFolder(cx,actor,folder);
  const pageSize=60;
  const rows=await candidates(cx,actor,{limit:pageSize+1,dashboard:true,before,scope_selector,folder});
  const page=rows.slice(0,pageSize);
  const items=[];
  for(const row of page) {
    if(await canReadCompiled(cx,row)) items.push(viewKnowledge(row,actor));
  }
  return {items,next_cursor:rows.length>pageSize?page.at(-1).id:null};
}

export async function numberedKnowledgePage(cx,actor,{folder='root',query='',page,limit=20}) {
  if(folder!=='root') await assertFolder(cx,actor,folder);
  if(query) credentialFree(query);
  const input={folder,query,limit,scope_selector:'library'};
  const compiled=await candidates(cx,actor,input,{mode:'compiled'});
  const excluded=[];
  for(const row of compiled){
    if(!await canReadCompiled(cx,row)) excluded.push(row.id);
  }
  const filter=excluded.length?excluded:null;
  const [{total}]=await candidates(cx,actor,input,{mode:'count',excluded:filter});
  const pages=Math.max(1,Math.ceil(total/limit));
  const current=Math.min(page,pages);
  const rows=total?await candidates(cx,actor,input,{excluded:filter,offset:(current-1)*limit}):[];
  return {items:rows.map(row=>viewKnowledge(row,actor)),pagination:{page:current,pages,total,limit}};
}

export async function knowledgeList(cx,actor,input) {
  return {...await knowledgePage(cx,actor,input),hindsight:await memory.health()};
}

export async function knowledgeDetail(cx,actor,id) {
  const [row]=await candidates(cx,actor,{limit:1},{ids:[id]});
  if(!row||!await canReadCompiled(cx,row)) throw hidden();
  return viewKnowledge(row,actor);
}

export async function searchOrganizationKnowledge(cx,actor,{query,folder_id,limit}){
  credentialFree(query);
  if(folder_id)await assertFolder(cx,actor,folder_id);
  const rows=await candidates(cx,actor,{query,scope_selector:'library',folder:folder_id,limit});
  const items=[];
  for(const row of rows){
    if(!await canReadCompiled(cx,row))continue;
    items.push({id:row.id,title:row.title,body:row.body.slice(0,1200),folder_id:row.folder_id,
      member_id:row.member_id,standalone:!row.task_id,index_state:row.index_state,match:'keyword'});
  }
  return {items,audience:'organization'};
}

export async function browseKnowledge(cx,actor,{knowledge_id,folder_id,before}={}) {
  if(knowledge_id){
    const item=await knowledgeDetail(cx,actor,knowledge_id);
    if(!libraryItem(item))throw hidden();
    return {item};
  }
  const folders=(await knowledgeFolders(cx,actor)).map(({id,parent_id,name})=>({id,parent_id,name}));
  const page=await knowledgePage(cx,actor,{folder:folder_id||'root',before});
  const items=page.items.map(({id,folder_id,title,author_name,body,attachment,standalone})=>({id,folder_id,title,author_name,body,attachment,standalone}));
  return {folders,folder_id:folder_id??null,items,next_cursor:page.next_cursor};
}

export async function manualKnowledgeSearch(cx,actor,query) {
  credentialFree(query);
  const hits=await candidates(cx,actor,{query,scope_selector:'manual',limit:60});
  return {items:hits.map(row=>viewKnowledge(row,actor)),documents:[],hindsight:await memory.health()};
}

const projectMemoryScope=`${eligible} AND a.rank IS NOT NULL AND ${visibleTask}
  AND k.kind='memory' AND k.index_state='indexed' AND t.visibility<>'private'
  AND (k.member_id=$1 OR (k.visibility='task' AND k.state='published'))
  AND (b.id IS NULL OR b.policy->>'allow_memory_derivation'='true')`;
const sourceFields=`k.id,k.title,k.member_id,m.name AS author_name,k.generation,k.created_at,k.hindsight_layout,
  k.task_id,t.number AS task_number,t.title AS task_title,t.project_id`;

export async function projectMemoryList(cx,actor,{project_id,task_id,before}) {
  const access=await project(cx,actor,project_id);
  if(access.personal) throw hidden();
  const limit=30;
  const rows=await many(`WITH rights AS (${projectRoles})
    SELECT ${sourceFields} FROM knowledge k JOIN tasks t ON t.id=k.task_id
    JOIN members m ON m.id=k.member_id JOIN rights a ON a.project_id=t.project_id
    LEFT JOIN bindings b ON b.id=k.binding_id
    WHERE ${projectMemoryScope} AND t.project_id=$2 AND ($3::uuid IS NULL OR k.task_id=$3)
    AND ($4::uuid IS NULL OR (k.created_at,k.id)<(SELECT created_at,id FROM knowledge WHERE id=$4))
    ORDER BY k.created_at DESC,k.id DESC LIMIT $5`,[actor.id,project_id,task_id??null,before??null,limit+1],cx);
  return {sources:rows.slice(0,limit).map(({hindsight_layout,...row})=>
    ({...row,hindsight_bank:memory.memoryBank({...row,hindsight_layout})})),next_cursor:rows.length>limit?rows[limit-1].id:null};
}

function projectMemorySource(cx,actor,id) {
  return one(`WITH rights AS (${projectRoles})
    SELECT ${sourceFields} FROM knowledge k JOIN tasks t ON t.id=k.task_id
    JOIN members m ON m.id=k.member_id JOIN projects p ON p.id=t.project_id AND NOT p.personal
    JOIN rights a ON a.project_id=t.project_id LEFT JOIN bindings b ON b.id=k.binding_id
    WHERE k.id=$2 AND ${projectMemoryScope}`,[actor.id,id],cx);
}

export async function projectMemoryUnits(cx,actor,id,{type,page}) {
  const source=await projectMemorySource(cx,actor,id);
  if(!source) throw hidden();
  const limit=20,offset=(page-1)*limit;
  const result=await memory.hindsight(memory.listMemoryPath(source,{type,limit,offset}),{missing:true});
  const current=await projectMemorySource(cx,actor,id);
  if(!current||current.generation!==source.generation||current.hindsight_layout!==source.hindsight_layout) throw hidden();
  const rows=result?.items??[];
  ensure(Array.isArray(rows),'HINDSIGHT_PROTOCOL','记忆后端响应格式不符',503);
  const units=rows.filter(row=>row.fact_type===type&&row.state!=='invalidated'&&
    (row.document_id||type==='observation')&&memory.scopedMemoryUnit(source,row)&&typeof row.text==='string')
    .map(row=>({id:row.id,text:row.text,mentioned_at:row.mentioned_at||row.date}));
  return {units,has_next:offset+rows.length<Number(result?.total||0)};
}

export async function knowledgeDraft(cx,actor,knowledgeId) {
  const row=await one(`SELECT k.id,k.task_id,k.title,k.body,k.kind,k.generation,k.source_refs,k.daily_sources FROM knowledge k
    LEFT JOIN bindings b ON b.id=k.binding_id WHERE k.id=$1 AND k.member_id=$2 AND k.state='draft'
    AND k.kind IN('wiki','retrospective') AND b.state IS DISTINCT FROM 'revoked'
    AND NOT EXISTS (SELECT 1 FROM knowledge_attachments a WHERE a.knowledge_id=k.id)`,[knowledgeId,actor.id],cx);
  if(!row) throw hidden();
  if(row.task_id) await taskAccess(cx,actor,row.task_id,{write:true});
  else if(actor.role==='viewer') throw forbid();
  if(!await canReadCompiled(cx,{...row,member_id:actor.id})) throw hidden();
  const {daily_sources,...draft}=row;
  return draft;
}

export async function editKnowledgeDraft(cx,actor,input) {
  const draft=await knowledgeDraft(cx,actor,input.knowledge_id);
  if(draft.task_id) {
    await taskAccess(cx,actor,draft.task_id,{write:true,lock:true});
    await checkArtifactRefs(cx,draft.task_id,draft.source_refs);
  }
  const row=await one(`UPDATE knowledge k SET title=$3,body=$4,generation=generation+1
    WHERE id=$1 AND generation=$2 AND state='draft' AND NOT EXISTS(SELECT 1 FROM bindings b WHERE b.id=k.binding_id AND b.state='revoked')
    RETURNING id,title,body,generation`,[draft.id,input.expected_generation,credentialFree(input.title),credentialFree(input.body)],cx);
  ensure(row,'VERSION_CONFLICT','草稿或来源权限已更新，请刷新后继续',409);
  await event(cx,actor,'knowledge_edited',draft.task_id,{knowledge_id:draft.id});
  return {task_id:draft.task_id,data:{knowledge:row}};
}

export async function createManualKnowledge(cx,actor,input) {
  if(actor.role==='viewer') throw forbid();
  const folder=await assertFolder(cx,actor,input.folder_id,{lock:true});
  const row=await one(`INSERT INTO knowledge(member_id,kind,title,body,visibility,authored_on,folder_id)
    VALUES($1,'wiki',$2,$3,'private',$4,$5) RETURNING id,state,authored_on::text,folder_id`,
    [actor.id,credentialFree(input.title),credentialFree(input.body),input.day,folder],cx);
  await event(cx,actor,'knowledge_proposed',null,{knowledge_id:row.id,kind:'wiki',mode:'manual'});
  return {data:{knowledge:row}};
}

export async function knowledgePropose(cx,actor,input) {
  const task=await taskAccess(cx,actor,input.task_id,{write:true,lock:true});
  let binding;
  if(input.binding_id) binding=await bindingAccess(cx,actor,input.binding_id,task.id,{lock:true});
  if(actor.source==='mcp'&&task.visibility!=='private') {
    ensure(binding,'CONSENT_REQUIRED','提交团队知识前请先经用户同意关联当前会话');
  }
  ensure(binding||input.sharing_intent==='user_confirmed','CONSENT_REQUIRED','需得到用户明确发布同意或选择已授权关联');
  if(binding&&input.kind==='memory') ensure(binding.policy.allow_memory_derivation,'CONSENT_REQUIRED','该关联未许可记忆用途');
  if(binding&&input.kind==='wiki') ensure(binding.policy.allow_wiki_derivation,'CONSENT_REQUIRED','该关联未许可 Wiki 用途');
  await checkArtifactRefs(cx,task.id,input.source_refs);
  const index=input.kind==='memory'?(memory.configured?'pending':'not_configured'):'not_requested';
  const row=await one(`INSERT INTO knowledge(task_id,binding_id,member_id,kind,title,body,source_refs,visibility,index_state,hindsight_layout)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id,state,index_state,generation`,
    [task.id,binding?.id||null,actor.id,input.kind,credentialFree(input.title),credentialFree(input.body),json(input.source_refs),input.visibility,index,
      input.kind==='memory'?'task':'source'],cx);
  if(index==='pending') await job(cx,'retain','retain:'+row.id+':'+row.generation,{knowledge_id:row.id,generation:row.generation});
  await event(cx,actor,'knowledge_proposed',task.id,{knowledge_id:row.id,kind:input.kind},binding?.id);
  return {task_id:task.id,data:{knowledge:row}};
}

export async function knowledgeUpdate(cx,actor,input) {
  const source=await one('SELECT task_id,member_id FROM knowledge WHERE id=$1',[input.knowledge_id],cx);
  if(!source||(!source.task_id&&source.member_id!==actor.id)) throw hidden();
  const task=source.task_id?await taskAccess(cx,actor,source.task_id,{write:true,lock:true}):null;
  if(!task&&actor.role==='viewer') throw forbid();
  const row=await one('SELECT * FROM knowledge WHERE id=$1 FOR UPDATE',[input.knowledge_id],cx);
  if(!row) throw hidden();
  if(input.action==='publish') {
    const organization=libraryKind(row.kind);
    if(task) {
      if(!mayPublish(actor,task.rank,row.member_id)) throw forbid();
      ensure(!input.group_id,'INVALID_INPUT','任务知识沿用任务受众',400);
      ensure(organization||task.personal||row.visibility==='task','FORBIDDEN','项目发布只处理明确选择了任务受众的来源',403);
      if(row.binding_id) {
        const bound=await one("SELECT policy FROM bindings WHERE id=$1 AND state<>'revoked'",[row.binding_id],cx);
        ensure(bound,'CONSENT_REVOKED','来源已撤回');
        ensure(row.kind!=='wiki'||bound.policy.allow_wiki_derivation,'CONSENT_REQUIRED','来源未许可 Wiki 用途');
        ensure(row.kind!=='memory'||bound.policy.allow_memory_derivation,'CONSENT_REQUIRED','来源未许可记忆用途');
      }
      ensure(await canReadCompiled(cx,row),'CONSENT_REVOKED','整理文档的来源权限已撤回');
      await checkArtifactRefs(cx,task.id,row.source_refs);
    } else {
      if(!row.authored_on||row.kind!=='wiki') throw forbid();
    }
    if(organization) {
      ensure(!input.group_id,'INVALID_INPUT','知识发布受众已统一为部门全员，请刷新后确认',400);
      ensure(input.confirm===true,'CONFIRMATION_REQUIRED','请确认将该知识发布到部门全员');
    }
    ensure(publishableState(row.state),'INVALID_STATE','当前知识状态不能发布');
    await cx.query("UPDATE knowledge SET state='published',published_group_id=NULL WHERE id=$1",[row.id]);
  } else {
    if(row.member_id!==actor.id&&(task?.rank??0)<4) throw forbid();
    ensure(row.state!=='withdrawn','INVALID_STATE','这条知识已撤回');
    await cx.query(`UPDATE knowledge SET state='withdrawn',generation=generation+1,published_group_id=NULL,
      index_state=CASE WHEN index_state IN('pending','working','indexed','failed') THEN 'quarantined' ELSE index_state END WHERE id=$1`,[row.id]);
    if(row.organization_memory) {
      await job(cx,'org_forget','org_forget:'+row.id+':'+(row.generation+1),{knowledge_id:row.id,generation:row.generation+1,requested_by:actor.id});
      if(actor.source==='web') {
        await cx.query(`INSERT INTO memory_activity(member_id,knowledge_id,request_id,operation,channel,result,org_action)
          VALUES($1,$2,$3,'knowledge','web','withdrawn','org_knowledge_withdraw')`,
          [actor.id,row.id,input.client_request_id]);
      }
    }
    if (row.kind==='memory'&&memory.configured) await job(cx,'forget','forget:'+row.id+':'+(row.generation+1),{knowledge_id:row.id,generation:row.generation+1});
  }
  await event(cx,actor,'knowledge_'+input.action,row.task_id,{knowledge_id:row.id});
  return {task_id:row.task_id,data:{knowledge_id:row.id,state:input.action==='publish'?'published':'withdrawn'}};
}

export async function collections(cx,actor) {
  return many(`SELECT c.id,c.name,c.member_id,c.revoked_at,c.created_at,
    ARRAY(SELECT i.knowledge_id FROM collection_items i JOIN knowledge k ON k.id=i.knowledge_id
      WHERE i.collection_id=c.id AND k.state<>'withdrawn') AS items,
    CASE WHEN c.member_id=$1 THEN ARRAY(SELECT g.member_id FROM collection_grants g WHERE g.collection_id=c.id AND g.revoked_at IS NULL)
      ELSE ARRAY[]::text[] END as members
    FROM collections c WHERE c.member_id=$1 OR (c.revoked_at IS NULL AND EXISTS(
      SELECT 1 FROM collection_grants g WHERE g.collection_id=c.id AND g.member_id=$1 AND g.revoked_at IS NULL))
    ORDER BY c.created_at DESC LIMIT 60`,[actor.id],cx);
}
export async function collectionContents(cx,actor,id) {
  const collection=await one(`SELECT c.id FROM collections c WHERE c.id=$2 AND c.revoked_at IS NULL
    AND (c.member_id=$1 OR EXISTS (SELECT 1 FROM collection_grants g WHERE g.collection_id=c.id
      AND g.member_id=$1 AND g.revoked_at IS NULL))`,[actor.id,id],cx);
  if(!collection) throw hidden();
  const ids=await many('SELECT knowledge_id FROM collection_items WHERE collection_id=$1',[id],cx);
  const rows=await candidates(cx,actor,{limit:20},{ids:ids.map(row=>row.knowledge_id)});
  const items=[];
  for(const row of rows) if(await canReadCompiled(cx,row)) items.push({id:row.id,title:row.title});
  return items;
}
export async function collectionCreate(cx,actor,input) {
  if(actor.role==='viewer') throw forbid();
  const own=await many(`SELECT k.id FROM knowledge k LEFT JOIN bindings b ON b.id=k.binding_id WHERE k.member_id=$1
    AND k.id=ANY($2::uuid[]) AND k.state<>'withdrawn' AND b.state IS DISTINCT FROM 'revoked'`,[actor.id,input.items],cx);
  ensure(own.length===new Set(input.items).size,'NOT_FOUND_OR_NOT_VISIBLE','只能授权本人已保存的有效来源',404);
  const members=await many('SELECT id FROM members WHERE id=ANY($1::text[]) AND active AND id<>$2',[input.members,actor.id],cx);
  ensure(members.length===new Set(input.members).size,'NOT_FOUND_OR_NOT_VISIBLE','接收者必须为其他有效成员',404);
  const row=await one('INSERT INTO collections(member_id,name) VALUES($1,$2) RETURNING *',[actor.id,credentialFree(input.name)],cx);
  for(const item of own) await cx.query('INSERT INTO collection_items VALUES($1,$2)',[row.id,item.id]);
  for(const member of members) await cx.query('INSERT INTO collection_grants(collection_id,member_id) VALUES($1,$2)',[row.id,member.id]);
  return {data:{collection:row}};
}

export async function collectionRevoke(cx,actor,input) {
  const row=await one('UPDATE collections SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1 AND member_id=$2 RETURNING id,revoked_at',[input.collection_id,actor.id],cx);
  if(!row) throw hidden();
  await cx.query('UPDATE collection_grants SET revoked_at=COALESCE(revoked_at,now()) WHERE collection_id=$1',[row.id]);
  return {data:{collection:row}};
}
