import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID,createHash,randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const origin=process.env.HUB_TEST_ORIGIN;
const endpoint=origin&&new URL(origin);
const ids=()=>randomUUID();
const tag=randomBytes(4).toString('hex');
const confirm={confirmed:true,method:'native_conversation',policy_version:'1.1'};
const policy={level:'task_summary',allow_selected_artifacts:true,allow_report_derivation:true,allow_wiki_derivation:true,allow_memory_derivation:false};
const checksum=body=>createHash('sha256').update(body).digest('hex');
const headers={'x-workspace-request':'1','content-type':'application/json'};

async function web(route,{actor,method='GET',body,expected=200}={}) {
  const response=await fetch(origin+'/api/v1'+route,{method,headers:{...headers,...(actor?{cookie:actor.cookie}:{})},
    ...(body!==undefined?{body:JSON.stringify(body)}:{})});
  const data=await response.json();
  assert.equal(response.status,expected,route+' '+JSON.stringify(data.error??{}));
  return {data,cookie:response.headers.get('set-cookie')?.split(';')[0]};
}
const post=(route,actor,body,expected=200)=>web(route,{actor,method:'POST',body,expected});
async function signIn(id,password) {
  const {data,cookie}=await post('/login',null,{id,password});
  assert.equal(data.member.id,id); return {id,cookie};
}
async function connect(actor) {
  const {data}=await post('/tokens',actor,{scope:'mcp',days:1,label:'QA '+tag});
  const transport=new StreamableHTTPClientTransport(new URL('/mcp',endpoint),{requestInit:{headers:{authorization:'Bearer '+data.token}}});
  const client=new Client({name:'team-hub-workflow-test',version:'1.0.0'});
  await client.connect(transport);
  return {client,token:data.token,id:data.id};
}
async function call(client,name,args,code) {
  const result=await client.callTool({name,arguments:args});
  const value=result.structuredContent??JSON.parse(result.content[0].text);
  if(code) {assert.equal(result.isError,true,name);assert.equal(value.error?.code,code,JSON.stringify(value.error));return value;}
  assert.equal(result.isError??false,false,name+' '+JSON.stringify(value.error??{}));
  return value.data;
}
const callWrite=(client,name,args,code)=>call(client,name,{client_request_id:ids(),...args},code);
const scope=(task)=>({task_id:task.id});
const attach=(client,task,native_session_ref)=>callWrite(client,'session_attach',{
  ...scope(task),share_policy:policy,user_confirmation:confirm,native_session_ref,
}).then(result=>result.binding);
const title=name=>'合成验收 '+tag+' '+name;
const selectedText='# 工作基线\n\n实际提交的协议测试内容。\n';
const cp=(summary,state='working')=>({kind:'turn_end',stage:'基线核对',summary,reported_state:state});

