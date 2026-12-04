import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';

const base=process.env.HUB_TEST_ORIGIN;
const run=promisify(execFile);
const memberPassword='qa-agent-test-passphrase';
async function web(route,cookie,body,status=200,method=body===undefined?'GET':'POST') {
  const response=await fetch(base+'/api/v1'+route,{method,headers:{
    'x-workspace-request':'1',...(cookie?{cookie}:{}),...(body!==undefined?{'content-type':'application/json'}:{})},
    ...(body!==undefined?{body:JSON.stringify(body)}:{})});
  const data=await response.json();
  assert.equal(response.status,status,route+' '+(data.error?.code||''));
  return {data,cookie:response.headers.get('set-cookie')?.split(';',1)[0]};
}
async function identities(t,tag) {
  const password=(await readFile(process.env.HUB_TEST_PASSWORD_FILE,'utf8')).trim();
  const owner=(await web('/login',null,{id:'admin',password})).cookie;
  const id='agent-qa-'+tag;
  await web('/members',owner,{id,name:'智能体验收成员',password:memberPassword,role:'member'});
  const peer=(await web('/login',null,{id,password:memberPassword})).cookie;
  t.after(async()=>{await web('/logout',peer,{});});
  return {owner,peer};
}
test('required managed proxy fails before Docker creation when configuration is missing',async()=>{
  const {createAgentContainer}=await import('../packages/domain/agent-runtime.js');
  const oldFile=process.env.HUB_AGENT_PROXY_ENV_FILE;
  const oldRequired=process.env.HUB_AGENT_PROXY_REQUIRED;
  try {
    process.env.HUB_AGENT_PROXY_REQUIRED='1';
    delete process.env.HUB_AGENT_PROXY_ENV_FILE;
    await assert.rejects(createAgentContainer(),{code:'AGENT_PROXY_CONFIG_REQUIRED'});
  } finally {
    if(oldFile!==undefined) process.env.HUB_AGENT_PROXY_ENV_FILE=oldFile;
    if(oldRequired===undefined) delete process.env.HUB_AGENT_PROXY_REQUIRED;
    else process.env.HUB_AGENT_PROXY_REQUIRED=oldRequired;
  }
});

test('external CodexWeb registry is owner-only and idempotent', {skip:!base},async t=>{
  const {owner,peer}=await identities(t,'external');
  await web('/agents',null,undefined,401);
  const secret='synthetic-codexweb-key';
  const input={client_request_id:randomUUID(),name:'External QA',kind:'external',url:'https://example.invalid/',access_key:secret};
  const first=await web('/agents',owner,input);
  assert.equal((await web('/agents',owner,input)).data.operation_id,first.data.operation_id);
  await web('/agents',owner,{...input,access_key:'different'},409);
  const list=(await web('/agents',owner)).data.agents;
  const instance=list.find(row=>row.name===input.name);
  assert.ok(instance);
  assert.ok(!JSON.stringify(list).includes(secret));
  assert.ok(!(await web('/agents',peer)).data.agents.some(row=>row.id===instance.id));
  await web('/agents/'+instance.id+'/key',peer,{},404);
  const key=(await web('/agents/'+instance.id+'/key',owner,{})).data;
  assert.equal(key.access_key,secret);
  await web('/agents/'+instance.id,owner,{client_request_id:randomUUID(),name:'Edited QA',url:'https://example.invalid/settings'},200,'PUT');
  assert.equal((await web('/agents/'+instance.id+'/key',owner,{})).data.access_key,secret);
  await web('/agents',owner,{...input,client_request_id:randomUUID(),url:'https://credential@example.invalid'},400);
});

