import {useEffect,useState,type ReactNode} from 'react';
import {ReaderSplit,ReadingHeader,ReadingPager} from './reading-workspace';
import {useQueryClient} from '@tanstack/react-query';
import {ActionForm,ApiError,Empty,ErrorMessage,Field,Icon,Link,Loading,Panel,api,bytes,chineseDate,go,uid,useData,val,write,type Identity} from './core';
import {MarkdownDocument} from './markdown-document';
import fields from '../../../packages/contracts/result-fields.json';
import './results-page.css';

type SourceKind='task'|'upload'|'github';
type State='draft'|'queued'|'working'|'ready'|'failed';
type Card={id:string;member_id:string;project_name:string;testers:string;source_kind:SourceKind;state:State;updated_at:string;
  organization_visible:boolean;organization_share_available:boolean};
type ResultFile={id:string;position:number;filename:string;bytes:number;uploaded:boolean};
type Source={label:string;kind:'checkpoint'|'artifact'|'github'|'upload';id?:string;status:string;revision?:string};
type Content={summary:string;tables:string;document:string;environment:Record<string,string>};
type Result=Card&{version:number;content:Content;files:ResultFile[];sources:Source[];task_id?:string;task_number?:string;github_url?:string;error?:string};
const sourceNames={task:'任务智能整理',upload:'上传文件',github:'GitHub 提取'};
const states={draft:'待整理',queued:'等待整理',working:'Hermes 正在整理',ready:'已整理',failed:'整理失败'};
const sourceStatus:Record<string,string>={
  extracted:'已提取',partial:'已提取部分内容',empty:'未提取到文本',missing:'待上传',unsupported:'格式暂无法提取',
  failed:'提取失败',too_large:'超出提取大小',sensitive:'含疑似凭据，已跳过',reference_only:'引用记录',
  unavailable:'链接不可读取',extractor_unavailable:'提取工具未配置',omitted:'超出本次整理范围',
};
const errors:Record<string,string>={
  RESULT_NO_READABLE_DATA:'资料里没有可供整理的内容。可查看来源状态、下载原件或手动补充。',
  RESULT_SOURCE_CHANGED:'整理期间来源权限或状态发生变化，请核对后重试。',
  HERMES_NOT_CONFIGURED:'后台尚未配置 Hermes 智能整理。',
  HERMES_TIMEOUT:'Hermes 整理超时，请稍后重试。',
  HERMES_INVALID_JSON:'Hermes 返回格式无效，请重试。',
};
export const resultsTabPath='/task-logs';
const basePath='/results/';

function StateLabel({state}:{state:State}){
  const color={ready:'done',failed:'blocked',working:'working',queued:'pending',draft:'draft'}[state];
  return <span className={'badge b-'+color}><span className="dot"/>{states[state]}</span>;
}

function ResultVisibility({card}:{card:Card}){
  const visible=card.organization_visible&&card.organization_share_available;
  const label=visible?'组织可见':card.organization_visible?'共享已暂停':'仅自己可见';
  return <span className={'badge '+(visible?'b-active':'b-draft')}><Icon name={visible?'people':'lock'}/>{label}</span>;
}

function VisibilityForm({card,close}:{card:Result;close:()=>void}){
  return <ActionForm title="成果可见范围" close={close} action={(input,key)=>write(basePath+card.id+'/visibility',{
    expected_version:card.version,organization_visible:val(input,'scope')==='organization',
  },'PATCH',key)}>
    <Field label="可见范围" hint="组织成员可以阅读成果内容。来源链接与原件下载仅创建者可在此成果中使用。">
      <select name="scope" defaultValue={card.organization_visible&&card.organization_share_available?'organization':'private'}>
        <option value="private">仅自己可见</option>
        <option value="organization" disabled={!card.organization_share_available}>组织可见</option>
      </select>
    </Field>
    {!card.organization_share_available&&<p className="muted">完成成果整理并确认来源对组织开放后，可设置为组织可见。</p>}
  </ActionForm>;
}

async function uploadResult(id:string,file:ResultFile,content:File){
  if(content.name!==file.filename||content.size!==file.bytes)throw new Error('请选择与登记名称和大小一致的附件。');
  const response=await fetch('/api/v1'+basePath+id+'/files/'+file.id,{method:'PUT',
    headers:{'content-type':'application/octet-stream','x-workspace-request':'1'},body:content});
  if(!response.ok){
    const data=await response.json().catch(()=>null);
    throw new ApiError(data?.error?.message||'附件上传失败，请重试',response.status,data?.error);
  }
}

