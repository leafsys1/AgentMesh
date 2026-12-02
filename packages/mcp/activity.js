import { db, many } from '../database/index.js';
import { tools } from '../contracts/index.js';
import { credentialFree } from '../domain/access.js';
import { describeMcpAction } from './activity-descriptions.js';
import { readClientSession } from './client-session.js';

const operations=new Set([
  'initialize','notifications/initialized','notifications/cancelled','ping','tools/list','tools/call',
  'resources/list','resources/templates/list','resources/read','resources/subscribe','resources/unsubscribe',
  'prompts/list','prompts/get','logging/setLevel','completion/complete',
]);
const retention={access:200,request:500};
const pageSize=20;

function clientText(value,maxLength) {
  if(typeof value!=='string') return null;
  const trimmed=value.trim();
  if(!trimmed||trimmed.length>maxLength||!/^[\p{L}\p{N}._+@/ ()-]+$/u.test(trimmed)) return null;
  try {return credentialFree(trimmed);}
  catch {return null;}
}

const clientAlias=name=>name.toLowerCase().replace(/[^a-z0-9]/g,'').replace(/^(codexclirs|openaicodex)$/,'codex')
  .replace(/^claudecode$/,'claude').replace(/^deepseekharness(?:desktop|web)?$/,'dsh');
const sameClient=(a,b)=>clientAlias(a.name)===clientAlias(b.name)&&(!a.version||!b.version||a.version===b.version);

export function requestClient(actor,request,messages=[]) {
  const declared=messages.filter(rpc=>rpc?.method==='initialize').map(rpc=>({
    name:clientText(rpc.params?.clientInfo?.name,96),version:clientText(rpc.params?.clientInfo?.version,64),
  })).filter(info=>info.name);
  const header=request.headers?.['x-agentmesh-client'];
  if(header!==undefined) {
    // One explicit product/version only. It is a declaration, never authentication.
    const match=typeof header==='string'&&/^([A-Za-z][A-Za-z0-9._-]{0,95})\/([A-Za-z0-9][A-Za-z0-9._+-]{0,63})$/.exec(header);
    if(!match||!clientText(header,161)) return {};
    declared.unshift({name:match[1],version:match[2]});
  }
  const ua=request.headers?.['user-agent'];
  if(typeof ua==='string'&&ua.length<=512) {
    try {
      credentialFree(ua);
      // Generic fetch/node/python/browser identifiers cannot identify an Agent.
      for(const match of ua.matchAll(/(?:^|\s)(codex_cli_rs|openai-codex|claude-code|gemini-cli|dsh)\/([0-9][A-Za-z0-9._+-]{0,63})(?=\s|$)/gi)) {
        declared.push({name:match[1],version:match[2]});
      }
    } catch { return {}; }
  }
  const session=messages.some(rpc=>rpc?.method==='initialize')?null:readClientSession(actor.token_id,request.headers?.['mcp-session-id']);
  if(session) declared.unshift(session);
  if(!declared.length||declared.some(info=>!sameClient(declared[0],info))) return {};
  return declared[0];
}

function activityEntry(actor,request,rpc,diagnostic,client) {
  const method=rpc?.method;
  const operation=diagnostic?'connection/check':
    operations.has(method)?method:request.method==='POST'?'other':request.method;
  const category=method==='tools/call'?'request':'access';
  const tool=rpc?.params?.name;
  return {tokenId:actor.token_id,requestId:request.id,category,operation,
    toolName:method==='tools/call'&&typeof tool==='string'&&Object.hasOwn(tools,tool)?tool:null,
    clientName:client.name??null,clientVersion:client.version??null,resultCode:null,handshake:false,rpcId:rpc?.id};
}

export function startMcpActivity(actor,request,diagnostic) {
  const rpc=request.method==='POST'?request.body:undefined;
  const messages=Array.isArray(rpc)?rpc:[rpc];
  const client=requestClient(actor,request,messages);
  const entries=(messages.length?messages:[undefined]).map(message=>activityEntry(actor,request,message,diagnostic,client));
  return Array.isArray(rpc)?{...entries[0],operation:'batch',entries}:entries[0];
}

