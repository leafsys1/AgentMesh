import { execFile } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createToken } from '../auth/index.js';
import { db, one, transaction } from '../database/index.js';
import { agentOrigin, managedEnabled, seal, unseal } from './agents.js';

const imageRepository=process.env.HUB_AGENT_IMAGE_REPO||'dockerhub.leafs.dpdns.org:8899/codexweb';
const run=promisify(execFile);
const uid=process.getuid();
const gid=process.getgid();
const adapter='/opt/agentmesh';
const stateDir='/state/agentmesh';
const integration=new URL('../../integrations/session-resume/',import.meta.url);
const agyHook=new URL('../../integrations/managed-agent/agy-session.mjs',import.meta.url);

function docker(args,timeout=25000) {
  return run('/usr/bin/docker',args,{timeout,maxBuffer:1024*1024});
}
function failure(code) {
  return Object.assign(new Error(code),{code});
}
async function directory(target) {
  await mkdir(target,{mode:0o700,recursive:true});
  if(!(await lstat(target)).isDirectory()) throw failure('AGENT_STORAGE_INVALID');
}
async function seed(file,content) {
  await writeFile(file,content,{mode:0o600,flag:'wx'}).catch(error=>{
    if(error.code!=='EEXIST') throw error;
  });
}

const instructions=`# AgentMesh 团队任务
当前会话已配置员工本人的 AgentMesh 任务 MCP。任务写入按员工授权使用当前关联。组织共享知识使用独立 MCP 工具。
使用当前客户端的原生会话标识作为 native_session_ref。在工作台已经领取的任务，先用 task_get 核对任务，再用 run_join 接续原执行。用返回的绑定提交实际阶段进展、已验证结果及可共享产物。
明确已关联的团队任务在取得有实质进展后，使用 run_report 提交已授权内容。不要上传对话原文、模型凭证、环境密钥或未关联的私人会话。纯问答留在当前会话。
独立知识检索使用 org_knowledge_search、knowledge_browse 或 org_memory_recall。按员工授权发布全员可见案例使用 org_knowledge_write。索引已发布的独立 Markdown 使用 org_memory_retain。组织工具只传共享知识字段，在有无任务的会话中均可使用。
`;

// Reuse the unique per-instance HOME seeded by provisioning or a verified migration.
// Never shadow an existing tenant's files with empty mounts after a missing bind source.
async function persistentHome(root) {
  await directory(root);
  const entries=await readdir(root);
  const homes=entries.filter(name=>name.startsWith('node-home-'));
  const known=entries.includes('state')||entries.includes('workspace')||entries.includes('integration');
  if(homes.length>1 || (known && !homes.length)) throw failure('AGENT_HOME_RECOVERY_REQUIRED');
  const home=path.join(root,homes[0]||'node-home-v1');
  if(homes.length) {
    const stat=await lstat(home);
    if(!stat.isDirectory()||stat.uid!==uid) throw failure('AGENT_STORAGE_INVALID');
    if(known) {
      for(const key of ['state','workspace','integration']){
        if(!entries.includes(key)||!(await lstat(path.join(root,key))).isDirectory()) throw failure('AGENT_STORAGE_RECOVERY_REQUIRED');
      }
    }
  } else await mkdir(home,{mode:0o700});
  return home;
}

