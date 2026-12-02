import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {setTimeout as wait} from 'node:timers/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {db,one} from '../packages/database/index.js';
import {hindsight} from '../packages/knowledge/gateway.js';
import {knowledgeSearch} from '../packages/domain/knowledge.js';

const origin=process.env.HUB_TEST_ORIGIN;
const bank=process.env.HUB_ORG_KNOWLEDGE_BANK;
const scratch=/^hub-org-knowledge-qa-[a-f0-9]{12}$/.test(bank||'');
test('two employees can publish and recall organization cases with or without a task, and withdraw only the selected case',
  {skip:!origin||!scratch,timeout:300000},async t=>{
    const list=()=>hindsight('/v1/default/banks?q='+bank+'&limit=50');
    assert.ok(!(await list()).banks.some(b=>b.bank_id===bank));
    let testTaskBank;
    t.after(async()=>{try{
      if(testTaskBank) await hindsight('/v1/default/banks/'+testTaskBank,{method:'DELETE',missing:true});
      if((await list()).banks.some(b=>b.bank_id===bank)) await hindsight('/v1/default/banks/'+bank,{method:'DELETE',missing:true});
    }finally{await db.end();}});
    async function web(path,body,cookie) {
      const r=await fetch(origin+'/api/v1'+path,{method:'POST',headers:{'content-type':'application/json','x-workspace-request':'1',...(cookie?{cookie}:{})},body:JSON.stringify(body)});
      assert.equal(r.status,200,path+' '+(r.ok?'':await r.text()));
      return {cookie:r.headers.get('set-cookie')?.split(';')[0],data:await r.json()};
    }
    const password=(await readFile(process.env.HUB_TEST_PASSWORD_FILE,'utf8')).trim();
    const admin=(await web('/login',{id:'admin',password})).cookie;
    async function member(id,role='member'){
      await web('/members',{id,name:'组织案例验收',password,role},admin);
      const {cookie}=await web('/login',{id,password});
      const {data}=await web('/tokens',{scope:'mcp',label:'QA',days:1},cookie);
      const client=new Client({name:'org-case-test',version:'1'});
      await client.connect(new StreamableHTTPClientTransport(new URL('/mcp',origin),{requestInit:{headers:{authorization:'Bearer '+data.token}}}));
      t.after(()=>client.close());
      return {client,cookie};
    }
    async function call(user,name,args,fail){
      const r=await user.client.callTool({name,arguments:args});
      if(fail){assert.ok(r.isError,name+' should be rejected');return;}
      assert.ok(!r.isError,name+' '+(r.isError?r.content[0].text:''));
      return r.structuredContent.data;
    }
    const a=await member('case-author'),b=await member('case-reader'),v=await member('case-viewer','viewer');
    const ref='synthetic-session-'+randomUUID();
    assert.equal((await call(a,'session_status',{native_session_ref:ref})).linked,false);
    const input={client_request_id:randomUUID(),audience:'organization',folder_name:'推理框架知识库',
      title:'合成验收：缓存回迁等待',body:'# 合成验收\n缓存命中后首字延迟仍高时，核对主存缓存回迁队列和调度等待。'};
    // Cross both the old 256 KiB HTTP limit and the UTF-16 code-unit limit.
    const prefix=input.body+'\n🧪';
    input.body=prefix+'测'.repeat(100_000-Array.from(prefix).length);
    assert.equal(Array.from(input.body).length,100_000);
    assert.ok(Buffer.byteLength(input.body)>256*1024);
    const catalogue=(await a.client.listTools()).tools;
    assert.equal(catalogue.find(tool=>tool.name==='org_knowledge_write').inputSchema.properties.body.maxLength,100_000);
    await call(a,'org_knowledge_write',{...input,client_request_id:randomUUID(),body:input.body+'界'},true);
    const result=await call(a,'org_knowledge_write',input);
    const {knowledge_id:id,folder_id:folder}=result;
    assert.equal(result.index_state,'pending');
    assert.equal((await call(a,'org_knowledge_write',input)).knowledge_id,id);
    assert.equal((await call(a,'session_status',{native_session_ref:ref})).linked,false);
    const {item}=await call(b,'knowledge_browse',{knowledge_id:id});
    assert.equal(item.body,input.body);assert.equal(item.task_id,null);assert.equal(item.group_name,'部门全员');
    assert.equal((await call(v,'knowledge_browse',{knowledge_id:id})).item.id,id);
    await call(v,'org_knowledge_write',{...input,client_request_id:randomUUID()},true);
    await call(a,'org_knowledge_write',{...input,client_request_id:randomUUID(),task_id:randomUUID()},true);
    const task=await call(a,'task_create',{client_request_id:randomUUID(),title:'合成任务',
      goal:'隔离校验',acceptance:['验证组织通道'],visibility:'restricted',allowed_members:['admin'],
      native_session_ref:ref,sharing_intent:'user_confirmed'});
    testTaskBank='hub-v2-task-'+task.task.id;
    const claimed=await call(a,'task_claim',{client_request_id:randomUUID(),task_id:task.task.id,binding_id:task.binding.id,expected_version:task.task.version});
    const run={run_id:claimed.run.id,binding_id:claimed.binding.id,epoch:claimed.run.epoch};
    const status=await call(a,'session_status',{native_session_ref:ref});
    assert.ok(status.linked);
    const bound=await call(a,'org_knowledge_write',{...input,client_request_id:randomUUID(),
      title:'合成验收：设备时钟',body:'合成案例：测试前校准采样设备时钟，记录明显的时间偏差。'});
    assert.deepEqual((await call(a,'session_status',{native_session_ref:ref})).bindings,status.bindings);
    assert.equal((await call(b,'knowledge_browse',{knowledge_id:bound.knowledge_id})).item.task_id,null);
    const report=await call(a,'run_report',{...run,client_request_id:randomUUID(),
      checkpoint:{kind:'turn_end',reported_state:'working',stage:'合成测试',summary:'任务专属排障验收，仅保存本任务中断计数。'}});
    const taskOnly=await call(a,'knowledge_propose',{client_request_id:randomUUID(),task_id:task.task.id,binding_id:task.binding.id,
      kind:'wiki',title:'合成任务草稿',body:'仅任务范围内的材料',visibility:'task'});
    await call(a,'org_memory_retain',{knowledge_id:taskOnly.knowledge.id,client_request_id:randomUUID(),audience:'organization'},true);
    const keyword=await call(b,'org_knowledge_search',{folder_id:folder,query:'缓存回迁等待'});
    assert.ok(keyword.items.some(row=>row.id===id));
    async function state(id,expected) {
      for(let i=0;i<90;i++){
        const row=await one('SELECT index_state FROM knowledge WHERE id=$1',[id]);
        if(row.index_state===expected)return;
        assert.notEqual(row.index_state,'failed','index verification failed');
        await wait(1500);
      }
      assert.fail('Timed out waiting for '+expected);
    }
    await state(id,'indexed');await state(bound.knowledge_id,'indexed');
    assert.equal((await call(b,'org_memory_retain',{knowledge_id:id,audience:'organization',client_request_id:randomUUID()})).index_state,'indexed');
    const taskMemory=await one("SELECT id FROM knowledge WHERE task_id=$1 AND checkpoint_id=$2 AND kind='memory'",
      [task.task.id,report.checkpoint.id]);
    assert.ok(taskMemory,'checkpoint should derive task memory');
    await state(taskMemory.id,'indexed');
    assert.ok(await hindsight('/v1/default/banks/'+testTaskBank+'/documents/'+taskMemory.id));
    assert.equal(await hindsight('/v1/default/banks/'+bank+'/documents/'+taskMemory.id,{missing:true}),null);
    assert.equal(await hindsight('/v1/default/banks/'+testTaskBank+'/documents/'+id,{missing:true}),null);
    const inTask=await call(a,'knowledge_search',{query:'中断计数',scope_selector:'task',task_id:task.task.id});
    assert.ok(inTask.items.some(r=>r.id===taskMemory.id));
    assert.ok(!inTask.items.some(r=>r.id===bound.knowledge_id));
    const recall=async()=>call(b,'org_memory_recall',{query:'主存缓存已经命中为何首个字仍然要等？',folder_id:folder});
    const hits=await recall();
    assert.ok(hits.items.some(row=>row.id===id),'paraphrase should recall the public source');
    assert.ok(!hits.items.some(row=>row.id===taskOnly.knowledge.id));
    const regular=await knowledgeSearch(db,{id:'case-author',source:'memory'},{query:'缓存回迁等待',scope_selector:'authorized'});
    assert.ok(!regular.items.some(row=>row.id===id));
    const withdrawal={client_request_id:randomUUID(),knowledge_id:id,confirm:true};
    await call(b,'org_knowledge_withdraw',withdrawal,true);
    await call(v,'org_knowledge_withdraw',withdrawal,true);
    await call(a,'org_knowledge_withdraw',{...withdrawal,knowledge_id:taskOnly.knowledge.id},true);
    await call(a,'org_knowledge_withdraw',{...withdrawal,confirm:false},true);
    assert.equal((await call(b,'knowledge_browse',{knowledge_id:id})).item.state,'published');
    const receipt=await call(a,'org_knowledge_withdraw',withdrawal);
    assert.equal(receipt.state,'withdrawn');
    assert.equal((await call(a,'org_knowledge_withdraw',withdrawal)).operation_id,receipt.operation_id);
    await call(a,'org_knowledge_withdraw',{...withdrawal,client_request_id:randomUUID()},true);
    await call(b,'knowledge_browse',{knowledge_id:id},true);
    assert.equal((await one("SELECT count(*)::int AS n FROM jobs WHERE kind='org_forget' AND payload->>'knowledge_id'=$1",[id])).n,1);
    assert.ok(!(await recall()).items.some(row=>row.id===id));
    await state(id,'removed');
    assert.equal(await hindsight('/v1/default/banks/'+bank+'/documents/'+id,{missing:true}),null);
    assert.ok(await hindsight('/v1/default/banks/'+bank+'/documents/'+bound.knowledge_id));
    const second=await call(b,'org_knowledge_write',{...input,client_request_id:randomUUID(),
      title:'合成跨成员案例',body:'跨成员共享的独立合成记录。'});
    await state(second.knowledge_id,'indexed');
    assert.ok(await hindsight('/v1/default/banks/'+bank+'/documents/'+second.knowledge_id));
    async function feed(cookie,fields={}){
      const r=await fetch(origin+'/api/v1/logs/organization-knowledge?'+new URLSearchParams(fields),{
        headers:{'x-workspace-request':'1',cookie}});
      assert.equal(r.status,200);return r.json();
    }
    const all=await feed(admin,{limit:100});
    assert.equal(all.bank,bank);
    assert.ok(all.records.every(x=>['org_knowledge_search','knowledge_browse','org_knowledge_write','org_memory_retain','org_memory_recall','org_knowledge_withdraw','org_retain','org_forget'].includes(x.action)));
    assert.ok(all.records.some(x=>x.action==='org_memory_recall'&&x.result==='hit'&&x.hits>0));
    const doc=(await feed(admin,{trace:id})).records;
    for(const [action,result] of [['org_knowledge_write','published'],['knowledge_browse','success'],
      ['org_retain','submitted'],['org_retain','indexed'],['org_knowledge_withdraw','withdrawn'],['org_forget','removed']]) {
      assert.ok(doc.some(x=>x.action===action&&x.result===result),action+' '+result);
    }
    assert.ok(doc.every(row=>row.knowledge_id===id));
    const event=doc.find(row=>row.action==='org_knowledge_write');
    assert.ok((await feed(admin,{trace:event.request_id})).records.some(row=>row.id===event.id));
    assert.ok(!JSON.stringify(all).includes(input.body));
    if(process.env.HUB_TEST_ORG_INDEX_RETRY==='1'){
      const issues=(await feed(b.cookie,{trace:second.knowledge_id,issues:'1'})).records;
      assert.ok(issues.some(row=>row.action==='org_retain'&&row.result==='retry'&&row.result_code==='HINDSIGHT_HTTP_503'));
    }
    const own=await feed(b.cookie,{limit:100});
    assert.ok(own.records.length&&own.records.every(row=>row.member_id==='case-reader'));
    assert.equal((await feed(b.cookie,{member_id:'case-author'})).records.length,0);
    assert.ok((await feed(v.cookie,{issues:'1'})).records.some(row=>row.result==='rejected'));
    await web('/knowledge/'+bound.knowledge_id+'/withdraw',{client_request_id:randomUUID()},a.cookie);
    await state(bound.knowledge_id,'removed');
    if(process.env.HUB_TEST_PLAYWRIGHT){
      const {chromium}=await import(process.env.HUB_TEST_PLAYWRIGHT);
      const browser=await chromium.launch({headless:true});
      try{
        const page=await browser.newPage({locale:'zh-CN'});
        await page.goto(origin+'/logs/mcp?view=organization');
        await page.getByLabel('组织账号').fill('admin');await page.getByLabel('组织密码').fill(password);
        await page.getByRole('button',{name:'登录 AgentMesh'}).click();
        await page.getByLabel('组织知识与记忆日志').waitFor();
        await page.getByLabel('知识或追踪 ID').fill(id);
        await page.getByRole('button',{name:'筛选',exact:true}).click();
        await page.getByLabel('组织知识与记忆日志').getByText('org_forget',{exact:true}).waitFor();
        await page.getByText(bank,{exact:true}).waitFor();
      }finally{await browser.close();}
    }

});
