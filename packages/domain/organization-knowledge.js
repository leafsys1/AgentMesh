import {createHash,randomUUID} from 'node:crypto';
import {many,one,transaction} from '../database/index.js';
import {credentialFree,mayWrite} from './access.js';
import {ensure,hidden} from './errors.js';
import {job as enqueue} from './journal.js';
import {createFolder} from './knowledge-folders.js';
import {createManualKnowledge,knowledgeUpdate} from './knowledge.js';
import {dailyDate} from './daily.js';
import * as memory from '../knowledge/gateway.js';

const bank=process.env.HUB_ORG_KNOWLEDGE_BANK||'hub-org-knowledge';
export {bank as organizationBank};
if(bank!=='agentmesh-shared-inference-kb'&&!/^hub-org-knowledge(?:-[a-z0-9-]+)?$/.test(bank)) throw new Error('Invalid organization knowledge bank');
const base='/v1/default/banks/'+bank;
const tag='scope:agentmesh-organization';
const published="k.state='published' AND k.kind='wiki' AND k.task_id IS NULL AND k.binding_id IS NULL AND k.checkpoint_id IS NULL AND k.daily_sources IS NULL";
const hash=value=>createHash('sha256').update(value).digest('hex');

async function topFolder(cx,actor,name) {
  await cx.query("SELECT pg_advisory_xact_lock(hashtextextended('knowledge-folders:organization',0))");
  const row=await one('SELECT id FROM knowledge_folders WHERE parent_id IS NULL AND name=$1',[name],cx);
  return row?.id??(await createFolder(cx,actor,{name,parent_id:null})).data.folder.id;
}
async function queueIndex(cx,row,actor){
  if(!row.organization_memory||!['pending','working','indexed'].includes(row.index_state)){
    await cx.query("UPDATE knowledge SET organization_memory=true,index_state='pending' WHERE id=$1",[row.id]);
    await enqueue(cx,'org_retain','org_retain:'+row.id+':'+randomUUID(),{knowledge_id:row.id,generation:row.generation,requested_by:actor.id});
    return 'pending';
  }
  return row.index_state;
}

export async function publishOrganizationKnowledge(cx,actor,input) {
  mayWrite(actor,2);
  const folder=input.folder_name?await topFolder(cx,actor,input.folder_name):input.folder_id;
  const {data:{knowledge:item}}=await createManualKnowledge(cx,actor,{
    day:dailyDate(new Date()),title:input.title,body:input.body,folder_id:folder,
  });
  await knowledgeUpdate(cx,actor,{knowledge_id:item.id,action:'publish',confirm:true});
  const row=await one('SELECT id,generation,organization_memory,index_state FROM knowledge WHERE id=$1',[item.id],cx);
  const index_state=await queueIndex(cx,row,actor);
  return {data:{knowledge_id:item.id,folder_id:item.folder_id,audience:'organization',state:'published',index_state}};
}

export async function withdrawOrganizationKnowledge(cx,actor,input) {
  mayWrite(actor,2);
  const row=await one(`SELECT k.id FROM knowledge k
    WHERE k.id=$1 AND k.member_id=$2 AND ${published} AND k.authored_on IS NOT NULL
    FOR UPDATE OF k`,[input.knowledge_id,actor.id],cx);
  if(!row) throw hidden();
  return knowledgeUpdate(cx,actor,{...input,action:'withdraw'});
}

export async function retainOrganizationKnowledge(cx,actor,input) {
  mayWrite(actor,2);
  const row=await one(`SELECT k.id,k.title,k.body,k.folder_id,k.generation,k.index_state,k.organization_memory
    FROM knowledge k WHERE k.id=$1 AND ${published} AND k.authored_on IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM knowledge_attachments a WHERE a.knowledge_id=k.id AND
        (a.format<>'markdown' OR a.bytes<>octet_length(k.body))) FOR UPDATE OF k`,[input.knowledge_id],cx);
  if(!row)throw hidden();
  credentialFree(row.title);credentialFree(row.body);
  ensure(row.body.trim(),'INVALID_INPUT','请选择含正文的组织知识',400);
  const index_state=await queueIndex(cx,row,actor);
  return {data:{knowledge_id:row.id,folder_id:row.folder_id,index_state,audience:'organization'}};
}