async function configureAgent(row,root) {
  const state=path.join(root,'state');
  const workspace=path.join(root,'workspace');
  const fixed=path.join(root,'integration');
  if(row.standalone) {
    // 独立模式：不注入任何 AgentMesh MCP 令牌、Hooks、Skill 或组织提示词，完全隔离。
    for(const folder of [workspace,state,fixed,path.join(state,'codex'),path.join(state,'dsh'),
      path.join(state,'agy'),path.join(state,'agy','config')]) {
      await directory(folder);
    }
    return {state,workspace,fixed};
  }
  for(const folder of [workspace,state,fixed,path.join(state,'codex'),path.join(state,'dsh'),path.join(state,'agy'),
    path.join(state,'agentmesh'),path.join(state,'codex','skills','agentmesh'),path.join(state,'agy','config'),
    path.join(state,'agy','config','skills','agentmesh')]) {
    await directory(folder);
  }
  const mcp=new URL(process.env.HUB_AGENT_MCP_URL||process.env.HUB_MCP_URL||'https://mcp.leafs.dpdns.org:8899/mcp');
  mcp.pathname=mcp.pathname.replace(/\/$/,'')+'/'+unseal(row.id,'task',row.task_secret);
  const settings={mcp_url:mcp.href,state_dir:stateDir+'/resume',task_intake:'team'};
  for(const name of ['dsh.mjs','resume.mjs','hook.mjs','delivery.mjs','memory.mjs','intake.mjs','verify.mjs']){
    await copyFile(new URL(name,integration),path.join(fixed,name),constants.COPYFILE_EXCL).catch(error=>{
      if(error.code!=='EEXIST') throw error;
    });
  }
  await copyFile(agyHook,path.join(fixed,'agy-session.mjs'),constants.COPYFILE_EXCL).catch(error=>{
    if(error.code!=='EEXIST') throw error;
  });
  const events=['SessionStart','UserPromptSubmit','PostToolUse','Stop'];
  const requirements='[features]\nhooks = true\n\n[hooks]\nmanaged_dir = "'+adapter+'"\n'+events.map(event=>
    '\n[[hooks.'+event+']]\n[[hooks.'+event+'.hooks]]\ntype = "command"\ncommand = "/usr/local/bin/node '+adapter+
    '/hook.mjs codex '+adapter+'/resume.json"\ntimeout = 45\n').join('');
  await seed(path.join(fixed,'requirements.toml'),requirements);
  await seed(path.join(fixed,'resume.json'),JSON.stringify(settings));
  await seed(path.join(state,'codex','config.toml'),'[mcp_servers.agentmesh]\nurl = '+JSON.stringify(mcp.href)+'\n');
  await seed(path.join(state,'codex','AGENTS.md'),instructions);
  const skill='---\nname: agentmesh\ndescription: 领取、接续或上报团队任务，查询或写入获准全员共享的组织知识和记忆。\n---\n'+instructions;
  await seed(path.join(state,'codex','skills','agentmesh','SKILL.md'),skill);
  await seed(path.join(state,'agy','config','skills','agentmesh','SKILL.md'),skill);
  await seed(path.join(state,'dsh','cordis.patch.yml'),JSON.stringify([{insert:[
    {id:'agentmesh-mcp',name:'@deepseek-ai/dsh-mcp-client',config:{serverName:'agentmesh',transport:'streamable-http',url:mcp.href}},
    {id:'team-hub-session-resume',name:adapter+'/dsh.mjs',config:settings},
  ]}]));
  await seed(path.join(state,'agy','config','mcp_config.json'),JSON.stringify({
    mcpServers:{agentmesh:{disabled:false,serverUrl:mcp.href}},
  }));
  await seed(path.join(state,'agy','config','hooks.json'),JSON.stringify({
    agentmesh:{SessionStart:[{type:'command',command:'/usr/local/bin/node '+adapter+'/agy-session.mjs',timeout:15}]},
  }));
  await seed(path.join(state,'agy','GEMINI.md'),instructions);
  await seed(path.join(state,'dsh','AGENTS.md'),instructions);
  return {state,workspace,fixed};
}

async function inspectContainer(name) {
  try {
    return JSON.parse((await docker(['container','inspect',name])).stdout)[0];
  } catch(error) {
    if (/No such (?:container|object)/i.test(error.stderr||'')) return null;
    throw error;
  }
}
function canBind(port) {
  return new Promise(resolve=>{
    const server=createServer();
    server.once('error',()=>resolve(false));
    server.listen(port,'127.0.0.1',()=>server.close(()=>resolve(true)));
  });
}

function reservePort(id) {
  return transaction(async cx=>{
    await cx.query('SELECT pg_advisory_xact_lock(475218890)');
    // A fixed loopback publication survives Docker restarts. A reserved port
    // cannot be assigned to a different managed instance while this one is stopped.
    for(let attempts=0;attempts<40;attempts++) {
      const port=randomInt(28000,30000);
      if(await one('SELECT id FROM agents WHERE upstream_port=$1 AND id<>$2',[port,id],cx)||!await canBind(port)) continue;
      await cx.query('UPDATE agents SET upstream_port=$2 WHERE id=$1',[id,port]);
      return port;
    }
    throw failure('AGENT_PORT_UNAVAILABLE');
  });
}

const proxyVariables=['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY'];
const proxyHost='host.docker.internal:host-gateway';

function hasProxyVariables(lines) {
  const entries=new Map(lines.filter(line=>line.includes('=')).map(line=>{
    const i=line.indexOf('=');
    return [line.slice(0,i),line.slice(i+1)];
  }));
  return proxyVariables.every(key=>{
    try { return ['http:','https:','socks5:','socks5h:'].includes(new URL(entries.get(key)).protocol); }
    catch { return false; }
  });
}

