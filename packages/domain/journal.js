import { createHash } from 'node:crypto';
import { db, json, one, transaction } from '../database/index.js';
import { bindingAccess, taskAccess } from './access.js';
import { ensure, hidden } from './errors.js';

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value==='object') return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
  return value;
}

export function requestHash(input) {
  return createHash('sha256').update(json(canonical(input))).digest('hex');
}

// 页面刚加载时数据本来就是新的，从头重放历史事件只会把每条历史事件变一次全量重取。
// 没有游标的新连接从当前队尾开始；断线重连带 Last-Event-ID，仍然增量补齐。
export const RESYNC_GAP = 200;
export function eventStartCursor(provided, head) {
  if(provided===undefined||provided===null||provided==='') return head;
  const value=Number(provided);
  return Number.isSafeInteger(value)&&value>=0?value:head;
}
export const eventNeedsResync = (cursor,head) => head-cursor > RESYNC_GAP;

export function event(cx,actor,kind,taskId,refs={},bindingId=null) {
  return cx.query('INSERT INTO events(task_id,member_id,binding_id,kind,refs,source) VALUES($1,$2,$3,$4,$5,$6)',
    [taskId,actor.id,bindingId,kind,json(refs),actor.source]);
}

export function job(cx,kind,key,payload) {
  return cx.query('INSERT INTO jobs(kind,dedupe,payload) VALUES($1,$2,$3) ON CONFLICT(dedupe) DO NOTHING',
    [kind,key,json(payload)]);
}

export async function notify(cx, taskId, memberId, kind, key, payload = null) {
  if (!memberId) return;
  const notice=await one(`INSERT INTO notifications(member_id,task_id,kind,dedupe,payload) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(dedupe) DO NOTHING RETURNING id`,[memberId,taskId,kind,key,payload?json(payload):null],cx);
  if (notice) await job(cx,'email','email:'+notice.id,{notice_id:notice.id});
}

async function verifyActor(cx,actor) {
  const row=await one('SELECT id,name,role FROM members WHERE id=$1 AND active FOR SHARE',[actor.id],cx);
  ensure(row,'UNAUTHENTICATED','组织成员资格已失效',401);
  if (actor.token_id) {
    const token=await one('SELECT id FROM access_tokens WHERE id=$1 AND member_id=$2 AND revoked_at IS NULL AND expires_at>now() FOR SHARE',
      [actor.token_id,actor.id],cx);
    ensure(token,'UNAUTHENTICATED','组织令牌已失效',401);
  }
  return {...actor,...row};
}

async function operationVisibility(cx,actor,record) {
  if (record.task_id) await taskAccess(cx,actor,record.task_id);
  if (record.binding_id && !['session_detach','task_handoff'].includes(record.kind)) {
    const binding=await bindingAccess(cx,actor,record.binding_id,record.task_id,{active:false});
    ensure(binding.state!=='revoked','CONSENT_REVOKED','该回执关联的共享范围已撤回');
  }
}

function receipt(row) {
  return {...row.result,operation_id:row.id,status:'committed',recorded_at:row.created_at};
}

export async function executeWrite(actor,kind,input,handler,fingerprint) {
  return transaction(async cx => {
    actor=await verifyActor(cx,actor);
    const key=input.client_request_id, hash=requestHash(fingerprint?fingerprint(input):input);
    await cx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[actor.id+'|'+kind+'|'+key]);
    const known=await one('SELECT * FROM operations WHERE member_id=$1 AND kind=$2 AND client_request_id=$3',[actor.id,kind,key],cx);
    if (known) {
      await operationVisibility(cx,actor,known);
      ensure(known.request_hash===hash,'IDEMPOTENCY_CONFLICT','该请求键已用于不同内容');
      return receipt(known);
    }
    const value=await handler(cx,actor,input);
    const row=await one(`INSERT INTO operations(member_id,kind,client_request_id,request_hash,task_id,binding_id,result)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,result,created_at`,
      [actor.id,kind,key,hash,value.task_id ?? null,value.operation_binding_id ?? input.binding_id ?? null,json(value.data)],cx);
    await cx.query("INSERT INTO audit(actor,action,target,result) VALUES($1,$2,$3,'committed')",
      [actor.id,kind,value.task_id ?? row.id]);
    return receipt(row);
  });
}

export async function operationGet(cx,actor,params) {
  const row=params.operation_id
    ? await one('SELECT * FROM operations WHERE member_id=$1 AND id=$2',[actor.id,params.operation_id],cx)
    : await one('SELECT * FROM operations WHERE member_id=$1 AND client_request_id=$2 AND kind=$3',[actor.id,params.client_request_id,params.operation_kind],cx);
  if (!row) throw hidden();
  await operationVisibility(cx,actor,row);
  return receipt(row);
}

export async function auditFailure(actor,action,result) {
  await db.query('INSERT INTO audit(actor,action,result) VALUES($1,$2,$3)',[actor?.id || null,action,result]).catch(()=>{});
}
