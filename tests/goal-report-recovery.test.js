import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const hookPath=fileURLToPath(new URL('../integrations/session-resume/hook.mjs',import.meta.url));
const summary='本轮已验证 16 条请求全部通过。';

async function fixture(t) {
  const dir=await mkdtemp(join(process.cwd(),'.goal-recovery-'));
  const binding={id:randomUUID(),task_id:randomUUID(),run_id:randomUUID(),scope:'team',can_report:true,
    task_number:'42',epoch:2,generation:3};
  const serverState={offline:false,bindings:[binding]};
  const reports=[];
  const receipts=new Map();
  const server=createServer(async (req,res)=>{
    let body='';
    for await(const chunk of req) body+=chunk;
    const {id,params:{name,arguments:args}}=JSON.parse(body);
    if(serverState.offline){res.writeHead(503).end();return;}
    let result;
    if(name==='session_status') result={linked:Boolean(serverState.bindings.length),bindings:serverState.bindings};
    else if(name==='run_report') {
      assert.equal(args.binding_id,binding.id);
      assert.equal(args.expected_generation,binding.generation);
      reports.push(args);
      result={checkpoint:{id:randomUUID()}};
      receipts.set(args.client_request_id,result);
    } else if(name==='operation_get') result=receipts.get(args.client_request_id);
    else assert.fail(name);
    const payload=result?{structuredContent:{schema_version:1,data:result}}:
      {isError:true,structuredContent:{error:{code:'NOT_FOUND_OR_NOT_VISIBLE'}}};
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id,result:payload}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
    await rm(dir,{recursive:true,force:true});
  });
  const config=join(dir,'resume.json');
  const mcpUrl=`http://127.0.0.1:${server.address().port}/mcp/hub_${'a'.repeat(43)}`;
  await writeFile(config,JSON.stringify({mcp_url:mcpUrl,state_dir:dir}));
  const runHook=(event,extra={},session_id='goal-session')=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[hookPath,'codex',config],{stdio:['pipe','pipe','pipe']});
    const input={session_id,hook_event_name:event,turn_id:'goal-turn',...extra};
    let out='',err='';
    child.stdout.setEncoding('utf8').on('data',chunk=>{out+=chunk;});
    child.stderr.setEncoding('utf8').on('data',chunk=>{err+=chunk;});
    child.on('error',reject);
    child.on('close',code=>{
      if(code!==0){reject(new Error(err));return;}
      try {resolve(JSON.parse(out));} catch(error){reject(error);}
    });
    child.stdin.end(JSON.stringify(input));
  });
  const reportMark=()=>'<team-hub-checkpoint>'+JSON.stringify({binding_id:binding.id,task_id:binding.task_id,
    stage:'批量请求回归',summary})+'</team-hub-checkpoint>';
  return {runHook,binding,serverState,reports,receipts,reportMark};
}

test('a compacted Codex goal recovers its binding, offers one review and delivers a single checkpoint',async t=>{
  const {runHook,binding,reports,reportMark}=await fixture(t);
  const start=await runHook('SessionStart',{source:'compact'});
  assert.equal(start.hookSpecificOutput.hookEventName,'SessionStart');
  assert.match(start.hookSpecificOutput.additionalContext,new RegExp(binding.id));
  assert.match(start.hookSpecificOutput.additionalContext,/绑定代次 3/);
  const stop=await runHook('Stop',{last_assistant_message:summary});
  assert.equal(stop.decision,'block');
  assert.match(stop.reason,/expected_generation=3/);
  assert.ok(!stop.reason.includes(summary));
  assert.deepEqual(reports,[]);
  const input={last_assistant_message:summary+'\n'+reportMark(),stop_hook_active:true};
  assert.deepEqual(await runHook('Stop',input),{});
  assert.deepEqual(await runHook('Stop',input),{});
  assert.equal(reports.length,1);
  assert.equal(reports[0].checkpoint.summary,summary);
  assert.equal(reports[0].preserve_state,true);
  assert.deepEqual(await runHook('Stop',{turn_id:'later-turn',last_assistant_message:summary}),{});
});

test('recovery does not ask for duplicate, private or stale-binding reports',async t=>{
  const {runHook,binding,serverState,reports,receipts}=await fixture(t);
  await runHook('SessionStart',{source:'resume'});
  const client_request_id=randomUUID();
  receipts.set(client_request_id,{checkpoint:{id:randomUUID()}});
  await runHook('PostToolUse',{tool_name:'mcp__agentmesh__run_report',tool_input:{client_request_id,
    binding_id:binding.id,checkpoint:{kind:'progress'}}});
  assert.deepEqual(await runHook('Stop',{last_assistant_message:summary}),{});

  await runHook('SessionStart',{source:'compact'},'private-session');
  await runHook('UserPromptSubmit',{prompt:'这是私人话题'},'private-session');
  assert.deepEqual(await runHook('Stop',{last_assistant_message:summary},'private-session'),{});

  await runHook('SessionStart',{source:'compact'},'stale-session');
  serverState.bindings=[{...binding,generation:binding.generation+1}];
  assert.deepEqual(await runHook('Stop',{last_assistant_message:summary},'stale-session'),{});
  assert.deepEqual(reports,[]);
});

test('a generated checkpoint is retried on resume after transport failure',async t=>{
  const {runHook,serverState,reports,reportMark}=await fixture(t);
  await runHook('SessionStart',{source:'compact'});
  serverState.offline=true;
  const stop=await runHook('Stop',{last_assistant_message:summary+'\n'+reportMark()});
  assert.match(stop.systemMessage,/1 条团队检查点等待联网补传/);
  assert.deepEqual(reports,[]);
  serverState.offline=false;
  await runHook('SessionStart',{source:'resume'});
  assert.equal(reports.length,1);
  assert.equal(reports[0].checkpoint.summary,summary);
  await runHook('SessionStart',{source:'compact'});
  assert.equal(reports.length,1);
});