async function proxyOptions() {
  const file=process.env.HUB_AGENT_PROXY_ENV_FILE;
  if(!file) {
    if(process.env.HUB_AGENT_PROXY_REQUIRED==='1') throw failure('AGENT_PROXY_CONFIG_REQUIRED');
    return [];
  }
  const contents=await readFile(file,'utf8').catch(()=>null);
  if(contents===null || process.env.HUB_AGENT_PROXY_REQUIRED==='1'&&!hasProxyVariables(contents.split(/\r?\n/))) {
    throw failure('AGENT_PROXY_CONFIG_REQUIRED');
  }
  return ['--env-file',file,'--add-host',proxyHost];
}

async function latestAgentImage() {
  try {
    // Resolve the release tag on each provisioning run, then create by digest so
    // a concurrent pull cannot change which image is used for this instance.
    const {stdout}=await docker(['pull',imageRepository+':latest'],180000);
    const digest=/^Digest: (sha256:[a-f0-9]{64})$/m.exec(stdout)?.[1];
    if(digest) return imageRepository+'@'+digest;
  } catch { /* Show the provisioning error without passing on registry output. */ }
  throw failure('AGENT_IMAGE_PULL_FAILED');
}

// Used by provisioning and by host-side maintenance when reusing an existing
// workspace, volume mounts and reserved port.
export async function createAgentContainer(row,root,name,publishedPort) {
  const egress=await proxyOptions();
  if(path.resolve(root)!==path.resolve(process.env.HUB_AGENT_DIR,row.id)||path.basename(root)!==row.id) throw failure('AGENT_STORAGE_INVALID');
  const home=await persistentHome(root);
  const paths=await configureAgent(row,root);
  const image=await latestAgentImage();
  const network='agentmesh-'+row.id;
  if(!await docker(['network','inspect',network]).catch(()=>null)) {
    await docker(['network','create','--label','org.agentmesh.instance='+row.id,network]);
  }
  const integrationMounts=row.standalone?[]:[
    '--mount','type=bind,src='+paths.fixed+',dst='+adapter+',readonly',
    '--mount','type=bind,src='+path.join(paths.fixed,'requirements.toml')+',dst=/etc/codex/requirements.toml,readonly',
  ];
  await docker(['create','--pull','never',
    '--name',name,'--label','org.agentmesh.instance='+row.id,'--network',network,
    '--security-opt','no-new-privileges','--restart','unless-stopped','--pids-limit','1024',
    '--log-driver','local','--log-opt','max-size=10m','--log-opt','max-file=2',
    '--publish','127.0.0.1:'+publishedPort+':8787','--mount','type=bind,src='+paths.state+',dst=/state',
    '--mount','type=bind,src='+paths.workspace+',dst=/workspace',
    '--mount','type=bind,src='+home+',dst=/home/node',
    ...integrationMounts,
    ...egress,'-e','PUID='+uid,'-e','PGID='+gid,'-e','CC_PUBLIC_ORIGIN='+agentOrigin(row.id),
    '-e','CC_TRUST_PROXY=true','-e','CC_ADMIN_IDLE_MIN=720',
    // 托管实例同样放宽：默认 600/20 对“整页启动 + 会话轮询”太紧，容易在打开智能体时被 429。
    '-e','CC_RATE_API_PER_MIN='+(process.env.HUB_AGENT_RATE_API_PER_MIN||'3000'),
    '-e','CC_RATE_PROMPTS_PER_MIN='+(process.env.HUB_AGENT_RATE_PROMPTS_PER_MIN||'60'),image],60000);
  const instance=await inspectContainer(name);
  for(const [dst,src] of [['/state',paths.state],['/workspace',paths.workspace],['/home/node',home]]){
    if(!instance?.Mounts?.some(m=>m.Type==='bind'&&m.RW&&m.Source===src&&m.Destination===dst)) throw failure('AGENT_STORAGE_INVALID');
  }
  validateProxy(instance);
  // Optional UI overlay, restricted to verified image and page digests.
  const sidebar = new URL('../../../../state/codexweb-autoupdate/sidebar-compact-20261214/overlay.py', import.meta.url);
  if (await lstat(sidebar).then(file=>file.isFile(),()=>false)) {
    await run('/usr/bin/python3',['-B',sidebar.pathname,'--provision',instance.Id],{timeout:45000})
      .catch(()=>console.warn('Sidebar overlay deferred to managed UI reconciliation'));
  }
  return instance;
}

