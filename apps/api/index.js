import * as agents from '../../packages/domain/agents.js';
import { agentLoopbackIngress, mountAgentGateway } from './agent-gateway.js';
import {excelContentPolicy} from '../../packages/knowledge/office-preview.js';
import Fastify from 'fastify';
import { z } from 'zod';
import { createHash, createPrivateKey, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, many, one, transaction } from '../../packages/database/index.js';
import { account, id, text, tools } from '../../packages/contracts/index.js';
import { githubCommit, githubRepository } from '../../packages/contracts/repositories.js';
import { resultCreateSchema,resultEditSchema,resultLimits } from '../../packages/contracts/results.js';
import * as results from '../../packages/domain/results.js';
import accountLimits from '../../packages/contracts/account-limits.json' with {type:'json'};
import { adminMailConfigured, browserActor, changePassword, createToken, deleteMember, deleteToken, login, orgAdmin, resetMemberPassword, revokeToken, setMember, sha, tokenActor, tokenMcpActivity, tokens, updateMemberSettings } from '../../packages/auth/index.js';
import { invoke } from '../../packages/domain/service.js';
import { auditFailure, eventNeedsResync, eventStartCursor, executeWrite } from '../../packages/domain/journal.js';
import { HubError, errorBody, ensure, hidden } from '../../packages/domain/errors.js';
import { projects, projectRoles, visibleTask } from '../../packages/domain/access.js';
import { artifactDirectory, artifactPreview, download, storeUpload } from '../../packages/domain/artifacts.js';
import { myTaskStatusCounts, reviewSubmission, templates } from '../../packages/domain/tasks.js';
import * as admin from '../../packages/domain/admin.js';
import {resourceRequestFingerprint} from '../../packages/domain/resource-passwords.js';
import {scheduleResourceProbes} from '../../packages/domain/resource-probe.js';
import {overview} from '../../packages/domain/overview.js';
import * as knowledge from '../../packages/domain/knowledge.js';
import * as folders from '../../packages/domain/knowledge-folders.js';
import {attachment,createKnowledgeAttachment,readKnowledgeUpload} from '../../packages/domain/knowledge-files.js';
import knowledgeFiles from '../../packages/contracts/knowledge-files.json' with {type:'json'};
import * as reports from '../../packages/domain/reports.js';
import reportDraft from '../../packages/contracts/report-draft.json' with {type:'json'};
import {dailyDate,dailyNotices,dailyRuns,markAllDailyNotices,markDailyNotice,queueDaily} from '../../packages/domain/daily.js';
import {dailyModelStatus} from '../../packages/knowledge/daily-compilation.js';
import {taskLogs} from '../../packages/domain/task-logs.js';
import {readLogPage} from '../../packages/domain/log-pagination.js';
import * as repositories from '../../packages/domain/repositories.js';
import { browseMirror,readMirrorBlob } from '../../packages/domain/repository-mirror.js';
import { gitBlob } from '../../packages/domain/github-reader.js';
import { getMcpLogDirectory,getMcpLogFeed } from '../../packages/mcp/activity-feed.js';
import { health as memoryHealth } from '../../packages/knowledge/gateway.js';
import {organizationBank} from '../../packages/domain/organization-knowledge.js';
import { organizationLogFeed,memoryLogFeed, memoryLogMembers, observeRecall } from '../../packages/knowledge/activity.js';
import { handleMcp, responseEnvelope, serverVersion } from '../../packages/mcp/index.js';
import { recordMcpActivity, requestClient, startMcpActivity } from '../../packages/mcp/activity.js';
import * as tuning from '../../packages/domain/tuning.js';
import * as cwAdapter from '../../packages/domain/codexweb-adapter.js';
import * as dockerhub from '../../packages/domain/dockerhub.js';

