import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer,request} from 'node:http';
import Fastify from 'fastify';

const agentId='00000000-0000-0000-0000-000000000000';
const host='agent-'+agentId+'.fixtures.example:8899';
const proxyKey='synthetic-agent-loopback-test-key';
const hostOf=req=>String(req.headers.host||'').toLowerCase();

function get(port,path,headers={}) {
  return new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port,path,headers},res=>{
      let body='';
      res.on('data',chunk=>{body+=chunk;});
      res.on('end',()=>resolve([res.statusCode,body]));
    });
    req.on('error',reject);
    req.end();
  });
}

test('dedicated agent loopback ingress forwards only agent hosts and preserves the login gate',async t=>{
  process.env.HUB_AGENT_DIR='/tmp';
  delete process.env.HUB_AGENT_LOOPBACK_HTTP;
  process.env.HUB_AGENT_PUBLIC_SUFFIX='fixtures.example:8899';
  process.env.HUB_AGENT_SECRET='synthetic-agent-loopback-encryption-key';
  const {agentLoopbackIngress,mountAgentGateway}=await import('../apps/api/agent-gateway.js');
  const reserved=createServer();
  reserved.listen(0,'127.0.0.1');
  await once(reserved,'listening');
  const port=reserved.address().port;
  await new Promise(resolve=>reserved.close(resolve));

  const app=Fastify();
  mountAgentGateway(app,{
    routeHost:hostOf,
    sameServer:req=>req.socket.remoteAddress==='127.0.0.1',
    secure:req=>req.headers['x-hub-proxy-key']===proxyKey&&req.headers['x-forwarded-proto']==='https',
  });
  app.get('/healthz',()=>({ok:true}));
  const start=agentLoopbackIngress(app,port,proxyKey);
  t.after(()=>app.close());
  await app.listen({host:'127.0.0.1',port:0});
  await start();
  const ordinary=app.server.address().port;
  assert.equal((await get(ordinary,'/.agentmesh/healthz',{host}))[0],426);
  assert.deepEqual(await get(port,'/.agentmesh/healthz',{host}),[200,'agentmesh-gateway']);
  assert.equal((await get(port,'/healthz',{host:'fixtures.example:8899'}))[0],404);
  assert.equal((await get(port,'/',{host}))[0],401);
  const [launchStatus,html]=await get(port,'/.agentmesh/launch',{host});
  assert.equal(launchStatus,200);
  assert.match(html,/正在连接智能体/);
  const [upgradeStatus]=await get(port,'/integrations/dsh/ws',{host,origin:'https://'+host,
    connection:'Upgrade',upgrade:'websocket','sec-websocket-key':'dGhlIHNhbXBsZSBub25jZQ==','sec-websocket-version':'13'});
  assert.equal(upgradeStatus,403);
});
