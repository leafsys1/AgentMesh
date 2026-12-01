import { readFile } from 'node:fs/promises';
import { HubError } from '../domain/errors.js';

const upstream=process.env.HUB_HINDSIGHT_URL?.replace(/\/+$/,'');
const tokenFile=process.env.HUB_HINDSIGHT_TOKEN_FILE;
export const configured=Boolean(upstream);
let cachedHealth;
export const bank=(id)=>'hub-v1-source-'+id;
export const sourcePath=(id)=>'/v1/default/banks/'+bank(id);
export const isTaskBank=source=>['task','task_with_legacy'].includes(source.hindsight_layout);
export const taskBank=taskId=>'hub-v2-task-'+taskId;
export const memoryBank=source=>isTaskBank(source)?taskBank(source.task_id):bank(source.id);
export const memoryPath=source=>'/v1/default/banks/'+encodeURIComponent(memoryBank(source));
const sourceTagPrefix='agentmesh-source:';
export const sourceTag=source=>sourceTagPrefix+source.id;
export const memoryScope=source=>isTaskBank(source)?{tags:[sourceTag(source)],tags_match:'all_strict'}:{};
export function scopedMemoryUnit(source,row){
  if(!isTaskBank(source))return row.document_id===source.id||!row.document_id;
  const tag=sourceTag(source);
  if(!Array.isArray(row.tags)||!row.tags.includes(tag))return false;
  if(row.fact_type==='observation')return !row.document_id&&row.tags.length===1;
  return row.document_id===source.id&&!row.tags.some(value=>
    typeof value==='string'&&value.startsWith(sourceTagPrefix)&&value!==tag);
}
export function listMemoryPath(source,{type,limit,offset}){
  const query=new URLSearchParams({type,limit:String(limit),offset:String(offset),state:'valid'});
  if(isTaskBank(source)){
    query.append('tags',sourceTag(source));
    query.set('tags_match','all_strict');
    if(type!=='observation')query.set('document_id',source.id);
  }
  return memoryPath(source)+'/memories/list?'+query;
}
export function memoryDocumentScope(source) {
  const tags=['source:team-agent-hub','task:'+source.task_id];
  if(!isTaskBank(source))return {tags};
  const tag=sourceTag(source);
  return {tags:[...tags,tag],observation_scopes:[[tag]]};
}

export async function hindsight(path,{method='GET',body,timeout=6000,missing=false,maxBinaryBytes}={}) {
  if(!configured) throw new HubError('DEPENDENCY_UNAVAILABLE','Hindsight 未配置',503);
  const headers={accept:'application/json'};
  const multipart=body instanceof FormData;
  if(body&&!multipart) headers['content-type']='application/json';
  try {
    const token=tokenFile?(await readFile(tokenFile,'utf8')).trim():'';
    if(token) headers.authorization='Bearer '+token;
    const response=await fetch(upstream+path,{method,headers,body:multipart?body:body?JSON.stringify(body):undefined,
      signal:AbortSignal.timeout(timeout),redirect:'error'});
    if(response.status===404&&missing) return null;
    if(!response.ok) throw new HubError('HINDSIGHT_HTTP_'+response.status,'Hindsight 返回 HTTP '+response.status,503);
    if(response.status===204) return {};
    if(maxBinaryBytes){
      const chunks=[];
      let size=0;
      for await(const chunk of response.body??[]){
        size+=chunk.byteLength;
        if(size>maxBinaryBytes)throw new HubError('HINDSIGHT_ARCHIVE_TOO_LARGE','迁移归档超出大小上限',503);
        chunks.push(chunk);
      }
      return Buffer.concat(chunks,size);
    }
    return await response.json();
  } catch(error) {
    if(error instanceof HubError) throw error;
    throw new HubError('DEPENDENCY_UNAVAILABLE','Hindsight 暂不可达',503);
  }
}

export async function health() {
  if(!configured) return {state:'not_configured'};
  if(cachedHealth?.until>Date.now()) return cachedHealth.value;
  let value;
  try {
    await hindsight('/v1/default/banks?limit=1',{timeout:3500});
    value={state:'available'};
  } catch(error) {
    const reason=['HINDSIGHT_HTTP_401','HINDSIGHT_HTTP_403'].includes(error.code)?'authentication_failed':'upstream_unavailable';
    value={state:'unavailable',reason};
  }
  cachedHealth={value,until:Date.now()+20000};
  return value;
}

export async function semantic(source,query) {
  const result=await hindsight(memoryPath(source)+'/memories/recall',{
    method:'POST',body:{query,budget:'low',max_tokens:400,...memoryScope(source)},timeout:5000,
  });
  return Array.isArray(result.results)&&result.results.some(item=>item.document_id===source.id&&scopedMemoryUnit(source,item));
}
