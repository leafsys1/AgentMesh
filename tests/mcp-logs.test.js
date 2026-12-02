import test from 'node:test';
import assert from 'node:assert/strict';
import { startMcpActivity, captureMcpResult, recordMcpActivity } from '../packages/mcp/activity.js';
import { db } from '../packages/database/index.js';
import { getMcpLogFeed, getMcpLogDirectory, mcpAgentKey } from '../packages/mcp/activity-feed.js';
import { describeMcpAction } from '../packages/mcp/activity-descriptions.js';
import { issueClientSession } from '../packages/mcp/client-session.js';
import { tools } from '../packages/contracts/index.js';

const actor={id:'alice',role:'owner',token_id:'00000000-0000-4000-8000-000000000001'};
const request=(body,headers={})=>({id:'00000000-0000-4000-8000-000000000002',method:'POST',body,headers});
const call={jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'task_search',arguments:{query:'do not log me'}}};

test('stateless calls never borrow handshake identity; explicit product or known UA identifies each request',()=>{
  const handshake=startMcpActivity(actor,request({method:'initialize',params:{clientInfo:{name:'codex_cli_rs',version:'1.2.3'}}}));
  assert.equal(handshake.clientName,'codex_cli_rs');
  assert.equal(startMcpActivity(actor,request(call)).clientName,null);
  assert.equal(startMcpActivity(actor,request(call,{'user-agent':'node'})).clientName,null);
  assert.equal(startMcpActivity(actor,request(call,{'user-agent':'python-httpx/0.28.0'})).clientName,null);
  const named=startMcpActivity(actor,request(call,{'x-agentmesh-client':'codex/1.2.3'}));
  assert.equal(named.clientName,'codex');assert.equal(named.clientVersion,'1.2.3');
  assert.equal(startMcpActivity(actor,request(call,{'user-agent':'codex_cli_rs/1.2.3 (Linux; x86_64)'})).clientName,'codex_cli_rs');
  assert.equal(JSON.stringify(named).includes('do not log me'),false);
});

test('conflicting clients, malformed headers, and suspected credentials remain unknown',()=>{
  for(const headers of [
    {'x-agentmesh-client':'codex/1.2.3','user-agent':'claude-code/2.0.0'},
    {'x-agentmesh-client':'codex/1.2.3,claude/2'},
    {'x-agentmesh-client':'codex/hub_abcdefghijklmnopqrstuvwxyz1234567890'},
    {'user-agent':'codex_cli_rs/1.2.3 Bearer abcdefghijklmnopqrstuvwxyz'},
  ]) assert.equal(startMcpActivity(actor,request(call,headers)).clientName,null);
  const conflicting=request({method:'initialize',params:{clientInfo:{name:'claude-code',version:'2.0.0'}}},
    {'x-agentmesh-client':'codex/1.2.3'});
  assert.equal(startMcpActivity(actor,conflicting).clientName,null);
});

test('a signed MCP connection retains handshake identity on the matching token only',t=>{
  const previous=process.env.HUB_UPLOAD_SECRET;
  process.env.HUB_UPLOAD_SECRET='synthetic-test-key-for-client-sessions';
  t.after(()=>{if(previous===undefined)delete process.env.HUB_UPLOAD_SECRET;else process.env.HUB_UPLOAD_SECRET=previous;});
  const init=startMcpActivity(actor,request({method:'initialize',params:{clientInfo:{name:'DeepSeek Harness Desktop',version:'44.7.0'}}}));
  assert.equal(issueClientSession(init),null);
  captureMcpResult(init,200,Buffer.from(JSON.stringify({result:{serverInfo:{name:'agentmesh'}}})));
  const session=issueClientSession(init);
  const req=request(call,{'mcp-session-id':session,'user-agent':'undici'});
  assert.equal(startMcpActivity(actor,req).clientName,'DeepSeek Harness Desktop');
  assert.equal(startMcpActivity({...actor,token_id:'another-token'},req).clientName,null);
  const changed=session.slice(0,-1)+(session.endsWith('A')?'B':'A');
  assert.equal(startMcpActivity(actor,request(call,{'mcp-session-id':changed})).clientName,null);
  assert.equal(startMcpActivity(actor,request(call,{'mcp-session-id':session,'x-agentmesh-client':'codex/1.2.3'})).clientName,null);
});

test('JSON-RPC batches retain each tool and map out-of-order replies independently',()=>{
  const activity=startMcpActivity(actor,request([
    {id:1,method:'initialize',params:{clientInfo:{name:'codex',version:'1.2.3'}}},call,
    {...call,id:3,params:{name:'task_get'}},
  ],{'x-agentmesh-client':'codex/1.2.3'}));
  captureMcpResult(activity,200,Buffer.from(JSON.stringify([
    {id:3,error:{code:-32602}}, {id:1,result:{serverInfo:{name:'hub'}}}, {id:2,result:{content:[]}},
  ])));
  assert.deepEqual(activity.entries.map(row=>[row.category,row.toolName,row.resultCode]),[
    ['access',null,'OK'],['request','task_search','OK'],['request','task_get','RPC_-32602'],
  ]);
  assert.equal(activity.entries[0].handshake,true);
  assert.equal(activity.entries[1].handshake,false);
});

