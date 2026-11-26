import {useEffect,useRef} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {useData,type Row} from './core';

export function useDailyRuns(kind:'report'|'knowledge') {
  const runs=useData<{runs:Row[]}>('/daily-runs/'+kind);
  const cache=useQueryClient();
  const pending=runs.data?.runs.some(item=>['pending','working','retry'].includes(item.state))??false;
  const previous=useRef(false);
  useEffect(()=>{
    if(previous.current&&!pending)void cache.invalidateQueries({queryKey:['hub'],predicate:query=>{
      const path=String(query.queryKey[1]);
      return path==='/notifications'||(kind==='report'?path==='/reports':path.startsWith('/knowledge'));
    }});
    previous.current=pending;
  },[pending,cache,kind]);
  useEffect(()=>{
    if(!pending)return;
    const timer=window.setInterval(()=>void runs.refetch(),3000);
    return ()=>window.clearInterval(timer);
  },[pending,runs.refetch]);
  return {runs};
}
