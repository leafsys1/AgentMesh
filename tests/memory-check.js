import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
const origin='http://127.0.0.1:18889';
const h={'x-workspace-request':'1','content-type':'application/json'};
let cookie;
async function api(route,body,withId=false){
  const response=await fetch(origin+'/api/v1'+route,{headers:{...h,cookie:cookie||''},method:body?'POST':'GET',
    ...(body?{body:JSON.stringify(withId?{...body,client_request_id:randomUUID()}:body)}:{})});
  const output=await response.json();
  assert.equal(response.status,200,route+': '+JSON.stringify(output.error||{}));
  if(route==='/login')cookie=response.headers.get('set-cookie').split(';')[0];
  return output;
}
const password=(await readFile(process.env.HUB_TEST_PASSWORD_FILE,'utf8')).trim();
await api('/login',{id:'admin',password});
const {projects}=await api('/projects');
const project=projects.find(p=>p.personal);
const {task}=await api('/tasks',{project_id:project.id,title:'合成记忆验证',goal:'验证授权源进入后台索引',
  acceptance:['仅通过隔离协议夹具测试'],visibility:'private',sharing_intent:'user_confirmed'},true);
const {binding}=await api('/bindings',{task_id:task.id,share_policy:{level:'task_summary',allow_memory_derivation:true},
  user_confirmation:{confirmed:true,method:'native_conversation',policy_version:'1.1'}},true);
const {run}=await api('/tasks/'+task.id+'/claims',{binding_id:binding.id,expected_version:task.version},true);
await api('/runs/'+run.id+'/checkpoints',{epoch:run.epoch,binding_id:binding.id,checkpoint:{
  kind:'turn_end',stage:'内存测试',summary:'合成记忆 '+task.id}},true);
const deadline=Date.now()+90000;
let row;
while(Date.now()<deadline) {
  row=(await api('/knowledge')).items.find(item=>item.task_id===task.id&&item.kind==='memory');
  if(row?.index_state==='indexed')break;
  await sleep(1300);
}
assert.equal(row?.index_state,'indexed');
const memoryToken=await api('/tokens',{scope:'memory',label:'Synthetic memory smoke',days:1});
const recalled=await fetch(origin+'/v1/default/banks/personal/memories/recall',{method:'POST',headers:{...h,authorization:'Bearer '+memoryToken.token},
  body:JSON.stringify({query:'合成记忆 '+task.id,budget:'low',max_tokens:300})});
assert.equal(recalled.status,200);
assert((await recalled.json()).results.some(result=>result.document_id===row.id));
await api('/bindings/'+binding.id+'/revoke',{expected_generation:binding.generation},true);
const blocked=await api('/knowledge/search?q='+encodeURIComponent('合成记忆 '+task.id));
assert(!blocked.items.some(item=>item.id===row.id));
for(let i=0;i<15;i++){
  if((await (await fetch('http://127.0.0.1:18910/fixture-state')).json()).delete>0)break;
  await sleep(1200);
}
const counter=await (await fetch('http://127.0.0.1:18910/fixture-state')).json();
assert(counter.retain>0&&counter.recall>0&&counter.delete>0);
console.log('PASS synthetic Hindsight protocol: scoped token recall, retained source checkpoint, outbox completed, immediate visibility revoke, asynchronous index deletion');
