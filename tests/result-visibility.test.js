import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {db,one} from '../packages/database/index.js';
import {resultEnvironment} from '../packages/contracts/results.js';

const origin=process.env.HUB_TEST_ORIGIN;
const content={
  summary:'验收成果摘要',tables:'| 数据 | 结果 |\n| --- | --- |\n| 测试 | 通过 |',document:'验收成果文档',
  environment:Object.fromEntries(Object.keys(resultEnvironment).map(key=>[key,''])),
};
async function web(route,{method='GET',cookie,data,status=200}={}){
  const response=await fetch(origin+'/api/v1'+route,{method,headers:{
    'x-workspace-request':'1',...(cookie?{cookie}:{}),...(data!==undefined?{'content-type':'application/json'}:{})},
    ...(data!==undefined?{body:JSON.stringify(data)}:{})});
  assert.equal(response.status,status,route+' '+(response.ok?'':await response.clone().text()));
  return {data:await response.json(),cookie:response.headers.get('set-cookie')?.split(';',1)[0]};
}
const write=(route,cookie,data,method='POST',status=200)=>web(route,{method,cookie,status,data:{...data,client_request_id:randomUUID()}});

test('organization visibility is opt-in, owner controlled, read-only and subject to source access',
  {skip:!origin,timeout:60000},async t=>{
  t.after(()=>db.end());
  const password=(await readFile(process.env.HUB_TEST_PASSWORD_FILE,'utf8')).trim();
  const owner=(await web('/login',{method:'POST',data:{id:'admin',password}})).cookie;
  const memberId='result-peer';
  await web('/members',{method:'POST',cookie:owner,data:{id:memberId,name:'成果验收成员',password,role:'member'}});
  const peer=(await web('/login',{method:'POST',data:{id:memberId,password}})).cookie;
  const project=await one("SELECT id FROM projects WHERE owner_id='admin' AND NOT personal LIMIT 1");
  const task=await one(`INSERT INTO tasks(project_id,title,goal,owner_id,acceptance,visibility,status,sharing_intent)
    VALUES($1,'验收任务','核对成果分享','admin','[]','project','ready','team') RETURNING id`,[project.id]);
  const taskResult=(await write('/results',owner,{project_name:'组织成果验收',testers:'管理员',source:{kind:'task',task_id:task.id}})).data.id;
  const fileResult=(await write('/results',owner,{project_name:'原件保密验收',testers:'管理员',
    source:{kind:'upload',files:[{filename:'fixture.txt',bytes:3}]}})).data;
  await db.query("UPDATE result_cards SET generated=$1 WHERE id=ANY($2::uuid[])",[content,[taskResult,fileResult.id]]);
  const file=fileResult.files[0];
  const filePath='/results/'+fileResult.id+'/files/'+file.id;
  const upload=await fetch(origin+'/api/v1'+filePath,{method:'PUT',body:'abc',
    headers:{cookie:owner,'x-workspace-request':'1','content-type':'application/octet-stream'}});
  assert.equal(upload.status,200);
  const resultPath='/results/'+taskResult;
  const peersList=async()=> (await web('/results',{cookie:peer})).data.items;
  assert.equal((await peersList()).length,0);
  await web(resultPath,{cookie:peer,status:404});
  const own=(await web(resultPath,{cookie:owner})).data.card;
  assert.equal(own.organization_visible,false);
  assert.equal(own.organization_share_available,true);

  if(process.env.HUB_TEST_PLAYWRIGHT) {
    const {chromium}=await import(process.env.HUB_TEST_PLAYWRIGHT);
    const browser=await chromium.launch({headless:true});
    try {
      const page=await browser.newPage({locale:'zh-CN'});
      await page.goto(origin+resultPath);
      await page.getByLabel('组织账号').fill('admin');
      await page.getByLabel('组织密码').fill(password);
      await page.getByRole('button',{name:'登录 AgentMesh'}).click();
      await page.getByRole('button',{name:'可见范围',exact:true}).click();
      const dialog=page.getByRole('dialog');
      await dialog.getByLabel('可见范围').selectOption('organization');
      await dialog.getByRole('button',{name:'保存'}).click();
      await page.getByText('组织可见',{exact:true}).waitFor();
      const resultsUrl=origin+'/task-logs?view=results';
      const tabs=page.getByRole('navigation',{name:'任务检查点视图'});
      const checkResults=async()=>{
        await page.waitForURL(resultsUrl);
        await page.locator('.result-card').getByText('组织成果验收',{exact:true}).waitFor();
        assert.equal(await page.locator('.top-path h1').textContent(),'任务检查点');
        assert.equal(await page.locator('.sidebar a[aria-current]').textContent(),'任务检查点');
        assert.equal(await tabs.locator('a[aria-current]').textContent(),'验收成果');
      };
      await page.goto(origin+'/');
      await page.getByRole('link',{name:'全部成果'}).click();
      await checkResults();
      await page.reload();
      await checkResults();
      await page.getByLabel('搜索成果').fill('组织成果验收');
      await page.locator('.result-card').getByText('组织成果验收',{exact:true}).click();
      await page.waitForURL(origin+resultPath);
      await page.locator('.top-path').getByRole('link',{name:'验收成果'}).click();
      await checkResults();
      await tabs.getByText('检查点',{exact:true}).click();
      await page.waitForURL(origin+'/task-logs');
      await tabs.getByText('验收成果',{exact:true}).click();
      await checkResults();
      await page.setViewportSize({width:390,height:844});
      await page.goto(origin+'/results');
      await checkResults();
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
    } finally {await browser.close();}
  } else {
    await write(resultPath+'/visibility',owner,{expected_version:own.version,organization_visible:true},'PATCH');
  }

  assert.ok((await peersList()).some(card=>card.id===taskResult&&card.organization_visible));
  const seen=(await web(resultPath,{cookie:peer})).data;
  assert.equal(seen.card.content.summary,content.summary);
  assert.equal(seen.card.task_id,undefined);
  assert.deepEqual(seen.card.sources,[]);
  await write(resultPath+'/visibility',peer,{expected_version:seen.card.version,organization_visible:false},'PATCH',404);
  await write(resultPath,peer,{expected_version:seen.card.version,project_name:'替换',testers:'测试',content},'PATCH',404);
  await write(resultPath+'/compile',peer,{},'POST',404);

  await db.query("UPDATE tasks SET visibility='restricted' WHERE id=$1",[task.id]);
  await web(resultPath,{cookie:peer,status:404});
  const restricted=(await web(resultPath,{cookie:owner})).data.card;
  assert.equal(restricted.organization_share_available,false);
  await write(resultPath+'/visibility',owner,{expected_version:restricted.version,organization_visible:true},'PATCH',409);
  await write(resultPath+'/visibility',owner,{expected_version:restricted.version,organization_visible:false},'PATCH');
  await db.query("UPDATE tasks SET visibility='project' WHERE id=$1",[task.id]);
  await web(resultPath,{cookie:peer,status:404});

  const uploadCard=(await web('/results/'+fileResult.id,{cookie:owner})).data.card;
  await write('/results/'+fileResult.id+'/visibility',owner,{expected_version:uploadCard.version,organization_visible:true},'PATCH');
  const sharedFile=(await web('/results/'+fileResult.id,{cookie:peer})).data;
  assert.deepEqual(sharedFile.files,[]);
  const blocked=await fetch(origin+'/api/v1'+filePath,{headers:{cookie:peer}});
  assert.equal(blocked.status,404);
  const original=await fetch(origin+'/api/v1'+filePath,{headers:{cookie:owner}});
  assert.equal(await original.text(),'abc');
});
