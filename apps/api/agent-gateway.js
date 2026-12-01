import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { agentOrigin, activeAgent, claimLaunch, managedHost, nonce, unseal } from '../../packages/domain/agents.js';
import { signIn } from '../../packages/domain/agent-runtime.js';

const sessionName='__Host-agentmesh-instance';
const testSessionName='agentmesh-instance-local';
const tokenPattern=/^[\w-]{43}$/;
const launchPath='/.agentmesh/launch';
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

function forward(req,port,origin,upgrade=false) {
  const url=new URL(origin);
  const headers=headersFor(req.headers,['x-hub-proxy-key','forwarded']);
  for(const name of Object.keys(headers)) if(name.startsWith('x-forwarded-')) delete headers[name];
  const names=[sessionName,testSessionName,'team_hub_session','__Host-team_hub_session'];
  headers.cookie=(headers.cookie||'').split(';').map(item=>item.trim())
    .filter(item=>!names.includes(item.split('=',1)[0])).join('; ');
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

function serve(req,res,port,origin) {
  const upstream=forward(req,port,origin);
  upstream.on('response',result=>{
    const headers=headersFor(result.headers);
    if(headers['set-cookie']) headers['set-cookie']=headers['set-cookie']
      .filter(value=>!new RegExp('^(?:'+sessionName+'|'+testSessionName+'|(?:__Host-)?team_hub_session)=','i').test(value)).map(cleanCookie);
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
      if(req.url===launchPath&&req.method==='GET') return response(res,200,launchPage,{
        'content-type':'text/html; charset=utf-8',
        'content-security-policy':"default-src 'none'; script-src 'sha256-"+scriptHash+"'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      });
      if(req.url===launchPath&&req.method==='POST') return await consume(req,res,id,origin);
      if(req.url==='/.agentmesh/healthz'&&req.method==='GET') return response(res,200,'agentmesh-gateway');
      if(!rangeOfPath(req)) return response(res,404,'未找到此入口。');
      if(req.headers.origin&&req.headers.origin!==origin||!['GET','HEAD'].includes(req.method)&&req.headers.origin!==origin) {
        return response(res,403,'请求来源无效。');
      }
      const lease=requestLease(req,origin);
      const access=lease&&await activeAgent(id,lease);
      if(!access) return response(res,401,'请回到 AgentMesh 登录并打开此智能体。');
      serve(req,res,access.upstream_port,origin);
    } catch(error) {
      console.error('Managed agent gateway',error.code||error.name);
      if(!res.headersSent) response(res,502,'智能体暂时无法连接，请回到 AgentMesh 后重试。');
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
