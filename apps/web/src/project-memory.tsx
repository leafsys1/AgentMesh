import {useState,type ReactNode} from 'react';
import {chineseDate,Empty,ErrorMessage,Field,Link,Loading,useData,type Identity,type Row} from './core';
import {ReaderSplit,ReadingHeader,ReadingPager,ReadingTabs} from './reading-workspace';

const types=[['world','世界事实'],['experience','经历'],['observation','观察']] as const;
type MemoryType=(typeof types)[number][0];

function MemorySource({row}:{row:Row}){
  const [type,setType]=useState<MemoryType>('world'),[page,setPage]=useState(1);
  const data=useData<{units:Row[];has_next:boolean}>('/project-memory/'+row.id+'/units?type='+type+'&page='+page);
  return <article>
    <header className="reading-document-head">
      <div><h2>{row.title}</h2>
        <p className="muted">{row.author_name}（{row.member_id}） · {chineseDate(row.created_at,true)}</p>
        <Link to={'/tasks/'+row.task_id+'?tab=progress'}>TASK-{row.task_number} · {row.task_title}</Link>
      </div>
      <ReadingTabs label="记忆类型" tabs={types} value={type} onChange={next=>{setType(next);setPage(1);}}/>
    </header>
    <ErrorMessage error={data.error}/>
    {data.isPending?<Loading/>:data.data?.units.length?data.data.units.map(unit=>
      <article className="summary" key={unit.id}>{unit.mentioned_at&&<small>{chineseDate(unit.mentioned_at,true)}</small>}
        <p className="body-text">{unit.text}</p></article>):!data.error&&<Empty title="这个来源暂无此类记忆"/>}
    <ReadingPager previous={page>1?()=>setPage(page-1):undefined} next={data.data?.has_next?()=>setPage(page+1):undefined}/>
    {row.hindsight_bank&&<details className="section-separator"><summary>Hindsight 记忆库</summary><p className="mono">{row.hindsight_bank}</p></details>}
  </article>;
}

export function ProjectMemoryPage({me,tabs}:{me:Identity;tabs:ReactNode}){
  const projects=me.projects.filter(row=>!row.personal);
  const [project,setProject]=useState(projects[0]?.id||''),[task,setTask]=useState(''),[current,setCurrent]=useState('');
  const [history,setHistory]=useState<string[]>([]);
  const before=history.at(-1);
  const search=new URLSearchParams({project_id:project,...(task?{task_id:task}:{}),...(before?{before}:{})});
  const list=useData<{sources:Row[];next_cursor:string|null}>('/project-memory?'+search,Boolean(project));
  const tasks=useData<{items:Row[]}>('/tasks?'+new URLSearchParams({project_id:project,limit:'50'}),Boolean(project));
  const sources=list.data?.sources||[];
  const row=sources.find(item=>item.id===current)||sources[0];
  const next=list.data?.next_cursor;
  const reset=()=>{setCurrent('');setHistory([]);};
  return <>
    <ReadingHeader controls={<div className="filters">
      {tabs}
      <Field label="项目"><select value={project} onChange={e=>{setProject(e.target.value);setTask('');reset();}}>
        {!projects.length&&<option value="">暂无授权项目</option>}
        {projects.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
      </select></Field>
      {project&&<Field label="任务"><select value={task} onChange={e=>{setTask(e.target.value);reset();}}>
        <option value="">全部授权任务</option>
        {tasks.data?.items.map(item=><option key={item.id} value={item.id}>TASK-{item.number} · {item.title}</option>)}
      </select></Field>}
    </div>}/>
    <ErrorMessage error={list.error||tasks.error}/>
    <ReaderSplit label="记忆来源" entries={sources.map(item=>({id:item.id,title:item.title,
      meta:'TASK-'+item.task_number+' · '+item.author_name+' · '+chineseDate(item.created_at,true)}))}
      active={row?.id} onSelect={setCurrent} emptyTitle="暂无可查看的项目记忆"
      footer={<ReadingPager previous={history.length?()=>{setHistory(history.slice(0,-1));setCurrent('');}:undefined}
        next={next?()=>{setHistory([...history,next]);setCurrent('');}:undefined}/>}>
      {project&&list.isPending?<Loading/>:row?<MemorySource key={row.id} row={row}/>:null}
    </ReaderSplit>
  </>;
}
