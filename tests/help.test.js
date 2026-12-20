import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const origin=process.env.HUB_TEST_ORIGIN;
test('help topics, original skill download and current MCP catalogue work in the browser',{
  skip:!origin||!process.env.HUB_TEST_PLAYWRIGHT,timeout:100000,
},async()=>{
  const {chromium}=await import(process.env.HUB_TEST_PLAYWRIGHT);
  const browser=await chromium.launch({headless:true});
  const client=new Client({name:'help-qa',version:'1'});
  try{
    const context=await browser.newContext({locale:'zh-CN',acceptDownloads:true,viewport:{width:1280,height:840}});
    const page=await context.newPage();
    const errors=[];page.on('pageerror',err=>errors.push(err.message));
    await page.goto(origin+'/help#knowledge-skill');
    await page.getByLabel('组织账号').fill('admin');
    await page.getByLabel('组织密码').fill((await readFile(process.env.HUB_TEST_PASSWORD_FILE,'utf8')).trim());
    await page.getByRole('button',{name:'登录 AgentMesh'}).click();
    await page.getByRole('heading',{name:'知识 Skill 开发与使用',exact:true}).waitFor();
    for(const [title,file] of [
      ['已验收示例 · inference-kb 原文','docs/help/inference-kb/SKILL.md'],
      ['通用模板 · agentmesh-org-knowledge','docs/help/organization-skill-template.md'],
    ]){
      const box=page.locator('details.guide-source').filter({has:page.getByText(title,{exact:true})});
      await box.locator('summary').click();
      const original=await readFile(file,'utf8');
      assert.equal(await box.locator('pre code').textContent(),original);
      const download=page.waitForEvent('download');
      await box.getByRole('link',{name:'下载 SKILL.md'}).click();
      const data=await download;
      assert.equal(data.suggestedFilename(),'SKILL.md');
      assert.equal(await readFile(await data.path(),'utf8'),original);
      await box.locator('summary').click();
    }
    const chapters=await page.locator('.guide-nav-list a').allTextContents();
    assert.equal(chapters.length,11);
    for(const title of chapters){
      await page.getByRole('navigation',{name:'手册目录'}).getByRole('link',{name:title,exact:true}).click();
      await page.getByRole('heading',{name:title,exact:true}).waitFor();
    }
    await page.getByRole('link',{name:'MCP 工具索引',exact:true}).first().click();
    await page.getByRole('searchbox',{name:'搜索 MCP 工具'}).waitFor();
    const token=await page.request.post(origin+'/api/v1/tokens',{headers:{'x-workspace-request':'1'},data:{scope:'mcp',label:'隔离帮助验收',days:1}});
    const {token:key}=await token.json();
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp',origin),{requestInit:{headers:{authorization:'Bearer '+key}}}));
    const live=(await client.listTools()).tools;
    const names=await page.locator('.guide-tool>summary code').allTextContents();
    assert.deepEqual(names.sort(),live.map(t=>t.name).sort());
    assert.ok(names.includes('org_knowledge_write'));
    for(const tool of live){
      const entry=page.locator('.guide-tool').filter({has:page.getByText(tool.name,{exact:true}).first()});
      const raw=await entry.locator('pre code').textContent();
      const schema=JSON.parse(raw);
      assert.deepEqual(Object.keys(schema.properties||{}).sort(),Object.keys(tool.inputSchema.properties||{}).sort(),tool.name);
      assert.deepEqual((schema.required||[]).sort(),(tool.inputSchema.required||[]).sort(),tool.name);
    }
    await page.getByLabel('搜索 MCP 工具').fill('org_memory_retain');
    assert.equal(await page.locator('.guide-tool').count(),1);
    await page.locator('.guide-tool>summary').click();
    await page.getByText('输入 JSON Schema',{exact:true}).click();
    assert.match(await page.locator('.guide-schema pre:visible').textContent(),/knowledge_id/);
    await page.getByLabel('工具类型').selectOption('read');
    await page.getByText('没有匹配的 MCP 工具').waitFor();
    await page.setViewportSize({width:390,height:800});
    await page.getByLabel('选择帮助章节').selectOption('knowledge-skill');
    await page.getByRole('heading',{name:'开发一个自己的知识 Skill'}).waitFor();
    await page.reload();
    await page.getByRole('heading',{name:'知识 Skill 开发与使用',exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
    assert.deepEqual(errors,[]);
  } finally{await client.close();await browser.close();}
});
