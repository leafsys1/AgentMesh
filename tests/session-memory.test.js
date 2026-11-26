import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createResume } from '../integrations/session-resume/resume.mjs';

const taskId='28db3500-3b0c-487c-8efc-74db072fb804';
const binding={id:'fd52abb7-3dea-4eb0-94ef-b4b64addba99',task_id:taskId,
  run_id:'601f357c-2119-44be-b2b4-0ad927d38123',epoch:1,generation:1,title:'回归验收记录',scope:'team',
  can_report:true,policy:{allow_memory_derivation:true}};
const result={task_id:taskId,id:'source-id',body:'上轮已验证批量回归',checkpoint_id:'checkpoint-id'};

async function fixture(t) {
  const state=await mkdtemp(join(process.cwd(),'.memory-check-'));
  t.after(()=>rm(state,{recursive:true,force:true}));
  const config={mcp_url:'https://hub.invalid/mcp/hub_'+'a'.repeat(43),state_dir:state,memory:{
    recall_url:'https://hub.invalid/api/v1/memory/recall',token:'hub_'+'b'.repeat(43),
  }};
  const server={memberId:'employee',binding,offline:false};
  const requests=[];
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    const input=JSON.parse(options.body);
    if(url.pathname==='/api/v1/memory/recall') {
      requests.push({input,member:options.headers['x-hub-memory-member'],redirect:options.redirect});
      if(server.offline) return new Response(null,{status:503});
      return Response.json({schema_version:1,data:{member_id:server.memberId,hindsight:{state:'available'},items:[
        result,{...result,task_id:'unrelated',body:'无关任务'},{...result,body:'密码：private-placeholder'},
      ]}});
    }
    assert.ok(['org_context','session_status'].includes(input.params.name),'test only calls read tools');
    const data=input.params.name==='org_context'?{member:{id:'employee'}}:
      {member_id:'employee',linked:!!server.binding,bindings:server.binding?[server.binding]:[]};
    return Response.json({result:{structuredContent:{schema_version:1,data}}});
  });
  return {config,requests,server};
}

test('memory sends only a bound task title and id and injects sanitized same-task results once',async t=>{
  const {config,requests}=await fixture(t);
  const resume=createResume(config,'codex');
  const state=await resume.restore('live-team-task');
  const prompt='继续检查。服务器密码：NOT-FOR-MEMORY';
  const context=await resume.memoryContext(state,prompt);
  assert.match(context,/上轮已验证批量回归/);
  assert.doesNotMatch(context,/无关任务|private-placeholder|NOT-FOR-MEMORY/);
  assert.deepEqual(requests,[{input:{query:binding.title,scope_selector:'authorized',limit:3,task_id:taskId},
    member:'employee',redirect:'error'}]);
  const again=createResume(config,'codex');
  assert.equal(await again.memoryContext(await again.restore('live-team-task'),prompt),'');
  assert.equal(requests.length,1);
});

test('unbound, private, unauthorized, and mismatched-memory calls cannot inject context',async t=>{
  const {config,requests,server}=await fixture(t);
  const resume=createResume(config,'dsh');
  assert.equal(await resume.memoryContext(await resume.restore('private-turn'),'这是私人会话'),'');
  server.binding=null;
  assert.equal(await resume.memoryContext(await resume.restore('unbound'),'继续处理'),'');
  server.binding={...binding,policy:{allow_memory_derivation:false}};
  assert.equal(await resume.memoryContext(await resume.restore('no-consent'),'继续处理'),'');
  assert.equal(requests.length,0);
  server.binding=binding;
  server.memberId='colleague';
  assert.equal(await resume.memoryContext(await resume.restore('wrong-account'),'继续处理'),'');
  assert.deepEqual((await resume.verify()).memory,{state:'unavailable',code:'MEMORY_INVALID_RESPONSE'});
  server.memberId='employee';
  server.offline=true;
  assert.equal(await resume.memoryContext(await resume.restore('backend-offline'),'继续处理'),'');
  assert.deepEqual((await resume.verify()).memory,{state:'unavailable',code:'MEMORY_HTTP_503'});
});

test('memory_file resolves a private credential by path and verifies its account before recall',async t=>{
  const {config,requests}=await fixture(t);
  const {memory,...base}=config;
  const path=join(base.state_dir,'work-memory.json');
  const resume=createResume({...base,memory_file:path},'dsh');
  assert.deepEqual((await resume.verify()).memory,{state:'unavailable',code:'MEMORY_FILE_INVALID'});
  await writeFile(path,JSON.stringify({member_id:'colleague',memory}),{mode:0o600});
  assert.deepEqual((await resume.verify()).memory,{state:'unavailable',code:'MEMORY_ACCOUNT_MISMATCH'});
  assert.equal(requests.length,0);
  await writeFile(path,JSON.stringify({member_id:'employee',memory}),{mode:0o600});
  assert.deepEqual((await resume.verify()).memory,{state:'connected',hindsight:'available',matches:3});
  assert.match(await resume.memoryContext(await resume.restore('file-memory-task'),'继续核对'),/上轮已验证批量回归/);
  assert.equal(requests.length,2);
});