export function CreateResult({me,close,onCreated}:{me:Identity;close:()=>void;onCreated?:(id:string)=>void}){
  const [kind,setKind]=useState<SourceKind>('task'),[files,setFiles]=useState<File[]>([]);
  const [fileKey,setFileKey]=useState(''),[term,setTerm]=useState(''),[choice,setChoice]=useState('');
  const tasks=useData<{items:{id:string;number:string;title:string}[]}>('/tasks?limit=40&q='+encodeURIComponent(term),kind==='task');
  return <ActionForm title="新建成果" label="提交整理" close={close} wide action={async (input,key)=>{
    const source=kind==='task'?{kind,task_id:choice}:kind==='github'?{kind,url:val(input,'url')}:
      {kind,files:files.map(file=>({filename:file.name,bytes:file.size}))};
    if(kind==='upload'&&(files.length===0||files.length>8||files.some(file=>file.size===0||file.size>16777216)||
      files.reduce((size,file)=>size+file.size,0)>50331648))throw new Error('请选择 1 至 8 个非空附件，单个不超过 16 MiB，合计不超过 48 MiB。');
    const result=await api<{id:string;files:ResultFile[]}>('/results','POST',{
      client_request_id:key,project_name:val(input,'project_name'),testers:val(input,'testers'),source,
    });
    for(const file of result.files)if(!file.uploaded)await uploadResult(result.id,file,files[file.position]);
    await write(basePath+result.id+'/compile',{},'POST',key);
    if(onCreated)onCreated(result.id);
    else go(basePath+result.id);
  }}>
    <div className="result-form-grid">
      <Field label="项目名称"><input name="project_name" required maxLength={160} autoFocus/></Field>
      <Field label="测试人"><input name="testers" required maxLength={160} defaultValue={me.member.name}/></Field>
    </div>
    <Field label="资料来源"><select name="kind" value={kind} onChange={event=>setKind(event.target.value as SourceKind)}>
      {Object.entries(sourceNames).map(([key,label])=><option key={key} value={key}>{label}</option>)}
    </select></Field>
    {kind==='task'&&<>
      <Field label="查找任务"><input value={term} onChange={event=>{setTerm(event.target.value);setChoice('');}} placeholder="搜索任务编号或标题" maxLength={120}/></Field>
      <Field label="任务" hint="从有权查看的任务产物和检查点提取资料。"><select name="task_id" required value={choice} onChange={event=>setChoice(event.target.value)}>
        <option value="">{tasks.isPending?'正在读取任务…':'选择任务'}</option>
        {tasks.data?.items?.map(task=><option value={task.id} key={task.id}>TASK-{task.number} · {task.title}</option>)}
      </select></Field>
      <ErrorMessage error={tasks.error}/>
    </>}
    {kind==='upload'&&<>
      <input type="hidden" name="file_key" value={fileKey}/>
      <Field label="上传测试资料" hint="可选择任意格式的原件，单个 16 MiB，最多 8 个，合计 48 MiB。无法提取的文件仍可下载。">
        <input type="file" multiple required={!files.length} onChange={event=>{setFiles(Array.from(event.target.files??[]));setFileKey(uid());}}/>
      </Field>
      {files.length>0&&<ul className="result-file-picks">{files.map((file,index)=><li key={index}>{file.name} <small>{bytes(file.size)}</small></li>)}</ul>}
    </>}
    {kind==='github'&&<Field label="GitHub 链接" hint="支持仓库、分支、文件与提交链接。若资料在某个表格或日志中，可直接填写文件链接。">
      <input name="url" type="url" required maxLength={1000} placeholder="https://github.com/组织/仓库"/>
    </Field>}
  </ActionForm>;
}

