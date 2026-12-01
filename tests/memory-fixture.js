// Test-only protocol double. No external services or live data.
import http from 'node:http';
const entries=new Map();
const operations=new Map();
const counters={retain:0,recall:0,delete:0};
const server=http.createServer(async(req,res)=>{
  const answer=(status,body)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body));};
  if(req.url==='/health')return answer(200,{status:'healthy'});
  if(req.url==='/fixture-state')return answer(200,{...counters,banks:entries.size});
  if(req.url==='/v1/default/banks?limit=1')return answer(200,{banks:[...entries.keys()].slice(0,1)});
  const match=req.url.match(/^\/v1\/default\/banks\/(hub-v[12]-(?:source|task)-[a-f0-9-]+)(.*)$/);
  if(!match)return answer(404,{});
  const [,bank,suffix]=match;
  const found=entries.get(bank);
  if(req.method==='GET'&&suffix.startsWith('/operations/')) {
    const operation=suffix.split('/').at(-1);
    if(operations.get(operation)!==bank)return answer(404,{});
    return answer(200,{status:'completed',id:operation});
  }
  if(req.method==='POST'&&suffix==='/memories') {
    let raw='';for await(const chunk of req)raw+=chunk;
    const input=JSON.parse(raw);
    if(!input.async||!input.operation_id||input.items.length!==1)return answer(400,{});
    const documents=found??new Map();
    const item=input.items[0];
    if(bank.startsWith('hub-v2-task-')&&!item.tags?.includes('agentmesh-source:'+item.document_id))return answer(400,{});
    if(!operations.has(input.operation_id))counters.retain++;
    operations.set(input.operation_id,bank);
    documents.set(item.document_id,item);
    entries.set(bank,documents);
    return answer(200,{operation_id:input.operation_id});
  }
  if(req.method==='POST'&&suffix==='/memories/recall') {
    counters.recall++;
    let raw='';for await(const chunk of req)raw+=chunk;
    const {tags,tags_match}=JSON.parse(raw);
    const docs=[...(found?.values()??[])];
    const matched=bank.startsWith('hub-v2-task-')?
      docs.filter(item=>tags_match==='all_strict'&&tags?.length&&tags.every(tag=>item.tags.includes(tag))):docs;
    return answer(200,{results:matched.map(item=>({text:'synthetic match',document_id:item.document_id,tags:item.tags}))});
  }
  if(req.method==='DELETE'&&suffix.startsWith('/documents/')){
    const id=suffix.split('/').at(-1);
    if(!found?.delete(id))return answer(404,{});
    counters.delete++;return answer(200,{});
  }
  if(req.method==='DELETE'&&suffix===''&&bank.startsWith('hub-v1-source-')) {
    counters.delete++;entries.delete(bank);return answer(200,{});
  }
  return answer(404,{});
});
server.listen(18910,'127.0.0.1',()=>console.log('Synthetic memory fixture ready'));