function rpcResult(message) {
  if(Number.isSafeInteger(message?.error?.code)) return 'RPC_'+message.error.code;
  if(!message?.result?.isError) return 'OK';
  for(const item of message.result.content??[]) {
    if(item?.type!=='text') continue;
    try {
      const code=JSON.parse(item.text).error?.code;
      if(typeof code==='string'&&/^[A-Z][A-Z0-9_]{0,63}$/.test(code)) return code;
    } catch {}
  }
  return 'TOOL_ERROR';
}

const organizationTools=new Set(['org_knowledge_search','knowledge_browse','org_knowledge_write','org_knowledge_withdraw','org_memory_retain','org_memory_recall']);
const documentId=value=>typeof value==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)?value:null;

function organizationResult(entry,reply){
  if(!organizationTools.has(entry.toolName)||entry.resultCode!=='OK')return;
  const data=reply?.result?.structuredContent?.data;
  if(!data){entry.resultCode='INVALID_RESPONSE';return;}
  entry.knowledgeId=documentId(data.knowledge_id??data.item?.id);
  if(entry.toolName==='org_knowledge_write'&&data.state==='published')entry.orgResult='published';
  if(entry.toolName==='org_knowledge_withdraw'&&data.state==='withdrawn')entry.orgResult='withdrawn';
  if(entry.toolName==='org_memory_retain')entry.orgResult=data.index_state==='indexed'?'indexed':'queued';
  if(['org_knowledge_search','org_memory_recall'].includes(entry.toolName)&&Array.isArray(data.items)){
    entry.hits=data.items.length;
    entry.orgResult=entry.hits?'hit':'miss';
    if(entry.toolName==='org_memory_recall'){
      entry.backendState=['available','unavailable','degraded','not_configured'].includes(data.hindsight?.state)?data.hindsight.state:null;
      if(!entry.hits&&entry.backendState!=='available')entry.orgResult='unavailable';
    }
  }
}

export function captureMcpResult(activity,status,body) {
  if(!activity||status>=400||!body?.length) return;
  try {
    const message=JSON.parse(body.toString('utf8'));
    const replies=Array.isArray(message)?message:[message];
    activity.resultCode=replies.map(rpcResult).find(code=>code!=='OK')??'OK';
    activity.handshake=activity.operation==='initialize'&&activity.resultCode==='OK'&&Boolean(message?.result?.serverInfo);
    for(const entry of activity.entries??[activity]) {
      const reply=activity.entries?replies.find(reply=>reply?.id===entry.rpcId):replies[0];
      entry.resultCode=reply?rpcResult(reply):null;
      organizationResult(entry,reply);
      entry.handshake=entry.operation==='initialize'&&entry.resultCode==='OK'&&Boolean(reply?.result?.serverInfo);
    }
  } catch {
    activity.resultCode='INVALID_RESPONSE';
    for(const entry of activity.entries??[]) entry.resultCode='INVALID_RESPONSE';
  }
}

