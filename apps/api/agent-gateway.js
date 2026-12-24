import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import {
  agentOrigin, activeAgent, canDirectLogin, claimLaunch, DIRECT_LEASE_SECONDS, managedHost, nonce,
  revokeDirectLease, saveDirectLease, shouldRenewDirectLease, touchDirectLease, unseal, verifyDirectLoginKey,
} from '../../packages/domain/agents.js';
import { grantTrustedBrowser, signIn } from '../../packages/domain/agent-runtime.js';

const sessionName='__Host-agentmesh-instance';
const testSessionName='agentmesh-instance-local';
const trustCookieName='__Host-cctrust';
const tokenPattern=/^[\w-]{43}$/;
const launchPath='/.agentmesh/launch';
const directLoginPath='/.agentmesh/direct-login';
const directFailures=new Map();
const trustUpgradeCooldown=new Map();
const DIRECT_FAIL_WINDOW_MS=10*60*1000;
const DIRECT_FAIL_LIMIT=8;
const TRUST_UPGRADE_COOLDOWN_MS=30*1000;

const launchScript=`(async()=>{
  const ticket=location.hash.slice(1);
  history.replaceState(null,'',location.pathname);
  const message=document.querySelector('p');
  try {
    const result=await fetch(location.pathname,{method:'POST',headers:{'Content-Type':'text/plain'},body:ticket});
    if(!result.ok)throw new Error(await result.text());
    location.replace('/');
  } catch(error) {
    message.textContent=error.message || '连接失败，请返回 AgentMesh 后重新打开。';
  }
})();`;
const scriptHash=createHash('sha256').update(launchScript).digest('base64');
const launchPage='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'+
  '<title>打开智能体 · AgentMesh</title><p role="status">正在连接智能体…</p><script>'+launchScript+'</script></html>';

const directLoginStyle=`:root{color-scheme:light dark}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#f4f2fa;color:#221b3d}main{width:min(420px,100%);background:#fff;border:1px solid #dfd8f3;border-radius:14px;padding:24px;box-shadow:0 10px 30px rgba(45,32,110,.08)}h1{margin:0 0 6px;font-size:1.15rem}p.sub{margin:0 0 18px;font-size:.86rem;color:#625b7a;line-height:1.5}label{display:block;font-size:.84rem;font-weight:600;margin-bottom:6px}input{width:100%;height:40px;padding:0 12px;border:1px solid #cfc6eb;border-radius:9px;font-size:.92rem;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}input:focus{outline:2px solid #5b45d6;outline-offset:1px;border-color:#5b45d6}button{margin-top:14px;width:100%;height:40px;border:0;border-radius:9px;background:#5b45d6;color:#fff;font-size:.92rem;font-weight:600;cursor:pointer}button:disabled{opacity:.6;cursor:wait}p.err{margin:12px 0 0;font-size:.84rem;color:#b42318;min-height:1.2em}p.note{margin:14px 0 0;padding-top:12px;border-top:1px solid #eeeaf8;font-size:.78rem;color:#6f6888;line-height:1.5}@media(prefers-color-scheme:dark){body{background:#12111a;color:#efeaff}main{background:#1b1828;border-color:#302a46}p.sub,p.note{color:#a8a0c2}input{background:#14111e;border-color:#3b3456;color:#f5f2ff}p.note{border-top-color:#2b2540}}`;
const directLoginScript=`(()=>{
  const form=document.getElementById('f');
  const input=document.getElementById('k');
  const btn=document.getElementById('b');
  const err=document.getElementById('e');
  form.addEventListener('submit',async ev=>{
    ev.preventDefault();
    const key=input.value.trim();
    if(!key){err.textContent='请输入独立登录 Key。';input.focus();return;}
    err.textContent='';btn.disabled=true;btn.textContent='正在登录并解锁后台…';
    try{
      const r=await fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key})});
      if(!r.ok)throw new Error((await r.text())||'登录失败，请检查密钥。');
      location.replace('/');
    }catch(e){
      err.textContent=e&&e.message?e.message:'登录失败，请稍后重试。';
      btn.disabled=false;btn.textContent='登录并进入 CodexWeb';
      input.focus();input.select();
    }
  });
})();`;
const directStyleHash=createHash('sha256').update(directLoginStyle).digest('base64');
const directScriptHash=createHash('sha256').update(directLoginScript).digest('base64');

