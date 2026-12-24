import { createHash, randomBytes, scrypt as derive, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import nodemailer from 'nodemailer';
import { db, many, one, transaction } from '../database/index.js';
import { ensure, forbid, hidden, HubError } from '../domain/errors.js';
import { readMcpActivity } from '../mcp/activity.js';

const scrypt = promisify(derive);
export const sha = value => createHash('sha256').update(value).digest('hex');
export const secret = (prefix = 'hub') => prefix + '_' + randomBytes(32).toString('base64url');
const scryptOptions = { N:32768, r:8, p:1, maxmem: 64 * 1024 * 1024 };
const fallbackSalt = '00000000000000000000000000000000';

export async function passwordHash(password) {
  const salt = randomBytes(16).toString('hex');
  return salt + ':' + (await scrypt(password,salt,32,scryptOptions)).toString('hex');
}

export async function login({ id, password }) {
  const member = await one('SELECT id,name,role,password_hash,active FROM members WHERE id=$1',[id]);
  const [salt, expected] = member?.password_hash?.split(':') || [fallbackSalt,'0'.repeat(64)];
  const actual = await scrypt(password,salt,32,scryptOptions);
  ensure(timingSafeEqual(actual,Buffer.from(expected,'hex')) && member?.active,'UNAUTHENTICATED','账号或密码不正确',401);
  const session = secret('hubs');
  const current = await transaction(async cx => {
    const row=await one('SELECT id,name,role,active,password_hash FROM members WHERE id=$1 FOR UPDATE',[member.id],cx);
    ensure(row?.active && row.password_hash===member.password_hash,'UNAUTHENTICATED','账号或密码不正确',401);
    await cx.query("DELETE FROM web_sessions WHERE member_id=$1 AND expires_at<=now()",[member.id]);
    await cx.query("INSERT INTO web_sessions VALUES($1,$2,now()+interval '12 hours')",[sha(session),member.id]);
    await cx.query("INSERT INTO audit(actor,action,result) VALUES ($1,'web_login','accepted')",[member.id]);
    return row;
  });
  return {session,member:{id:current.id,name:current.name,role:current.role}};
}

export async function browserActor(session) {
  if (!/^hubs_[\w-]{43}$/.test(session || '')) return null;
  const member = await one(`SELECT m.id,m.name,m.role FROM web_sessions s JOIN members m ON m.id=s.member_id
    WHERE s.hash=$1 AND s.expires_at>now() AND m.active`,[sha(session)]);
  return member ? {...member,source:'web',session} : null;
}

export async function tokenActor(authorization, scope) {
  const matched = /^Bearer (hub_[\w-]{43})$/.exec(authorization || '');
  if (!matched) return null;
  const member = await one(`SELECT m.id,m.name,m.role,t.id AS token_id FROM access_tokens t
    JOIN members m ON m.id=t.member_id WHERE t.hash=$1 AND t.scope=$2 AND t.revoked_at IS NULL
    AND t.expires_at>now() AND m.active`,[sha(matched[1]),scope]);
  if (!member) return null;
  await db.query("UPDATE access_tokens SET last_used_at=now() WHERE id=$1 AND (last_used_at IS NULL OR last_used_at<now()-interval '1 minute')",[member.token_id]);
  return {...member,source:scope};
}

const tokenFields = 'id,scope,label,created_at,expires_at,last_used_at,revoked_at';

async function managedMember(actor,target,cx,nextRole) {
  orgAdmin(actor);
  if(target===actor.id) throw forbid();
  const administrator=await one('SELECT role FROM members WHERE id=$1 AND active FOR SHARE',[actor.id],cx);
  orgAdmin(administrator);
  const member=await one('SELECT role,active,email FROM members WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',[target],cx);
  if (!member) throw hidden();
  if (member.role==='owner' || (administrator.role!=='owner' && (member.role==='admin'||nextRole==='admin'))) throw forbid();
  return member;
}

export async function tokens(actor,target=actor.id) {
  const delegated=target!==actor.id;
  return transaction(async cx=>{
    if (delegated) await managedMember(actor,target,cx);
    return many(`SELECT ${tokenFields} FROM access_tokens WHERE member_id=$1 AND deleted_at IS NULL
      AND ($2::boolean=false OR scope='mcp') ORDER BY created_at DESC LIMIT 100`,[target,delegated],cx);
  });
}

export async function tokenMcpActivity(actor,id,target,query) {
  return transaction(async cx=>{
    if(target!==actor.id) await managedMember(actor,target,cx);
    const token=await one("SELECT id,last_used_at FROM access_tokens WHERE member_id=$1 AND id=$2 AND scope='mcp'",[target,id],cx);
    if(!token) throw hidden();
    return readMcpActivity(cx,token,query.view,query.before);
  });
}

export async function createToken(actor,input,target=actor.id,connection) {
  const delegated=target!==actor.id;
  const primary=delegated?'mcp':input.scope;
  const pair=!delegated&&(primary==='mcp'?input.with_memory:input.with_mcp);
  const scopes=pair?[primary,primary==='mcp'?'memory':'mcp']:[primary];
  async function issue(cx) {
    const member=delegated?await managedMember(actor,target,cx):
      await one('SELECT active FROM members WHERE id=$1 FOR UPDATE',[target],cx);
    ensure(member?.active,'MEMBER_DISABLED','该成员已停用',409);
    const active = await one('SELECT count(*)::int AS count FROM access_tokens WHERE member_id=$1 AND revoked_at IS NULL AND expires_at>now()',[target],cx);
    ensure(active.count+scopes.length<=20,'TOKEN_LIMIT','本次签发超过有效令牌上限，请先撤销旧令牌',409);
    const issued=[];
    for(const scope of scopes) {
      const value=secret();
      const entry=await one(`INSERT INTO access_tokens(hash,member_id,scope,label,expires_at)
        VALUES($1,$2,$3,$4,now()+$5::int*interval '1 day') RETURNING ${tokenFields}`,[sha(value),target,scope,input.label,input.days],cx);
      await cx.query("INSERT INTO audit(actor,action,target,result) VALUES($1,'token_issue',$2,'accepted')",[actor.id,entry.id]);
      issued.push({...entry,member_id:target,token:value});
    }
    const [credential,secondary]=issued;
    return secondary?{...credential,[secondary.scope]:secondary}:credential;
  }
  return connection?issue(connection):transaction(issue);
}

export async function revokeToken(actor,id,target=actor.id) {
  const delegated=target!==actor.id;
  return transaction(async cx => {
    if (delegated) await managedMember(actor,target,cx);
    const result = await one(`UPDATE access_tokens SET revoked_at=COALESCE(revoked_at,now())
      WHERE id=$1 AND member_id=$2 AND deleted_at IS NULL AND ($3::boolean=false OR scope='mcp') RETURNING ${tokenFields}`,[id,target,delegated],cx);
    if (!result) throw hidden();
    await cx.query("INSERT INTO audit(actor,action,target,result) VALUES($1,'token_revoke',$2,'accepted')",[actor.id,id]);
    return result;
  });
}

export async function deleteToken(actor,id,target=actor.id) {
  const delegated=target!==actor.id;
  return transaction(async cx=>{
    if(delegated) await managedMember(actor,target,cx);
    const token=await one(`SELECT revoked_at,deleted_at FROM access_tokens
      WHERE id=$1 AND member_id=$2 AND ($3::boolean=false OR scope='mcp') FOR UPDATE`,[id,target,delegated],cx);
    if(!token) throw hidden();
    ensure(token.revoked_at,'TOKEN_NOT_REVOKED','请先撤销令牌，再删除记录',409);
    if(!token.deleted_at) {
      await cx.query('UPDATE access_tokens SET deleted_at=now() WHERE id=$1',[id]);
      await cx.query("INSERT INTO audit(actor,action,target,result) VALUES($1,'token_delete',$2,'accepted')",[actor.id,id]);
    }
    return {id};
  });
}

export async function changePassword(actor,current,next) {
  await transaction(async cx=>{
    const row=await one('SELECT password_hash FROM members WHERE id=$1 AND active FOR UPDATE',[actor.id],cx);
    if(!row) throw hidden();
    const [salt,digest]=row.password_hash.split(':');
    const derived=await scrypt(current,salt,32,scryptOptions);
    ensure(timingSafeEqual(derived,Buffer.from(digest,'hex')),'UNAUTHENTICATED','当前组织密码不正确',400);
    await cx.query('UPDATE members SET password_hash=$2 WHERE id=$1',[actor.id,await passwordHash(next)]);
    await cx.query('DELETE FROM web_sessions WHERE member_id=$1 AND hash<>$2',[actor.id,sha(actor.session)]);
    await cx.query("INSERT INTO audit(actor,action,result) VALUES($1,'password_change','committed')",[actor.id]);
  });
}

export function orgAdmin(actor) {
  if (!['admin','owner'].includes(actor?.role)) throw forbid();
}

export async function seedMember(cx, member) {
  return one(`INSERT INTO members(id,name,email,role,password_hash) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT DO NOTHING RETURNING id,name,role,active`,
    [member.id,member.name,member.email ?? null,member.role,await passwordHash(member.password)],cx);
}

export async function setMember(actor, target, update) {
  return transaction(async cx => {
    await managedMember(actor,target,cx,update.role);
    const result=await one('UPDATE members SET active=COALESCE($2,active),role=COALESCE($3,role) WHERE id=$1 RETURNING id,name,role,active',
      [target,update.active ?? null,update.role ?? null],cx);
    if (!result.active) await revokeMemberAccess(cx,target);
    await cx.query("INSERT INTO audit(actor,action,target,result) VALUES($1,'member_update',$2,'accepted')",[actor.id,target]);
    return result;
  });
}

async function revokeMemberAccess(cx,target) {
  await cx.query('DELETE FROM web_sessions WHERE member_id=$1',[target]);
  await cx.query('UPDATE access_tokens SET revoked_at=now() WHERE member_id=$1 AND revoked_at IS NULL',[target]);
}

export async function resetMemberPassword(actor,target,next) {
  await updateMemberSettings(actor,target,{password:{kind:'manual',next}});
  return {ok:true};
}

export const adminMailConfigured=()=>Boolean(process.env.HUB_ADMIN_SMTP_URL&&process.env.HUB_ADMIN_SMTP_FROM);

export async function sendAdminMail({to,subject,text,errorCode='ADMIN_MAIL_FAILED',errorMessage='发件失败，请检查收件邮箱和发件服务。'}) {
  let transport;
  try {
    const endpoint=new URL(process.env.HUB_ADMIN_SMTP_URL);
    transport=nodemailer.createTransport({
      host:endpoint.hostname,port:Number(endpoint.port)||undefined,secure:endpoint.protocol==='smtps:',
      auth:endpoint.username?{user:decodeURIComponent(endpoint.username),pass:decodeURIComponent(endpoint.password)}:undefined,
      connectionTimeout:8000,greetingTimeout:8000,socketTimeout:12000,
    });
    const sent=await transport.sendMail({from:process.env.HUB_ADMIN_SMTP_FROM,to,subject,text});
    ensure(sent.accepted.length===1,errorCode,errorMessage,502);
  } catch(error) {
    if(error instanceof HubError) throw error;
    throw new HubError(errorCode,errorMessage,502);
  } finally {
    transport?.close();
  }
}

async function emailPassword(target,email,password) {
  const loginUrl=new URL('/',process.env.HUB_MCP_URL||'https://mcp.leafs.dpdns.org:8899/mcp');
  await sendAdminMail({
    to:email,
    subject:'AgentMesh 组织密码已重置',
    text:`账号 ${target}\n新密码 ${password}\n\n请登录 ${loginUrl.href} 并修改组织密码。`,
    errorCode:'PASSWORD_EMAIL_FAILED',
    errorMessage:'发件失败，账号设置未保存。请检查成员邮箱和发件服务。',
  });
}

export async function updateMemberSettings(actor,target,update) {
  return transaction(async cx=>{
    const current=await managedMember(actor,target,cx,update.role);
    const email=update.email===undefined?current.email:update.email;
    const generated=update.password?.kind==='random';
    const sendEmail=generated&&update.password.send_email===true;
    if(sendEmail) {
      ensure(current.active,'MEMBER_DISABLED','请先恢复该成员的账号，再发送组织密码',409);
      ensure(email,'MEMBER_EMAIL_REQUIRED','填写成员邮箱后才能发送密码',400);
      ensure(adminMailConfigured(),'ADMIN_MAIL_UNAVAILABLE','管理员发件服务尚未配置',503);
    }
    const next=generated?randomBytes(18).toString('base64url'):update.password?.next;
    const hash=next===undefined?null:await passwordHash(next);
    const member=await one(`UPDATE members SET role=COALESCE($2,role),email=$3,password_hash=COALESCE($4,password_hash)
      WHERE id=$1 RETURNING id,name,role,email,active`,[target,update.role??null,email,hash],cx);
    if(update.role!==undefined||update.email!==undefined)
      await cx.query("INSERT INTO audit(actor,action,target,result) VALUES($1,'member_update',$2,'accepted')",[actor.id,target]);
    if(next!==undefined) {
      await cx.query('DELETE FROM web_sessions WHERE member_id=$1',[target]);
      await cx.query("INSERT INTO audit(actor,action,target,result) VALUES($1,'member_password_reset',$2,'committed')",[actor.id,target]);
      if(sendEmail) {
        await cx.query("INSERT INTO audit(actor,action,target,result) VALUES($1,'member_password_email',$2,'accepted')",[actor.id,target]);
        await emailPassword(target,email,next);
      }
    }
    return {member,email_sent:sendEmail,generated_password:generated&&!sendEmail?next:undefined};
  });
}

export async function deleteMember(actor,target) {
  return transaction(async cx=>{
    await managedMember(actor,target,cx);
    const inUse=await one(`SELECT
      EXISTS(SELECT 1 FROM runs r JOIN tasks t ON t.active_run_id=r.id WHERE r.member_id=$1 AND r.released_at IS NULL) AS running,
      EXISTS(SELECT 1 FROM reservations WHERE member_id=$1 AND released_at IS NULL AND end_at>now()) AS reserved`,[target],cx);
    ensure(!inUse.running&&!inUse.reserved,'MEMBER_IN_USE','请先交接该成员负责的执行任务或释放其资源预约',409);
    await cx.query('UPDATE members SET active=false,deleted_at=now() WHERE id=$1',[target]);
    await revokeMemberAccess(cx,target);
    await cx.query("INSERT INTO audit(actor,action,target,result) VALUES($1,'member_delete',$2,'committed')",[actor.id,target]);
    return {ok:true};
  });
}
