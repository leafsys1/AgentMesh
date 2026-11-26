import { many } from '../database/index.js';
import { ensure } from '../domain/errors.js';
import {logPageSize,readLogPage} from '../domain/log-pagination.js';
import { describeMcpAction } from './activity-descriptions.js';

// Same delegated boundary as managedMember: owner may manage admins and members;
// admin may manage members/viewers. Everyone may read their own MCP tokens.
const visibleTokens = `SELECT t.id,t.label,t.member_id,m.name AS member_name,t.expires_at,t.revoked_at
  FROM access_tokens t JOIN members m ON m.id=t.member_id
  JOIN members a ON a.id=$1 AND a.active
  WHERE t.scope='mcp' AND (m.id=a.id OR (m.deleted_at IS NULL AND m.role<>'owner'
    AND (a.role='owner' OR (a.role='admin' AND m.role<>'admin'))))`;

export const mcpAgentKey = (name,version='') => Buffer.from(JSON.stringify([name,version||''])).toString('base64url');
function parseAgent(key) {
  if(!key || key==='unknown') return null;
  ensure(typeof key==='string'&&key.length<=512,'INVALID_INPUT','Agent 筛选无效',400);
  try {
    const value=JSON.parse(Buffer.from(key,'base64url').toString('utf8'));
    if(Array.isArray(value)&&value.length===2&&typeof value[0]==='string'&&value[0].length>0&&value[0].length<=96&&
      typeof value[1]==='string'&&value[1].length<=64&&mcpAgentKey(...value)===key) return value;
  } catch {}
  ensure(false,'INVALID_INPUT','Agent 筛选无效',400);
}

export async function getMcpLogDirectory(cx,actor) {
  const tokens=await many(`WITH visible AS (${visibleTokens}) SELECT * FROM visible ORDER BY member_name,label,id`,[actor.id],cx);
  const identities=await many(`WITH visible AS (${visibleTokens}), identities AS (
    SELECT c.client_name,c.client_version FROM mcp_token_clients c JOIN visible v ON v.id=c.token_id
    UNION SELECT l.client_name,coalesce(l.client_version,'') FROM mcp_token_activity l JOIN visible v ON v.id=l.token_id
  ) SELECT client_name,client_version FROM identities ORDER BY client_name NULLS LAST,client_version`,[actor.id],cx);
  return {tokens,agents:identities.filter(row=>row.client_name).map(row=>({
    key:mcpAgentKey(row.client_name,row.client_version),name:row.client_name,version:row.client_version,
  })),unknown_available:identities.some(row=>!row.client_name)};
}

export async function getMcpLogFeed(cx,actor,input={}) {
  const category=input.category??'access';
  const limit=Number(input.limit??logPageSize);
  ensure(category==='access'||category==='request','INVALID_INPUT','日志类型无效',400);
  ensure(Number.isInteger(limit)&&limit>=1&&limit<=100,'INVALID_INPUT','每页数量应为 1–100',400);
  ensure(input.before==null||(/^[1-9]\d{0,18}$/.test(input.before)&&BigInt(input.before)<=9223372036854775807n),
    'INVALID_INPUT','分页位置无效',400);
  ensure(input.token_id==null||/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.token_id),
    'INVALID_INPUT','令牌筛选无效',400);
  const agent=parseAgent(input.agent);
  const sql=`WITH visible AS (${visibleTokens})
    SELECT l.id,l.request_id,l.token_id,v.label AS token_label,v.member_id,v.member_name,
      l.operation,l.tool_name,l.client_name,l.client_version,l.http_status,l.result_code,l.created_at
    FROM mcp_token_activity l JOIN visible v ON v.id=l.token_id
    WHERE l.category=$2 AND ($3::uuid IS NULL OR l.token_id=$3)
      AND ($4::bigint IS NULL OR l.id<$4)
      AND ($5::text IS NULL OR ($5='unknown' AND l.client_name IS NULL)
        OR ($5='known' AND l.client_name=$6 AND coalesce(l.client_version,'')=$7))`;
  const values=[actor.id,category,input.token_id??null,input.before??null,
    input.agent?(input.agent==='unknown'?'unknown':'known'):null,agent?.[0]??null,agent?.[1]??null];
  const describe=row=>({...row,id:String(row.id),action_description:describeMcpAction(row)});
  if(input.page!==undefined){
    const page=await readLogPage(cx,sql,values,{page:input.page,limit});
    return {...page,records:page.records.map(describe)};
  }
  const rows=await many(sql+' ORDER BY l.id DESC LIMIT $8',[...values,limit+1],cx);
  const records=rows.slice(0,limit).map(describe);
  return {records,next_cursor:rows.length>limit?records.at(-1).id:null};
}