export async function recallOrganizationMemory(cx,actor,{query,folder_id,limit}){
  credentialFree(query);
  // Return canonical published text only. Recheck visibility and folder membership after remote retrieval.
  const exists=await one(`SELECT 1 FROM knowledge k WHERE k.organization_memory AND ${published} AND k.index_state='indexed'
    AND ($1::uuid IS NULL OR k.folder_id=$1) LIMIT 1`,[folder_id??null],cx);
  const health=await memory.health();
  if(!exists||health.state!=='available')return {items:[],hindsight:health,audience:'organization'};
  const recalled=await memory.hindsight(base+'/memories/recall',{method:'POST',body:{
    query,budget:'mid',max_tokens:2400,tags:[tag],tags_match:'all_strict',
  },timeout:15000});
  const ids=[...new Set((recalled.results||[]).map(r=>r.document_id).filter(id=>
    typeof id==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)))];
  const items=await many(`SELECT k.id,k.title,left(k.body,1200) AS body,k.folder_id,k.member_id,
    'semantic'::text AS match FROM knowledge k WHERE k.organization_memory AND ${published} AND k.index_state='indexed'
    AND k.id=ANY($1::uuid[]) AND ($2::uuid IS NULL OR k.folder_id=$2)
    ORDER BY array_position($1::uuid[],k.id) LIMIT $3`,[ids,folder_id??null,limit],cx);
  return {items,hindsight:health,audience:'organization'};
}

async function ensureBank() {
  const response=await memory.hindsight('/v1/default/banks?q='+encodeURIComponent(bank)+'&limit=100');
  if(response.banks?.some(row=>row.bank_id===bank))return;
  await memory.hindsight(base,{method:'PUT',body:{
    name:'AgentMesh 组织共享知识',retain_extraction_mode:'verbatim',enable_observations:false,
  }});
}
const operationState=response=>response?.status??response?.operation?.status;

export async function processOrganizationIndex(job) {
  // Both the Web withdrawal path and these jobs lock the same source row.
  // A forget waits for earlier async retain operations before deleting this document.
  return transaction(async cx=>{
    const id=job.payload.knowledge_id;
    const row=await one('SELECT id,title,body,generation,state FROM knowledge WHERE id=$1 AND organization_memory FOR UPDATE',[id],cx);
    if(!row||row.generation!==job.payload.generation)return {state:'skipped'};
    if(!memory.configured)return {state:'retry',delay:60,error:'HINDSIGHT_NOT_CONFIGURED'};
    if(job.kind==='org_forget'){
      if(row.state!=='withdrawn')return {state:'skipped'};
      const earlier=await many("SELECT id,remote_operation_id FROM jobs WHERE kind='org_retain' AND payload->>'knowledge_id'=$1",[id],cx);
      for(const previous of earlier) {
        const status=await memory.hindsight(base+'/operations/'+(previous.remote_operation_id||previous.id),{missing:true});
        if(['pending','processing','queued','running'].includes(operationState(status)))return {state:'retry',delay:10};
      }
      await memory.hindsight(base+'/documents/'+id,{method:'DELETE',missing:true});
      await cx.query("UPDATE knowledge SET index_state='removed' WHERE id=$1",[id]);
      return {state:'done',activity:'removed'};
    }
    if(row.state!=='published')return {state:'skipped'};
    await ensureBank();
    const operation=job.remote_operation_id||job.id;
    const status=operationState(await memory.hindsight(base+'/operations/'+operation,{missing:true}));
    const digest=hash(row.title+'\n\n'+row.body);
    if(!status||status==='not_found'){
      const accepted=await memory.hindsight(base+'/memories',{method:'POST',body:{async:true,operation_id:job.id,items:[{
        document_id:id,content:row.title+'\n\n'+row.body,update_mode:'replace',tags:[tag],
        metadata:{knowledge_id:id,sha256:digest,scope:'organization'},
      }]}});
      ensure(typeof accepted.operation_id==='string','HINDSIGHT_PROTOCOL','Hindsight 未返回操作编号',503);
      await cx.query('UPDATE jobs SET remote_operation_id=$2 WHERE id=$1',[job.id,accepted.operation_id]);
      return {state:'retry',delay:5,activity:'submitted'};
    }
    if(['pending','processing','queued','running'].includes(status))return {state:'retry',delay:5};
    if(status==='completed'){
      const doc=await memory.hindsight(base+'/documents/'+id,{missing:true});
      if(doc?.document_metadata?.sha256===digest&&Number(doc.memory_unit_count)>0){
        await cx.query("UPDATE knowledge SET index_state='indexed' WHERE id=$1",[id]);
        return {state:'done',activity:'indexed'};
      }
    }
    await cx.query("UPDATE knowledge SET index_state='failed' WHERE id=$1",[id]);
    return {state:'failed',error:'ORG_INDEX_NOT_VERIFIED'};
  });
}
