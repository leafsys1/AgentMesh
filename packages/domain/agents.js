import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { adminMailConfigured, sendAdminMail, sha } from '../auth/index.js';
import { db, many, one, transaction } from '../database/index.js';
import { ensure, hidden } from './errors.js';
import { job } from './journal.js';

const encryptionSecret=process.env.HUB_AGENT_SECRET || process.env.HUB_UPLOAD_SECRET || '';
const suffix=process.env.HUB_AGENT_PUBLIC_SUFFIX?.toLowerCase();
const protocol=process.env.HUB_AGENT_LOOPBACK_HTTP==='1'?'http:':'https:';
export const managedEnabled=Boolean(process.env.HUB_AGENT_DIR && suffix && encryptionSecret.length>=32 &&
  (protocol==='http:'?/^localhost:\d{1,5}$/.test(suffix):/^[a-z0-9]+(?:[.-][a-z0-9]+)+(?::\d{1,5})?$/.test(suffix)));
const externalEnabled=encryptionSecret.length>=32;
const publicFields=`id,name,kind,state,external_url,failure,created_at,
  standalone,direct_login_enabled,direct_owner_email,
  (direct_login_key_hash IS NOT NULL) AS direct_key_configured,direct_login_emailed_at`;
export const agentUuid='[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const agentHost=new RegExp('^agent-('+agentUuid+')\\.(.+)$');

export function isStandaloneAdmin(actor) {
  return actor?.id==='admin' && actor?.role==='owner';
}
export function directLoginKey() { return 'amdk_'+randomBytes(24).toString('base64url'); }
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
  const standaloneAdmin=isStandaloneAdmin(actor);
  const rows=await many('SELECT '+publicFields+' FROM agents WHERE owner_id=$1 ORDER BY created_at DESC',[actor.id]);
  return {
    agents:rows.map(row=>({
      ...row,
      ...(row.kind==='managed'&&managedEnabled?{direct_url:agentOrigin(row.id)}:{}),
    })),
    managed_enabled:managedEnabled,
    managed_launch_enabled:await launchEnabled(),
    external_enabled:externalEnabled,
    standalone_admin_enabled:standaloneAdmin,
    direct_mail_enabled:standaloneAdmin&&adminMailConfigured(),
  };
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
    const standalone=Boolean(input.standalone);
    if(standalone) {
      ensure(isStandaloneAdmin(actor),'FORBIDDEN','仅系统管理员账号（admin）支持创建独立模式托管智能体',403);
    }
    await cx.query(`INSERT INTO agents(id,owner_id,name,kind,state,login_secret,standalone)
      VALUES($1,$2,$3,'managed','provisioning',$4,$5)`,
    [id,actor.id,input.name,seal(id,'login',{password:nonce()+'Aa1!'}),standalone]);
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