test('every registered tool has a concise Chinese action label',()=>{
  for(const name of Object.keys(tools)) assert.notEqual(describeMcpAction({tool_name:name,operation:'tools/call'}),'调用工具',name);
});

test('batch persistence makes one bounded metadata query and excludes arguments and raw headers',async t=>{
  const calls=[];
  t.mock.method(db,'query',async(sql,values)=>{calls.push({sql,values});return {rows:[]};});
  const activity=startMcpActivity(actor,request([call,{...call,id:3,params:{name:'task_get',arguments:{password:'secret output'}}}],
    {'user-agent':'codex_cli_rs/1.2.3 (Linux; x86_64)'}));
  await recordMcpActivity(activity,400);
  assert.equal(calls.length,1);
  const encoded=calls[0].values[1];
  const rows=JSON.parse(encoded);
  assert.deepEqual(rows.map(row=>row.tool_name),['task_search','task_get']);
  assert.deepEqual(rows.map(row=>row.result_code),['HTTP_400','HTTP_400']);
  for(const sensitive of ['do not log me','secret output','arguments','Linux','rpcId']) assert.equal(encoded.includes(sensitive),false,sensitive);
  assert.match(calls[0].sql,/position<=CASE category/);
  assert.deepEqual(calls[0].values.slice(3),[200,500]);
});

test('feed uses stable id pagination and exact agent fields while directory includes historical unknowns',async()=>{
  const queries=[];
  const cx={query:async(sql,values)=>{queries.push({sql,values});return {rows:[
    {id:'9',tool_name:'task_search',operation:'tools/call'},
    {id:'8',tool_name:'task_get',operation:'tools/call'},
    {id:'7',tool_name:'task_get',operation:'tools/call'},
  ]};}};
  const result=await getMcpLogFeed(cx,actor,{category:'request',limit:2,before:'10',agent:mcpAgentKey('codex','1.2.3')});
  assert.equal(result.next_cursor,'8');assert.equal(result.records[0].action_description,'搜索任务');
  assert.deepEqual(queries[0].values.slice(1),['request',null,'10','known','codex','1.2.3',3]);
  // ACL is derived from current database roles; actor.role is not interpolated.
  assert.match(queries[0].sql,/JOIN members a ON a.id=\$1 AND a.active/);
  assert.match(queries[0].sql,/m.role<>'owner'/);
  assert.match(queries[0].sql,/a.role='admin' AND m.role<>'admin'/);
  assert.match(queries[0].sql,/ORDER BY l.id DESC LIMIT/);
  const directoryCx={query:async(sql)=>({rows:sql.includes('identities AS')?[
    {client_name:'codex',client_version:'1.2.3'},{client_name:null,client_version:''},
  ]:[{id:'token',label:'my token'}]})};
  const directory=await getMcpLogDirectory(directoryCx,actor);
  assert.equal(directory.unknown_available,true);
  assert.equal(directory.agents[0].key,mcpAgentKey('codex','1.2.3'));
});

test('feed rejects malformed cursors and agent filters before issuing SQL',async()=>{
  const cx={query:async()=>assert.fail('query should not execute')};
  for(const input of [{before:'9223372036854775808'},{before:'-1'},{category:'all'},{limit:101},{token_id:'secret'},
    {agent:'bad'},{agent:mcpAgentKey('a'.repeat(97),'v')}]) {
    await assert.rejects(getMcpLogFeed(cx,actor,input),{code:'INVALID_INPUT'});
  }
});

test('organization batch trace correlates documents and hit counts without logging bodies or queries',async t=>{
  let records;
  t.mock.method(db,'query',async(_sql,values)=>{records=JSON.parse(values[1]);return {rows:[]};});
  const id='00000000-0000-4000-8000-000000000003';
  const activity=startMcpActivity(actor,request([
    {...call,id:4,params:{name:'org_knowledge_write',arguments:{body:'PRIVATE_BODY'}}},
    {...call,id:5,params:{name:'org_memory_recall',arguments:{query:'PRIVATE_QUERY'}}},
  ]));
  captureMcpResult(activity,200,Buffer.from(JSON.stringify([
    {id:5,result:{structuredContent:{data:{items:[{id,body:'PRIVATE_BODY'}],hindsight:{state:'available'}}}}},
    {id:4,result:{structuredContent:{data:{state:'published',knowledge_id:id,title:'PRIVATE_TITLE'}}}},
  ])));
  await recordMcpActivity(activity,200);
  assert.deepEqual(records.map(r=>[r.org_action,r.org_result,r.knowledge_id,r.hits]),[
    ['org_knowledge_write','published',id,null],['org_memory_recall','hit',null,1],
  ]);
  assert.ok(!JSON.stringify(records).includes('PRIVATE_'));
});