function escapeHtml(value) {
  return String(value||'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
}
function renderDirectLoginPage(name) {
  const safeName=escapeHtml(name||'CodexWeb');
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'+
    `<title>${safeName} · CodexWeb 独立登录</title><style>${directLoginStyle}</style>`+
    `<main><h1>${safeName}</h1><p class="sub">请输入管理员通过邮件下发的独立登录 Key 进入 CodexWeb。</p>`+
    `<form id="f"><label for="k">独立登录 Key</label>`+
    `<input id="k" name="key" type="password" autocomplete="current-password" placeholder="amdk_..." required autofocus>`+
    `<button id="b" type="submit">登录并进入 CodexWeb</button><p id="e" class="err" role="alert"></p></form>`+
    `<p class="note">首次登录后本设备将自动长期受信任并解锁后台管理员权限，关机或隔段时间访问无需重复输入 Key；退出登录或管理员重置 Key 后失效。</p></main>`+
    `<script>${directLoginScript}</script></html>`;
}

function failBucketKey(id,req) {
  const ip=String(req.headers['x-real-ip']||req.socket?.remoteAddress||'unknown').split(',',1)[0].trim();
  return id+':'+ip;
}
function isDirectRateLimited(bucket) {
  const now=Date.now();
  const list=(directFailures.get(bucket)||[]).filter(ts=>now-ts<DIRECT_FAIL_WINDOW_MS);
  if(list.length) directFailures.set(bucket,list);
  else directFailures.delete(bucket);
  return list.length>=DIRECT_FAIL_LIMIT;
}
function recordDirectFailure(bucket) {
  const now=Date.now();
  const list=(directFailures.get(bucket)||[]).filter(ts=>now-ts<DIRECT_FAIL_WINDOW_MS);
  list.push(now);
  if(directFailures.size>1000) {
    const oldest=directFailures.keys().next().value;
    if(oldest) directFailures.delete(oldest);
  }
  directFailures.set(bucket,list);
}

const commonHeaders={
  'cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff',
  'cross-origin-opener-policy':'same-origin','x-frame-options':'DENY',
};
const hopHeaders=['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade'];
const cookieName=origin=>origin.startsWith('https:')?sessionName:testSessionName;

function response(res,status,content,headers={}) {
  res.writeHead(status,{'content-type':'text/plain; charset=utf-8',...commonHeaders,...headers});
  res.end(content);
}

function requestLease(req,origin) {
  const name=cookieName(origin)+'=';
  const value=(req.headers.cookie||'').split(';').map(item=>item.trim()).find(item=>item.startsWith(name))?.slice(name.length);
  return tokenPattern.test(value||'')?value:null;
}

function cleanCookie(value) {
  return value.replace(/;\s*domain=[^;]*/ig,'');
}

function headersFor(source,excluded=[]) {
  const headers={...source};
  const connection=String(headers.connection||'').toLowerCase().split(',').map(item=>item.trim());
  for(const name of [...hopHeaders,...connection,...excluded]) delete headers[name];
  return headers;
}

function forward(req,port,origin,upgrade=false,extraUpstreamCookies=[]) {
  const url=new URL(origin);
  const headers=headersFor(req.headers,['x-hub-proxy-key','forwarded']);
  for(const name of Object.keys(headers)) if(name.startsWith('x-forwarded-')) delete headers[name];
  const names=[sessionName,testSessionName,'team_hub_session','__Host-team_hub_session'];
  const cookieMap=new Map();
  for(const item of (headers.cookie||'').split(';').map(v=>v.trim()).filter(Boolean)) {
    const idx=item.indexOf('=');
    const k=idx===-1?item:item.slice(0,idx);
    if(!names.includes(k)) cookieMap.set(k,item);
  }
  for(const raw of extraUpstreamCookies) {
    const pair=String(raw||'').split(';',1)[0].trim();
    const idx=pair.indexOf('=');
    if(idx>0) cookieMap.set(pair.slice(0,idx),pair);
  }
  headers.cookie=[...cookieMap.values()].join('; ');
  headers.host=url.host;
  headers['x-forwarded-proto']=url.protocol.slice(0,-1);
  if(upgrade) {
    headers.upgrade='websocket';
    headers.connection='Upgrade';
  }
  return request({hostname:'127.0.0.1',port,path:req.url,method:req.method,headers,agent:false});
}

function rangeOfPath(req) {
  if(!req.url?.startsWith('/')||req.url.startsWith('//')) return false;
  const route=req.url.split('?',1)[0];
  return !/[\\\x00-\x20]/.test(route)&&!/^\/(?:api\/setup|\.agentmesh)(?:\/|$)/i.test(route);
}

async function consume(req,res,id,origin) {
  if(req.headers.origin!==origin||Number(req.headers['content-length'])>128) {
    return response(res,403,'请回到 AgentMesh 后重新打开智能体。');
  }
  let ticket='';
  req.setEncoding('utf8');
  for await(const chunk of req) {
    ticket+=chunk;
    if(ticket.length>128) return response(res,400,'无效的登录票据。');
  }
  if(!tokenPattern.test(ticket)) return response(res,400,'无效的登录票据。');
  const lease=nonce();
  const row=await claimLaunch(id,ticket,lease);
  if(!row) return response(res,401,'登录票据已使用或过期，请回到 AgentMesh 后重新打开。');
  const auth=await signIn(row.upstream_port,origin,unseal(id,'login',row.login_secret));
  const secure=origin.startsWith('https:')?'; Secure':'';
  response(res,204,'',{'set-cookie':[cookieName(origin)+'='+lease+'; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200'+secure,
    ...auth.cookies.map(cleanCookie)]});
}

async function consumeDirectLogin(req,res,id,origin) {
  if(req.headers.origin!==origin||Number(req.headers['content-length'])>512) {
    return response(res,403,'请求来源无效。');
  }
  const bucket=failBucketKey(id,req);
  if(isDirectRateLimited(bucket)) {
    return response(res,429,'尝试次数过多，请 10 分钟后再试。');
  }
  let raw='';
  req.setEncoding('utf8');
  for await(const chunk of req) {
    raw+=chunk;
    if(raw.length>512) return response(res,400,'请求体过大。');
  }
  let suppliedKey='';
  try {
    const parsed=JSON.parse(raw||'{}');
    suppliedKey=typeof parsed?.key==='string'?parsed.key.trim():'';
  } catch {
    return response(res,400,'请求格式无效。');
  }
  if(!suppliedKey) return response(res,400,'请输入独立登录 Key。');
  const row=await verifyDirectLoginKey(id,suppliedKey);
  if(!row) {
    recordDirectFailure(bucket);
    const enabled=await canDirectLogin(id);
    if(!enabled) return response(res,403,'此智能体未开启独立直接登录，请通过 AgentMesh 打开。');
    return response(res,401,'独立登录 Key 不正确，请核对后重试。');
  }
  directFailures.delete(bucket);
  const auth=await signIn(row.upstream_port,origin,unseal(id,'login',row.login_secret),{
    trustBrowser:true,
    userAgent:req.headers['user-agent'],
  });
  const lease=nonce();
  await saveDirectLease(id,row.direct_login_key_hash,lease,row.owner_id);
  const secure=origin.startsWith('https:')?'; Secure':'';
  response(res,204,'',{'set-cookie':[cookieName(origin)+'='+lease+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+DIRECT_LEASE_SECONDS+secure,
    ...auth.cookies.map(cleanCookie)]});
}

function upstreamCookieHeader(req) {
  const names=[sessionName,testSessionName,'team_hub_session','__Host-team_hub_session'];
  return (req.headers.cookie||'').split(';').map(item=>item.trim())
    .filter(item=>item&&!names.includes(item.split('=',1)[0])).join('; ');
}

function hasTrustCookie(req) {
  return (req.headers.cookie||'').split(';').some(item=>item.trim().startsWith(trustCookieName+'='));
}

async function maybeUpgradeDirectTrust(req,id,origin,lease,access) {
  if(access.mode!=='direct'||req.method!=='GET') return {extraSetCookies:[],upstreamCookies:[]};
  const route=req.url?.split('?',1)[0]||'';
  if(route==='/api/auth/logout'||String(req.headers.accept||'').includes('text/event-stream')) {
    return {extraSetCookies:[],upstreamCookies:[]};
  }
  const needTrust=origin.startsWith('https:')&&!hasTrustCookie(req);
  const needRenew=shouldRenewDirectLease(access.expires_at);
  if(!needTrust&&!needRenew) return {extraSetCookies:[],upstreamCookies:[]};
  const cdKey=id+':'+lease;
  const now=Date.now();
  if((trustUpgradeCooldown.get(cdKey)||0)>now) return {extraSetCookies:[],upstreamCookies:[]};
  trustUpgradeCooldown.set(cdKey,now+TRUST_UPGRADE_COOLDOWN_MS);
  if(trustUpgradeCooldown.size>500) {
    for(const [k,exp] of trustUpgradeCooldown) if(exp<=now) trustUpgradeCooldown.delete(k);
  }
  const extraSetCookies=[];
  const upstreamCookies=[];
  const secure=origin.startsWith('https:')?'; Secure':'';
  try {
    if(needTrust) {
      let granted=await grantTrustedBrowser(access.upstream_port,origin,upstreamCookieHeader(req),req.headers['user-agent']);
      if(!granted.ok&&access.login_secret) {
        const refreshed=await signIn(access.upstream_port,origin,unseal(id,'login',access.login_secret),{
          trustBrowser:true,
          userAgent:req.headers['user-agent'],
        }).catch(()=>null);
        if(refreshed?.cookies?.length) granted={ok:true,cookies:refreshed.cookies};
      }
      if(granted.ok) {
        const cleaned=granted.cookies.map(cleanCookie);
        extraSetCookies.push(...cleaned);
        upstreamCookies.push(...cleaned);
      }
    }
    if(needTrust||needRenew) {
      await touchDirectLease(id,lease).catch(()=>{});
      extraSetCookies.push(cookieName(origin)+'='+lease+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+DIRECT_LEASE_SECONDS+secure);
    }
  } catch { /* Non-fatal: normal request still proceeds. */ }
  return {extraSetCookies,upstreamCookies};
}

function serve(req,res,port,origin,ctx={}) {
  const isLogout=req.method==='POST'&&req.url?.split('?',1)[0]==='/api/auth/logout';
  const upstream=forward(req,port,origin,false,ctx.upstreamCookies||[]);
  upstream.on('response',async result=>{
    if(isLogout&&ctx.mode==='direct'&&ctx.lease) result.pause();
    const headers=headersFor(result.headers);
    const existingCookies=headers['set-cookie']
      ? (Array.isArray(headers['set-cookie'])?headers['set-cookie']:[headers['set-cookie']])
          .filter(value=>!new RegExp('^(?:'+sessionName+'|'+testSessionName+'|(?:__Host-)?team_hub_session)=','i').test(value)).map(cleanCookie)
      : [];
    if(ctx.extraSetCookies?.length&&!isLogout) {
      existingCookies.push(...ctx.extraSetCookies);
    }
    if(isLogout&&ctx.mode==='direct'&&ctx.lease) {
      await revokeDirectLease(ctx.id,ctx.lease).catch(()=>{});
      const secure=origin.startsWith('https:')?'; Secure':'';
      existingCookies.push(cookieName(origin)+'=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'+secure);
    }
    if(existingCookies.length) headers['set-cookie']=existingCookies;
    else delete headers['set-cookie'];
    if(result.statusCode>=300&&result.statusCode<400&&headers.location?.startsWith('http://127.0.0.1:'+port+'/')) {
      headers.location=origin+headers.location.slice(('http://127.0.0.1:'+port).length);
    }
    res.writeHead(result.statusCode,{...headers,'cache-control':'no-store'});
    result.on('error',error=>res.destroy(error));
    result.pipe(res);
  });
  upstream.on('error',error=>{
    if(!res.headersSent) response(res,502,'智能体暂时无法连接。');
    else res.destroy(error);
  });
  res.once('close',()=>upstream.destroy());
  req.pipe(upstream);
}

function accepts(req,origin,policy) {
  return origin.startsWith('https:')?policy.sameServer(req)&&policy.secure(req):policy.loopback(req);
}

function wantsHtmlNavigation(req) {
  if(req.method!=='GET') return false;
  const route=req.url?.split('?',1)[0]||'';
  if(route.startsWith('/api/')||route.startsWith('/integrations/')) return false;
  return route==='/'||String(req.headers.accept||'').includes('text/html');
}

export function mountAgentGateway(app,policy) {
  app.addHook('onRequest',async(request,reply)=>{
    const id=managedHost(policy.routeHost(request));
    if(!id) return;
    const origin=agentOrigin(id);
    if(!accepts(request,origin,policy)) return reply.code(426).send('智能体需要已验证的 HTTPS 入口。');
    reply.hijack();
    const req=request.raw;
    const res=reply.raw;
    try {
      const routePath=req.url?.split('?',1)[0]||'';
      if(routePath===launchPath&&req.method==='GET') return response(res,200,launchPage,{
        'content-type':'text/html; charset=utf-8',
        'content-security-policy':"default-src 'none'; script-src 'sha256-"+scriptHash+"'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      });
      if(routePath===launchPath&&req.method==='POST') return await consume(req,res,id,origin);
      if(routePath===directLoginPath&&req.method==='GET') {
        const direct=await canDirectLogin(id);
        if(!direct) return response(res,403,'此智能体未开启独立直接登录，请回到 AgentMesh 登录并打开。');
        return response(res,200,renderDirectLoginPage(direct.name),{
          'content-type':'text/html; charset=utf-8',
          'content-security-policy':"default-src 'none'; style-src 'sha256-"+directStyleHash+"'; script-src 'sha256-"+directScriptHash+"'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
        });
      }
      if(routePath===directLoginPath&&req.method==='POST') return await consumeDirectLogin(req,res,id,origin);
      if(routePath==='/.agentmesh/healthz'&&req.method==='GET') return response(res,200,'agentmesh-gateway');
      if(!rangeOfPath(req)) return response(res,404,'未找到此入口。');
      if(req.headers.origin&&req.headers.origin!==origin||!['GET','HEAD'].includes(req.method)&&req.headers.origin!==origin) {
        return response(res,403,'请求来源无效。');
      }
      const lease=requestLease(req,origin);
      const access=lease&&await activeAgent(id,lease);
      if(!access) {
        const direct=await canDirectLogin(id);
        if(direct) {
          if(wantsHtmlNavigation(req)) {
            res.writeHead(302,{location:directLoginPath,...commonHeaders});
            res.end();
            return;
          }
          return response(res,401,'请先通过独立登录页输入密钥登录此智能体。');
        }
        return response(res,401,'请回到 AgentMesh 登录并打开此智能体。');
      }
      const upgraded=await maybeUpgradeDirectTrust(req,id,origin,lease,access);
      serve(req,res,access.upstream_port,origin,{id,lease,mode:access.mode,...upgraded});
    } catch(error) {
      console.error('Managed agent gateway',error.code||error.name);
      if(!res.headersSent) response(res,502,'智能体暂时无法连接，请稍后重试。');
      else res.destroy();
    }
  });

  app.server.on('upgrade',async(req,socket,head)=>{
    socket.on('error',()=>socket.destroy());
    const id=managedHost(String(req.headers.host||'').toLowerCase());
    const origin=id&&agentOrigin(id);
    const rejected=()=>socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    try {
      if(!id||!accepts(req,origin,policy)||req.headers.origin!==origin||
        String(req.headers.upgrade).toLowerCase()!=='websocket'||!rangeOfPath(req)) return rejected();
      const lease=requestLease(req,origin);
      const access=lease&&await activeAgent(id,lease);
      if(!access) return rejected();
      const upstream=forward(req,access.upstream_port,origin,true);
      socket.once('close',()=>upstream.destroy());
      upstream.once('upgrade',(result,pipe,buffer)=>{
        const verify=setInterval(()=>{
          void activeAgent(id,lease).then(current=>{if(!current) socket.destroy();},()=>socket.destroy());
        },30000);
        socket.once('close',()=>{ clearInterval(verify);pipe.destroy(); });
        pipe.once('error',()=>socket.destroy());
        pipe.once('close',()=>socket.destroy());
        // Relay only the transport handshake. Never accept cookies from an upgrade response.
        const responseHeaders=headersFor(result.headers,['set-cookie']);
        socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'+
          Object.entries(responseHeaders).map(([key,value])=>key+': '+value).join('\r\n')+'\r\n\r\n');
        if(head.length) pipe.write(head);
        if(buffer.length) socket.write(buffer);
        pipe.pipe(socket).pipe(pipe);
      });
      upstream.once('error',()=>socket.destroy());
      upstream.once('response',result=>{result.resume();rejected();});
      upstream.end();
    } catch { if(!socket.destroyed) rejected(); }
  });
}

export function agentLoopbackIngress(app,port,proxyKey) {
  if(!Number.isInteger(port)||port<1||port>65535||!proxyKey) throw new Error('Invalid agent loopback ingress settings');
  function identify(req) {
    if(!managedHost(String(req.headers.host||'').toLowerCase())) return false;
    req.headers['x-forwarded-proto']='https';
    req.headers['x-hub-proxy-key']=proxyKey;
    return true;
  }
  // The host's HTTPS proxy can use this dedicated upstream without storing the
  // Hub secret. Keep the original public Host and restrict dispatch to agent hosts.
  const server=createServer({requestTimeout:100000},(req,res)=>{
    if(!identify(req)) return response(res,404,'未找到此入口。');
    app.server.emit('request',req,res);
  });
  server.on('upgrade',(req,socket,head)=>{
    if(!identify(req)) return socket.destroy();
    app.server.emit('upgrade',req,socket,head);
  });
  const connections=new Set();
  server.on('connection',socket=>{
    connections.add(socket);
    socket.once('close',()=>connections.delete(socket));
  });
  app.addHook('onClose',async()=>{
    for(const socket of connections) socket.destroy();
    if(server.listening) await new Promise(resolve=>server.close(resolve));
  });
  return async()=>{
    server.listen(port,'127.0.0.1');
    await once(server,'listening');
  };
}