test('two members + reviewer over native-format MCP and Web', {skip:!origin,timeout:90000},async t=>{
  const owner=await signIn('admin',(await readFile(process.env.HUB_TEST_PASSWORD_FILE,'utf8')).trim());
  const pass=randomBytes(24).toString('base64url');
  const {data:made}=await post('/members',owner,{id:'a-'+tag,name:'员工甲 '+tag,password:pass,role:'member'});
  const a=await signIn(made.member.id,pass);
  const {data:peer}=await post('/members',owner,{id:'b-'+tag,name:'员工乙 '+tag,password:pass,role:'member'});
  const b=await signIn(peer.member.id,pass);
  const {data:viewer}=await post('/members',owner,{id:'v-'+tag,name:'查看者 '+tag,password:pass,role:'viewer'});
  const v=await signIn(viewer.member.id,pass);
  const pa=await connect(a),pb=await connect(b),pv=await connect(v);
  t.after(async()=>{await Promise.allSettled([pa,pb,pv].map(x=>x.client.close()));});
  const ca=pa.client,cb=pb.client,cv=pv.client;
  const tools=(await ca.listTools()).tools;
  const contract=JSON.parse(await readFile(new URL('../docs/contracts/mcp-tools.json',import.meta.url),'utf8'));
  assert.deepEqual(tools.map(tool=>tool.name).sort(),contract.tools.map(tool=>tool.name).sort());
  for(const name of ['task_handoff','artifact_manage','task_discuss']) {
    const fields=tools.find(tool=>tool.name===name).inputSchema.properties;
    assert.ok(fields.action||fields.kind,name+' must expose the branch selector to native clients');
  }
  assert.match(ca.getInstructions(),/当前任务获授权/);
  assert.equal((await fetch(origin+'/mcp',{method:'POST',headers:{accept:'application/json,text/event-stream','content-type':'application/json'},body:'{}'})).status,401);
  await web('/tasks',{expected:401});
  const context=await call(ca,'org_context',{});
  assert.ok(context.projects.every(p=>!p.personal));
  const shared=context.projects.find(p=>p.name==='部门共享项目');
  assert.ok(shared);
  const catalog=await call(ca,'project_list',{});
  assert.equal(catalog.default_team_project.id,shared.id);
  assert.equal(catalog.writable_team_count,1);
  assert.equal(catalog.task_form.presentation,'single_question_batch');
  const formFields=catalog.task_form.questions;
  assert.equal(new Set(formFields.map(q=>q.id)).size,formFields.length);
  assert.deepEqual(formFields.filter(q=>q.type==='text').map(q=>q.id),['title','goal','acceptance','allowed_members']);
  assert.equal(formFields.at(-1).id,'publish');
  assert.ok(formFields.at(-1).options.some(o=>o.label==='只整理草稿'));
  assert.deepEqual((await call(ca,'project_list',{query:shared.name})).projects.map(p=>p.id),[shared.id]);
  for(const wrongFilter of [ids(),'误把任务名写成项目']){
    const recovered=await call(ca,'org_context',{project_id:wrongFilter});
    assert.equal(recovered.project_filter,'unavailable');
    assert.ok(recovered.projects.some(p=>p.id===shared.id&&p.can_create_task));
  }
  assert.equal((await call(ca,'org_context',{project_id:shared.id})).project_filter,'matched');
  const draft={title:title('按项目名称发布'),goal:'验证按名称发布',acceptance:['读取正式回执'],
    visibility:'project',sharing_intent:'user_confirmed'};
  const drafted=await callWrite(ca,'task_create',{...draft,project_name:shared.name});
  assert.equal(drafted.task.project_id,shared.id);
  const defaulted=await callWrite(ca,'task_create',{...draft,title:title('唯一团队项目')});
  assert.equal(defaulted.task.project_id,shared.id);
  await callWrite(ca,'task_create',{...draft,project_name:'不存在的项目'},'PROJECT_UNAVAILABLE');
  await callWrite(ca,'task_create',{...draft,project_name:shared.name,project_id:ids()},'PROJECT_UNAVAILABLE');
  await callWrite(cv,'task_create',draft,'NO_WRITABLE_PROJECT');
  assert.equal((await post('/projects',owner,{client_request_id:ids(),name:title('项目'),goal:''},403)).data.error.code,'PROJECT_CREATION_DISABLED');
  assert.equal((await post('/tasks',a,{...draft,visibility:'private',client_request_id:ids()},400)).data.error.code,'INVALID_INPUT');
  assert.equal((await post('/tasks',a,{...draft,visibility:'restricted',client_request_id:ids()},400)).data.error.code,'INVALID_VISIBILITY');
  assert.deepEqual(tools.find(tool=>tool.name==='task_create').inputSchema.properties.visibility.enum,['project','restricted']);
  const create=(client,project,visibility,extra={})=>callWrite(client,'task_create',{
    project_id:project.id,title:title(visibility),goal:'验证端到端记录与权限',acceptance:['下载 SHA-256 完全一致'],
    visibility,sharing_intent:'user_confirmed',...extra}).then(r=>r.task);
  const limitedTask=await create(ca,shared,'restricted',{allowed_members:[owner.id]});
  const nativeRef='qa-restricted-'+tag;
  assert.deepEqual(await call(ca,'session_status',{native_session_ref:nativeRef}),{linked:false,bindings:[],member_id:a.id});
  const limitedBinding=await attach(ca,limitedTask,nativeRef);
  const limitedSession=await call(ca,'session_status',{native_session_ref:nativeRef});
  assert.equal(limitedSession.bindings[0].id,limitedBinding.id);
  assert.equal(limitedSession.bindings[0].scope,'team');
  assert.deepEqual(await call(cb,'session_status',{native_session_ref:nativeRef}),{linked:false,bindings:[],member_id:b.id});
  assert.equal(limitedBinding.assurance,'agent_attested');
  const priv=await callWrite(ca,'document_save',{...scope(limitedTask),binding_id:limitedBinding.id,title:'专属文档',format:'text',content:'仅本人可见 '+tag});
  await call(cb,'document_read',{artifact_version_id:priv.artifact.id},'NOT_FOUND_OR_NOT_VISIBLE');
  await call(cb,'task_get',scope(limitedTask),'NOT_FOUND_OR_NOT_VISIBLE');
  assert.equal((await fetch(origin+priv.artifact.download_url,{headers:{cookie:b.cookie}})).status,404);
  const task=await create(ca,shared,'project',{reviewer_id:owner.id});
  const teamRef='qa-team-'+tag;
  const aGrant=await attach(ca,task,teamRef),bGrant=await attach(cb,task,teamRef);
  await callWrite(cb,'task_discuss',{...scope(task),binding_id:aGrant.id,kind:'comment',body:'未授权绑定'},'NOT_FOUND_OR_NOT_VISIBLE');
  const discussion=await callWrite(ca,'task_discuss',{...scope(task),binding_id:aGrant.id,kind:'question',body:'请确认阶段材料',target_id:b.id});
  await callWrite(cb,'task_discuss',{...scope(task),binding_id:bGrant.id,kind:'answer',question_id:discussion.question.id,body:'确认收到'});
  await callWrite(cb,'knowledge_propose',{...scope(task),sharing_intent:'user_confirmed',kind:'wiki',
    title:'未关联的团队提交',body:'用于验证服务端拒绝无关联写入',visibility:'task'},'CONSENT_REQUIRED');
  const draftInput={...scope(task),binding_id:bGrant.id,kind:'wiki',title:title('任务知识'),body:'发布权限回归 '+tag};
  const teamWiki=await callWrite(cb,'knowledge_propose',{...draftInput,visibility:'task'});
  const teamWikiId=teamWiki.knowledge.id;
  const findKnowledge=async(actor,id,scope='library')=>
    (await web('/knowledge?scope_selector='+scope,{actor})).data.items.find(row=>row.id===id);
  assert.equal((await findKnowledge(b,teamWikiId,'drafts')).can_publish,true);
  assert.equal(await findKnowledge(a,teamWikiId),undefined);
  await callWrite(ca,'knowledge_publish',{knowledge_id:teamWikiId},'FORBIDDEN');
  await callWrite(cv,'knowledge_publish',{knowledge_id:teamWikiId},'FORBIDDEN');
  assert.equal((await post('/knowledge/'+teamWikiId+'/publish',b,{client_request_id:ids(),confirm:true})).data.state,'published');
  assert.equal((await findKnowledge(a,teamWikiId)).state,'published');
  assert.equal((await findKnowledge(a,teamWikiId)).can_publish,false);
  const ownWiki=await callWrite(cb,'knowledge_propose',{...draftInput,visibility:'private'});
  assert.equal((await findKnowledge(b,ownWiki.knowledge.id,'drafts')).can_publish,true);
  await callWrite(cb,'knowledge_publish',{knowledge_id:ownWiki.knowledge.id},'CONFIRMATION_REQUIRED');
  assert.equal(await findKnowledge(a,ownWiki.knowledge.id),undefined);

  const taskScope='project_id='+shared.id+'&q='+encodeURIComponent(tag);
  assert.equal((await web('/tasks?mine=1&status=blocked&'+taskScope,{actor:a})).data.items.length,0);
  const firstPage=(await web('/tasks?mine=1&limit=1&'+taskScope,{actor:a})).data;
  assert.ok(firstPage.next_cursor);
  assert.equal((await web('/tasks/status-counts?'+taskScope,{actor:a})).data.counts.ready,4);
  assert.deepEqual((await web('/tasks/status-counts?'+taskScope,{actor:b})).data.counts,{});
  assert.equal((await call(cb,'task_get',scope(task))).questions.find(x=>x.id===discussion.question.id).answer,'确认收到');
  const sameRef=await call(cb,'session_status',{task_id:task.id,native_session_ref:teamRef});
  assert.equal(sameRef.bindings.length,1);
  assert.equal(sameRef.bindings[0].id,bGrant.id);
  assert.equal(sameRef.bindings[0].scope,'team');
  await callWrite(cb,'session_attach',{...scope(task),native_session_ref:'qa-wrong-'+tag,
    share_policy:policy,user_confirmation:confirm,existing_binding_id:bGrant.id,expected_generation:bGrant.generation},'SESSION_MISMATCH');
  const ownerBindings=(await call(ca,'session_status',scope(task))).bindings;
  assert.equal(ownerBindings.length,2);
  assert.ok(ownerBindings.some(item=>item.id===aGrant.id));
  await callWrite(cv,'session_attach',{...scope(task),share_policy:policy,user_confirmation:confirm},'FORBIDDEN');
  const key=ids();
  const base={...scope(task),expected_version:task.version};
  const [ar,br]=await Promise.all([
    ca.callTool({name:'task_claim',arguments:{...base,binding_id:aGrant.id,client_request_id:key}}),
    cb.callTool({name:'task_claim',arguments:{...base,binding_id:bGrant.id,client_request_id:key}}),
  ]);
  assert.equal([ar,br].filter(r=>!r.isError).length,1);
  const won=ar.isError?{c:cb,actor:b,binding:bGrant}:{c:ca,actor:a,binding:aGrant};
  const lost=ar.isError?{c:ca,actor:a,binding:aGrant}:{c:cb,actor:b,binding:bGrant};
  const acquired=(ar.isError?br:ar).structuredContent.data;
  assert.equal(acquired.run.epoch,1);
  assert.equal((await call(won.c,'operation_get',{operation_kind:'task_claim',client_request_id:key})).operation_id,acquired.operation_id);
  await call(won.c,'task_claim',{...base,binding_id:won.binding.id,client_request_id:key,expected_version:2},'IDEMPOTENCY_CONFLICT');
  const runArgs={binding_id:won.binding.id,run_id:acquired.run.id,epoch:1};
  const rejected=await callWrite(won.c,'run_report',{...runArgs,checkpoint:cp('事务完整性'),
    selected_documents:[{title:'合格',format:'text',content:'data'},{title:'不合格',format:'json',content:'{'}]},'INVALID_JSON');
  assert(rejected.error);
  await callWrite(won.c,'run_report',{...runArgs,checkpoint:{...cp('凭据隔离验证'),
    execution_context:{access_ref:'密码：synthetic-test-secret'}}},'SUSPECTED_CREDENTIAL');
  assert.equal((await call(won.c,'task_get',scope(task))).checkpoints.length,0);
  const checkpointKey=ids();
  const turn={mode:'goal',number:2,occurred_at:new Date().toISOString(),task_point:'确认基线结果与证据',goal_ref:'qa-goal-'+tag};
  const continuation={collaboration:'暂无，由当前执行者继续',execution_context:{
    target:'qa-910c',access_ref:'合成入口 OPS-QA',container:'qa-runner',workdir:'/workspace/qa',
    evidence_dir:'/qa/evidence',devices:'宿主卡 4 对应容器内卡 0',reservation:'QA-RES',
  }};
  const memo={...runArgs,client_request_id:checkpointKey,checkpoint:{...cp('记录了可核对的性能基线','paused'),turn,...continuation},
    selected_documents:[{title:'基线结果',format:'markdown',content:selectedText}]};
  const first=await call(won.c,'run_report',memo),again=await call(won.c,'run_report',memo);
  assert.equal(first.artifacts[0].id,again.artifacts[0].id);
  const art=first.artifacts[0];
  const read=await call(lost.c,'document_read',{artifact_version_id:art.id});
  assert.equal(read.content,selectedText);
  assert.equal(read.sha256,art.sha256);
  const downloaded=await fetch(origin+art.download_url,{headers:{cookie:lost.actor.cookie}});
  assert.equal(checksum(Buffer.from(await downloaded.arrayBuffer())),art.sha256);
  let detail=await call(lost.c,'task_get',scope(task));
  assert.equal(detail.checkpoints.length,1);
  assert.deepEqual(detail.checkpoints[0].body.turn,turn);
  assert.deepEqual(detail.checkpoints[0].body.execution_context,continuation.execution_context);
  assert.equal(detail.checkpoints[0].body.collaboration,continuation.collaboration);
  assert.equal(detail.checkpoints[0].body.reported_state,'paused');
  assert.equal(detail.task.status,'blocked');
  const proposed=await callWrite(won.c,'task_handoff',{action:'propose',...scope(task),binding_id:won.binding.id,
    to_member:lost.actor.id,expected_version:detail.task.version,reconciled:true,
    capsule:{...continuation,collaboration:'请接手人核对上传文件',summary:'基线完成，核对交接',evidence_refs:[art.id],next_actions:['核对上传文件']}});
  assert((await call(lost.c,'org_context',{})).pending_handoffs.some(h=>h.id===proposed.handoff.id&&h.task_id===task.id));
  assert(!(await call(won.c,'org_context',{})).pending_handoffs.some(h=>h.id===proposed.handoff.id));
  const next=await callWrite(lost.c,'task_handoff',{action:'accept',handoff_id:proposed.handoff.id,
    binding_id:lost.binding.id,expected_version:proposed.task_version});
  assert.equal(next.run.epoch,2);
  assert.deepEqual((await call(lost.c,'task_get',scope(task))).handoffs[0].capsule.execution_context,continuation.execution_context);
  assert(!(await call(lost.c,'org_context',{})).pending_handoffs.some(h=>h.id===proposed.handoff.id));
  await callWrite(won.c,'run_report',{...runArgs,checkpoint:cp('迟到上报')},'STALE_EPOCH');
  const payload=Buffer.from('合成 NPU 报告\n验证文件字节。');
  const prepare=await callWrite(lost.c,'artifact_manage',{action:'prepare',...scope(task),binding_id:lost.binding.id,
    filename:'report.txt',bytes:payload.length,mime:'text/plain',sha256:checksum(payload),run_id:next.run.id});
  const upload=await fetch(origin+prepare.upload.upload_url,{method:'PUT',headers:{
    'content-type':'application/octet-stream','x-workspace-request':'1',authorization:'Bearer '+prepare.upload.ticket},body:payload});
  assert.equal(upload.status,200,await upload.text());
  const commit=await callWrite(lost.c,'artifact_manage',{action:'commit',upload_id:prepare.upload.id});
  assert.equal(commit.artifact.sha256,checksum(payload));
  const newDoc=await callWrite(lost.c,'document_save',{...scope(task),binding_id:lost.binding.id,run_id:next.run.id,
    title:'追加制品',format:'json',content:'{"accuracy":1}'});
  assert.equal(newDoc.artifact.version,1);
  const revised=await callWrite(lost.c,'document_save',{...scope(task),binding_id:lost.binding.id,run_id:next.run.id,
    title:'追加制品',format:'json',content:'{"accuracy":2}',document_id:newDoc.artifact.document_id,expected_version:1});
  assert.equal(revised.artifact.version,2);
  const original=await fetch(origin+newDoc.artifact.download_url,{headers:{cookie:owner.cookie}});
  assert.equal(await original.text(),'{"accuracy":1}');
  const submitParams={...scope(task),binding_id:lost.binding.id,run_id:next.run.id,epoch:2,expected_version:next.task_version,
    summary:'提交协议验证后的基线',artifact_versions:[commit.artifact.id],
    acceptance_results:[{criterion_id:task.acceptance[0].id,result:'pass',evidence_refs:[commit.artifact.id]}]};
  const submit=await callWrite(lost.c,'task_submit',submitParams);
  assert.equal(submit.task_status,'in_review');
  const reviewPath='/submissions/'+submit.submission.id+'/reviews';
  const accept={client_request_id:ids(),decision:'accepted',expected_version:submit.submission.task_version,note:'已验证真实文件字节与校验和。'};
  if (lost.actor.id !== task.owner_id) {
    await call(lost.c,'task_review',{...accept,submission_id:submit.submission.id},'FORBIDDEN');
    await post(reviewPath,lost.actor,accept,403);
  }
  assert.equal((await post(reviewPath,owner,accept)).data.task_status,'done');
  assert.equal((await call(lost.c,'task_get',scope(task))).task.status,'done');
  await callWrite(won.c,'session_detach',{binding_id:won.binding.id,mode:'revoke_sharing',expected_generation:won.binding.generation});
  await call(lost.c,'document_read',{artifact_version_id:art.id},'NOT_FOUND_OR_NOT_VISIBLE');
  assert.equal((await fetch(origin+art.download_url,{headers:{cookie:owner.cookie}})).status,404);
  await call(won.c,'operation_get',{operation_kind:'run_report',client_request_id:checkpointKey},'CONSENT_REVOKED');
  const wiki=await callWrite(ca,'knowledge_propose',{...scope(limitedTask),binding_id:limitedBinding.id,sharing_intent:'user_confirmed',kind:'memory',
    title:'仅允许选中条目',body:'选中资料 '+tag,visibility:'private',source_refs:[priv.artifact.id]});
  const search=await call(cb,'knowledge_search',{query:'选中资料 '+tag});
  assert.equal(search.items.length,0);
  const share=(await post('/sharing-collections',a,{client_request_id:ids(),name:'选中资料 '+tag,items:[wiki.knowledge.id],members:[b.id]})).data.collection;
  const allowed=await call(cb,'knowledge_search',{query:'选中资料 '+tag,scope_selector:'shared'});
  assert.equal(allowed.items.length,1);
  assert.equal(allowed.items[0].task_id,null);
  assert.deepEqual(allowed.items[0].source_refs,[]);
  await post('/sharing-collections/'+share.id+'/revoke',a,{client_request_id:ids()});
  assert.equal((await call(cb,'knowledge_search',{query:'选中资料 '+tag})).items.length,0);
  await web('/members/'+b.id,{actor:owner,method:'PATCH',body:{active:false}});
  const old=await fetch(origin+'/mcp',{method:'POST',headers:{...headers,authorization:'Bearer '+pb.token},body:'{}'});
  assert.equal(old.status,401);
  await web('/tasks',{actor:b,expected:401});
  console.log('Verified MCP '+tools.length+' tools, project/ownership ACL, check/revoke, concurrency, handoff, idempotency, document read, upload, bytes, review and selected collections');
});


