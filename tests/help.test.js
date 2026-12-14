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
    page.setDefaultTimeout(8000);
    const errors=[];page.on('pageerror',err=>errors.push(err.message));
    await page.goto(origin+'/help#knowledge-skill');
    await page.getByLabel('组织账号').fill('admin');
    await page.getByLabel('组织密码').fill((await readFile(process.env.HUB_TEST_PASSWORD_FILE,'utf8')).trim());
    await page.getByRole('button',{name:'登录 AgentMesh'}).click();
    await page.getByRole('heading',{name:'附录 A. 知识 Skill 开发',exact:true}).waitFor();
    for(const [title,file] of [
      ['推理框架案例 Skill','docs/help/inference-kb/SKILL.md'],
      ['通用 Skill 模板','docs/help/organization-skill-template.md'],
    ]){
      const box=page.getByRole('heading',{name:title,exact:true}).locator('xpath=following-sibling::details[1]');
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
    assert.deepEqual(chapters,await page.locator('.guide-chapter h2').allTextContents());
    assert.ok(chapters.includes('附录 B. MCP 工具索引'));
    for(const title of chapters){
      await page.getByRole('navigation',{name:'手册目录'}).getByRole('link',{name:title,exact:true}).click();
      await page.getByRole('heading',{name:title,exact:true}).waitFor();
    }
    await page.getByRole('navigation',{name:'手册目录'}).getByRole('link',{name:'附录 B. MCP 工具索引'}).click();
    await page.getByRole('searchbox',{name:'搜索 MCP 工具'}).waitFor();
    const token=await page.request.post(origin+'/api/v1/tokens',{headers:{'x-workspace-request':'1'},data:{scope:'mcp',label:'隔离帮助验收',days:1}});
    const {token:key}=await token.json();
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp',origin),{requestInit:{headers:{authorization:'Bearer '+key}}}));
    const live=(await client.listTools()).tools;
    const names=await page.locator('.guide-catalog ~ h3').allTextContents();
    assert.deepEqual(names.sort(),live.map(t=>t.name).sort());
    assert.ok(names.includes('org_knowledge_write'));
    for(const tool of live){
      const entry=page.getByRole('heading',{name:tool.name,exact:true}).locator('xpath=following-sibling::details[1]');
      const raw=await entry.locator('pre code').textContent();
      const schema=JSON.parse(raw);
      assert.deepEqual(Object.keys(schema.properties||{}).sort(),Object.keys(tool.inputSchema.properties||{}).sort(),tool.name);
      assert.deepEqual((schema.required||[]).sort(),(tool.inputSchema.required||[]).sort(),tool.name);
    }
    await page.getByLabel('搜索 MCP 工具').fill('org_memory_retain');
    const matches=page.locator('.guide-tool-results a');
    assert.deepEqual(await matches.allTextContents(),['org_memory_retain']);
    await matches.click();
    await page.waitForURL(origin+'/help#org_memory_retain');
    const schemaBox=page.locator('#org_memory_retain ~ details').first();
    await schemaBox.locator('summary').click();
    assert.match(await schemaBox.locator('pre:visible').textContent(),/knowledge_id/);
    await page.getByLabel('工具类型').selectOption('read');
    await page.getByText('没有匹配的 MCP 工具').waitFor();
    await page.setViewportSize({width:390,height:800});
    await page.getByLabel('选择帮助章节').selectOption({label:'附录 A. 知识 Skill 开发'});
    await page.locator('.guide-nav-list a[aria-current]').waitFor({state:'attached'});
    assert.equal(await page.locator('.guide-nav-list a[aria-current]').textContent(),'附录 A. 知识 Skill 开发');
    await page.reload();
    await page.getByRole('heading',{name:'附录 A. 知识 Skill 开发',exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
    assert.deepEqual(errors,[]);
  } finally{await client.close();await browser.close();}
});
