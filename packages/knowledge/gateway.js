import { readFile } from 'node:fs/promises';
import { HubError } from '../domain/errors.js';

const upstream=process.env.HUB_HINDSIGHT_URL?.replace(/\/+$/,'');
const tokenFile=process.env.HUB_HINDSIGHT_TOKEN_FILE;
export const configured=Boolean(upstream);
let cachedHealth;
export const bank=(id)=>'hub-v1-source-'+id;
export const sourcePath=(id)=>'/v1/default/banks/'+bank(id);

export async function hindsight(path,{method='GET',body,timeout=6000,missing=false}={}) {
  if(!configured) throw new HubError('DEPENDENCY_UNAVAILABLE','Hindsight 未配置',503);
  const headers={accept:'application/json'};
  if(body) headers['content-type']='application/json';
  try {
    const token=tokenFile?(await readFile(tokenFile,'utf8')).trim():'';
    if(token) headers.authorization='Bearer '+token;
    const response=await fetch(upstream+path,{method,headers,body:body?JSON.stringify(body):undefined,
      signal:AbortSignal.timeout(timeout),redirect:'error'});
    if(response.status===404&&missing) return null;
    if(!response.ok) throw new HubError('HINDSIGHT_HTTP_'+response.status,'Hindsight 返回 HTTP '+response.status,503);
    if(response.status===204) return {};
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
  const result=await hindsight(sourcePath(source.id)+'/memories/recall',{
    method:'POST',body:{query,budget:'low',max_tokens:400},timeout:5000,
  });
  return Array.isArray(result.results)&&result.results.some(item=>item.document_id===source.id);
}