function validateProxy(instance) {
  if(process.env.HUB_AGENT_PROXY_REQUIRED==='1'&&(!instance?.HostConfig.ExtraHosts?.includes(proxyHost)||
    !hasProxyVariables(instance.Config.Env))) throw failure('AGENT_PROXY_CONFIG_REQUIRED');
}
async function container(row,root) {
  const name='agentmesh-'+row.id;
  let instance=await inspectContainer(name);
  if(!instance) instance=await createAgentContainer(row,root,name,await reservePort(row.id));
  if(instance?.Config.Labels?.['org.agentmesh.instance']!==row.id) throw failure('AGENT_CONTAINER_CONFLICT');
  validateProxy(instance);
  if(!instance.State.Running) {
    await docker(['start',name],60000);
    instance=await inspectContainer(name);
  }
  const binding=instance.NetworkSettings.Ports?.['8787/tcp']?.find(item=>item.HostIp==='127.0.0.1');
  const port=Number(binding?.HostPort);
  const saved=await one('SELECT upstream_port FROM agents WHERE id=$1',[row.id]);
  if(!Number.isInteger(port)||port!==saved?.upstream_port) throw failure('AGENT_PORT_UNAVAILABLE');
  return {name,port};
}

export function codexRequest(port,origin,url,body,cookie,userAgent) {
  const payload=body===undefined?null:JSON.stringify(body);
  const parsed=new URL(origin);
  return new Promise((resolve,reject)=>{
    const client=request({hostname:'127.0.0.1',port,path:url,agent:false,timeout:12000,method:payload?'POST':'GET',
      headers:{host:parsed.host,'x-forwarded-proto':parsed.protocol.slice(0,-1),origin,'x-codex-console':'1',
        ...(userAgent?{'user-agent':String(userAgent).slice(0,300)}:{}),
        ...(cookie?{cookie}:{}),...(payload?{'content-type':'application/json','content-length':Buffer.byteLength(payload)}:{})}},res=>{
      const chunks=[];
      let length=0;
      res.on('data',chunk=>{
        length+=chunk.length;
        if(length>1024*1024) res.destroy(failure('AGENT_RESPONSE_TOO_LARGE'));
        else chunks.push(chunk);
      });
      res.on('error',reject);
      res.on('end',()=>{
        let data;
        try { data=JSON.parse(Buffer.concat(chunks).toString()); } catch {}
        resolve({status:res.statusCode,data,cookies:res.headers['set-cookie']||[]});
      });
    });
    client.on('timeout',()=>client.destroy(failure('AGENT_UPSTREAM_TIMEOUT')));
    client.on('error',reject);
    client.end(payload);
  });
}

// 实例自身的限额（每分钟 API 次数）撞上时会返回 429；这属于“稍后再试”，
// 不能当成打开失败，否则用户看到的是“智能体暂时无法连接”。按 Retry-After 退避重试。
const RETRYABLE = status => status===429;
export async function codexRetry(port,origin,url,body,cookie,{attempts=3,request=codexRequest,sleep,userAgent}= {}) {
  const wait=(ms)=>sleep?sleep(ms):new Promise(resolve=>setTimeout(resolve,ms));
  let result;
  for(let attempt=0;attempt<attempts;attempt++) {
    result=await request(port,origin,url,body,cookie,userAgent);
    if(!RETRYABLE(result?.status)) return result;
    if(attempt<attempts-1) await wait(Math.min(5000,500*(attempt+1)));
  }
  return result;
}

export async function signIn(port,origin,credentials,{trustBrowser=false,userAgent}={}) {
  const trust=Boolean(trustBrowser&&origin.startsWith('https:'));
  const login=await codexRetry(port,origin,'/api/auth/key',{key:credentials.key},undefined,{userAgent});
  if(login.status!==200||!login.cookies.length) throw failure('AGENT_CONSOLE_LOGIN_FAILED');
  const cookies=login.cookies.map(item=>item.split(';',1)[0]).join('; ');
  // 登录票据只发一次给 admin 校验，重试时复用同一批 cookie；独立登录在 HTTPS 下自动授予持久化信任浏览器。
  const adminBody={password:credentials.password,...(trust?{trustBrowser:true}:{})};
  const admin=await codexRetry(port,origin,'/api/auth/admin',adminBody,cookies,{userAgent});
  if(admin.status!==200||!admin.data?.admin) throw failure('AGENT_CONSOLE_ADMIN_FAILED');
  return {cookies:[...login.cookies,...admin.cookies],session:cookies};
}