export function ResultsPage({me,tabs}:{me:Identity;tabs:ReactNode}){
  const [creating,setCreating]=useState(false),[query,setQuery]=useState(''),[offset,setOffset]=useState(0);
  const [current,setCurrent]=useState(''),[editingId,setEditingId]=useState('');
  const data=useData<{items:(Card&{summary:string;missing:number})[];next_offset:number|null}>(
    '/results?query='+encodeURIComponent(query)+'&offset='+offset,true,5000);
  const writable=me.member.role!=='viewer';
  const items=data.data?.items||[];
  // T16: Lock selection on initial load & freeze active detail ID while editing so 5s polling / new items NEVER unmount EditResult or discard unsaved drafts!
  useEffect(()=>{
    if(!current&&items.length>0)setCurrent(items[0].id);
  },[current,items]);
  const selectedId=editingId||(current&&items.some(item=>item.id===current)?current:(items[0]?.id||''));
  const selected=items.find(item=>item.id===selectedId)||null;
  const activeDetailId=editingId||selected?.id||'';
  return <><ReadingHeader controls={<div className="filters">{tabs}
      <label className="search"><Icon name="search"/><input aria-label="搜索成果" placeholder="搜索项目名称或测试人" maxLength={160}
        value={query} onChange={event=>{setQuery(event.target.value);setOffset(0);if(!editingId)setCurrent('');}}/></label>
    </div>} actions={writable&&<button className="button primary" onClick={()=>setCreating(true)}><Icon name="plus"/> 新建成果</button>}/>
    <ErrorMessage error={data.error}/>
    <ReaderSplit
      label="成果目录"
      entries={items.map(card=>({
        id:card.id,
        title:card.project_name,
        meta:[card.testers,chineseDate(card.updated_at,true)].filter(Boolean).join(' · '),
        mark:<StateLabel state={card.state}/>,
      }))}
      active={activeDetailId||undefined}
      onSelect={id=>{setEditingId('');setCurrent(id);}}
      emptyTitle={query?'没有匹配的成果':'还没有成果'}
      footer={<ReadingPager
        previous={offset>0?()=>{setOffset(Math.max(0,offset-24));if(!editingId)setCurrent('');}:undefined}
        next={data.data?.next_offset!=null?()=>{setOffset(data.data?.next_offset??offset);if(!editingId)setCurrent('');}:undefined}
      />}
    >
      {data.isPending&&!activeDetailId?<Loading/>:activeDetailId?<ResultDetailContent key={activeDetailId} me={me} id={activeDetailId} embedded onEditingChange={isEdit=>setEditingId(isEdit?activeDetailId:'')}/>:null}
    </ReaderSplit>
    {creating&&<CreateResult me={me} close={()=>setCreating(false)} onCreated={id=>{setOffset(0);setQuery('');setEditingId('');setCurrent(id);}}/>}
  </>;
}

function EditResult({card:current,close}:{card:Result;close:()=>void}){
  const [card]=useState(current);
  return <ActionForm title="编辑成果" close={close} wide action={async (input,key)=>{
    await write(basePath+card.id,{
      expected_version:card.version,project_name:val(input,'project_name'),testers:val(input,'testers'),
      content:{summary:val(input,'summary'),tables:val(input,'tables'),document:val(input,'document'),
        environment:Object.fromEntries(Object.keys(fields).map(field=>[field,val(input,field)]))},
    },'PATCH',key);
  }}>
    <div className="result-form-grid">
      <Field label="项目名称"><input name="project_name" required maxLength={160} defaultValue={card.project_name}/></Field>
      <Field label="测试人"><input name="testers" required maxLength={160} defaultValue={card.testers}/></Field>
    </div>
    <Field label="卡片摘要"><textarea name="summary" rows={3} maxLength={600} defaultValue={card.content.summary}/></Field>
    <div className="result-form-grid">{Object.entries(fields).map(([key,label])=>
      <Field label={label} key={key}><textarea name={key} rows={3} maxLength={3000} defaultValue={card.content.environment[key]}/></Field>)}</div>
    <Field label="测试数据" hint="支持 Markdown 表格"><textarea name="tables" rows={7} maxLength={24000} defaultValue={card.content.tables}/></Field>
    <Field label="成果文档" hint="支持 Markdown"><textarea name="document" rows={8} maxLength={24000} defaultValue={card.content.document}/></Field>
  </ActionForm>;
}

