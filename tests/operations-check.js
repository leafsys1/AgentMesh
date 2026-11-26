import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
const origin='http://127.0.0.1:18889';
const headers={'x-workspace-request':'1','content-type':'application/json'};
let cookie;
async function get(path) {
  const res=await fetch(origin+'/api/v1'+path,{headers:{...headers,cookie}});
  assert.equal(res.status,200,path);return res.json();
}
async function post(path,data,key=true){
  const res=await fetch(origin+'/api/v1'+path,{method:'POST',headers:{...headers,cookie:cookie||''},
    body:JSON.stringify(key?{...data,client_request_id:randomUUID()}:data)});
  if(path==='/login')cookie=res.headers.get('set-cookie').split(';')[0];
  return {status:res.status,data:await res.json()};
}
await post('/login',{id:'admin',password:(await readFile(process.env.HUB_TEST_PASSWORD_FILE,'utf8')).trim()},false);
const {projects}=await get('/projects');
const shared=projects.find(p=>!p.personal);
const year=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const sharedReport=await post('/reports/generate',{project_id:shared.id,day:year});
assert.equal(sharedReport.status,200);
const publicReport=(await get('/reports')).reports.find(item=>item.id===sharedReport.data.report.id);
assert(publicReport?.body.includes('团队日报'));
assert(!publicReport.body.includes('合成记忆验证'));
const privateReport=await post('/reports/generate',{day:'2020-01-01'});
assert.equal(privateReport.status,200);
const p=(await get('/reports')).reports.find(item=>item.id===privateReport.data.report.id);
assert.match(p.body,/本时段未收到任务更新/);
await post('/reports/'+p.id+'/edit',{body:'保留人工草稿'});
const next=await post('/reports/generate',{day:'2020-01-01'});
assert.equal(next.status,200);
assert.notEqual(next.data.report.id,p.id);
const old=(await get('/reports')).reports.find(item=>item.id===p.id);
assert.equal(old.body,'保留人工草稿');
const task=(await get('/tasks?limit=20')).items.find(t=>t.project_id===shared.id&&t.visibility==='project');
assert(task);
const made=await post('/resources',{label:'QA '+randomUUID(),node:'合成 NPU 节点',cards:['0','1','2']});
const reservation={task_id:task.id,resource_id:made.data.resource.id,cards:['0','1'],
  start_at:new Date(Date.now()+3600000).toISOString(),end_at:new Date(Date.now()+7200000).toISOString()};
const pair=await Promise.all([post('/reservations',reservation),post('/reservations',{...reservation,cards:['1','2']})]);
assert.deepEqual(pair.map(item=>item.status).sort(),[200,409]);
const ok=pair.find(item=>item.status===200);
assert.equal((await post('/reservations/'+ok.data.reservation.id+'/release',{evidence:'合成环境已核对两张卡释放'})).status,200);
assert.equal((await post('/reservations',reservation)).status,200);
console.log('PASS report audience, deterministic empty report, preserved edited draft, atomic multi-card reservation and manual release');
const timings=await Promise.all(Array.from({length:30},async()=>{
  const start=performance.now();
  const rows=await get('/tasks?limit=20');
  assert(rows.items.length);
  return performance.now()-start;
}));
timings.sort((a,b)=>a-b);
console.log('QA localhost 30 concurrent authorized GET /tasks?limit=20 (one principal, no model), p50='+timings[14].toFixed(1)+'ms; p95='+timings[28].toFixed(1)+'ms, errors=0');
await post('/logout',{},false);