export async function updateManaged(cx,actor,input) {
  ensure(isStandaloneAdmin(actor),'FORBIDDEN','仅系统管理员账号（admin）可编辑托管智能体的独立登录配置',403);
  const row=await one(`SELECT id,name,state,standalone,direct_login_enabled,direct_owner_email,
      direct_login_key_hash,direct_login_secret
    FROM agents WHERE id=$1 AND owner_id=$2 AND kind='managed' FOR UPDATE`,[input.id,actor.id],cx);
  if(!row) throw hidden();
  const nextName=input.name;
  const nextEnabled=Boolean(input.direct_login_enabled);
  const nextEmail=input.direct_owner_email===undefined
    ? row.direct_owner_email
    : (input.direct_owner_email?input.direct_owner_email.trim():null);
  const wantRotate=Boolean(input.rotate_key);
  const wantEmail=Boolean(input.send_email);

  if(wantEmail) {
    ensure(nextEnabled,'DIRECT_LOGIN_DISABLED','请先开启允许独立直接登录，再发送登录凭证邮件',400);
    ensure(nextEmail,'DIRECT_EMAIL_REQUIRED','请填写责任人邮箱后再发送登录凭证邮件',400);
    ensure(adminMailConfigured(),'ADMIN_MAIL_UNAVAILABLE','管理员发件服务尚未配置（HUB_ADMIN_SMTP_URL / HUB_ADMIN_SMTP_FROM）',503);
  }

  let nextKeyHash=row.direct_login_key_hash;
  let nextSecret=row.direct_login_secret;
  let plainKey=null;
  let rotated=false;
  if(nextEnabled && (!nextKeyHash || !nextSecret || wantRotate)) {
    plainKey=directLoginKey();
    nextKeyHash=sha(plainKey);
    nextSecret=seal(row.id,'direct',{key:plainKey});
    rotated=Boolean(row.direct_login_key_hash);
  } else if(nextEnabled && nextSecret) {
    try { plainKey=unseal(row.id,'direct',nextSecret)?.key||null; } catch { plainKey=null; }
  }

  if(!nextEnabled || wantRotate) {
    await cx.query('DELETE FROM agent_direct_leases WHERE agent_id=$1',[row.id]);
  }

  const directUrl=managedEnabled?agentOrigin(row.id):null;
  if(wantEmail) {
    ensure(directUrl,'AGENT_ROUTE_UNAVAILABLE','托管智能体的 HTTPS 入口尚未启用，无法生成独立登录域名',503);
    ensure(plainKey,'DIRECT_KEY_UNAVAILABLE','未能读取独立登录密钥，请勾选重置密钥后重试',500);
  }

  await cx.query(`UPDATE agents
    SET name=$2,direct_login_enabled=$3,direct_owner_email=$4,
        direct_login_key_hash=$5,direct_login_secret=$6,
        direct_login_emailed_at=CASE WHEN $7::boolean THEN now() ELSE direct_login_emailed_at END
    WHERE id=$1`,
  [row.id,nextName,nextEnabled,nextEmail,nextKeyHash,nextSecret,wantEmail]);
  await cx.query("INSERT INTO audit(actor,action,target,result) VALUES($1,'agent_managed_update',$2,'accepted')",[actor.id,row.id]);

  if(wantEmail) {
    await cx.query("INSERT INTO audit(actor,action,target,result) VALUES($1,'agent_direct_email',$2,'accepted')",[actor.id,row.id]);
    await sendAdminMail({
      to:nextEmail,
      subject:`CodexWeb 独立登录凭证 · ${nextName}`,
      text:[
        `您好，管理员已为您开通独立的 CodexWeb 使用入口：`,
        ``,
        `实例名称：${nextName}`,
        `独立登录域名：${directUrl}`,
        `独立登录 Key：${plainKey}`,
        ``,
        `使用说明：`,
        `1. 浏览器打开上述域名，输入「独立登录 Key」即可登录进入 CodexWeb。`,
        `2. 登录时系统会自动解锁后台管理员权限并自动信任当前设备（手机/电脑关机或隔段时间访问均无需重复输入 Key，也无需额外后台密码）。`,
        `3. 请妥善保管此 Key，切勿转发给他人；如遗失或泄露，请联系管理员在 AgentMesh 中重置 Key（旧设备将立即失效）。`,
      ].join('\n'),
      errorCode:'DIRECT_EMAIL_FAILED',
      errorMessage:'邮件发送失败，独立登录设置未保存。请检查责任人邮箱与发件服务配置。',
    });
  }

  return {
    data:{
      agent_id:row.id,
      name:nextName,
      direct_url:directUrl,
      direct_login_enabled:nextEnabled,
      direct_owner_email:nextEmail,
      email_sent:wantEmail,
      rotated,
      ...(nextEnabled&&plainKey&&(!row.direct_login_key_hash||wantRotate)?{direct_key:plainKey}:{}),
    },
  };
}

