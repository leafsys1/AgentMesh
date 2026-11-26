// Test-only protocol double. No external services or live data.
import http from 'node:http';
const entries=new Map();
const counters={retain:0,recall:0,delete:0};
const server=http.createServer(async(req,res)=>{
  const answer=(status,body)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body));};
  if(req.url==='/health')return answer(200,{status:'healthy'});
  if(req.url==='/fixture-state')return answer(200,{...counters,banks:entries.size});
  const match=req.url.match(/^\/v1\/default\/banks\/(hub-v1-source-[a-f0-9-]+)(.*)$/);
  if(!match)return answer(404,{});
  const [,bank,suffix]=match;
  const found=entries.get(bank);
  if(req.method==='GET'&&suffix.startsWith('/operations/')) {
    if(!found||found.operation!==suffix.split('/').at(-1))return answer(404,{});
    return answer(200,{status:'completed',id:found.operation});
  }
  if(req.method==='POST'&&suffix==='/memories') {
    let raw='';for await(const chunk of req)raw+=chunk;
    const input=JSON.parse(raw);
    if(!input.async||!input.operation_id||input.items.length!==1)return answer(400,{});
    if(!found)counters.retain++;
    entries.set(bank,{operation:input.operation_id,id:input.items[0].document_id});
    return answer(200,{operation_id:input.operation_id});
  }
  if(req.method==='POST'&&suffix==='/memories/recall') {
    counters.recall++;
    return answer(200,{results:found?[{text:'synthetic match',document_id:found.id}]:[]});
  }
  if(req.method==='DELETE'&&suffix==='') {
    counters.delete++;entries.delete(bank);return answer(200,{});
  }
  return answer(404,{});
});
server.listen(18910,'127.0.0.1',()=>console.log('Synthetic memory fixture ready'));
