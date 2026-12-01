import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {db,one} from '../packages/database/index.js';

const base=process.env.HUB_TEST_ORIGIN;
test('historical artifact paging and search, original folder drafts and access control',
  {skip:!base,timeout:100000},async t=>{
  t.after(()=>db.end());
  const password=(await readFile(process.env.HUB_TEST_PASSWORD_FILE,'utf8')).trim();
  async function json(route,method='GET',cookie,data) {
    const r=await fetch(base+'/api/v1'+route,{method,headers:{
      'x-workspace-request':'1',...(cookie?{cookie}:{}),...(data?{'content-type':'application/json'}:{})},body:data?JSON.stringify(data):undefined});
    assert.equal(r.status,200,route+' '+(r.ok?'':await r.clone().text()));
    return {value:await r.json(),cookie:r.headers.get('set-cookie')?.split(';')[0]};
  }
  const owner=(await json('/login','POST',null,{id:'admin',password})).cookie;
  await json('/members','POST',owner,{id:'history-peer',name:'历史验收成员',role:'member',password});
  const peer=(await json('/login','POST',null,{id:'history-peer',password})).cookie;
  const project=await one("SELECT id FROM projects WHERE owner_id='admin' AND NOT personal LIMIT 1");
  async function seed(title,visibility,size) {
    const task=await one(`INSERT INTO tasks(project_id,title,goal,owner_id,acceptance,visibility,status,sharing_intent)
      VALUES($1,$2,'验收历史目录','admin','[]',$3,'ready','team') RETURNING id`,[project.id,title,visibility]);
    const doc=await one("INSERT INTO documents(task_id,member_id,title,latest) VALUES($1,'admin','测试条目',$2) RETURNING id",[task.id,size]);
    await db.query(`INSERT INTO artifact_versions(task_id,document_id,member_id,version,filename,mime,kind,inline_text,created_at)
      SELECT $1,$2,'admin',i,CASE WHEN i=1 THEN '月末原件.md' ELSE '十二月记录.md' END,'text/markdown','inline_text','例',
      CASE WHEN i=1 THEN '2026-11-30 23:59:59.999999+08'::timestamptz ELSE '2026-12-01 00:00:00+08'::timestamptz END
      FROM generate_series(1,$3::integer) i`,[task.id,doc.id,size]);
  }
  await seed('历史公开任务','project',131);
  await seed('受限任务','restricted',2);
  const list=async q=>(await json('/artifacts'+q,'GET',peer)).value;
  const first=await list('');
  assert.equal(first.artifacts.length,100);
  assert.equal(first.pagination.total,131);
  const second=await list('?page=2');
  assert.ok(second.artifacts.some(r=>r.filename==='月末原件.md'));
  assert.equal(new Set([...first.artifacts,...second.artifacts].map(r=>r.id)).size,131);
  assert.equal((await list('?day=2026-11-30')).pagination.total,1);
  assert.equal((await list('?day=2026-12-01')).pagination.total,130);
  assert.equal((await list('?query='+encodeURIComponent('月末原件'))).pagination.total,1);
  assert.equal((await list('?query='+encodeURIComponent('受限任务'))).pagination.total,0);
  assert.equal((await list('?query='+encodeURIComponent('历史公开任务'))).pagination.total,131);
  const folder=(await json('/knowledge/folders','POST',owner,{client_request_id:randomUUID(),name:'学习资料'})).value.folder;
  const bytes=Buffer.from('# 历史知识原文');
  const result=await fetch(base+'/api/v1/knowledge/attachments',{method:'POST',
    headers:{cookie:owner,'x-workspace-request':'1','content-type':'application/octet-stream',
      'x-hub-file-metadata':encodeURIComponent(JSON.stringify({client_request_id:randomUUID(),day:'2026-11-27',
        folder_id:folder.id,title:'早期上传文件',filename:'原件.md'}))},body:bytes});
  assert.equal(result.status,200);
  const item=(await result.json()).knowledge.id;
  const scoped='/knowledge?folder='+folder.id+'&scope_selector=';
  assert.equal((await json(scoped+'library','GET',owner)).value.items.length,0);
  assert.equal((await json(scoped+'drafts','GET',peer)).value.items.length,0);
  assert.equal((await json(scoped+'drafts','GET',owner)).value.items[0].id,item);
  const download=async cookie=>fetch(base+'/api/v1/knowledge/'+item+'/attachment/download',{headers:{cookie}});
  assert.equal((await download(peer)).status,404);
  assert.deepEqual(Buffer.from(await (await download(owner)).arrayBuffer()),bytes);
  if(process.env.HUB_TEST_PLAYWRIGHT) {
    const {chromium}=await import(process.env.HUB_TEST_PLAYWRIGHT);
    const browser=await chromium.launch({headless:true});
    try {
      const page=await browser.newPage({locale:'zh-CN'});
      await page.goto(base+'/artifacts');
      await page.getByLabel('组织账号').fill('admin');
      await page.getByLabel('组织密码').fill(password);
      await page.getByRole('button',{name:'登录 AgentMesh'}).click();
      const pager=page.getByRole('group',{name:'产物分页'});
      await pager.getByRole('button',{name:'末页'}).click();
      await page.getByText('月末原件.md',{exact:true}).first().waitFor();
      await page.getByLabel('提交日期',{exact:true}).fill('2026-11-30');
      await page.getByText('1 / 1',{exact:true}).waitFor();
      await page.goto(base+'/knowledge');
      await page.getByRole('button',{name:'学习资料',exact:true}).first().click();
      await page.getByRole('heading',{name:'我的待发布草稿'}).waitFor();
      await page.getByRole('button',{name:'早期上传文件',exact:true}).click();
      await page.getByRole('heading',{name:'历史知识原文',exact:true}).waitFor();
    } finally { await browser.close(); }
  }
});
