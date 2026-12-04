import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { sha } from '../auth/index.js';
import { db, many, one, transaction } from '../database/index.js';
import { ensure, hidden } from './errors.js';
import { job } from './journal.js';

const encryptionSecret=process.env.HUB_AGENT_SECRET || process.env.HUB_UPLOAD_SECRET || '';
const suffix=process.env.HUB_AGENT_PUBLIC_SUFFIX?.toLowerCase();
const protocol=process.env.HUB_AGENT_LOOPBACK_HTTP==='1'?'http:':'https:';
export const managedEnabled=Boolean(process.env.HUB_AGENT_DIR && suffix && encryptionSecret.length>=32 &&
  (protocol==='http:'?/^localhost:\d{1,5}$/.test(suffix):/^[a-z0-9]+(?:[.-][a-z0-9]+)+(?::\d{1,5})?$/.test(suffix)));
const externalEnabled=encryptionSecret.length>=32;
const publicFields='id,name,kind,state,external_url,failure,created_at';
export const agentUuid='[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const agentHost=new RegExp('^agent-('+agentUuid+')\\.(.+)$');

export function managedHost(host) {
  const match=agentHost.exec(host);
  return managedEnabled&&match?.[2]===suffix?match[1]:null;
}
export function agentOrigin(id) { return protocol+'//agent-'+id+'.'+suffix; }
let ingress={until:0,reachable:false,check:null};
async function launchEnabled({wait=false}={}) {
  if(!managedEnabled) return false;
  if(protocol==='http:') return true;
  if(Date.now()>ingress.until&&!ingress.check) {
    const url=agentOrigin('00000000-0000-0000-0000-000000000000')+'/.agentmesh/healthz';
    ingress.check=fetch(url,{signal:AbortSignal.timeout(3000),redirect:'error'})
      .then(async response=>response.ok && (await response.text())==='agentmesh-gateway')
      .catch(()=>false)
      .then(reachable=>{
        ingress={until:Date.now()+20000,reachable,check:null};
        return reachable;
      });
  }
  return wait&&ingress.check?ingress.check:ingress.reachable;
}
export function nonce() { return randomBytes(32).toString('base64url'); }

function key() { return createHmac('sha256',encryptionSecret).update('AgentMesh instance secrets v1').digest(); }
export function seal(id,type,value) {
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key(),iv);
  cipher.setAAD(Buffer.from(id+':'+type));
  return Buffer.concat([iv,cipher.update(JSON.stringify(value),'utf8'),cipher.final(),cipher.getAuthTag()]).toString('base64url');
}
export function unseal(id,type,value) {
  const buffer=Buffer.from(value,'base64url');
  const cipher=createDecipheriv('aes-256-gcm',key(),buffer.subarray(0,12));
  cipher.setAAD(Buffer.from(id+':'+type));
  cipher.setAuthTag(buffer.subarray(-16));
  return JSON.parse(Buffer.concat([cipher.update(buffer.subarray(12,-16)),cipher.final()]).toString());
}

export async function agents(actor) {
  return {agents:await many('SELECT '+publicFields+' FROM agents WHERE owner_id=$1 ORDER BY created_at DESC',[actor.id]),
    managed_enabled:managedEnabled,managed_launch_enabled:await launchEnabled(),external_enabled:externalEnabled};
}

function externalUrl(value) {
  let url;
  try { url=new URL(value); } catch { /* report the same error for all invalid URLs */ }
  ensure(url&&['http:','https:'].includes(url.protocol)&&!url.username&&!url.password,
    'INVALID_AGENT_URL','请输入有效的 HTTP 或 HTTPS CodexWeb 地址',400);
  return url.href;
}
export function agentInputFingerprint(input) {
  const {access_key,...metadata}=input;
  return {...metadata,...(access_key?{access_key_hash:sha(access_key)}:{})};
}
export async function addAgent(cx,actor,input) {
  const id=randomUUID();
  if(input.kind==='external') {
    ensure(externalEnabled,'AGENT_SECRET_UNAVAILABLE','智能体密钥存储尚未配置',503);
    await cx.query(`INSERT INTO agents(id,owner_id,name,kind,state,external_url,login_secret)
      VALUES($1,$2,$3,'external','ready',$4,$5)`,[id,actor.id,input.name,externalUrl(input.url),seal(id,'login',{access_key:input.access_key})]);
  } else {
    ensure(managedEnabled,'AGENT_ROUTE_UNAVAILABLE','托管智能体的 HTTPS 入口尚未启用',503);
    await cx.query(`INSERT INTO agents(id,owner_id,name,kind,state,login_secret)
      VALUES($1,$2,$3,'managed','provisioning',$4)`,
    [id,actor.id,input.name,seal(id,'login',{password:nonce()+'Aa1!'})]);
    await job(cx,'agent_provision','agent_provision:'+id,{agent_id:id});
  }
  return {data:{agent_id:id}};
}

