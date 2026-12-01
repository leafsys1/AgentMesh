import {createHash} from 'node:crypto';
import {json,many,one} from '../database/index.js';
import {actorCurrent,credentialFree,mayWrite,projectRoles,taskAccess,visibleTask} from './access.js';
import {download} from './artifacts.js';
import {ensure,hidden} from './errors.js';
import {job as enqueue} from './journal.js';
import {resultEnvironment,resultLimits} from '../contracts/results.js';
import {extractResultFile,prepareResultText} from '../knowledge/result-extraction.js';
import {parseResultGitHub,readResultGitHub} from './result-github.js';
import {requireResultMirror} from './repository-mirror.js';

const fields=`r.id,r.member_id,r.project_name,r.testers,r.source_kind,r.task_id,r.github_url,r.github_mirrored,
  r.sources,r.generated,r.manual,r.generation,r.version,r.created_at,r.updated_at,t.number AS task_number,
  r.organization_visible,sharing.eligible AS organization_share_available,j.state AS job_state,j.error AS job_error`;
const cardsQuery=`WITH rights AS (${projectRoles})
  SELECT ${fields} FROM result_cards r
  LEFT JOIN tasks t ON t.id=r.task_id
  LEFT JOIN jobs j ON j.dedupe='result_compile:'||r.id||':'||r.generation
  CROSS JOIN LATERAL (SELECT r.generated IS NOT NULL AND NOT r.github_mirrored AND
    (r.task_id IS NULL OR (t.visibility='project' AND NOT EXISTS (
      SELECT 1 FROM projects p WHERE p.personal AND p.id IN(t.project_id,t.legacy_private_project_id)
    ) AND EXISTS (
      SELECT 1 FROM project_groups pg JOIN groups g ON g.id=pg.group_id
      WHERE pg.project_id=t.project_id AND g.all_members
    ))) AS eligible) sharing
  WHERE (r.member_id=$1 OR (r.organization_visible AND sharing.eligible))
    AND (r.task_id IS NULL OR (EXISTS(SELECT 1 FROM rights a WHERE a.project_id=t.project_id) AND ${visibleTask}))
    AND NOT EXISTS(SELECT 1 FROM bindings b WHERE b.id=ANY(r.source_bindings) AND b.state='revoked')`;
const fileFields='id,position,filename,bytes,content IS NOT NULL AS uploaded';
const initialContent={summary:'',tables:'',document:'',environment:Object.fromEntries(
  Object.keys(resultEnvironment).map(key=>[key,'']))};

function displayCard(row,{owner=true}={}) {
  const {job_state,job_error,generated,manual,generation,github_mirrored,...card}=row;
  const content={...initialContent,...generated,...manual,environment:{
    ...initialContent.environment,...generated?.environment,...manual.environment,
  }};
  const state=generated?'ready':!generation?'draft':
    job_state==='failed'||job_state==='skipped'?'failed':job_state==='working'?'working':'queued';
  if(!owner) {
    delete card.task_id;
    delete card.task_number;
    delete card.github_url;
    card.sources=[];
  }
  return {...card,content,state,error:state==='failed'?job_error:null};
}

async function mirrorVisible(cx,actor,row){
  if(!row.github_mirrored)return true;
  try{await requireResultMirror(cx,actor,parseResultGitHub(row.github_url).repository);return true;}
  catch(error){if(error.status===404)return false;throw error;}
}

async function cardRow(cx,actor,id,{lock=false,ownerOnly=false}={}){
  const row=await one(cardsQuery+' AND r.id=$2'+(ownerOnly?' AND r.member_id=$1':'')+(lock?' FOR UPDATE OF r':''),[actor.id,id],cx);
  if(!row||!await mirrorVisible(cx,actor,row))throw hidden();
  return row;
}

export async function resultCards(cx,actor,{query='',limit=24,offset=0}={}){
  const rows=await many(cardsQuery+`
    AND ($2='' OR strpos(lower(r.project_name),lower($2))>0 OR strpos(lower(r.testers),lower($2))>0)
    ORDER BY r.updated_at DESC,r.id DESC LIMIT $3 OFFSET $4`,[actor.id,query,limit+1,offset],cx);
  const items=[];
  for(const row of rows.slice(0,limit)){
    if(!await mirrorVisible(cx,actor,row))continue;
    const {content,sources,...card}=displayCard(row,{owner:row.member_id===actor.id});
    items.push({...card,summary:content.summary,missing:Object.values(content.environment).filter(value=>!value).length});
  }
  return {items,next_offset:rows.length>limit?offset+limit:null};
}