test('Agent-created shared task can be reviewed by its owner', { skip: !origin, timeout: 30000 }, async t => {
  const admin = await signIn('admin', (await readFile(process.env.HUB_TEST_PASSWORD_FILE, 'utf8')).trim());
  const pass = randomBytes(24).toString('base64url');
  const make = async (id, role) => {
    const { data } = await post('/members', admin, { id: `${id}-${tag}`, name: id, password: pass, role });
    return signIn(data.member.id, pass);
  };
  const owner = await make('qa-owner', 'member');
  const peer = await make('qa-peer', 'member');
  const viewer = await make('qa-viewer', 'viewer');
  const connections = await Promise.all([owner, peer, viewer].map(connect));
  t.after(() => Promise.allSettled(connections.map(conn => conn.client.close())));
  const [ownerMcp, peerMcp, viewerMcp] = connections.map(conn => conn.client);
  const shared = (await call(ownerMcp, 'project_list', {})).projects.find(project => project.name === '部门共享项目');
  assert.ok(shared);
  const create = async (label, extra = {}) => (await callWrite(ownerMcp, 'task_create', {
    project_id: shared.id, title: title(label), goal: '验证任务归属人可以验收', acceptance: ['核对已提交证据'],
    visibility: 'project', sharing_intent: 'user_confirmed', ...extra,
  })).task;
  const submit = async (task, client, ref) => {
    const binding = await attach(client, task, ref + '-' + tag);
    const run = await callWrite(client, 'task_claim', { ...scope(task), binding_id: binding.id, expected_version: task.version });
    const { artifact } = await callWrite(client, 'document_save', {
      ...scope(task), binding_id: binding.id, run_id: run.run.id,
      title: '归属人验收证据', format: 'markdown', content: selectedText,
    });
    const result = await callWrite(client, 'task_submit', {
      ...scope(task), binding_id: binding.id, run_id: run.run.id, epoch: run.run.epoch,
      expected_version: run.task_version, summary: '提交已有验收证据', artifact_versions: [artifact.id],
      acceptance_results: [{ criterion_id: task.acceptance[0].id, result: 'pass', evidence_refs: [artifact.id] }],
    });
    assert.equal(result.task_status, 'in_review');
    return result.submission;
  };
  const decision = submission => ({ client_request_id: ids(), submission_id: submission.id,
    decision: 'accepted', expected_version: submission.task_version, note: '归属人已核对验收证据。' });

  const task = await create('归属人验收');
  assert.equal(task.owner_id, owner.id);
  assert.equal(task.reviewer_id, null);
  const submission = await submit(task, ownerMcp, 'qa-self-review');
  assert.equal((await call(ownerMcp, 'task_get', scope(task))).permissions.review, true);
  assert.equal((await call(peerMcp, 'task_get', scope(task))).permissions.review, false);
  const { submission_id, ...review } = decision(submission);
  const reviewPath = '/submissions/' + submission_id + '/reviews';
  await post(reviewPath, peer, review, 403);
  await call(viewerMcp, 'task_review', { ...review, submission_id }, 'FORBIDDEN');

  if (process.env.HUB_TEST_PLAYWRIGHT_MODULE) {
    const { chromium } = await import(process.env.HUB_TEST_PLAYWRIGHT_MODULE);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const separator = owner.cookie.indexOf('=');
      await page.context().addCookies([{ name: owner.cookie.slice(0, separator), value: owner.cookie.slice(separator + 1), url: origin }]);
      await page.goto(origin + '/tasks/' + task.id);
      await page.getByRole('button', { name: '审核验收', exact: true }).click();
      await page.getByLabel('审核意见').fill(review.note);
      await page.getByRole('button', { name: '提交审核意见', exact: true }).click();
      await page.getByText('已验收', { exact: true }).waitFor();
    } finally { await browser.close(); }
  } else {
    assert.equal((await post(reviewPath, owner, review)).data.task_status, 'done');
  }
  const reviewed = await call(ownerMcp, 'task_get', scope(task));
  assert.equal(reviewed.task.status, 'done');
  assert.equal(reviewed.submissions[0].reviewer, owner.id);

  const delegated = await create('有指定审核者的任务', { assignee_id: peer.id, reviewer_id: peer.id });
  const delegatedSubmission = await submit(delegated, peerMcp, 'qa-delegated-review');
  await call(peerMcp, 'task_review', decision(delegatedSubmission), 'FORBIDDEN');
  assert.equal((await call(ownerMcp, 'task_review', decision(delegatedSubmission))).task_status, 'done');
});

