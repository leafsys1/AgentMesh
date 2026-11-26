const responseError=code=>Object.assign(new Error(code),{code});

export async function recallWorkMemory(config,memberId,{query,taskId,client}={}) {
  let url;
  try {url=new URL(config?.recall_url);} catch {throw responseError('MEMORY_INVALID_URL');}
  if(url.username||url.password||url.search||url.hash||url.pathname!=='/api/v1/memory/recall'||
    (url.protocol!=='https:'&&!(url.protocol==='http:'&&url.hostname==='127.0.0.1'))) {
    throw responseError('MEMORY_INVALID_URL');
  }
  if(!/^hub_[A-Za-z\d_-]{43}$/.test(config.token??'')) throw responseError('MEMORY_INVALID_TOKEN');
  const response=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+config.token,
    'content-type':'application/json','x-hub-memory-member':memberId,
    ...(['codex','dsh','zcode'].includes(client)?{'x-agentmesh-client':client+'/agentmesh-resume'}:{})},
    redirect:'error',signal:AbortSignal.timeout(8000),
    body:JSON.stringify({query,scope_selector:'authorized',limit:3,...(taskId?{task_id:taskId}:{})})});
  if(!response.ok) throw responseError('MEMORY_HTTP_'+response.status);
  const payload=await response.json();
  const data=payload.data;
  if(payload.schema_version!==1||data?.member_id!==memberId||!Array.isArray(data.items)) {
    throw responseError('MEMORY_INVALID_RESPONSE');
  }
  return data;
}
