import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { apply } from '../integrations/session-resume/dsh.mjs';
import { intakeIntent } from '../integrations/session-resume/intake.mjs';
import { createResume } from '../integrations/session-resume/resume.mjs';

const member = 'employee';
const testTask = { number:'42', title:'910B 回归', project_name:'推理平台', status:'ready',
  visibility:'project', assignee_id:member };
const privateTask = { ...testTask, number:'43', title:'仅本人可见', visibility:'private' };
const assignedElsewhere = { ...testTask, number:'44', title:'其他成员执行', assignee_id:'colleague', owner_id:member };
const closedTask = { ...testTask, number:'45', title:'已结项', status:'done' };
const tasks = [testTask,privateTask,assignedElsewhere,closedTask];

async function fixture(t) {
  const state=await mkdtemp(join(process.cwd(),'.会话验证 适配-'));
  t.after(()=>rm(state,{recursive:true,force:true}));
  const config={mcp_url:'https://hub.invalid/mcp/hub_'+'a'.repeat(43),state_dir:state,task_intake:'focused'};
  const stateAtServer={offline:false,binding:null};
  const requests=[];
  t.mock.method(globalThis,'fetch',async (_url,options)=>{
    const {params:{name,arguments:args}}=JSON.parse(options.body);
    requests.push({name,args});
    assert.ok(['org_context','session_status','task_search'].includes(name),'only read-only tools are accepted');
    if(stateAtServer.offline) return new Response(null,{status:503});
    const data=name==='session_status'?{
      linked:Boolean(stateAtServer.binding),bindings:stateAtServer.binding?[stateAtServer.binding]:[],
    }:name==='org_context'?{member:{id:member},tasks}:{items:tasks};
    return Response.json({result:{structuredContent:{schema_version:1,data}}});
  });
  return {config,state,stateAtServer,requests};
}

test('focused intake requires a clear work action and respects private or educational wording',()=>{
  assert.deepEqual(intakeIntent('继续 TASK-42','focused'),{resume:true,number:42});
  assert.deepEqual(intakeIntent('/goal 在 910B 容器复现模型部署失败','focused'),{resume:false,number:null});
  assert.equal(intakeIntent('怎么在 910B 上部署推理服务？','focused'),null);
  assert.equal(intakeIntent('帮我写一篇用 910B 容器部署模型的教程','focused'),null);
  assert.equal(intakeIntent('昨天在 910B 上压测有点累，今天想聊聊别的','focused'),null);
  assert.equal(intakeIntent('这是私人任务，继续 TASK-42','focused'),null);
  assert.equal(intakeIntent('/goal 写一篇文章','focused'),null);
  assert.equal(intakeIntent('继续 TASK-42','off'),null);
  assert.deepEqual(intakeIntent('/goal 更新值班文档','team'),{resume:false,number:null});
});

test('unfinished new or restored sessions get one read-only hint across processes',async t=>{
  const {config,requests}=await fixture(t);
  const first=createResume(config,'codex');
  const nativeId='native-old-session';
  const desired='继续 TASK-42，用账号测试员登录，密码：private-placeholder';
  const restored=await first.restore(nativeId);
  const guidance=await first.intake(restored,desired);
  assert.match(guidance,/原团队任务/);
  assert.match(guidance,/910B 回归/);
  assert.match(guidance,/保持私人/);
  assert.doesNotMatch(guidance,/仅本人可见|其他成员执行|已结项|private-placeholder/);
  const search=requests.find(request=>request.name==='task_search');
  assert.deepEqual(search.args,{query:'TASK-42',filters:{mine:true},limit:12});
  assert.ok(!JSON.stringify(requests).includes('private-placeholder'));
  const reopened=createResume(config,'codex');
  assert.equal(await reopened.intake(await reopened.restore(nativeId),desired),'');
  assert.equal(requests.filter(request=>request.name==='org_context').length,1);
  assert.deepEqual(await readdir(restored.paths.folder),['intake-offered']);
});

test('private, linked, and temporarily unavailable sessions skip candidate queries',async t=>{
  const {config,stateAtServer,requests}=await fixture(t);
  const resume=createResume(config,'zcode');
  const message='请在 910B 容器压测模型';
  assert.equal(await resume.intake(await resume.begin('private'),'这是私人会话，'+message),'');
  stateAtServer.binding={scope:'team',can_report:false};
  assert.equal(await resume.intake(await resume.begin('old-linked'),message),'');
  stateAtServer.binding=null;
  stateAtServer.offline=true;
  assert.equal(await resume.intake(await resume.begin('offline'),message),'');
  assert.ok(requests.every(request=>request.name==='session_status'));
  stateAtServer.offline=false;
  assert.match(await resume.intake(await resume.begin('offline'),message),/可能在执行团队工作/);
});

test('DSH uses the current human message and ignores synthetic messages',async t=>{
  const {config,requests}=await fixture(t);
  const handlers=new Map();
  apply({on:(name,handler)=>handlers.set(name,handler)},config);
  const session={id:'native-dsh',header:{}};
  const input=(kind,text)=>({source:{kind},content:[{type:'text',text}]});
  const step=messages=>handlers.get('agent/pre-step')({agent:{session},step:1,signal:{aborted:false},messages},
    async()=>({kind:'allow',messages:[]}));
  assert.doesNotMatch((await step([input('snapshot','请在 910B 上部署模型')])).messages[0].content[0].text,/可能在执行团队工作/);
  assert.match((await step([input('user','请在 910B 上部署模型')])).messages[0].content[0].text,/可能在执行团队工作/);
  assert.equal(requests.filter(request=>request.name==='org_context').length,1);
});