export async function grantTrustedBrowser(port,origin,cookie,userAgent) {
  if(!origin.startsWith('https:')||!cookie) return {ok:false,cookies:[]};
  const res=await codexRetry(port,origin,'/api/auth/trusted-browser',{admin:true},cookie,{attempts:2,userAgent}).catch(()=>null);
  if(res?.status===200&&res.cookies?.length) return {ok:true,cookies:res.cookies};
  return {ok:false,cookies:[]};
}

async function initialize(row,{name,port}) {
  const origin=agentOrigin(row.id);
  let setup;
  const deadline=Date.now()+60000;
  do {
    setup=await codexRequest(port,origin,'/api/setup/state').catch(()=>null);
    if(setup?.status===200) break;
    await sleep(500);
  } while(Date.now()<deadline);
  if(setup?.status!==200) throw failure('AGENT_START_TIMEOUT');
  const credentials=unseal(row.id,'login',row.login_secret);
  const cli=['exec','--user',uid+':'+gid,'--workdir','/opt/codexweb/codexweb',name,'/usr/local/bin/node','dist/server/cli/setup.js'];
  if(setup.data.needed) {
    const {stdout}=await docker([...cli,'--setup-link']);
    const token=/\/setup#token=([\w-]+)/.exec(stdout)?.[1];
    if(!token) throw failure('AGENT_SETUP_TOKEN_FAILED');
    const result=await codexRequest(port,origin,'/api/setup/finish',{token,password:credentials.password,keyLabel:'AgentMesh SSO'});
    if(result.status!==200||!result.data?.key) throw failure('AGENT_SETUP_FAILED');
    credentials.key=result.data.key;
  }
  if(!credentials.key) {
    // A prior job can finish setup just before it is interrupted. Use the image's owner CLI to reissue its key.
    const {stdout}=await docker([...cli,'--new-key','AgentMesh SSO']);
    credentials.key=/cck_[a-f0-9]{16}\.[\w-]{43}/.exec(stdout)?.[0];
    if(!credentials.key) throw failure('AGENT_SETUP_KEY_FAILED');
  }
  await db.query('UPDATE agents SET login_secret=$2 WHERE id=$1',[row.id,seal(row.id,'login',credentials)]);
  // Confirm the browser and console login contract before offering the instance.
  const auth=await signIn(port,origin,credentials);
  await codexRequest(port,origin,'/api/auth/logout',{},auth.session);
}

async function provisioningRow(id) {
  return transaction(async cx=>{
    const row=await one(`SELECT a.*,m.active FROM agents a JOIN members m ON m.id=a.owner_id
      WHERE a.id=$1 AND a.state='provisioning' FOR UPDATE OF a`,[id],cx);
    if(!row) return null;
    if(!row.active) throw failure('MEMBER_DISABLED');
    if(row.standalone || row.task_secret) return row;
    const token=await createToken({id:row.owner_id},{
      scope:'mcp',days:10000,label:('智能体 · '+row.name).slice(0,80),
    },row.owner_id,cx);
    const taskSecret=seal(id,'task',token.token);
    await cx.query('UPDATE agents SET task_token_id=$2,task_secret=$3 WHERE id=$1',[id,token.id,taskSecret]);
    return {...row,task_secret:taskSecret};
  });
}

export async function provisionAgent(job) {
  const id=job.payload.agent_id;
  try {
    if(!managedEnabled||!uid||!gid) throw failure('AGENT_RUNTIME_UNAVAILABLE');
    const row=await provisioningRow(id);
    if(!row) return {state:'skipped'};
    const base=path.resolve(process.env.HUB_AGENT_DIR);
    const runtime=await container(row,path.join(base,id));
    await initialize(row,runtime);
    await db.query("UPDATE agents SET state='ready',upstream_port=$2,failure=NULL WHERE id=$1 AND state='provisioning'",[id,runtime.port]);
    return {state:'done'};
  } catch(error) {
    const code=['TOKEN_LIMIT','MEMBER_DISABLED'].includes(error.code)||/^AGENT_[A-Z_]+$/.test(error.code||'')
      ?error.code:'AGENT_CONTAINER_FAILED';
    console.error('Managed agent provisioning',id,code);
    await db.query("UPDATE agents SET state='failed',failure=$2 WHERE id=$1 AND state='provisioning'",[id,code]);
    return {state:'failed',error:code};
  }
}