export async function recordMcpActivity(activity,httpStatus) {
  const entries=(activity.entries??[activity]).map((entry,ordinal)=>({
    ordinal,request_id:entry.requestId,category:entry.category,operation:entry.operation,tool_name:entry.toolName,
    client_name:entry.clientName,client_version:entry.clientVersion,handshake:Boolean(entry.handshake),
    org_action:organizationTools.has(entry.toolName)?entry.toolName:null,
    org_result:entry.orgResult??null,knowledge_id:entry.knowledgeId??null,hits:entry.hits??null,
    backend_state:entry.backendState??null,
    result_code:httpStatus>=400?'HTTP_'+httpStatus:entry.resultCode??(organizationTools.has(entry.toolName)?'NO_TOOL_RECEIPT':'OK'),
  }));
  // One database round trip for a batch. Never serialize RPC bodies or raw headers.
  await db.query(`WITH incoming AS (
    SELECT x.*,row_number() OVER (PARTITION BY category ORDER BY ordinal DESC) AS position
    FROM jsonb_to_recordset($2::jsonb) AS x(ordinal int,request_id uuid,category text,operation text,
      tool_name text,client_name text,client_version text,handshake boolean,result_code text,org_action text,
      org_result text,knowledge_id uuid,hits integer,backend_state text)
  ), org_events AS (
    INSERT INTO memory_activity(member_id,token_id,request_id,knowledge_id,org_action,operation,channel,result,
      result_code,hits,semantic_hits,backend_state,client_name,client_version)
    SELECT token.member_id,token.id,i.request_id,i.knowledge_id,i.org_action,
      CASE WHEN i.org_action='org_memory_recall' THEN 'recall' ELSE 'knowledge' END,'mcp',
      CASE WHEN $3>=500 OR i.result_code IN ('INTERNAL_ERROR','DEPENDENCY_UNAVAILABLE','NO_TOOL_RECEIPT','INVALID_RESPONSE') OR i.result_code LIKE 'HINDSIGHT_%' THEN 'failed'
        WHEN i.result_code<>'OK' THEN 'rejected' ELSE coalesce(i.org_result,'success') END,
      NULLIF(i.result_code,'OK'),i.hits,CASE WHEN i.org_action='org_memory_recall' THEN i.hits END,
      i.backend_state,i.client_name,i.client_version
    FROM incoming i JOIN access_tokens token ON token.id=$1 WHERE i.org_action IS NOT NULL
  ), recorded AS (
    INSERT INTO mcp_token_activity(token_id,request_id,category,operation,tool_name,client_name,client_version,http_status,result_code)
    SELECT $1,request_id,category,operation,tool_name,client_name,client_version,$3,result_code
      FROM incoming WHERE position<=CASE category WHEN 'access' THEN $4::int ELSE $5::int END ORDER BY ordinal
    RETURNING category
  ), identified AS (
    INSERT INTO mcp_token_clients(token_id,client_name,client_version,first_seen_at,last_seen_at,connections)
    SELECT $1,client_name,coalesce(client_version,''),now(),now(),count(*)::int FROM incoming
      WHERE handshake AND client_name IS NOT NULL GROUP BY client_name,coalesce(client_version,'')
    ON CONFLICT (token_id,client_name,client_version) DO UPDATE SET
      first_seen_at=least(mcp_token_clients.first_seen_at,excluded.first_seen_at),
      last_seen_at=greatest(mcp_token_clients.last_seen_at,excluded.last_seen_at),
      connections=mcp_token_clients.connections+excluded.connections
  ), counts AS (
    SELECT category,count(*)::int AS added FROM recorded GROUP BY category
  ), previous AS (
    SELECT old.id,old.category,c.added,row_number() OVER (PARTITION BY old.category ORDER BY old.id DESC) AS position
    FROM mcp_token_activity old JOIN counts c ON c.category=old.category WHERE old.token_id=$1
  )
  DELETE FROM mcp_token_activity WHERE id IN (
    SELECT id FROM previous WHERE position>greatest((CASE category WHEN 'access' THEN $4::int ELSE $5::int END)-added,0)
  )`,
    [activity.tokenId,JSON.stringify(entries),httpStatus,retention.access,retention.request]);
}

export async function readMcpActivity(cx,token,view,before) {
  if(view==='agents') {
    const agents=await many(`SELECT client_name,client_version,first_seen_at,last_seen_at,connections
      FROM mcp_token_clients WHERE token_id=$1
      ORDER BY last_seen_at DESC,client_name,client_version`,[token.id],cx);
    return {agents,last_used_at:token.last_used_at};
  }
  const rows=await many(`SELECT id::text,request_id,operation,tool_name,client_name,client_version,
    http_status,result_code,created_at FROM mcp_token_activity WHERE token_id=$1 AND category=$2
    AND ($3::bigint IS NULL OR id<$3) ORDER BY mcp_token_activity.id DESC LIMIT $4`,
    [token.id,view,before??null,pageSize+1],cx);
  const records=rows.slice(0,pageSize).map(row=>({...row,action_description:describeMcpAction(row)}));
  return {records,next_cursor:rows.length>pageSize?records.at(-1).id:null};
}