export async function retryAgent(cx,actor,input) {
  const row=await one("SELECT state FROM agents WHERE id=$1 AND owner_id=$2 AND kind='managed' FOR UPDATE",[input.id,actor.id],cx);
  if(!row) throw hidden();
  ensure(managedEnabled,'AGENT_ROUTE_UNAVAILABLE','托管智能体的 HTTPS 入口尚未启用',503);
  ensure(row.state==='failed','AGENT_NOT_FAILED','当前智能体无需重试',409);
  await cx.query("UPDATE agents SET state='provisioning',failure=NULL WHERE id=$1",[input.id]);
  await job(cx,'agent_provision','agent_retry:'+input.id+':'+input.client_request_id,{agent_id:input.id});
  return {data:{agent_id:input.id}};
}

export async function externalKey(actor,id) {
  const row=await one("SELECT login_secret FROM agents WHERE id=$1 AND owner_id=$2 AND kind='external'",[id,actor.id]);
  if(!row) throw hidden();
  await db.query("INSERT INTO audit(actor,action,target,result) VALUES($1,'agent_external_key',$2,'accepted')",[actor.id,id]);
  return unseal(id,'login',row.login_secret);
}
export async function updateExternal(cx,actor,input) {
  const row=await one("SELECT id FROM agents WHERE id=$1 AND owner_id=$2 AND kind='external' FOR UPDATE",[input.id,actor.id],cx);
  if(!row) throw hidden();
  await cx.query(`UPDATE agents SET name=$2,external_url=$3,login_secret=COALESCE($4,login_secret) WHERE id=$1`,
    [input.id,input.name,externalUrl(input.url),input.access_key?seal(input.id,'login',{access_key:input.access_key}):null]);
  return {data:{agent_id:input.id}};
}

export async function deleteExternal(cx,actor,input) {
  const row=await one("DELETE FROM agents WHERE id=$1 AND owner_id=$2 AND kind='external' RETURNING id",
    [input.id,actor.id],cx);
  if(!row) throw hidden();
  return {data:{agent_id:row.id}};
}

export async function launchAgent(actor,id) {
  ensure(managedEnabled,'AGENT_ROUTE_UNAVAILABLE','托管智能体的 HTTPS 入口尚未启用',503);
  const row=await one("SELECT state FROM agents WHERE id=$1 AND owner_id=$2 AND kind='managed'",[id,actor.id]);
  if(!row) throw hidden();
  ensure(row.state==='ready','AGENT_NOT_READY','智能体还未就绪',409);
  ensure(await launchEnabled({wait:true}),'AGENT_ROUTE_UNAVAILABLE','托管智能体的 HTTPS 入口尚未接通',503);
  return transaction(async cx=>{
    const ticket=nonce();
    const session=sha(actor.session);
    await cx.query('DELETE FROM agent_access WHERE session_hash=$1 AND lease_hash IS NULL AND ticket_expires<=now()',[session]);
    const saved=await one(`INSERT INTO agent_access(ticket_hash,agent_id,session_hash)
      SELECT $1,$2,hash FROM web_sessions WHERE hash=$3 AND member_id=$4 AND expires_at>now() RETURNING agent_id`,
    [sha(ticket),id,session,actor.id],cx);
    ensure(saved,'UNAUTHENTICATED','请重新登录组织账号',401);
    await cx.query("INSERT INTO audit(actor,action,target,result) VALUES($1,'agent_launch',$2,'accepted')",[actor.id,id]);
    return {url:agentOrigin(id)+'/.agentmesh/launch#'+ticket};
  });
}

export async function claimLaunch(agentId,ticket,lease) {
  return one(`UPDATE agent_access a SET lease_hash=$3 FROM agents i,web_sessions s,members m
    WHERE a.ticket_hash=$1 AND a.agent_id=$2 AND a.lease_hash IS NULL AND a.ticket_expires>now()
      AND i.id=a.agent_id AND i.state='ready' AND i.owner_id=s.member_id
      AND s.hash=a.session_hash AND s.expires_at>now() AND m.id=s.member_id AND m.active
    RETURNING i.upstream_port,i.login_secret`,[sha(ticket),agentId,sha(lease)]);
}

export async function activeAgent(id,lease) {
  return one(`SELECT i.upstream_port,s.expires_at FROM agent_access a JOIN agents i ON i.id=a.agent_id
    JOIN web_sessions s ON s.hash=a.session_hash AND s.member_id=i.owner_id
    JOIN members m ON m.id=s.member_id AND m.active
    WHERE i.id=$1 AND i.state='ready' AND a.lease_hash=$2 AND s.expires_at>now()`,[id,sha(lease)],db);
}
