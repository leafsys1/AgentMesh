import {useState,type ReactNode} from 'react';
import {ActionForm,Badge,chineseDate,Empty,ErrorMessage,Field,Link,Loading,today,useData,write,type Identity,type Row} from './core';
import {CopyMarkdown,MarkdownDocument,reportMarkdown,taskLogMarkdown} from './markdown-document';
import {LogPager,ReadingHeader,ReaderSplit,type LogPagination} from './reading-workspace';

export function TaskLogsPage({me,tabs}:{me:Identity;tabs:ReactNode}) {
  const server=useData('/daily-date');
  const [day,setDay]=useState(''),[task,setTask]=useState(''),[page,setPage]=useState(1);
  const [archive,setArchive]=useState(false),[remove,setRemove]=useState<Row|null>(null);
  const date=day||server.data?.day||today();
  const query=new URLSearchParams({day:date,page:String(page),...(task?{task_id:task}:{})});
  const log=useData<{tasks:Row[];entries:Row[];pagination:LogPagination}>('/task-logs?'+query);
  const old=useData<{reports:Row[]}>('/reports?archive=1&day='+encodeURIComponent(date),archive);
  const [current,setCurrent]=useState('');
  const changePage=(next:number)=>{setPage(next);setCurrent('');};
  const entries=log.data?.entries||[];
  const row=entries.find(entry=>entry.id===current)||entries[0];
  const source=row?taskLogMarkdown(row,chineseDate(row.created_at,true)):'';
  return <><ReadingHeader controls={<div className="filters">
      {tabs}
      <Field label="日期"><input type="date" value={date} onChange={event=>{setDay(event.target.value);setTask('');changePage(1);}}/></Field>
      <Field label="任务"><select aria-label="筛选任务" value={task} onChange={event=>{setTask(event.target.value);changePage(1);}}>
        <option value="">当日所有授权任务</option>
        {task&&!log.data?.tasks.some(row=>row.id===task)&&<option value={task}>已选任务</option>}
        {log.data?.tasks.map(row=><option key={row.id} value={row.id}>TASK-{row.number} · {row.title}</option>)}
      </select></Field>
    </div>} actions={<LogPager pagination={log.data?.pagination} busy={log.isFetching} onPage={changePage}/>}/>
    <ErrorMessage error={log.error}/>
    <ReaderSplit key={query.toString()} label="上报明细" entries={entries.map(entry=>({
      id:entry.id,title:entry.body.stage,meta:chineseDate(entry.created_at,true)+' · TASK-'+entry.number+' · '+entry.author_name,
    }))} active={row?.id} onSelect={setCurrent} emptyTitle="当日暂无上报记录">
      {log.isPending?<Loading/>:row?<article key={row.id}>
        <header className="reading-document-head">
          <div><h2>{row.body.stage} <Badge value={row.body.reported_state}/></h2>
            <small className="sub">{chineseDate(row.created_at,true)} · {row.author_name} · TASK-{row.number}</small></div>
          <div className="row-actions"><Link className="button small" to={'/tasks/'+row.task_id+'?tab=progress'}>打开任务</Link>
            <CopyMarkdown source={source}/></div>
        </header>
        <MarkdownDocument source={source}/>
        {row.original_text&&<details className="report-footer"><summary>查看上报原文</summary>
          <MarkdownDocument source={taskLogMarkdown({...row,body:{...row.body,...row.original_text}},chineseDate(row.created_at,true))}/>
        </details>}
      </article>:null}
    </ReaderSplit>
    <details className="panel daily-log" onToggle={event=>setArchive(event.currentTarget.open)}>
      <summary>旧版自动草稿归档</summary>
      <ErrorMessage error={old.error}/>
      {old.isLoading?<Loading/>:old.data?.reports.length?
        old.data.reports.map(row=><article className="summary" key={row.id}>
          <div className="row-actions"><strong>{row.day} · {row.project_id?'团队':'个人'}日报 v{row.revision}</strong>
            {row.member_id===me.member.id&&<button className="button small danger" onClick={()=>setRemove(row)}>删除</button>}</div>
          <details><summary>查看归档正文</summary>{row.body?<><CopyMarkdown source={reportMarkdown(row)}/><MarkdownDocument source={reportMarkdown(row)}/></>:<p>没有归档正文</p>}</details>
        </article>):<Empty title="所选日期暂无旧草稿"/>}
    </details>
    {remove&&<ActionForm title="删除旧版日报草稿" label="确认删除" close={()=>setRemove(null)}
      action={(_,key)=>write('/reports/'+remove.id+'/delete',{expected_body:remove.state==='withdrawn'?undefined:remove.body},'POST',key)}>
      <p>确认删除 {remove.day} 的 v{remove.revision} 草稿。任务上报记录仍可在上方查看。</p>
    </ActionForm>}
  </>;
}