const app=Fastify({
  logger:false,bodyLimit:256*1024,requestTimeout:100000,connectionTimeout:110000,
  genReqId:()=>randomUUID(),maxParamLength:100,
});
app.decorateRequest('mcpActivity',null);
const localLAN=process.env.HUB_LAN_HOST || '127.0.0.1';
const browserPort=Number(process.env.HUB_PORT || 18888);
const mcpPublic=new URL(process.env.HUB_MCP_URL || 'https://mcp.leafs.dpdns.org:8899/mcp');
const memoryPublic=new URL(process.env.HUB_MEMORY_URL || mcpPublic.origin);
const webRoot=path.resolve(process.env.HUB_WEB_ROOT || 'dist/web');
const webHosts=new Set([localLAN+':'+browserPort,'127.0.0.1:'+browserPort,'localhost:'+browserPort,...(process.env.HUB_WEB_HOSTS||'').split(',').filter(Boolean)]);
const localMcp=process.env.HUB_LOCAL_MCP_HTTP==='1';
const directMcpProxy=process.env.HUB_MCP_DIRECT_PROXY==='1';
const allowLan=process.env.HUB_WEB_LAN_HTTP==='1';
const lanPrefixes=(process.env.HUB_WEB_LAN_PREFIX||'172.16.111.').split(',').map(s=>s.trim()).filter(Boolean);
const previewHost=process.env.HUB_WEB_PREVIEW_HOST?.trim().toLowerCase();
const proxyKey=process.env.HUB_PROXY_SECRET || '';
const uploadSecret=process.env.HUB_UPLOAD_SECRET || '';
if(!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
if(uploadSecret.length<32) throw new Error('HUB_UPLOAD_SECRET must contain at least 32 characters');

const shape=value=>z.object(value).strict();
const req={client_request_id:id};
const pathId=request=>id.parse(request.params.id);
const fromRequest=request=>request.body || {};
const tokenDetails={label:text(80),days:z.number().int().min(1).max(accountLimits.tokenMaxDays).default(accountLimits.tokenDefaultDays)};
const newPassword=z.string().min(accountLimits.passwordMinLength).max(accountLimits.passwordMaxLength);
const sessionCookie='team_hub_session';
const bearerName=/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/;
const slots=new Map();
const assetType={'.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon','.woff2':'font/woff2'};
const protoProtocol=key=>createHash('sha256').update(key).digest();
const expectedProxy=proxyKey?protoProtocol(proxyKey):null;
const tuningRunnerSecret=process.env.HUB_TUNING_RUNNER_SECRET||'';
const expectedTuningRunner=tuningRunnerSecret?protoProtocol(tuningRunnerSecret):null;
async function tuningActor(request) {
  const supplied=request.headers['x-tuning-runner-secret'];
  if(expectedTuningRunner && typeof supplied==='string' && timingSafeEqual(expectedTuningRunner,protoProtocol(supplied))) {
    const asMember=typeof request.headers['x-tuning-actor']==='string'?request.headers['x-tuning-actor']:'lead';
    const row=await one('SELECT id,name,role FROM members WHERE id=$1 AND active',[asMember]) ||
      await one("SELECT id,name,role FROM members WHERE role='owner' AND active LIMIT 1");
    ensure(row,'UNAUTHENTICATED','调优执行器账号不可用',401);
    return {...row,source:'mcp'};
  }
  if(typeof request.headers.authorization==='string' && request.headers.authorization.startsWith('Bearer ')) {
    const actor=await tokenActor(request.headers.authorization,'mcp');
    ensure(actor,'UNAUTHENTICATED','需要有效的组织访问令牌',401);
    return actor;
  }
  return browser(request);
}
async function tuningRunnerActor(request) {
  const actor=await tuningActor(request);
  ensure(actor.source==='mcp' || actor.role==='owner' || actor.role==='admin','FORBIDDEN','仅执行器令牌或管理员可访问内部调度接口',403);
  return actor;
}

// 撞到限流时记一条审计，写清楚是哪个桶、当时计数。同一个桶每分钟最多记一条，
// 客户端真在刷量时也不会把审计表冲爆；凭据和请求内容都不进这条记录。
const rateNotes=new Map();
function noteRateLimit(key,count,limit,context) {
  const now=Date.now();
  if(now-(rateNotes.get(key)||0)<60000) return;
  rateNotes.set(key,now);
  const bucket=key.split(':')[0];
  const who=context?.actor?.id||context?.ip||null;
  void auditFailure(context?.actor?{id:context.actor.id}:null,'rate_limit',
    [bucket,count+'/'+limit,who].filter(Boolean).join(':')).catch(()=>{});
}
function rate(key,limit,ms,context=null) {
  const now=Date.now();
  const entry=slots.get(key);
  if(!entry || entry.until<now) slots.set(key,{count:1,until:now+ms});
  else {
    if(entry.count>=limit) {
      noteRateLimit(key,entry.count+1,limit,context);
      ensure(false,'RATE_LIMIT','请求过于频繁，请稍后重试',429);
    }
    entry.count++;
  }
}
const timer=setInterval(()=>{for(const [key,value] of slots) if(value.until<Date.now()) slots.delete(key);},60000);
timer.unref();

function cookie(request) {
  const name=agents.managedEnabled&&(secure(request)||browserPreview(request))?'__Host-'+sessionCookie:sessionCookie;
  return new RegExp('(?:^|;\\s*)'+name+'=([^;]+)').exec(request.headers.cookie||'')?.[1];
}
function routeHost(request) {return String(request.headers.host||'').toLowerCase();}
function peer(request) {return request.socket.remoteAddress||'';}
function loopback(request) {return bearerName.test(peer(request));}
function sameServer(request) {return loopback(request)||peer(request).replace(/^::ffff:/,'')===localLAN;}
function secure(request) {
  if(request.socket.encrypted) return true;
  const supplied=request.headers['x-hub-proxy-key'];
  return Boolean(expectedProxy && typeof supplied==='string'&&request.headers['x-forwarded-proto']==='https' &&
    timingSafeEqual(expectedProxy,protoProtocol(supplied)));
}
function browserPreview(request) {
  return Boolean(previewHost && routeHost(request)===previewHost && sameServer(request));
}
function browserGateway(request) {
  if(browserPreview(request)) return true;
  return routeHost(request)!==mcpPublic.host && routeHost(request)!==memoryPublic.host;
}
function secureApi(request,scope) {
  const host=routeHost(request), expected=scope==='memory'?memoryPublic.host:mcpPublic.host;
  if(host===expected) ensure(secure(request)||(host===mcpPublic.host&&directMcpProxy&&sameServer(request)),
    'HTTPS_REQUIRED','该服务需要已验证的 HTTPS 入口',426);
  else ensure(localMcp&&loopback(request)&&webHosts.has(host),'FORBIDDEN','请使用组织服务的入口地址',403);
}
function browserOrigin(request,{allowPageNavigation=false}={}) {
  const host=routeHost(request);
  const preview=browserPreview(request);
  ensure(preview||(webHosts.has(host)&&browserGateway(request)),'FORBIDDEN','工作台入口无效',403);
  const peerIp=peer(request).replace(/^::ffff:/,'');
  const directLan=allowLan && (lanPrefixes.includes('*') || lanPrefixes.some(p=>peerIp.startsWith(p)));
  const https=preview||secure(request);
  ensure(https||loopback(request)||directLan,'HTTPS_REQUIRED','工作台需要 HTTPS',426);
  if(request.headers.origin) ensure(request.headers.origin===(https?'https':'http')+'://'+host,'ORIGIN_REJECTED','请求来源不符合工作台设置',403);
  const pageNavigation=allowPageNavigation && request.headers['sec-fetch-mode']==='navigate' &&
    request.headers['sec-fetch-dest']==='document';
  ensure(pageNavigation||request.headers['sec-fetch-site']!=='cross-site','ORIGIN_REJECTED','拒绝跨站请求',403);
  if(!['GET','HEAD'].includes(request.method)) ensure(request.headers['x-workspace-request']==='1','ORIGIN_REJECTED','工作台请求缺少来源标记',403);
}
async function browser(request) {
  browserOrigin(request);
  const actor=await browserActor(cookie(request));
  ensure(actor,'UNAUTHENTICATED','请登录组织账号',401);
  // 工作台一屏会并发拉多个面板，多标签页/手机上更容易短时突增；限流只挡异常刷量，不挡正常使用。
  rate('web:'+actor.id,900,60000,{actor,ip:peer(request)});
  return actor;
}
async function apiToken(request,scope,access) {
  secureApi(request,scope);
  rate('edge:'+scope+':'+peer(request),4800,60000,{ip:peer(request)});
  const authorization=access===undefined?request.headers.authorization:'Bearer '+access;
  const actor=await tokenActor(authorization,scope);
  ensure(actor,'UNAUTHENTICATED','需要有效的组织访问令牌',401);
  rate(scope+':'+actor.id,600,60000,{actor,ip:peer(request)});
  return actor;
}
function setCookie(reply,request,value,maxAge) {
  const name=agents.managedEnabled&&(secure(request)||browserPreview(request))?'__Host-'+sessionCookie:sessionCookie;
  reply.header('set-cookie',name+'='+value+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+maxAge+(secure(request)||browserPreview(request)?'; Secure':''));
}
async function operation(request,name,fn,schema,input=fromRequest(request)) {
  const actor=await browser(request);
  return executeWrite(actor,name,schema.parse(input),fn);
}
async function call(request,name,input=fromRequest(request)) {
  const actor=await browser(request);
  if(name==='knowledge_search'&&input.scope_selector==='manual') {
    return knowledge.manualKnowledgeSearch(db,actor,text(140).parse(input.query));
  }
  return name==='knowledge_search'?recallFrom(request,actor,'web',()=>input):invoke(name,actor,input);
}
function recallFrom(request,actor,channel,input){
  const metadata={actor,requestId:request.id,channel,client:requestClient(actor,request)};
  return observeRecall(metadata,()=>{
    const args=input();
    metadata.taskId=args?.task_id;
    return invoke('knowledge_search',actor,args);
  });
}
function mountCalls(entries) {
  for(const [method,url,tool,adjust] of entries) {
    app.route({method,url:'/api/v1'+url,handler:request=>call(request,tool,adjust?adjust(request):fromRequest(request))});
  }
}
mountAgentGateway(app,{routeHost,sameServer,secure,loopback});
app.addHook('onRequest',(req,reply,done)=>{
  reply.header('x-content-type-options','nosniff');
  reply.header('referrer-policy','no-referrer');
  reply.header('cache-control','no-store');
  reply.header('x-frame-options','DENY');
  if(secure(req)) reply.header('strict-transport-security','max-age=15552000');
  done();
});
app.addHook('onResponse',async(request,reply)=>{
  if(!request.mcpActivity) return;
  try {
    await recordMcpActivity(request.mcpActivity,reply.statusCode);
  } catch(error) {
    console.error('MCP activity write',request.id,error.code||error.name);
  }
});
app.setErrorHandler((error,request,reply)=>{
  const result=errorBody(error);
  if(result.status>=500 && result.body.code==='INTERNAL_ERROR') console.error('HTTP handler',request.method,request.routeOptions.url,error.code||error.name);
  if(result.status===401 && (['/mcp','/mcp/:access'].includes(request.routeOptions.url)||routeHost(request)===memoryPublic.host)) {
    reply.header('www-authenticate','Bearer realm="team-agent-hub"');
  }
  reply.code(result.status).send({error:result.body,request_id:request.id});
});
app.setNotFoundHandler((_req,reply)=>reply.code(404).send({error:{code:'NOT_FOUND_OR_NOT_VISIBLE',message:'未找到此入口'}}));
app.addContentTypeParser('application/octet-stream',(request,payload,done)=>done(null,payload));

app.get('/healthz',async()=>{await db.query('SELECT 1'); return {state:'ok',service:'team-agent-hub',version:serverVersion};});
app.post('/api/v1/login',async (request,reply)=>{
  browserOrigin(request);
  rate('login:'+peer(request),15,60000);
  const input=shape({id:account,password:z.string().min(1).max(160)}).parse(request.body);
  const info=await login(input);
  setCookie(reply,request,info.session,43200);
  return {member:info.member};
});
app.post('/api/v1/logout',async(request,reply)=>{
  browserOrigin(request);
  const current=cookie(request);
  if(current) await db.query('DELETE FROM web_sessions WHERE hash=$1',[sha(current)]);
  setCookie(reply,request,'',0);
  return {ok:true};
});
app.post('/api/v1/password',async request=>{
  const actor=await browser(request);
  rate('password:'+actor.id,5,60000);
  const input=shape({current:z.string().min(1).max(160),next:newPassword}).parse(request.body);
  await changePassword(actor,input.current,input.next);
  return {ok:true};
});
app.get('/api/v1/me',async request=>{
  const who=await browser(request);
  return {member:{id:who.id,name:who.name,role:who.role},projects:await projects(db,who),templates};
});
app.get('/api/v1/capabilities',async request=>{
  await browser(request);
  return {mcp_url:mcpPublic.href,memory_url:memoryPublic.origin,tools:Object.keys(tools),
    authentication:'member_access_token',memory:await memoryHealth(),mail:process.env.HUB_SMTP_URL?'configured':'preview',
    version:serverVersion,workflow_version:'1.1'};
});
async function mcpRequest(request,reply,access) {
  const actor=await apiToken(request,'mcp',access);
  const diagnostic=access!==undefined&&request.method==='GET'&&!request.headers.accept?.includes('text/event-stream');
  request.mcpActivity=startMcpActivity(actor,request,diagnostic);
  if(diagnostic) {
    return {state:'ok',member:{id:actor.id,name:actor.name},transport:'streamable-http',tools:Object.keys(tools).length};
  }
  return handleMcp(actor,request,reply);
}
// Allow a 100,000-character document even when JSON escapes each surrogate pair.
const mcpRouteOptions={bodyLimit:2*1024*1024};
app.all('/mcp',mcpRouteOptions,(request,reply)=>mcpRequest(request,reply));
app.all('/mcp/:access',mcpRouteOptions,(request,reply)=>mcpRequest(request,reply,request.params.access));

app.post('/api/v1/memory/recall',async request=>{
  const actor=await apiToken(request,'memory');
  const result=await recallFrom(request,actor,'api',()=>{
    const expectedMember=request.headers['x-hub-memory-member'];
    ensure(expectedMember===undefined||expectedMember===actor.id,'FORBIDDEN','工作记忆令牌与当前 Agent 的成员账号不一致',403);
    return request.body;
  });
  return responseEnvelope(request.id,{...result,member_id:actor.id});
});
app.post('/v1/default/banks/:scope/memories/recall',async request=>{
  const actor=await apiToken(request,'memory');
  const result=await recallFrom(request,actor,'compatible',()=>{
    const scope=z.enum(['personal','authorized','project','shared']).parse(request.params.scope);
    const body=shape({query:text(140),budget:z.enum(['low','mid','high']).optional(),max_tokens:z.number().int().positive().max(4000).optional()}).parse(request.body);
    return {query:body.query,scope_selector:scope,limit:10};
  });
  return {results:result.items.map(row=>({id:row.id,text:row.body,type:'experience',context:row.title,
    document_id:row.id,metadata:{source:'team-agent-hub',author:row.member_id,task_id:row.task_id,task_number:row.task_number,checkpoint_id:row.checkpoint_id,source_refs:row.source_refs}})),
    hindsight:result.hindsight};
});

const agentName=text(80);
const agentUrl=z.string().trim().min(1).max(2048);
const agentKey=z.string().trim().min(1).max(512);
const agentAdd=z.discriminatedUnion('kind',[
  shape({...req,name:agentName,kind:z.literal('managed'),standalone:z.boolean().optional()}),
  shape({...req,name:agentName,kind:z.literal('external'),url:agentUrl,access_key:agentKey}),
]);
const agentManagedUpdate=shape({
  ...req,id,name:agentName,
  direct_login_enabled:z.boolean(),
  direct_owner_email:z.union([z.email().max(150),z.literal('')]).nullable().optional(),
  rotate_key:z.boolean().optional(),
  send_email:z.boolean().optional(),
});
app.get('/api/v1/agents',async r=>agents.agents(await browser(r)));
app.post('/api/v1/agents',async r=>executeWrite(await browser(r),'agent_create',agentAdd.parse(r.body),
  agents.addAgent,agents.agentInputFingerprint));
app.put('/api/v1/agents/:id',async r=>executeWrite(await browser(r),'agent_external_update',
  shape({...req,id,name:agentName,url:agentUrl,access_key:agentKey.optional()}).parse({...fromRequest(r),id:pathId(r)}),
  agents.updateExternal,agents.agentInputFingerprint));
app.put('/api/v1/agents/:id/managed',async r=>executeWrite(await browser(r),'agent_managed_update',
  agentManagedUpdate.parse({...fromRequest(r),id:pathId(r)}),
  agents.updateManaged,agents.agentInputFingerprint));
app.post('/api/v1/agents/:id/direct-key',async r=>agents.directKeyInfo(await browser(r),pathId(r)));
app.delete('/api/v1/agents/:id',r=>operation(r,'agent_external_delete',agents.deleteExternal,shape({...req,id}),
  {...fromRequest(r),id:pathId(r)}));
app.post('/api/v1/agents/:id/retry',async r=>operation(r,'agent_retry',agents.retryAgent,shape({...req,id}),
  {...fromRequest(r),id:pathId(r)}));
app.post('/api/v1/agents/:id/key',async r=>agents.externalKey(await browser(r),pathId(r)));
app.post('/api/v1/agents/:id/launch',async r=>agents.launchAgent(await browser(r),pathId(r)));

app.get('/api/v1/tokens',async r=>({tokens:await tokens(await browser(r))}));
function connectionDetails({mcp,memory,...credential}) {
  if(credential.scope==='memory') return {...credential,
    memory_recall_url:new URL('/api/v1/memory/recall',memoryPublic).href,
    memory_compatible_url:new URL('/v1/default/banks/authorized/memories/recall',memoryPublic).href,
    ...(mcp?{mcp:connectionDetails(mcp)}:{}),
  };
  const url=new URL(mcpPublic);
  url.pathname=url.pathname.replace(/\/$/,'')+'/'+credential.token;
  return {...credential,mcp_url:url.href,...(memory?{memory:connectionDetails(memory)}:{})};
}
app.post('/api/v1/tokens',async r=>connectionDetails(await createToken(await browser(r),
  shape({...tokenDetails,scope:z.enum(['mcp','memory']),with_mcp:z.boolean().optional(),with_memory:z.boolean().optional()})
    .refine(input=>!input.with_mcp||input.scope==='memory',{path:['with_mcp']})
    .refine(input=>!input.with_memory||input.scope==='mcp',{path:['with_memory']}).parse(r.body))));
app.post('/api/v1/tokens/:id/revoke',async r=>revokeToken(await browser(r),pathId(r)));
app.delete('/api/v1/tokens/:id',async r=>deleteToken(await browser(r),pathId(r)));
const mcpActivityQuery=shape({
  view:z.enum(['agents','access','request']).default('agents'),
  before:z.string().regex(/^[1-9][0-9]{0,17}$/).optional(),
});
const logPageFields={
  page:z.coerce.number().int().positive().optional(),
  limit:z.coerce.number().int().min(1).max(100).optional(),
};
const logFeedQuery=shape({
  ...logPageFields,
  category:z.enum(['access','request']).default('request'),
  token_id:id.optional(),agent:z.string().max(512).optional(),
  before:z.string().regex(/^[1-9][0-9]{0,17}$/).optional(),
}).refine(input=>!(input.before&&input.page));
app.get('/api/v1/logs/mcp/directory',async r=>{
  const actor=await browser(r);
  return transaction(cx=>getMcpLogDirectory(cx,actor));
});
app.get('/api/v1/logs/mcp',async r=>{
  const actor=await browser(r);
  const input=logFeedQuery.parse(r.query);
  return transaction(cx=>getMcpLogFeed(cx,actor,input));
});
const memoryLogQuery=shape({
  ...logPageFields,
  member_id:account.optional(),operation:z.enum(['retain','recall','forget','reconcile']).optional(),
  result:z.enum(['submitted','indexed','retry','failed','skipped','removed','hit','miss','unavailable','rejected','recovered']).optional(),
  before:z.string().regex(/^[1-9][0-9]{0,17}$/).optional(),
}).refine(input=>!(input.before&&input.page));
app.get('/api/v1/logs/organization-knowledge',async r=>{
  const actor=await browser(r);
  const input=shape({...logPageFields,member_id:account.optional(),trace:id.optional(),
    issues:z.literal('1').optional().transform(value=>value==='1'),
    action:z.enum(['org_knowledge_search','knowledge_browse','org_knowledge_write','org_memory_retain','org_memory_recall','org_knowledge_withdraw','org_retain','org_forget']).optional(),
  }).parse(r.query);
  return {...await organizationLogFeed(db,actor,input),bank:organizationBank};
});
app.get('/api/v1/logs/memory/members',async r=>({members:await memoryLogMembers(db,await browser(r))}));
app.get('/api/v1/logs/memory',async r=>memoryLogFeed(db,await browser(r),memoryLogQuery.parse(r.query)));
app.get('/api/v1/tokens/:id/activity',async r=>{
  const actor=await browser(r);
  return tokenMcpActivity(actor,pathId(r),actor.id,mcpActivityQuery.parse(r.query));
});
function employeeAccount(request,actor) {
  orgAdmin(actor);
  const target=account.parse(request.params.account);
  ensure(target!==actor.id,'FORBIDDEN','请从组织 MCP 页面管理自己的令牌',403);
  return target;
}
app.get('/api/v1/members/:account/mcp-tokens',async r=>{
  const actor=await browser(r);
  return {tokens:await tokens(actor,employeeAccount(r,actor))};
});
app.get('/api/v1/members/:account/mcp-tokens/:id/activity',async r=>{
  const actor=await browser(r);
  return tokenMcpActivity(actor,pathId(r),employeeAccount(r,actor),mcpActivityQuery.parse(r.query));
});
app.post('/api/v1/members/:account/mcp-tokens',async r=>{
  const actor=await browser(r);
  const target=employeeAccount(r,actor);
  return connectionDetails(await createToken(actor,shape(tokenDetails).parse(r.body),target));
});
app.post('/api/v1/members/:account/mcp-tokens/:id/revoke',async r=>{
  const actor=await browser(r);
  return revokeToken(actor,pathId(r),employeeAccount(r,actor));
});
app.delete('/api/v1/members/:account/mcp-tokens/:id',async r=>{
  const actor=await browser(r);
  return deleteToken(actor,pathId(r),employeeAccount(r,actor));
});
app.get('/api/v1/members',async r=>admin.directory(db,await browser(r)));
app.post('/api/v1/members',async r=>{
  const actor=await browser(r);
  const params=shape({id:account,name:text(30),role:z.enum(['admin','member','viewer']),email:z.email().max(150).optional(),password:newPassword}).parse(r.body);
  const created=await transaction(async cx=>{
    const result=await admin.memberCreate(cx,actor,params);
    await cx.query("INSERT INTO audit(actor,action,target,result) VALUES($1,'member_create',$2,'committed')",[actor.id,params.id]);
    return result.data;
  });
  // Auto-provision personal private DockerHub account with random password for every newly added member
  const dhAccount=await dockerhub.ensureMemberDockerHubAccount(params.id).catch(err=>({
    member_id:params.id,username:params.id,sync_state:'error',sync_error:err instanceof Error?err.message:String(err),
  }));
  return {...created,dockerhub_account:dhAccount};
});
app.patch('/api/v1/members/:account',async r=>{
  const actor=await browser(r);
  const target=account.parse(r.params.account);
  const patch=shape({active:z.boolean().optional(),role:z.enum(['admin','member','viewer']).optional()}).parse(r.body);
  const out=await setMember(actor,target,patch);
  if(patch.active===false) await dockerhub.revokeMemberDockerHubAccount(target).catch(()=>{});
  else if(patch.active===true) await dockerhub.ensureMemberDockerHubAccount(target).catch(()=>{});
  return out;
});
app.patch('/api/v1/members/:account/settings',async r=>{
  const actor=await browser(r);
  orgAdmin(actor);
  const update=shape({role:z.enum(['admin','member','viewer']).optional(),email:z.email().max(150).nullable().optional(),
    password:z.discriminatedUnion('kind',[
      shape({kind:z.literal('manual'),next:newPassword}),
      shape({kind:z.literal('random'),send_email:z.boolean().optional()}),
    ]).optional(),
  }).refine(value=>Object.keys(value).length>0).parse(r.body);
  return updateMemberSettings(actor,account.parse(r.params.account),update);
});
app.post('/api/v1/members/:account/password',async r=>{
  const actor=await browser(r);
  const {next}=shape({next:newPassword}).parse(r.body);
  return resetMemberPassword(actor,account.parse(r.params.account),next);
});
app.delete('/api/v1/members/:account',async r=>{
  const actor=await browser(r);
  const target=account.parse(r.params.account);
  const out=await deleteMember(actor,target);
  await dockerhub.revokeMemberDockerHubAccount(target).catch(()=>{});
  return out;
});
app.get('/api/v1/groups',async r=>({groups:await admin.groupList(db,await browser(r))}));
app.post('/api/v1/groups',r=>operation(r,'group_save',admin.groupSave,
  shape({...req,group_id:id.optional(),name:text(80),members:z.array(account).max(200)})));
app.get('/api/v1/projects',async r=>({projects:await projects(db,await browser(r))}));
app.get('/api/v1/projects/:id',async r=>admin.projectDetail(db,await browser(r),pathId(r)));
app.post('/api/v1/projects',async r=>{
  await browser(r);
  throw new HubError('PROJECT_CREATION_DISABLED','请在团队任务页面新建任务。',403);
});
app.patch('/api/v1/projects/:id',r=>operation(r,'project_edit',admin.projectEdit,
  shape({...req,project_id:id,expected_version:z.number().int().positive(),name:text(120).optional(),goal:text(2000,0).optional(),
    member_id:account.optional(),group_id:id.optional(),role:z.enum(['maintainer','reviewer','contributor','viewer']).nullable().optional()})
    .refine(v=>!(v.member_id&&v.group_id)),{...r.body,project_id:pathId(r)}));

const queryTask=r=>{
  const q=r.query||{};
  return {query:q.q,filters:{project_id:q.project_id,status:q.status,mine:q.mine==='1',assignee:q.assignee},cursor:q.cursor,limit:q.limit===undefined?undefined:Number(q.limit)};
};
app.get('/api/v1/results',async r=>results.resultCards(db,await browser(r),shape({
  query:text(160,0).optional(),limit:z.coerce.number().int().min(1).max(48).optional(),
  offset:z.coerce.number().int().min(0).optional(),
}).parse(r.query)));
app.get('/api/v1/results/:id',async r=>results.resultDetail(db,await browser(r),pathId(r)));
app.post('/api/v1/results',r=>operation(r,'result_create',results.createResult,resultCreateSchema));
app.patch('/api/v1/results/:id',r=>operation(r,'result_edit',results.editResult,
  resultEditSchema.extend({result_id:id}),{...r.body,result_id:pathId(r)}));
app.patch('/api/v1/results/:id/visibility',r=>operation(r,'result_visibility',results.setResultVisibility,
  shape({...req,result_id:id,expected_version:z.number().int().positive(),organization_visible:z.boolean()}),
  {...r.body,result_id:pathId(r)}));
app.post('/api/v1/results/:id/compile',r=>operation(r,'result_compile',results.queueResult,
  shape({...req,result_id:id}),{...r.body,result_id:pathId(r)}));
app.put('/api/v1/results/:id/files/:file', {bodyLimit:resultLimits.fileBytes},async r=>{
  const actor=await browser(r),resultId=pathId(r),fileId=id.parse(r.params.file);
  rate('result-upload:'+actor.id,24,60000);
  ensure(r.headers['content-type']==='application/octet-stream','INVALID_INPUT','请上传原始文件字节',415);
  const info=await results.resultUploadInfo(db,actor,resultId,fileId);
  const buffer=await results.readResultUpload(r.body,info.bytes);
  return transaction(cx=>results.saveResultFile(cx,actor,resultId,fileId,buffer));
});
app.get('/api/v1/results/:id/files/:file',async (r,reply)=>{
  const file=await results.downloadResultFile(db,await browser(r),pathId(r),id.parse(r.params.file));
  const name=encodeURIComponent(file.filename).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
  return reply.type('application/octet-stream').header('content-disposition',"attachment; filename*=UTF-8''"+name)
    .header('x-content-type-options','nosniff').header('cache-control','private, no-store').send(file.content);
});
app.get('/api/v1/tasks/status-counts',async r=>myTaskStatusCounts(db,await browser(r),
  shape({q:text(120,0).optional(),project_id:id.optional()}).parse(r.query)));
mountCalls([
  ['GET','/tasks','task_search',queryTask],
  ['POST','/tasks','task_create'],
  ['GET','/tasks/:id','task_get',r=>({task_id:pathId(r)})],
  ['POST','/bindings','session_attach'],
  ['GET','/bindings/:id','session_status',r=>({binding_id:pathId(r)})],
  ['POST','/bindings/:id/stop','session_detach',r=>({...r.body,binding_id:pathId(r),mode:'stop_sync'})],
  ['POST','/bindings/:id/revoke','session_detach',r=>({...r.body,binding_id:pathId(r),mode:'revoke_sharing'})],
  ['POST','/tasks/:id/claims','task_claim',r=>({...r.body,task_id:pathId(r)})],
  ['POST','/runs/:id/bindings','run_join',r=>({...r.body,run_id:pathId(r)})],
  ['POST','/runs/:id/checkpoints','run_report',r=>({...r.body,run_id:pathId(r)})],
  ['GET','/operations/by-request','operation_get',r=>({client_request_id:r.query.client_request_id,operation_kind:r.query.operation_kind})],
  ['GET','/operations/:id','operation_get',r=>({operation_id:pathId(r)})],
  ['POST','/tasks/:id/text-artifacts','document_save',r=>({...r.body,task_id:pathId(r)})],
  ['POST','/uploads','artifact_manage',r=>({...r.body,action:'prepare'})],
  ['POST','/uploads/:id/commit','artifact_manage',r=>({...r.body,action:'commit',upload_id:pathId(r)})],
  ['POST','/tasks/:id/references','artifact_manage',r=>({...r.body,action:'register_link',task_id:pathId(r)})],
  ['POST','/tasks/:id/submissions','task_submit',r=>({...r.body,task_id:pathId(r)})],
  ['POST','/tasks/:id/handoffs','task_handoff',r=>({...r.body,task_id:pathId(r),action:'propose'})],
  ['POST','/handoffs/:id/accept','task_handoff',r=>({...r.body,handoff_id:pathId(r),action:'accept'})],
  ['POST','/handoffs/:id/reject','task_handoff',r=>({...r.body,handoff_id:pathId(r),action:'reject'})],
  ['POST','/handoffs/:id/cancel','task_handoff',r=>({...r.body,handoff_id:pathId(r),action:'cancel'})],
  ['GET','/knowledge/search','knowledge_search',r=>({
    query:r.query.q,project_id:r.query.project_id,task_id:r.query.task_id,
    author_filter:r.query.author_filter,scope_selector:r.query.scope_selector,
    limit:r.query.limit===undefined?undefined:Number(r.query.limit),
  })],
  ['POST','/knowledge/proposals','knowledge_propose'],
]);

app.put('/api/v1/uploads/:id/content', {bodyLimit:Number(process.env.HUB_MAX_UPLOAD_BYTES || 52_428_800)},
  async request=>{
    const previewActor=browserPreview(request) && cookie(request) ? await browser(request) : null;
    if(!previewActor&&routeHost(request)===mcpPublic.host) secureApi(request,'mcp');
    else browserOrigin(request);
    rate('upload:'+peer(request),30,60000);
    ensure(request.headers['content-type']==='application/octet-stream'&&request.body?.pipe,'INVALID_INPUT','上传须提供原始文件字节',415);
    return storeUpload(pathId(request),request.headers.authorization,request.body,request.headers['content-length'],previewActor?.id);
  });
async function downloadActor(request) {
  if(request.headers.authorization&&routeHost(request)===mcpPublic.host) return apiToken(request,'mcp');
  if(request.headers.authorization&&localMcp&&loopback(request)) return apiToken(request,'mcp');
  return browser(request);
}
app.get('/api/v1/artifact-versions/:id/download',async(request,reply)=>{
  const actor=await downloadActor(request);
  const {row,body}=await download(db,actor,pathId(request));
  const encoded=encodeURIComponent(row.filename).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
  return reply.type('application/octet-stream').header('content-length',String(row.bytes))
    .header('content-disposition',"attachment; filename*=UTF-8''"+encoded).send(body);
});
function sendInlinePreview(reply,mime,body,{allowScripts=true}={}) {
  const policy=mime.startsWith('text/html')?
    !allowScripts?`sandbox; ${excelContentPolicy}; frame-ancestors 'self'`:
    "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; object-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'":
    "frame-ancestors 'self'";
  return reply.type(mime).header('content-security-policy',policy)
    .header('x-frame-options','SAMEORIGIN').header('content-disposition','inline').send(body);
}
app.get('/api/v1/artifact-versions/:id/preview',async r=>artifactPreview(db,await browser(r),pathId(r)));
app.get('/api/v1/artifact-versions/:id/preview/content',async (r,reply)=>{
  const actor=await browser(r),artifactId=pathId(r);
  try {
    const {mime,body,allowScripts}=await artifactPreview(db,actor,artifactId,true);
    return sendInlinePreview(reply,mime,body,{allowScripts});
  } catch(error) {
    if(r.query?.frame!=='excel'||!['PREVIEW_UNAVAILABLE','PREVIEW_BUSY'].includes(error.code)) throw error;
    const message=error.code==='PREVIEW_BUSY'?'预览暂忙，请稍后重试。':'无法转换此文档，可下载原文件。';
    return sendInlinePreview(reply.code(error.status),'text/html; charset=utf-8',
      '<!doctype html><meta charset="utf-8"><p>'+message+'</p>',{allowScripts:false});
  }
});
app.get('/api/v1/artifacts',async r=>artifactDirectory(db,await browser(r),shape({
  query:text(160,0).optional(),day:z.iso.date().optional(),
  page:z.coerce.number().int().min(1).max(2147483647).optional(),limit:z.coerce.number().int().min(1).max(100).optional(),
}).parse(r.query)));
app.get('/api/v1/repositories',async r=>repositories.repositoryBoard(db,await browser(r),shape({project_id:id.optional(),
  repository:githubRepository.optional(),query:text(160,0).optional(),member_id:account.optional(),
  cursor:z.coerce.number().int().min(0).max(100000).optional(),
}).parse(r.query)));
const mirrorQuery={repository:githubRepository,project_id:id.optional(),kind:z.enum(['branch','tag','commit']).optional(),
  ref:z.string().min(1).max(1024).optional(),path:z.string().max(4096).optional()};
app.get('/api/v1/repository-mirror',async r=>browseMirror(db,await browser(r),shape(mirrorQuery).parse(r.query)));
app.get('/api/v1/repository-mirror/content',async (r,reply)=>{
  const actor=await browser(r);
  const input=shape({...mirrorQuery,path:z.string().min(1).max(4096),inline:z.literal('1').optional()}).parse(r.query);
  const item=await readMirrorBlob(db,actor,input);
  const child=gitBlob(item.cwd,item.sha);
  await once(child,'spawn');
  reply.raw.once('close',()=>{if(child.exitCode===null)child.kill();});
  reply.header('content-length',String(item.bytes)).header('referrer-policy','no-referrer');
  if(input.inline){
    if(item.mime==='image/svg+xml')return reply.type(item.mime)
      .header('content-security-policy',"sandbox; default-src 'none'").send(child.stdout);
    return sendInlinePreview(reply,item.mime,child.stdout);
  }
  const file=encodeURIComponent(item.name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
  return reply.type('application/octet-stream').header('content-disposition',"attachment; filename*=UTF-8''"+file).send(child.stdout);
});
app.post('/api/v1/repositories',r=>operation(r,'repository_save',repositories.repositorySave,
  shape({...req,project_id:id,repository:githubRepository,label:text(120),notes:text(2000,0),
    share_git_metadata:z.boolean().optional(),share_mirror:z.boolean().optional(),expected_version:z.number().int().positive().optional()})));
app.get('/api/v1/repository-watch',async r=>{
  const actor=await browser(r);
  return transaction(cx=>repositories.repositoryWatch(cx,actor));
});
app.post('/api/v1/repository-watch',r=>operation(r,'repository_watch',repositories.setRepositoryWatch,
  shape({...req,member_ids:z.array(z.string().min(1).max(32)).max(200)})));
app.delete('/api/v1/repositories',r=>operation(r,'repository_delete',repositories.deleteRepository,
  shape({...req,repository:z.string().min(3).max(256).regex(/^[\w.-]+\/[\w.-]+$/)})));
app.post('/api/v1/repositories/general',r=>operation(r,'repository_general',repositories.repositoryGeneral,
  shape({...req,project_id:id.optional(),repository:githubRepository,label:text(120,0).default(''),notes:text(2000,0).default(''),
    share_git_metadata:z.boolean().optional(),share_mirror:z.boolean().optional(),expected_version:z.number().int().positive().optional()})));
app.post('/api/v1/repositories/readme-branch',r=>operation(r,'repository_readme_branch',repositories.saveReadmeBranch,
  shape({...req,repository:githubRepository,project_id:id.optional(),branch:text(300).nullable(),expected_version:z.number().int().positive()})));
app.post('/api/v1/tasks/:id/git-commits',r=>operation(r,'git_commit_recorded',repositories.recordTaskCommit,
  shape({...req,task_id:id,commit:githubCommit}),{...r.body,task_id:pathId(r)}));
app.post('/api/v1/git-commits/:id/withdraw',r=>operation(r,'git_commit_withdrawn',repositories.withdrawTaskCommit,
  shape({...req,commit_id:id}),{...r.body,commit_id:pathId(r)}));
// ==================== PRIVATE DOCKERHUB REGISTRY BOARD & PER-MEMBER ACCOUNTS ====================
const dockerhubLabelColor=z.enum(['purple','blue','emerald','amber','rose','cyan','indigo','slate']);
const dockerhubLabelCategory=z.enum(['hardware','framework','model','topology','custom']);
const dockerhubTagItem=z.union([
  text(48),
  z.object({
    text:text(48),
    color:dockerhubLabelColor.optional().default('purple'),
    category:dockerhubLabelCategory.optional().default('custom'),
  }),
]);
const dockerhubImageBody=shape({
  repository:text(160),
  tag:text(128,0).default(''),
  original_repository:text(160,0).optional(),
  original_tag:text(128,0).optional(),
  description:z.string().trim().default(''),
  source_image:text(240,0).default(''),
  architecture:text(64,0).default(''),
  hardware_target:text(120,0).default(''),
  framework_stack:text(200,0).default(''),
  model_target:text(200,0).default(''),
  topology:text(64,0).optional().default(''),
  task_ref:text(64,0).default(''),
  usage_notes:z.string().trim().default(''),
  tags:z.array(dockerhubTagItem).max(24).optional(),
  is_other:z.boolean().nullable().optional(),
  expected_version:z.number().int().min(0).optional(),
});
app.get('/api/v1/dockerhub/images',async r=>{
  const actor=await browser(r);
  const q=shape({query:text(160,0).optional(),status:text(24,0).optional(),refresh:text(8,0).optional()}).parse(r.query);
  return dockerhub.listDockerHubBoard(actor,{query:q.query||'',status:q.status||'',refresh:q.refresh==='1'||q.refresh==='true'});
});
app.post('/api/v1/dockerhub/images/submit',{bodyLimit:16*1024*1024},async r=>{
  const actor=await browser(r);
  const body=dockerhubImageBody.parse(r.body);
  return dockerhub.submitDockerHubImage(actor,body);
});
app.post('/api/v1/dockerhub/images/config',{bodyLimit:16*1024*1024},async r=>{
  const actor=await browser(r);
  const body=dockerhubImageBody.parse(r.body);
  return dockerhub.saveDockerHubImageConfig(actor,body);
});
app.post('/api/v1/dockerhub/images/visibility',async r=>{
  const actor=await browser(r);
  const body=shape({
    repository:text(160),
    tag:text(128),
    is_other:z.boolean(),
    apply_repo:z.boolean().optional().default(false),
  }).parse(r.body);
  return dockerhub.setDockerHubImageVisibility(actor,body);
});
app.delete('/api/v1/dockerhub/images/:id',async r=>{
  const actor=await browser(r);
  return dockerhub.deletePendingDockerHubImage(actor,pathId(r));
});
app.post('/api/v1/dockerhub/tags/rename',async r=>{
  const actor=await browser(r);
  const body=shape({
    old_text:z.string().trim().min(1).max(48),
    new_text:z.string().trim().min(1).max(48),
    color:dockerhubLabelColor.optional(),
    category:dockerhubLabelCategory.optional(),
  }).parse(r.body);
  return dockerhub.renameDockerHubTagGlobally(actor,body);
});
app.post('/api/v1/dockerhub/tags/delete',async r=>{
  const actor=await browser(r);
  const body=shape({text:z.string().trim().min(1).max(48)}).parse(r.body);
  return dockerhub.deleteDockerHubTagGlobally(actor,body);
});
app.post('/api/v1/dockerhub/commands/pull',async r=>{
  const actor=await browser(r);
  const body=shape({repository:text(160),tag:text(128)}).parse(r.body);
  return dockerhub.issueDockerHubPullCommand(actor,body);
});
app.post('/api/v1/dockerhub/commands/push',async r=>{
  const actor=await browser(r);
  const body=shape({repository:text(160),tag:text(128),source_image:text(240,0).optional()}).parse(r.body);
  return dockerhub.issueDockerHubPushCommand(actor,body);
});
app.post('/api/v1/dockerhub/accounts/sync',async r=>{
  const actor=await browser(r);
  const body=shape({force_rotate:z.boolean().optional()}).parse(r.body||{});
  return dockerhub.provisionAllActiveMembersDockerHub(actor,{forceRotate:body.force_rotate===true});
});
app.post('/api/v1/dockerhub/accounts/me/sync',async r=>{
  const actor=await browser(r);
  const body=shape({force_rotate:z.boolean().optional()}).parse(r.body||{});
  return dockerhub.ensureMemberDockerHubAccount(actor.id,{forceRotate:body.force_rotate===true});
});
if(process.env.HUB_DOCKERHUB_MOCK==='1'){
  app.post('/api/v1/dockerhub/mock/push',async r=>{
    await browser(r);
    const body=shape({repository:text(160),tag:text(128),size_bytes:z.number().int().positive().optional(),architecture:text(64,0).optional()}).parse(r.body);
    return {ok:dockerhub.mockPushTagForTest(body)};
  });
}
app.patch('/api/v1/tasks/:id',r=>operation(r,'task_update',admin.taskEdit,
  shape({...req,task_id:id,action:z.enum(['assign','release','cancel','reopen_review']),expected_version:z.number().int().positive(),
    assignee_id:account.nullable().optional(),reconciled:z.boolean().optional(),reason:text(500,0).optional()}),{...r.body,task_id:pathId(r)}));
app.post('/api/v1/submissions/:id/reviews',r=>operation(r,'task_review',reviewSubmission,
  shape({...req,submission_id:id,decision:z.enum(['accepted','changes_requested','rejected']),
    expected_version:z.number().int().positive(),note:text(4000)}),{...r.body,submission_id:pathId(r)}));
app.post('/api/v1/tasks/:id/questions',r=>operation(r,'task_question',admin.question,
  shape({...req,task_id:id,kind:z.enum(['comment','question']),body:text(5000),target_id:account.optional()}),{...r.body,task_id:pathId(r)}));
app.post('/api/v1/questions/:id/answers',r=>operation(r,'task_answer',admin.answer,
  shape({...req,question_id:id,body:text(5000)}),{...r.body,question_id:pathId(r)}));
app.get('/api/v1/knowledge',async r=>{
  const actor=await browser(r);
  const input=shape({
    before:id.optional(),scope_selector:z.enum(['library','drafts','authorized','personal','project','shared','manual']).optional(),
    folder:z.union([z.literal('root'),id]).optional(),
    page:logPageFields.page,limit:logPageFields.limit,query:text(160,0).optional(),
  }).refine(value=>value.page===undefined||!value.before&&(!value.scope_selector||value.scope_selector==='library')).parse(r.query);
  if(input.page===undefined)return knowledge.knowledgeList(db,actor,input);
  const data=await transaction(async cx=>{
    await cx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    return knowledge.numberedKnowledgePage(cx,actor,input);
  });
  return {...data,hindsight:await memoryHealth()};
});
app.get('/api/v1/knowledge/folders',async r=>({folders:await folders.knowledgeFolders(db,await browser(r))}));
app.post('/api/v1/knowledge/folders',r=>operation(r,'knowledge_folder_create',folders.createFolder,
  shape({...req,name:text(80),parent_id:id.nullable().optional()})));
app.patch('/api/v1/knowledge/folders/:id',r=>operation(r,'knowledge_folder_update',folders.updateFolder,
  shape({...req,folder_id:id,name:text(80).optional(),destination:shape({
    parent_id:id.nullable(),before_id:id.optional(),
  }).optional()}).refine(value=>value.name!==undefined||value.destination!==undefined),{...r.body,folder_id:pathId(r)}));
app.delete('/api/v1/knowledge/folders/:id',r=>operation(r,'knowledge_folder_delete',folders.deleteFolder,
  shape({...req,folder_id:id}),{...r.body,folder_id:pathId(r)}));
app.patch('/api/v1/knowledge/:id/folder',r=>operation(r,'knowledge_move',folders.moveKnowledge,
  shape({...req,knowledge_id:id,folder_id:id.nullable(),position:shape({
    anchor_id:id.optional(),side:z.enum(['before','after']).optional(),
  }).optional()}),{...r.body,knowledge_id:pathId(r)}));
app.get('/api/v1/knowledge/:id',async r=>knowledge.knowledgeDetail(db,await browser(r),pathId(r)));
app.post('/api/v1/knowledge/attachments',{bodyLimit:knowledgeFiles.maxFileBytes},async r=>{
  const actor=await browser(r);
  ensure(actor.role!=='viewer','FORBIDDEN','当前身份无法新建知识',403);
  rate('knowledge-upload:'+actor.id,12,60000);
  let metadata;
  try { metadata=JSON.parse(decodeURIComponent(r.headers['x-hub-file-metadata']||'')); }
  catch { throw new HubError('INVALID_INPUT','上传文件信息有误',400); }
  const input=shape({...req,day:z.iso.date(),title:text(160),filename:text(240),folder_id:id.nullable().optional()}).parse(metadata);
  ensure(r.headers['content-type']==='application/octet-stream','INVALID_INPUT','上传须提供原始文件字节',415);
  const file=await readKnowledgeUpload(r.body,input.filename);
  return executeWrite(actor,'knowledge_create_attachment',{...input,sha256:file.sha256},
    (cx,current,args)=>createKnowledgeAttachment(cx,current,args,file));
});
app.get('/api/v1/knowledge/:id/attachment/:kind',async (r,reply)=>{
  const actor=await browser(r),knowledgeId=pathId(r);
  const kind=z.enum(['preview','download','markdown']).parse(r.params.kind);
  const file=await transaction(async cx=>{
    await cx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await knowledge.knowledgeDetail(cx,actor,knowledgeId);
    return attachment(cx,knowledgeId,kind);
  });
  if(kind==='markdown') return file;
  if(kind==='download') {
    const encoded=encodeURIComponent(file.filename).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
    return reply.type('application/octet-stream').header('content-disposition',"attachment; filename*=UTF-8''"+encoded).send(file.content);
  }
  return sendInlinePreview(reply,file.format==='html'?'text/html; charset=utf-8':'application/pdf',file.content);
});
app.get('/api/v1/project-memory',async r=>knowledge.projectMemoryList(db,await browser(r),shape({
  project_id:id,task_id:id.optional(),before:id.optional(),
}).parse(r.query)));
app.get('/api/v1/project-memory/:id/units',async r=>knowledge.projectMemoryUnits(db,await browser(r),pathId(r),shape({
  type:z.enum(['world','experience','observation']),page:z.coerce.number().int().min(1).max(1000).default(1),
}).parse(r.query)));
app.get('/api/v1/knowledge/:id/draft',async r=>knowledge.knowledgeDraft(db,await browser(r),pathId(r)));
app.patch('/api/v1/knowledge/:id/draft',r=>operation(r,'knowledge_edit',knowledge.editKnowledgeDraft,
  shape({...req,knowledge_id:id,title:text(160),body:text(8000),expected_generation:z.number().int().positive()}),
  {...r.body,knowledge_id:pathId(r)}));
app.post('/api/v1/knowledge/:id/:action',r=>operation(r,'knowledge_update',knowledge.knowledgeUpdate,
  shape({...req,knowledge_id:id,action:z.enum(['publish','withdraw']),group_id:id.optional(),confirm:z.boolean().optional()}),
  {...r.body,knowledge_id:pathId(r),action:r.params.action}));
app.get('/api/v1/sharing-collections',async r=>({collections:await knowledge.collections(db,await browser(r))}));
app.get('/api/v1/sharing-collections/:id/items',async r=>({items:await knowledge.collectionContents(db,await browser(r),pathId(r))}));
app.post('/api/v1/sharing-collections',r=>operation(r,'collection_create',knowledge.collectionCreate,
  shape({...req,name:text(120),items:z.array(id).min(1).max(20),members:z.array(account).min(1).max(30)})));
app.post('/api/v1/sharing-collections/:id/revoke',r=>operation(r,'collection_revoke',knowledge.collectionRevoke,
  shape({...req,collection_id:id}),{...r.body,collection_id:pathId(r)}));
app.get('/api/v1/daily-date',async r=>{await browser(r);return {day:dailyDate(new Date())};});
app.get('/api/v1/task-logs',async r=>taskLogs(db,await browser(r),shape({
  ...logPageFields,day:z.iso.date(),task_id:id.optional(),before:id.optional(),
}).refine(input=>!(input.before&&input.page)).parse(r.query)));
app.get('/api/v1/daily-runs/:kind',async r=>({runs:await dailyRuns(db,await browser(r),
  z.enum(['report','knowledge']).parse(r.params.kind))}));
app.get('/api/v1/reports',async r=>({reports:await reports.reportList(db,await browser(r),{
  archive:r.query.archive==='1',day:z.iso.date().optional().parse(r.query.day),
})}));
app.get('/api/v1/reports/groups',async r=>({groups:await reports.reportGroups(db,await browser(r))}));
app.get('/api/v1/reports/preference',async r=>{
  const actor=await browser(r);
  return transaction(cx=>reports.reportPreference(cx,actor));
});
app.post('/api/v1/reports/preference',async r=>{
  const actor=await browser(r);
  const input=shape({auto_publish:z.boolean(),publish_group_id:id.nullable().optional()}).parse(r.body);
  return transaction(cx=>reports.setReportPreference(cx,actor,input));
});
app.post('/api/v1/knowledge/manual',r=>operation(r,'knowledge_create_manual',knowledge.createManualKnowledge,
  shape({...req,day:z.iso.date(),title:text(160),body:text(8000),folder_id:id.nullable().optional()})));
app.post('/api/v1/knowledge/compile',r=>operation(r,'knowledge_compile',(cx,actor,input)=>queueDaily(cx,actor,{...input,kind:'knowledge'}),
  shape({...req,day:z.iso.date()})));
app.post('/api/v1/reports/generate',r=>operation(r,'report_generate',reports.reportGenerate,
  shape({...req,day:z.iso.date(),project_id:id.optional(),draft_group_id:id.nullable().optional(),
    mode:z.enum(['manual','codex','template','dsh','hindsight']).optional(),body:text(64000,0).optional(),
    prompt:text(reportDraft.prompt_limit,0).optional()})));
app.post('/api/v1/reports/:id/:action',r=>operation(r,'report_update',reports.reportUpdate,
  shape({...req,report_id:id,action:z.enum(['edit','publish','delete']),body:text(64000,0).optional(),expected_body:text(64000,0).optional(),confirm:z.boolean().optional(),group_id:id.optional()})
    .refine(v=>v.action!=='edit'||typeof v.body==='string'),{...r.body,report_id:pathId(r),action:r.params.action}));
app.get('/api/v1/resources',async r=>{
  const actor=await browser(r);
  return transaction(cx=>admin.reservations(cx,actor));
});
app.get('/api/v1/resources/credential-policy',async r=>{
  verifyCredentialTransport(r);
  const actor=await browser(r);
  return transaction(cx=>admin.credentialPolicy(cx,actor));
});
app.put('/api/v1/resources/credential-policy',async r=>{
  verifyCredentialTransport(r);
  return operation(r,'resource_credential_policy_update',admin.setCredentialPolicy,
    shape({...req,expected_version:z.number().int().positive(),group_ids:z.array(id).max(200)}));
});
app.get('/api/v1/overview',async r=>overview(db,await browser(r)));
// 管理员可手动催一次采集，用于首次登记后立即看到卡状态。
app.post('/api/v1/resources/probe',async r=>{
  const actor=await browser(r); orgAdmin(actor);
  await transaction(cx=>scheduleResourceProbes(cx));
  return {queued:true};
});
app.get('/api/v1/reservations',async r=>admin.reservationHistory(db,await browser(r),
  shape({before:id.optional()}).parse(r.query).before));
// Restrict key input to bounded, canonical private-key envelopes. OpenSSH keys
// are not parseable by Node's createPrivateKey; verify their binary magic instead.
export function validResourcePrivateKey(value) {
  if(typeof value!=='string'||Buffer.byteLength(value,'utf8')>64*1024||value.includes('\0')) return false;
  const normalized=value.replace(/\r\n/g,'\n');
  const match=/^-----BEGIN (OPENSSH PRIVATE KEY|PRIVATE KEY|ENCRYPTED PRIVATE KEY|RSA PRIVATE KEY|EC PRIVATE KEY)-----\n([\s\S]+)\n-----END \1-----(?:\n)?$/.exec(normalized);
  if(!match) return false;
  const [,type,body]=match;
  const lines=body.split('\n');
  let encrypted=false;
  if(lines[0]==='Proc-Type: 4,ENCRYPTED') {
    if(!['RSA PRIVATE KEY','EC PRIVATE KEY'].includes(type)||!/^DEK-Info: [A-Z0-9-]+,[0-9A-Fa-f]{16,32}$/.test(lines[1]||'')||lines[2]!=='') return false;
    encrypted=true; lines.splice(0,3);
  }
  if(!lines.length||lines.some(line=>line.length<1||line.length>76||!/^[A-Za-z0-9+/]+={0,2}$/.test(line))) return false;
  const base64=lines.join('');
  if(base64.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return false;
  const bytes=Buffer.from(base64,'base64');
  if(bytes.length<32||bytes.toString('base64')!==base64) return false;
  if(type==='OPENSSH PRIVATE KEY') {
    if(!bytes.subarray(0,15).equals(Buffer.from('openssh-key-v1\0'))) return false;
    let offset=15;
    const uint32=()=>{if(offset+4>bytes.length) throw new Error(); const n=bytes.readUInt32BE(offset);offset+=4;return n;};
    const field=()=>{const size=uint32();if(size>bytes.length-offset) throw new Error();const b=bytes.subarray(offset,offset+size);offset+=size;return b;};
    try {
      const cipher=field().toString('ascii'), kdf=field().toString('ascii'), opts=field();
      const count=uint32(), pub=field(), priv=field();
      if(offset!==bytes.length||count!==1||pub.length<16||priv.length<16) return false;
      if(cipher==='none') return kdf==='none'&&opts.length===0&&priv.readUInt32BE(0)===priv.readUInt32BE(4);
      return /^[a-z0-9@.\-]+$/.test(cipher)&&kdf==='bcrypt'&&opts.length>=12;
    } catch { return false; }
  }
  if(encrypted) return true;
  if(bytes[0]!==0x30) return false;
  if(type==='ENCRYPTED PRIVATE KEY') return true;
  try { createPrivateKey(value); return true; } catch { return false; }
}
const privateKey=z.string().refine(validResourcePrivateKey,'私钥格式无效或超过 64 KiB').nullable().optional();
const keyPassphrase=z.string().min(1).max(1024).refine(value=>!value.includes('\0')).nullable().optional();
// 登录地址既可能是 IP，也可能是堡垒机域名，所以不按 ipv4/ipv6 校验。
const endpoint=z.string().trim().min(1).max(255).regex(/^[A-Za-z0-9._:\-]+$/,'地址只允许字母、数字、点、横线和冒号');
const resourceFields={label:text(120),node:text(160),cards:z.array(text(24)).min(1).max(64),tags:z.array(text(32)).max(20).default([]),
  ip_address:endpoint.nullable().optional(),port:z.number().int().min(1).max(65535).optional(),
  account_name:text(128).nullable().optional(),jump_host:endpoint.nullable().optional(),
  jump_port:z.number().int().min(1).max(65535).nullable().optional(),jump_account:text(128).nullable().optional(),
  customer:text(160).nullable().optional(),lease_expires_at:z.iso.datetime({offset:true}).nullable().optional(),
  notes:text(2000).nullable().optional(),password:z.string().min(1).max(1024).nullable().optional(),
  jump_password:z.string().min(1).max(1024).nullable().optional(),private_key:privateKey,jump_private_key:privateKey,
  private_key_passphrase:keyPassphrase,jump_private_key_passphrase:keyPassphrase};
async function resourceRequest(r,name,fn,schema,input=fromRequest(r)) {
  const actor=await browser(r);
  orgAdmin(actor);
  const fields=schema.parse(input);
  if(['password','jump_password','private_key','jump_private_key','private_key_passphrase','jump_private_key_passphrase']
    .some(key=>fields[key]!==undefined)) verifyCredentialTransport(r);
  return executeWrite(actor,name,fields,fn,resourceRequestFingerprint);
}
function verifyCredentialTransport(r) {
  // 本机的 TLS 终止代理（8899）转发到 18888 时源地址是主机自己的 LAN IP，走不了
  // socket.encrypted，也没有代理密钥。只有部署显式声明 HUB_MCP_DIRECT_PROXY=1 时，
  // 才把「来自本机」的请求视为可信入口；其它 LAN 来源仍然拒绝。
  const forwarded=['forwarded','x-forwarded-for','x-forwarded-host','x-forwarded-proto','via']
    .some(name=>r.headers[name]!==undefined);
  const address=String(peer(r)).replace(/^::ffff:/,'');
  const localEntry=directMcpProxy&&(loopback(r)||address===localLAN);
  const localHost=new Set(['127.0.0.1:'+browserPort,'localhost:'+browserPort,'[::1]:'+browserPort]);
  ensure(secure(r)||browserPreview(r)||localEntry||(loopback(r)&&localHost.has(routeHost(r))&&!forwarded),
    'HTTPS_REQUIRED','请通过 HTTPS 管理计算资源凭据',426);
}
app.post('/api/v1/resources',r=>resourceRequest(r,'resource_create',admin.createResource,
  shape({...req,...resourceFields,verified:z.boolean().optional()})));
app.patch('/api/v1/resources/:id',r=>resourceRequest(r,'resource_edit',admin.editResource,
  shape({...req,...resourceFields,resource_id:id,expected_version:z.number().int().positive(),verified:z.boolean()}),
  {...r.body,resource_id:pathId(r)}));
app.delete('/api/v1/resources/:id',r=>operation(r,'resource_delete',admin.deleteResource,
  shape({...req,resource_id:id,force:z.boolean().optional()}),{...r.body,resource_id:pathId(r)}));
app.post('/api/v1/resources/:id/credentials',async r=>{
  verifyCredentialTransport(r);
  const actor=await browser(r);
  return transaction(cx=>admin.resourceCredentials(cx,actor,pathId(r)));
});
app.post('/api/v1/reservations',r=>operation(r,'reservation_create',admin.reserve,
  shape({...req,task_id:id,resource_id:id,cards:z.array(text(24)).min(1).max(64),start_at:z.iso.datetime({offset:true}),end_at:z.iso.datetime({offset:true})})));
app.post('/api/v1/reservations/:id/release',r=>operation(r,'reservation_release',admin.releaseReservation,
  shape({...req,reservation_id:id,evidence:text(2000)}),{...r.body,reservation_id:pathId(r)}));
app.get('/api/v1/notifications',async r=>{
  const actor=await browser(r);
  // 任务类通知只列出本人仍可见的任务；仓库评论通知没有关联任务，单独列出，否则不会出现在通知页和铃铛里。
  const notices=await many(`SELECT n.id,n.kind,n.task_id,n.read_at,n.created_at,n.payload,t.title,t.number,
    q.id AS question_id, LEFT(q.body, 320) AS question_body, LEFT(q.answer, 200) AS question_answer,
    COALESCE(j.state,'preview') AS mail_state FROM notifications n JOIN tasks t ON t.id=n.task_id
    JOIN (${projectRoles}) a ON a.project_id=t.project_id
    LEFT JOIN questions q ON (n.dedupe='question:'||q.id::text OR n.dedupe='answer:'||q.id::text)
    LEFT JOIN jobs j ON j.dedupe='email:'||n.id
    WHERE n.member_id=$1 AND ${visibleTask} ORDER BY n.created_at DESC LIMIT 100`,[actor.id]);
  const comments=await many(`SELECT n.id,n.kind,n.task_id,n.read_at,n.created_at,n.payload,
    COALESCE(j.state,'preview') AS mail_state FROM notifications n LEFT JOIN jobs j ON j.dedupe='email:'||n.id
    WHERE n.member_id=$1 AND n.kind='repo_comment' ORDER BY n.created_at DESC LIMIT 100`,[actor.id]);
  const generation=await dailyNotices(db,actor);
  return {notifications:[...notices,...comments,...generation].sort((a,b)=>b.created_at-a.created_at).slice(0,100)};
});
app.post('/api/v1/notifications/read-all',async r=>{
  const actor=await browser(r);
  const marked=await db.query(`UPDATE notifications SET read_at=now() WHERE member_id=$1 AND read_at IS NULL RETURNING id`,[actor.id]);
  await markAllDailyNotices(db,actor);
  return {marked:marked.rowCount};
});
app.post('/api/v1/notifications/:id/read',async r=>{
  const actor=await browser(r);
  await db.query('UPDATE notifications SET read_at=COALESCE(read_at,now()) WHERE id=$1 AND member_id=$2',[pathId(r),actor.id]);
  await markDailyNotice(db,actor,pathId(r));
  return {ok:true};
});
app.get('/api/v1/audit-events',async r=>{
  const actor=await browser(r); orgAdmin(actor);
  const {records,pagination}=await readLogPage(db,'SELECT id,actor,action,result,created_at FROM audit',[],
    shape(logPageFields).parse(r.query));
  return {events:records,pagination};
});
app.get('/api/v1/system',async r=>{
  orgAdmin(await browser(r));
  const [hindsight,knowledge_model]=await Promise.all([memoryHealth(),dailyModelStatus(db)]);
  return {members:await many('SELECT id,name,email,role,active,created_at FROM members WHERE deleted_at IS NULL ORDER BY active DESC,name LIMIT 200'),
    jobs:await many('SELECT kind,state,count(*)::int AS count FROM jobs GROUP BY kind,state ORDER BY kind,state'),
    hindsight,knowledge_model,mail:process.env.HUB_SMTP_URL?'configured':'preview',member_password_mail:adminMailConfigured()};
});

// Tuning Agent Control Plane APIs (AM-TUNE-04 v0.5 — Dynamic Compute Pool + Multi-Harness + External CodexWeb)
app.post('/api/v1/tuning/goal-attachments/stage',{bodyLimit:tuning.MAX_GOAL_ATTACHMENT_BYTES},async r=>{
  const actor=await tuningActor(r);
  ensure(actor.role!=='viewer','FORBIDDEN','当前身份无法上传任务交接附件',403);
  rate('tuning-goal-att:'+actor.id,30,60000);
  let meta;
  try { meta=JSON.parse(decodeURIComponent(String(r.headers['x-hub-file-metadata']||''))); }
  catch { throw new HubError('INVALID_INPUT','上传附件元信息格式有误',400); }
  const parsed=shape({filename:text(240),mime:text(160,0).optional()}).parse(meta);
  ensure(r.headers['content-type']==='application/octet-stream','INVALID_INPUT','上传交接附件须提供原始文件字节流',415);
  const attachment=await tuning.stageGoalAttachment(actor,r.body,{filename:parsed.filename,mime:parsed.mime||''});
  return {attachment};
});
app.delete('/api/v1/tuning/goal-attachments/stage/:id',async r=>{
  const actor=await tuningActor(r);
  return tuning.discardStagedGoalAttachment(actor,pathId(r));
});
app.get('/api/v1/tuning/workflows',async r=>tuning.listWorkflows(await tuningActor(r)));
app.post('/api/v1/tuning/workflows',{bodyLimit:2*1024*1024},async r=>tuning.createWorkflow(await tuningActor(r),fromRequest(r)));
app.get('/api/v1/tuning/workflows/:id',async r=>tuning.getWorkflowDetail(await tuningActor(r),pathId(r)));
app.get('/api/v1/tuning/workflows/:id/branches/:branchKey/side-chat',async r=>tuning.getBranchSideChat(
  await tuningActor(r),
  pathId(r),
  z.string().trim().min(1).max(64).parse(r.params.branchKey),
  { sideChatId: typeof r.query?.side_chat_id === 'string' ? r.query.side_chat_id : '' },
));
app.post('/api/v1/tuning/workflows/:id/branches/:branchKey/side-chat',async r=>{
  const actor=await tuningActor(r);
  rate('tuning-sidechat:'+actor.id,40,60000);
  const body=fromRequest(r);
  return tuning.sendBranchSideChat(
    actor,
    pathId(r),
    z.string().trim().min(1).max(64).parse(r.params.branchKey),
    {
      message: typeof body.message === 'string' ? body.message : '',
      sideChatId: typeof body.side_chat_id === 'string' ? body.side_chat_id : '',
      newChat: body.new_chat === true,
      attachments: Array.isArray(body.attachments) ? body.attachments : [],
    },
  );
});
app.get('/api/v1/tuning/workflows/:id/branches/:branchKey/file-preview',async r=>{
  const actor=await tuningActor(r);
  rate('tuning-file-preview:'+actor.id,120,60000);
  return tuning.previewBranchFile(
    actor,
    pathId(r),
    z.string().trim().min(1).max(64).parse(r.params.branchKey),
    typeof r.query?.path === 'string' ? r.query.path : '',
  );
});
app.get('/api/v1/tuning/workflows/:id/branches/:branchKey/file-download',async (r,reply)=>{
  const actor=await tuningActor(r);
  rate('tuning-file-download:'+actor.id,60,60000);
  const file=await tuning.downloadBranchFile(
    actor,
    pathId(r),
    z.string().trim().min(1).max(64).parse(r.params.branchKey),
    typeof r.query?.path === 'string' ? r.query.path : '',
  );
  const inline=r.query?.inline==='1'||r.query?.inline==='true';
  const safeAscii=file.filename.replace(/[^\x20-\x7E]+/g,'_').replace(/["\\]/g,'_');
  const encoded=encodeURIComponent(file.filename);
  reply
    .header('content-type',file.contentType||'application/octet-stream')
    .header('content-disposition',`${inline?'inline':'attachment'}; filename="${safeAscii}"; filename*=UTF-8''${encoded}`)
    .header('cache-control','private, max-age=60');
  return reply.send(file.buffer);
});
app.get('/api/v1/tuning/workflows/:id/dual-history',async r=>tuning.listDualAuditHistory(await tuningActor(r),pathId(r),{
  offset:Number(r.query?.offset||0),
  limit:Number(r.query?.limit||50),
  entryId:typeof r.query?.entry_id==='string'?r.query.entry_id:'',
}));
app.delete('/api/v1/tuning/workflows/:id',async r=>tuning.deleteWorkflow(await tuningActor(r),pathId(r)));
app.post('/api/v1/tuning/workflows/:id/control',{bodyLimit:2*1024*1024},async r=>tuning.executeControlAction(await tuningActor(r),pathId(r),fromRequest(r)));
app.post('/api/v1/tuning/workflows/:id/milestone',async r=>tuning.reportBranchMilestone(await tuningActor(r),pathId(r),fromRequest(r)));
app.post('/api/v1/tuning/workflows/:id/codexweb/launch',async r=>{
  const actor=await tuningActor(r);
  const body=fromRequest(r);
  return tuning.launchDelegatedCodexWeb(actor,pathId(r),{
    branch_key:typeof body.branch_key==='string'?body.branch_key:'',
    overseer_id:typeof body.overseer_id==='string'?body.overseer_id:'',
  });
});
app.get('/api/v1/tuning/pool',async r=>{const actor=await tuningActor(r);return tuning.getDynamicResourcePool(undefined,actor);});
app.get('/api/v1/tuning/default-rules',async r=>tuning.getDefaultOrchestrationRulesPreview(await tuningActor(r),{
  title:typeof r.query?.title==='string'?r.query.title:'',
  task_number:typeof r.query?.task_number==='string'&&r.query.task_number.trim()?r.query.task_number.trim():null,
}));
app.get('/api/v1/tuning/templates',async r=>tuning.listTaskTemplates(await tuningActor(r)));
app.post('/api/v1/tuning/templates',{bodyLimit:16*1024*1024},async r=>tuning.createTaskTemplate(await tuningActor(r),fromRequest(r)));
app.put('/api/v1/tuning/templates/:id/configure',{bodyLimit:16*1024*1024},async r=>tuning.configurePresetTemplate(await tuningActor(r),r.params.id,fromRequest(r)));
app.delete('/api/v1/tuning/templates/:id',async r=>tuning.deleteTaskTemplate(await tuningActor(r),pathId(r)));
app.get('/api/v1/tuning/codexweb/instances',async r=>cwAdapter.listCodexWebInstances(await tuningActor(r)));
app.get('/api/v1/tuning/codexweb/catalog',async r=>cwAdapter.fetchCodexWebCatalog(
  await tuningActor(r),
  typeof r.query?.agent_id==='string'?r.query.agent_id:'managed-default',
  {
    workflowId:typeof r.query?.workflow_id==='string'?r.query.workflow_id:'',
    branchKey:typeof r.query?.branch_key==='string'?r.query.branch_key:'',
    overseerId:typeof r.query?.overseer_id==='string'?r.query.overseer_id:'',
    grantId:typeof r.query?.grant_id==='string'?r.query.grant_id:'',
    modelsOnly:r.query?.models_only==='1'||r.query?.models_only==='true',
  },
));
app.get('/api/v1/tuning/codexweb/readiness',async r=>{
  const actor=await tuningActor(r);
  const rawSkills=typeof r.query?.skills==='string'?r.query.skills.split(',').map(s=>s.trim()).filter(Boolean):[];
  return cwAdapter.inspectCodexWebReadiness(actor,{
    agentId:typeof r.query?.agent_id==='string'&&r.query.agent_id?r.query.agent_id:'managed-default',
    projectPath:typeof r.query?.project_path==='string'&&r.query.project_path?r.query.project_path:'projects/AM-推理框架调优',
    taskSubdir:typeof r.query?.task_subdir==='string'?r.query.task_subdir:'',
    requiredSkills:rawSkills,
  });
});
app.get('/api/v1/tuning/skills/graph',async r=>tuning.getSkillLogicGraph(await tuningActor(r),{
  skill:typeof r.query?.skill==='string'?r.query.skill:'',
  project_path:typeof r.query?.project_path==='string'?r.query.project_path:'',
  agent_id:typeof r.query?.agent_id==='string'?r.query.agent_id:'managed-default',
}));
app.put('/api/v1/tuning/codexweb/agents-preset',async r=>{
  const actor=await tuningActor(r);
  const body=fromRequest(r);
  return cwAdapter.saveCodexWebAgentsPreset(actor,{
    agent_id:String(body.agent_id||'managed-default'),
    project_id:String(body.project_id||''),
    text:String(body.text||''),
    revision:String(body.revision||'missing'),
  });
});
app.get('/api/v1/tuning/projection',async r=>tuning.getCodexWebProjection(await tuningActor(r),{
  harness:typeof r.query?.harness==='string'?r.query.harness:null,
  agentId:typeof r.query?.agent_id==='string'?r.query.agent_id:null,
}));
app.post('/api/v1/tuning/runner/claim',async r=>{
  const actor=await tuningRunnerActor(r);
  const body=fromRequest(r);
  return tuning.runnerClaimDispatches(actor,String(body.runner_id||'codexweb-dev-runner'),Number(body.limit||10),body.target_agent_id?String(body.target_agent_id):null);
});
app.post('/api/v1/tuning/runner/dispatches/:id/authorize',async r=>tuning.runnerAuthorizeDispatch(await tuningRunnerActor(r),pathId(r),fromRequest(r)));
app.post('/api/v1/tuning/runner/dispatches/:id/ack',async r=>tuning.runnerAckDispatch(await tuningRunnerActor(r),pathId(r),fromRequest(r)));
app.post('/api/v1/tuning/runner/runtime-sync',async r=>tuning.runnerSyncRuntimeState(await tuningRunnerActor(r),fromRequest(r)));
const activeSseAborts=new Set();
app.addHook('onClose',async()=>{for(const a of activeSseAborts) a.abort(); activeSseAborts.clear();});
app.get('/api/v1/events',async (r,reply)=>{
  const actor=await browser(r);
  const supplied=r.headers['last-event-id']??r.query.cursor;
  const cursor=supplied===undefined?null:z.string().regex(/^\d{1,16}$/).parse(String(supplied));
  const head=await one('SELECT COALESCE(max(id),0)::int AS id FROM events');
  let start=eventStartCursor(cursor??undefined,head.id);
  reply.hijack();
  const stream=reply.raw;
  stream.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache','X-Accel-Buffering':'no',
    'X-Content-Type-Options':'nosniff'});
  let last=start;
  const abort=new AbortController();
  activeSseAborts.add(abort);
  stream.once('close',()=>abort.abort());
  const end=Date.now()+55000;
  try {
    // 客户端落后太多（长时间离线）时，让它先做一次全量重取，之后仍按增量继续。
    if(eventNeedsResync(start,head.id)) {
      stream.write('event: resync\ndata: '+JSON.stringify({from:start,head:head.id})+'\n\n');
    }
    while (!abort.signal.aborted && Date.now()<end) {
      if(!await browserActor(actor.session)) break;
      const rows=await many(`SELECT e.id,e.kind,e.task_id,e.created_at FROM events e JOIN tasks t ON t.id=e.task_id
        JOIN (${projectRoles}) a ON a.project_id=t.project_id LEFT JOIN bindings b ON b.id=e.binding_id
        WHERE ${visibleTask} AND e.id>$2 AND b.state IS DISTINCT FROM 'revoked' ORDER BY e.id LIMIT 40`,[actor.id,last]);
      for(const event of rows) {
        if(!stream.write('id: '+event.id+'\nevent: update\ndata: '+JSON.stringify(event)+'\n\n')) { stream.end(); return; }
        last=event.id;
      }
      if(!rows.length) stream.write(': keepalive\n\n');
      await sleep(2400,undefined,{signal:abort.signal});
    }
  } catch (error) {
    if(error.name!=='AbortError') console.error('SSE closed',error.code||error.name);
  } finally { activeSseAborts.delete(abort); if(!stream.destroyed) stream.end(); }
});

app.get('/api/v1/integrations/session-resume',async(request,reply)=>{
  if(request.headers.authorization!==undefined) await apiToken(request,'mcp');
  else await browser(request);
  const bundle=await readFile(path.join(webRoot,'team-hub-session-resume.tar.gz')).catch(()=>null);
  if(!bundle) throw hidden();
  const digest=createHash('sha256').update(bundle).digest('base64');
  return reply.header('content-digest','sha-256=:'+digest+':')
    .header('content-disposition','attachment; filename="team-hub-session-resume.tar.gz"')
    .type('application/gzip').send(bundle);
});
app.get('/assets/:file',async (request,reply)=>{
  if(!browserGateway(request)) throw hidden();
  browserOrigin(request);
  const file=z.string().regex(/^[a-zA-Z0-9_.-]+\.(js|css|svg|png|ico|woff2)$/).parse(request.params.file);
  const data=await readFile(path.join(webRoot,'assets',file)).catch(()=>null);
  if(!data) throw hidden();
  return reply.type(assetType[path.extname(file)]).header('cache-control','public, max-age=31536000, immutable').send(data);
});
app.get('/*',async(request,reply)=>{
  if(request.url.startsWith('/api/') || request.url.startsWith('/v1/') || !browserGateway(request)) throw hidden();
  browserOrigin(request,{allowPageNavigation:true});
  const html=await readFile(path.join(webRoot,'index.html'));
  return reply.type('text/html; charset=utf-8').header('content-security-policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src 'self' blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'").send(html);
});
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const ingressPort=process.env.HUB_AGENT_LOOPBACK_PORT;
  const dedicatedGateway=process.env.HUB_AGENT_GATEWAY_DEDICATED==='1';
  const startIngress=agents.managedEnabled&&ingressPort&&!dedicatedGateway?agentLoopbackIngress(app,Number(ingressPort),proxyKey):null;
  await app.listen({host:process.env.HUB_BIND||'127.0.0.1',port:browserPort});
  try { await startIngress?.(); }
  catch(error) { await app.close(); await db.end(); throw error; }
  console.log('Team Agent Hub',serverVersion,'listening on',browserPort,dedicatedGateway?`(dedicated agent gateway on ${ingressPort})`:'');
  let shuttingDown=false;
  for(const signal of ['SIGTERM','SIGINT']) process.once(signal,async()=>{
    if(shuttingDown) return;
    shuttingDown=true;
    try { await app.close(); } catch {}
    try { await db.end(); } catch {}
    process.exit(0);
  });
}
export { app };