test('shared compute reservations let two members report independent tasks on the same cards', {skip:!origin}, async t=>{
  const owner=await signIn('admin',(await readFile(process.env.HUB_TEST_PASSWORD_FILE,'utf8')).trim());
  const password=randomBytes(24).toString('base64url');
  async function member(suffix){
    const id='res-'+suffix+'-'+tag;
    await post('/members',owner,{id,name:id,password,role:'member'});
    const actor=await signIn(id,password);
    const {client}=await connect(actor);
    t.after(()=>client.close());
    return {actor,client};
  }
  async function startTask({actor,client}){
    const made=await callWrite(client,'task_create',{title:title(actor.id),goal:'共享计算资源验收',
      acceptance:['分别提交检查点'],visibility:'project',native_session_ref:'res:'+actor.id,sharing_intent:'user_confirmed'});
    const claimed=await callWrite(client,'task_claim',{task_id:made.task.id,binding_id:made.binding.id,expected_version:made.task.version});
    return {id:made.task.id,run:{run_id:claimed.run.id,binding_id:claimed.binding.id,epoch:claimed.run.epoch}};
  }
  const a=await member('a'),b=await member('b');
  const {data:{resource}}=await post('/resources',owner,{client_request_id:ids(),label:title('共享节点'),node:'qa-shared-'+tag,cards:['0','1']});
  const window={resource_id:resource.id,cards:['0','1'],start_at:new Date().toISOString(),end_at:new Date(Date.now()+3600000).toISOString()};
  const first=await startTask(a);
  const {data:{reservation:ra}}=await post('/reservations',a.actor,{client_request_id:ids(),task_id:first.id,...window});
  const second=await startTask(b);
  const reserveB={client_request_id:ids(),action:'reserve',task_id:second.id,...window};
  const {reservation:rb}=await call(b.client,'reservation_manage',reserveB);
  assert.notEqual(rb.id,ra.id);
  assert.equal((await call(b.client,'reservation_manage',reserveB)).reservation.id,rb.id);
  await callWrite(b.client,'reservation_manage',{...window,task_id:second.id,action:'reserve'},'RESOURCE_CONFLICT');
  await callWrite(b.client,'reservation_manage',{...window,cards:['9'],task_id:second.id,action:'reserve'},'INVALID_CARD');
  const {data:board}=await web('/resources',{actor:owner});
  assert.deepEqual(board.reservations.filter(r=>r.resource_id===resource.id).map(r=>r.id).sort(),[ra.id,rb.id].sort());
  async function report(member,task,reservation){
    const context={target:resource.node,card_ids:window.cards,reservation:reservation.id};
    const reply=await callWrite(member.client,'run_report',{...task.run,checkpoint:{...cp('在共享节点提交进展'),execution_context:context}});
    const detail=await call(member.client,'task_get',{task_id:task.id});
    assert.ok(detail.checkpoints.some(c=>c.id===reply.checkpoint.id&&c.body.execution_context.reservation===reservation.id));
  }
  await Promise.all([report(a,first,ra),report(b,second,rb)]);
  const {observations}=await call(b.client,'resource_list',{});
  assert.deepEqual(observations.filter(r=>r.node===resource.node).map(r=>r.task_id).sort(),[first.id,second.id].sort());
  await post('/reservations/'+ra.id+'/release',a.actor,{client_request_id:ids(),evidence:'本次验收任务已结束'});
  const {data:after}=await web('/resources',{actor:owner});
  assert.deepEqual(after.reservations.filter(r=>r.resource_id===resource.id).map(r=>r.id),[rb.id]);
  await callWrite(b.client,'reservation_manage',{action:'release',reservation_id:rb.id,evidence:'乙的验收任务结束'});

  // 同一组卡上连续的预约互不影响，到期后只保留历史，不能再补写人工释放。
  const cut=Date.now()+1800;
  const early={...window,task_id:first.id,action:'reserve',end_at:new Date(cut).toISOString()};
  const {reservation:expiring}=await callWrite(a.client,'reservation_manage',early);
  const {reservation:upcoming}=await callWrite(a.client,'reservation_manage',{
    ...early,start_at:early.end_at,end_at:new Date(cut+60000).toISOString()});
  const forNode=board=>board.reservations.filter(r=>r.resource_id===resource.id).map(r=>r.id).sort();
  assert.deepEqual(forNode(await call(a.client,'resource_list',{})),[expiring.id,upcoming.id].sort());
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,cut-Date.now()+50)));
  assert.deepEqual(forNode((await web('/resources',{actor:owner})).data),[upcoming.id]);
  assert.deepEqual(forNode(await call(a.client,'resource_list',{})),[upcoming.id]);
  await callWrite(a.client,'reservation_manage',{action:'release',reservation_id:expiring.id,evidence:'延迟操作'},'INVALID_STATE');
  await callWrite(a.client,'reservation_manage',early,'INVALID_WINDOW');
  const history=(await web('/reservations',{actor:a.actor})).data.reservations;
  const past=history.find(r=>r.id===expiring.id);
  assert.equal(past.end_at,early.end_at);
  assert.equal(past.released_at,null);
  assert.equal(past.evidence,null);
  assert.ok(history.find(r=>r.id===ra.id).released_at);
  await callWrite(a.client,'reservation_manage',{action:'release',reservation_id:upcoming.id,evidence:'合成验收结束'});
});