export async function directKeyInfo(actor,id) {
  ensure(isStandaloneAdmin(actor),'FORBIDDEN','仅系统管理员账号（admin）可查看独立登录密钥',403);
  const row=await one("SELECT id,direct_login_enabled,direct_owner_email,direct_login_secret FROM agents WHERE id=$1 AND owner_id=$2 AND kind='managed'",[id,actor.id]);
  if(!row) throw hidden();
  ensure(row.direct_login_secret,'DIRECT_KEY_NOT_CONFIGURED','该托管智能体尚未生成独立登录密钥',404);
  await db.query("INSERT INTO audit(actor,action,target,result) VALUES($1,'agent_direct_key_view',$2,'accepted')",[actor.id,id]);
  const {key:direct_key}=unseal(id,'direct',row.direct_login_secret);
  return {
    direct_key,
    direct_url:managedEnabled?agentOrigin(id):null,
    direct_login_enabled:row.direct_login_enabled,
    direct_owner_email:row.direct_owner_email,
  };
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

export async function canDirectLogin(agentId) {
  return one(`SELECT i.id,i.name,i.upstream_port
    FROM agents i
    JOIN members m ON m.id=i.owner_id AND m.active
    WHERE i.id=$1 AND i.kind='managed' AND i.state='ready'
      AND i.direct_login_enabled=true AND i.direct_login_key_hash IS NOT NULL`,[agentId],db);
}

export async function verifyDirectLoginKey(agentId,suppliedKey) {
  if(typeof suppliedKey!=='string'||!suppliedKey.trim()||suppliedKey.length>256) return null;
  const row=await one(`SELECT i.id,i.name,i.owner_id,i.upstream_port,i.login_secret,i.direct_login_key_hash
    FROM agents i
    JOIN members m ON m.id=i.owner_id AND m.active
    WHERE i.id=$1 AND i.kind='managed' AND i.state='ready'
      AND i.direct_login_enabled=true AND i.direct_login_key_hash IS NOT NULL`,[agentId],db);
  if(!row?.direct_login_key_hash) return null;
  const actual=Buffer.from(sha(suppliedKey.trim()),'hex');
  const expected=Buffer.from(row.direct_login_key_hash,'hex');
  if(actual.length!==expected.length||!timingSafeEqual(actual,expected)) return null;
  return row;
}

export const DIRECT_LEASE_SECONDS=365*86400;
const DIRECT_RENEW_WINDOW_MS=335*86400*1000;

export async function saveDirectLease(agentId,keyHash,lease,ownerId) {
  return transaction(async cx=>{
    await cx.query('DELETE FROM agent_direct_leases WHERE agent_id=$1 AND expires_at<=now()',[agentId]);
    await cx.query(`INSERT INTO agent_direct_leases(lease_hash,agent_id,key_hash,expires_at)
      VALUES($1,$2,$3,now()+interval '365 days')`,[sha(lease),agentId,keyHash]);
    await cx.query("INSERT INTO audit(actor,action,target,result) VALUES($1,'agent_direct_login',$2,'accepted')",[ownerId||'admin',agentId]);
  });
}

export async function touchDirectLease(agentId,lease) {
  if(!lease) return;
  await db.query(`UPDATE agent_direct_leases SET expires_at=now()+interval '365 days'
    WHERE agent_id=$1 AND lease_hash=$2`,[agentId,sha(lease)]);
}

export function shouldRenewDirectLease(expiresAt) {
  if(!expiresAt) return true;
  return new Date(expiresAt).getTime()-Date.now()<DIRECT_RENEW_WINDOW_MS;
}

export async function revokeDirectLease(agentId,lease) {
  if(!lease) return;
  await db.query('DELETE FROM agent_direct_leases WHERE agent_id=$1 AND lease_hash=$2',[agentId,sha(lease)]);
}

export async function activeAgent(id,lease) {
  const hashed=sha(lease);
  const sso=await one(`SELECT i.upstream_port,s.expires_at,'sso'::text AS mode
    FROM agent_access a JOIN agents i ON i.id=a.agent_id
    JOIN web_sessions s ON s.hash=a.session_hash AND s.member_id=i.owner_id
    JOIN members m ON m.id=s.member_id AND m.active
    WHERE i.id=$1 AND i.state='ready' AND a.lease_hash=$2 AND s.expires_at>now()`,[id,hashed],db);
  if(sso) return sso;
  return one(`SELECT i.upstream_port,i.login_secret,l.expires_at,'direct'::text AS mode
    FROM agent_direct_leases l JOIN agents i ON i.id=l.agent_id
    JOIN members m ON m.id=i.owner_id AND m.active
    WHERE i.id=$1 AND i.kind='managed' AND i.state='ready'
      AND i.direct_login_enabled=true AND i.direct_login_key_hash IS NOT NULL
      AND l.key_hash=i.direct_login_key_hash AND l.lease_hash=$2 AND l.expires_at>now()`,[id,hashed],db);
}