export async function resultDetail(cx,actor,id){
  const row=await cardRow(cx,actor,id);
  const owner=row.member_id===actor.id;
  const files=owner?await many('SELECT '+fileFields+' FROM result_card_files WHERE result_id=$1 ORDER BY position',[id],cx):[];
  return {card:displayCard(row,{owner}),files};
}

export async function createResult(cx,actor,input){
  mayWrite(actor,2);
  const source=input.source;
  if(source.kind==='task')await taskAccess(cx,actor,source.task_id);
  const link=source.kind==='github'?parseResultGitHub(source.url):null;
  const record=await one(`INSERT INTO result_cards(member_id,project_name,testers,source_kind,task_id,github_url)
    VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
  [actor.id,credentialFree(input.project_name),credentialFree(input.testers),source.kind,source.task_id??null,link?.url??null],cx);
  const files=[];
  for(const [position,file] of (source.files??[]).entries()){
    files.push(await one(`INSERT INTO result_card_files(result_id,position,filename,bytes)
      VALUES($1,$2,$3,$4) RETURNING ${fileFields}`,[record.id,position,credentialFree(file.filename),file.bytes],cx));
  }
  return {task_id:source.task_id,data:{id:record.id,files}};
}

export async function resultUploadInfo(cx,actor,resultId,fileId){
  mayWrite(actor,2);
  const info=await one(`SELECT f.bytes FROM result_card_files f JOIN result_cards r ON r.id=f.result_id
    WHERE r.id=$1 AND f.id=$2 AND r.member_id=$3`,[resultId,fileId,actor.id],cx);
  if(!info)throw hidden();
  return info;
}

export async function readResultUpload(stream,bytes){
  const chunks=[];
  let length=0;
  for await(const chunk of stream){
    length+=chunk.length;
    ensure(length<=bytes,'INVALID_LENGTH','附件大小超过登记信息',400);
    chunks.push(chunk);
  }
  ensure(length===bytes,'INVALID_LENGTH','附件大小与登记信息不符',400);
  return Buffer.concat(chunks,length);
}

export async function saveResultFile(cx,actor,resultId,fileId,buffer){
  actor=await actorCurrent(cx,actor,true);
  mayWrite(actor,2);
  await cardRow(cx,actor,resultId,{lock:true,ownerOnly:true});
  const file=await one('SELECT bytes,sha256 FROM result_card_files WHERE result_id=$1 AND id=$2',[resultId,fileId],cx);
  if(!file)throw hidden();
  ensure(buffer.length===file.bytes,'INVALID_LENGTH','附件大小与登记信息不符',400);
  const checksum=createHash('sha256').update(buffer).digest('hex');
  if(file.sha256){
    ensure(file.sha256===checksum,'VERSION_CONFLICT','该附件已上传不同内容',409);
    return {id:fileId,uploaded:true};
  }
  await cx.query('UPDATE result_card_files SET content=$1,sha256=$2 WHERE result_id=$3 AND id=$4',[buffer,checksum,resultId,fileId]);
  return {id:fileId,uploaded:true};
}

export async function queueResult(cx,actor,{result_id:id}){
  mayWrite(actor,2);
  const row=await cardRow(cx,actor,id,{lock:true,ownerOnly:true});
  if(!['draft','failed'].includes(displayCard(row).state))return {data:{id}};
  if(row.source_kind==='upload'){
    const missing=await one('SELECT id FROM result_card_files WHERE result_id=$1 AND content IS NULL LIMIT 1',[id],cx);
    ensure(!missing,'RESULT_FILES_MISSING','请上传已登记的全部原件',409);
  }
  const generation=row.generation+1;
  await cx.query('UPDATE result_cards SET generation=$1,updated_at=now() WHERE id=$2',[generation,id]);
  await enqueue(cx,'result_compile','result_compile:'+id+':'+generation,{result_id:id,generation});
  return {task_id:row.task_id,data:{id}};
}

export async function editResult(cx,actor,{result_id:id,expected_version,project_name,testers,content}){
  mayWrite(actor,2);
  const row=await cardRow(cx,actor,id,{lock:true,ownerOnly:true});
  ensure(row.version===expected_version,'VERSION_CONFLICT','成果已更新，请刷新后编辑',409);
  const before=displayCard(row).content;
  const manual={...row.manual};
  for(const key of ['summary','tables','document']){
    credentialFree(content[key]);
    if(content[key]!==before[key])manual[key]=content[key];
  }
  for(const field of Object.values(content.environment))credentialFree(field);
  const environment={...manual.environment};
  for(const key of Object.keys(resultEnvironment))if(content.environment[key]!==before.environment[key])environment[key]=content.environment[key];
  if(Object.keys(environment).length)manual.environment=environment;
  await cx.query('UPDATE result_cards SET project_name=$1,testers=$2,manual=$3,version=version+1,updated_at=now() WHERE id=$4',
    [credentialFree(project_name),credentialFree(testers),json(manual),id]);
  return {task_id:row.task_id,data:{id}};
}

export async function setResultVisibility(cx,actor,{result_id:id,expected_version,organization_visible}){
  mayWrite(actor,2);
  const row=await cardRow(cx,actor,id,{lock:true,ownerOnly:true});
  ensure(row.version===expected_version,'VERSION_CONFLICT','成果已更新，请刷新后设置可见范围',409);
  if(organization_visible) {
    ensure(row.organization_share_available,'RESULT_ORGANIZATION_UNAVAILABLE',
      '请先完成成果整理，并确认来源任务对组织开放。受限仓库的成果仅本人可见。',409);
    const content=displayCard(row).content;
    for(const value of [content.summary,content.tables,content.document,...Object.values(content.environment)]) credentialFree(value);
  }
  if(row.organization_visible!==organization_visible) {
    await cx.query('UPDATE result_cards SET organization_visible=$1,version=version+1,updated_at=now() WHERE id=$2',
      [organization_visible,id]);
  }
  return {task_id:row.task_id,data:{id,organization_visible}};
}

export async function downloadResultFile(cx,actor,resultId,fileId){
  await cardRow(cx,actor,resultId,{ownerOnly:true});
  const row=await one('SELECT filename,content FROM result_card_files WHERE result_id=$1 AND id=$2 AND content IS NOT NULL',
    [resultId,fileId],cx);
  if(!row)throw hidden();
  return row;
}

function collect(result,info,extraction){
  const {text,...details}=extraction;
  const source={...info,...details};
  result.sources.push(source);
  if(!text)return;
  const present=result.material.sources.reduce((count,item)=>count+item.text.length,0);
  const remaining=110000-present;
  if(remaining<=0){source.status='omitted';return;}
  if(text.length>remaining)source.status='partial';
  result.material.sources.push({...info,text:text.slice(0,remaining)});
}

async function taskSources(cx,actor,row,result){
  const task=await taskAccess(cx,actor,row.task_id);
  result.material.task={number:task.number,title:credentialFree(task.title)};
  const checkpoints=await many(`SELECT c.id,c.binding_id,c.created_at,c.body FROM checkpoints c JOIN bindings b ON b.id=c.binding_id
    WHERE c.task_id=$1 AND b.state<>'revoked' AND c.use_policy->>'allow_report_derivation' IS DISTINCT FROM 'false'
      AND b.policy->>'allow_report_derivation' IS DISTINCT FROM 'false'
    ORDER BY c.created_at DESC,c.id DESC LIMIT 24`,[task.id],cx);
  for(const source of checkpoints){
    const label='TASK-'+task.number+' 检查点 '+new Date(source.created_at).toISOString();
    const {stage,summary,execution_context,decisions,blockers,next_actions}=source.body;
    const body=JSON.stringify({stage,summary,execution_context,decisions,blockers,next_actions});
    collect(result,{label,kind:'checkpoint',id:source.id},prepareResultText(body,{limit:2600}));
    result.bindings.add(source.binding_id);
  }
  const artifacts=await many(`SELECT * FROM (
    SELECT DISTINCT ON (v.document_id) v.id,v.filename,v.bytes,v.kind,v.binding_id,v.created_at
    FROM artifact_versions v LEFT JOIN bindings b ON b.id=v.binding_id
    WHERE v.task_id=$1 AND v.artifact_state='committed' AND b.state IS DISTINCT FROM 'revoked'
    ORDER BY v.document_id,v.version DESC
  ) recent ORDER BY created_at DESC,id DESC LIMIT $2`,[task.id,resultLimits.files],cx);
  for(const source of artifacts){
    const info={label:credentialFree(source.filename),kind:'artifact',id:source.id};
    let extraction={status:'reference_only'};
    if(['inline_text','object'].includes(source.kind)){
      if(Number(source.bytes)>resultLimits.fileBytes)extraction={status:'too_large'};
      else {
        try{
          const {body}=await download(cx,actor,source.id);
          let buffer=body;
          if(!Buffer.isBuffer(buffer)){
            const chunks=[];
            let size=0;
            for await(const chunk of body){
              size+=chunk.length;
              if(size>resultLimits.fileBytes)throw new Error('Oversized artifact');
              chunks.push(chunk);
            }
            buffer=Buffer.concat(chunks,size);
          }
          extraction=await extractResultFile(source.filename,buffer);
        }catch{extraction={status:'failed'};}
      }
    }
    collect(result,info,extraction);
    if(source.binding_id)result.bindings.add(source.binding_id);
  }
}

export async function prepareResult(cx,job,{github=readResultGitHub}={}){
  const row=await one(`SELECT r.*,m.name,m.role FROM result_cards r JOIN members m ON m.id=r.member_id AND m.active
    WHERE r.id=$1 AND r.generation=$2`,[job.payload.result_id,job.payload.generation],cx);
  if(!row)return null;
  if(row.generated)return {completed:true};
  const actor={id:row.member_id,name:row.name,role:row.role};
  mayWrite(actor,2);
  const result={actor,material:{project:row.project_name,testers:row.testers,sources:[]},sources:[],bindings:new Set(),mirrored:false};
  if(row.source_kind==='task')await taskSources(cx,actor,row,result);
  if(row.source_kind==='upload'){
    const files=await many('SELECT id,filename FROM result_card_files WHERE result_id=$1 ORDER BY position',[row.id],cx);
    for(const file of files){
      const {content}=await one('SELECT content FROM result_card_files WHERE result_id=$1 AND id=$2',[row.id,file.id],cx);
      const info={label:file.filename,kind:'upload',id:file.id};
      collect(result,info,content?await extractResultFile(file.filename,content):{status:'missing'});
    }
  }
  if(row.source_kind==='github'){
    try {
      const {mirrored,files}=await github(cx,actor,parseResultGitHub(row.github_url));
      result.mirrored=mirrored;
      for(const file of files){
        const info={label:credentialFree(file.filename),kind:'github',revision:file.revision};
        collect(result,info,file.buffer?await extractResultFile(file.filename,file.buffer):{status:file.status});
      }
      if(!files.length)result.sources.push({kind:'github',label:'GitHub 链接',status:'unavailable'});
    }catch{result.sources.push({kind:'github',label:'GitHub 链接',status:'unavailable'});}
  }
  return result;
}

export async function finishResult(cx,job,result,output){
  const row=await cardRow(cx,result.actor,job.payload.result_id,{lock:true,ownerOnly:true});
  if(row.generation!==job.payload.generation||row.generated)return false;
  if(result.mirrored)await requireResultMirror(cx,result.actor,parseResultGitHub(row.github_url).repository);
  const bindings=[...result.bindings];
  const revoked=await one('SELECT id FROM bindings WHERE id=ANY($1::uuid[]) AND state=$2 LIMIT 1',
    [bindings,'revoked'],cx);
  if(revoked)return false;
  const saved=await one(`UPDATE result_cards SET generated=$1,sources=$2,source_bindings=$3,github_mirrored=$4,
    version=version+CASE WHEN $1::jsonb IS NULL THEN 0 ELSE 1 END,
    updated_at=now() WHERE id=$5 AND EXISTS (SELECT 1 FROM jobs WHERE id=$6 AND attempts=$7 AND state='working')
    RETURNING id`,[output?json(output):null,json(result.sources),bindings,result.mirrored,row.id,job.id,job.attempts],cx);
  return Boolean(saved);
}