test('real Docker instance creates persistent state and grants one-time owner SSO', {
  skip:!base||process.env.HUB_TEST_MANAGED_AGENTS!=='1',timeout:240000,
},async t=>{
  const {owner,peer}=await identities(t,'managed');
  const created=await web('/agents',owner,{client_request_id:randomUUID(),name:'Managed QA',kind:'managed'});
  const id=created.data.agent_id;
  const docker=(...args)=>run('/usr/bin/docker',args,{timeout:120000});
  const container='agentmesh-'+id;
  t.after(async()=>{
    const names=(await docker('ps','-aq','--filter','label=org.agentmesh.instance='+id)).stdout.trim();
    if(names) await docker('container','rm','-f',container);
    const networks=(await docker('network','ls','-q','--filter','label=org.agentmesh.instance='+id)).stdout.trim();
    if(networks) await docker('network','rm',container);
  });
  await web('/agents/'+id+'/launch',peer,{},404);
  let row;
  for(let tries=0;tries<125;tries++){
    row=(await web('/agents',owner)).data.agents.find(item=>item.id===id);
    if(row.state!=='provisioning') break;
    await wait(1000);
  }
  assert.equal(row.state,'ready',row.failure||row.state);
  const imageRef=(await docker('inspect',container,'--format','{{.Config.Image}}')).stdout.trim();
  assert.match(imageRef,/^leafsys1\/codexweb@sha256:[a-f0-9]{64}$/);
  const expectedDigest=process.env.HUB_TEST_CODEXWEB_DIGEST;
  if(expectedDigest) assert.equal(imageRef,'leafsys1/codexweb@'+expectedDigest);

  if(process.env.HUB_AGENT_PROXY_REQUIRED==='1') {
    const config=JSON.parse((await docker('container','inspect',container)).stdout)[0];
    assert.ok(config.HostConfig.ExtraHosts.includes('host.docker.internal:host-gateway'));
    for(const name of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY']) {
      assert.ok(config.Config.Env.some(entry=>entry.startsWith(name+'=http://host.docker.internal:7897')));
    }
  }
  const state=process.env.HUB_AGENT_DIR+'/'+id+'/state';
  assert.match(await readFile(state+'/codex/AGENTS.md','utf8'),/AgentMesh/);
  const mcp=JSON.parse(await readFile(state+'/agy/config/mcp_config.json','utf8'));
  assert.equal(mcp.mcpServers.agentmesh.disabled,false);
  assert.match(mcp.mcpServers.agentmesh.serverUrl,/\/mcp\/hub_/);
  const dsh=JSON.parse(await readFile(state+'/dsh/cordis.patch.yml','utf8'));
  assert.ok(dsh[0].insert.some(plugin=>plugin.id==='team-hub-session-resume'));

  if(process.env.QA_EDGE_CERT) {
    await docker('cp',process.env.QA_EDGE_CERT,container+':/tmp/qa-agent-ca.pem');
    const exec=['exec','--env','NODE_EXTRA_CA_CERTS=/tmp/qa-agent-ca.pem',container];

    const identity=JSON.parse((await docker(...exec,'/usr/local/bin/node','/opt/agentmesh/verify.mjs',
      'codex','/opt/agentmesh/resume.json')).stdout);
    assert.equal(identity.ok,true);
    assert.equal(identity.member_id,'admin');
    const other=JSON.parse((await docker(...exec,'/usr/local/bin/node','/opt/agentmesh/verify.mjs',
      'agy','/opt/agentmesh/resume.json')).stdout);
    assert.equal(other.member_id,'admin');
  }

  const dshLoaded=await docker('exec',container,'/opt/codexweb/dsh-runtime/node_modules/.bin/dsh',
    '--profile','web','--patch','/opt/codexweb/docker/dsh-codexweb/web.patch.yml','--dump-config');
  assert.ok(dshLoaded.stdout.includes('team-hub-session-resume'),'DSH did not load AgentMesh');
  const launched=(await web('/agents/'+id+'/launch',owner,{})).data;
  const url=new URL(launched.url), ticket=url.hash.slice(1);
  url.hash='';
  // Test the browser hostname routing with the loopback Host override.
  const host=url.host, origin=url.origin;
  const gateway=async(route,params={})=> {
    const {request}=await import('node:http');
    return new Promise((resolve,reject)=>{
      const req=request(base+route,{method:params.method||'GET',headers:{host,...params.headers}},res=>{
        const body=[];
        res.on('data',value=>body.push(value));
        res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text:Buffer.concat(body).toString()}));
      });
      req.on('error',reject);
      req.end(params.body);
    });
  };
  assert.equal((await gateway('/.agentmesh/healthz')).status,200);
  assert.equal((await gateway('/')).status,401);
  assert.match((await gateway(url.pathname)).text,/正在连接智能体/);
  const claim={method:'POST',body:ticket,headers:{origin,'content-type':'text/plain'}};
  assert.equal((await gateway(url.pathname,{...claim,headers:{...claim.headers,origin:'http://example.invalid'}})).status,403);
  const claimed=await gateway(url.pathname,claim);
  assert.equal(claimed.status,204,claimed.text);
  const cookie=claimed.headers['set-cookie'].map(value=>value.split(';',1)[0]).join('; ');
  assert.equal((await gateway(url.pathname,claim)).status,401);
  assert.equal((await gateway('/api/setup/state',{headers:{cookie}})).status,404);
  const browser=(route,params={})=>gateway(route,{...params,headers:{cookie,...params.headers}});
  assert.match((await browser('/')).text,/<html/);
  assert.equal((await browser('/api/admin/overview')).status,200);
  assert.equal((await browser('/api/files/create',{
    method:'POST',body:JSON.stringify({path:'managed-qa.txt',text:'persisted'}),headers:{
      origin,'x-codex-console':'1','content-type':'application/json'},
  })).status,200);
  await docker('restart',container);
  let document;
  for(let tries=0;tries<30;tries++){
    document=await browser('/api/files/text?path=managed-qa.txt');
    if(document.status===200) break;
    await wait(1000);
  }
  assert.equal(JSON.parse(document.text).text,'persisted');
  const hooks=await browser('/api/admin/codex/hooks');
  assert.equal(hooks.status,200,hooks.text);
  const hookData=JSON.parse(hooks.text);
  assert.equal((JSON.stringify(hookData).match(/"trustStatus":"managed"/g)||[]).length,4,JSON.stringify(hookData));
  if(process.env.HUB_TEST_PLAYWRIGHT) {
    const {chromium}=await import(process.env.HUB_TEST_PLAYWRIGHT);
    const browser=await chromium.launch({headless:true});
    try {
      const page=await browser.newPage({locale:'zh-CN'});
      await page.goto(base+'/agents');
      await page.getByLabel('组织账号').fill('admin');
      await page.getByLabel('组织密码').fill((await readFile(process.env.HUB_TEST_PASSWORD_FILE,'utf8')).trim());
      await page.getByRole('button',{name:'登录 AgentMesh'}).click();
      await page.getByRole('main').getByRole('heading',{name:'我的智能体',exact:true,level:2}).waitFor();
      const card=page.getByRole('article').filter({hasText:'Managed QA'});
      await card.getByRole('button',{name:'打开 CodexWeb'}).click();
      await page.waitForURL(value=>value.host===host&&value.pathname==='/');
      const overview=await page.request.get(origin+'/api/admin/overview');
      assert.equal(overview.status(),200);
    } finally { await browser.close(); }
  }
  await web('/logout',owner,{});
  assert.equal((await browser('/api/admin/overview')).status,401);
});