function ResultDetailContent({me,id,embedded=false,onEditingChange}:{me:Identity;id:string;embedded?:boolean;onEditingChange?:(editing:boolean)=>void}){
  const data=useData<{card:Omit<Result,'files'>;files:ResultFile[]}>(basePath+id,true,3800);
  const [editing,setEditing]=useState(false),[visibility,setVisibility]=useState(false);
  const toggleEditing=(next:boolean)=>{setEditing(next);onEditingChange?.(next);};
  useEffect(()=>()=>{onEditingChange?.(false);},[id]);
  const [error,setError]=useState<unknown>(null),[busy,setBusy]=useState(false);
  const cache=useQueryClient();
  const action=async (fn:()=>Promise<unknown>)=>{
    setBusy(true);setError(null);
    try{await fn();await cache.invalidateQueries({queryKey:['hub',basePath+id]});}
    catch(failure){setError(failure);}finally{setBusy(false);}
  };
  if(data.isPending)return <Loading/>;
  if(!data.data||data.error)return <ErrorMessage error={data.error}/>;
  const card={...data.data.card,files:data.data.files};
  const owner=me.member.id===card.member_id;
  const writable=owner&&me.member.role!=='viewer';
  const canCompile=writable&&['draft','failed'].includes(card.state)&&card.files.every(file=>file.uploaded);
  const sources=new Map(card.sources.map(source=>[source.id,source]));
  return <article className={embedded?'result-detail result-detail-embedded':'results-page result-detail'} data-testid="result-detail-content">
    <header className="result-detail-heading">
      <div><h2>{card.project_name}</h2><p>{card.testers} · {sourceNames[card.source_kind]} · {chineseDate(card.updated_at,true)}</p></div>
      <div className="result-badges"><StateLabel state={card.state}/><ResultVisibility card={card}/></div>
      <div className="row-actions">
        {embedded&&<Link className="button small" to={basePath+id}>独立页打开</Link>}
        {writable&&<button className="button small" onClick={()=>setVisibility(true)}>可见范围</button>}
        {canCompile&&<button className="button small" disabled={busy} onClick={()=>void action(()=>write(basePath+id+'/compile',{}))}>
          {card.state==='failed'?'重新整理':'提交整理'}</button>}
        {writable&&<button className="button small primary" onClick={()=>toggleEditing(true)}>编辑与补充</button>}
      </div>
    </header>
    <ErrorMessage error={error}/>
    {card.error&&<div className="error" role="alert">{errors[card.error]??'整理未完成，可核对来源后重试或手动编辑。'}</div>}
    {card.content.summary&&<Panel title="成果摘要"><p className="result-summary">{card.content.summary}</p></Panel>}
    <Panel title="测试数据">{card.content.tables?<MarkdownDocument source={card.content.tables}/>:<p className="muted">暂无数据表。</p>}</Panel>
    <Panel title="测试环境"><dl className="result-environment">
      {Object.entries(fields).map(([key,label])=><div key={key}><dt>{label}</dt><dd className={!card.content.environment[key]?'muted':undefined}>
        {card.content.environment[key]||'待补充'}</dd></div>)}
    </dl></Panel>
    <Panel title="成果文档">{card.content.document?<MarkdownDocument source={card.content.document}/>:<p className="muted">暂无成果文档。</p>}</Panel>
    {owner&&<Panel title="资料来源">
      {card.task_id&&<p><Link to={'/tasks/'+card.task_id}>TASK-{card.task_number} · 打开团队任务</Link></p>}
      {card.github_url&&<p className="result-source-url"><a href={card.github_url} rel="noreferrer" target="_blank">{card.github_url}</a></p>}
      {card.files.length>0&&<ul className="result-sources">{card.files.map(file=><li key={file.id}>
        <span>{file.filename} <small>{bytes(file.bytes)} · {sourceStatus[sources.get(file.id)?.status??'']||(file.uploaded?'已上传':'待上传')}</small></span>
        {file.uploaded?<a className="button small" href={'/api/v1'+basePath+id+'/files/'+file.id}>下载原件</a>:
          writable&&<label className="button small">补传<input className="sr-only" type="file" disabled={busy}
            onChange={event=>{const picked=event.target.files?.[0];event.target.value='';if(picked)void action(()=>uploadResult(id,file,picked));}}/></label>}
      </li>)}</ul>}
      {card.sources.some(source=>source.kind!=='upload')&&<ul className="result-sources">
        {card.sources.filter(source=>source.kind!=='upload').map((source,index)=><li key={source.id??index}>
          <span>{source.label} <small>{sourceStatus[source.status]??source.status}{source.revision?' · '+source.revision:''}</small></span>
          {source.kind==='artifact'&&source.id&&source.status!=='reference_only'&&
            <a className="button small" href={'/api/v1/artifact-versions/'+source.id+'/download'}>下载产物</a>}
        </li>)}
      </ul>}
    </Panel>}
    {editing&&<EditResult card={card} close={()=>toggleEditing(false)}/>}
    {visibility&&<VisibilityForm card={card} close={()=>setVisibility(false)}/>}
  </article>;
}

export function ResultDetailPage({me,id}:{me:Identity;id:string}){
  return <ResultDetailContent me={me} id={id}/>;
}
