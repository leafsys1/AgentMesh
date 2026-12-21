import { Fragment, useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ActionForm, Badge, Empty, ErrorMessage, Field, Icon, Link, Loading, MemberSelect, Panel,
  api, bytes, chineseDate, copy, go, lines, parts, pretty, uid, useData, useRoute, val, write, type Identity, type Row, type Values } from './core';
import { CommitForm, GitCommitTable } from './repositories';
import {ReadingPager} from './reading-workspace';
import {Preview} from './artifact-preview';
import {MarkdownDocument} from './markdown-document';
import workPolicy from '../../../packages/contracts/work-policy.json';

const standardUses='选定产物、阶段进展与交接归档、日报、Wiki 草稿和工作记忆';

export function CreateTask({me,close,defaultProject}:{me:Identity;close:()=>void;defaultProject?:string}){
  const choices=me.projects.filter(p=>!p.personal&&p.rank>=2);
  const [selected,setSelected]=useState(choices.find(p=>p.id===defaultProject)?.id||(choices.length===1?choices[0].id:''));
  const [visibility,setVisibility]=useState('project'),[template,setTemplate]=useState('general'),[criteria,setCriteria]=useState('');
  return <ActionForm title="新建任务" close={close} label="创建任务" wide action={async (v,key)=>{
    const reply=await write('/tasks',{project_id:selected,title:val(v,'title'),goal:val(v,'goal'),
      acceptance:lines(criteria),constraints:lines(val(v,'constraints')),template,
      visibility,sharing_intent:'user_confirmed',
      allowed_members:visibility==='restricted'?parts(val(v,'allowed_members')):[],
      assignee_id:val(v,'assignee_id')||undefined,reviewer_id:val(v,'reviewer_id')||undefined},'POST',key);
    go('/tasks/'+reply.task.id);
  }}>
    <div className="form-grid">
      <Field label="所属项目"><select required value={selected} onChange={e=>setSelected(e.target.value)}><option value="">选择团队项目</option>{choices.map(p=><option value={p.id} key={p.id}>{p.name}</option>)}</select></Field>
      <Field label="任务模板"><select value={template} onChange={e=>{setTemplate(e.target.value);setCriteria(me.templates[e.target.value]?.criteria.join('\n')||'');}}>
        {Object.entries(me.templates).map(([id,item])=><option value={id} key={id}>{item.label}</option>)}</select></Field>
    </div>
    <Field label="标题"><input name="title" maxLength={160} required placeholder="例如 910C 推理服务部署验收"/></Field>
    <Field label="目标"><textarea name="goal" rows={3} required placeholder="描述要交付的结果"/></Field>
    <Field label="验收项" hint="每行一项，提交验收时逐项引用证据。"><textarea required rows={3} value={criteria} onChange={e=>setCriteria(e.target.value)} placeholder="例如 提供可复核的版本、启动参数和基线记录"/></Field>
    <Field label="约束（选填）"><textarea name="constraints" rows={2} placeholder="每行一项"/></Field>
    <div className="form-grid">
      <Field label="可见范围"><select value={visibility} onChange={e=>setVisibility(e.target.value)}>
        <option value="project">项目成员</option><option value="restricted">指定成员</option></select></Field>
      <Field label="执行人"><MemberSelect/></Field>
      <Field label="审核者"><MemberSelect name="reviewer_id"/></Field>
    </div>
    {visibility==='restricted'&&<Field label="指定成员账号" hint="以逗号分隔。至少指定一位其他成员，可作为可见成员、执行人或审核者。"><input name="allowed_members" placeholder="例如 colleague-a, colleague-b"/></Field>}
    <p className="muted">发布后自动建立工作关联，并启用{standardUses}。</p>
    <label className="checkline"><input type="checkbox" required/>确认按所选可见范围发布任务</label>
  </ActionForm>;
}

function ReportRecency({task,run=task}:{task:Row;run?:Row}){
  const time=run.last_reported_at?chineseDate(run.last_reported_at):'未收到更新';
  const paused=run.reported_state==='paused';
  const start=run.last_reported_at||run.run_started_at||run.created_at;
  const deadline=run.update_due_at?Date.parse(run.update_due_at):(start?Date.parse(start)+3600000:Infinity);
  const overdue=['in_progress','blocked'].includes(task.status)&&(!paused||run.update_due_at)&&deadline<Date.now();
  const hint=run.update_due_at?'已过约定更新时间':'超过 1 小时未更新';
  return <span>{time}{paused&&<small className="sub">已暂停</small>}
    {overdue&&<small className="sub" title="已收到的上报可在任务进展查看">{hint}</small>}</span>;
}

export function TaskTable({rows}:{rows:Row[]}){
  return <div className="table-scroll" tabIndex={0} aria-label="任务列表"><table className="table"><thead><tr><th>任务</th><th>状态</th><th>负责人</th><th>最近上报</th><th>产物</th></tr></thead>
    <tbody>{rows.map(task=><tr key={task.id}><td><Link to={'/tasks/'+task.id} className="task-anchor"><small>TASK-{task.number} · {task.project_name}</small><strong>{task.title}</strong></Link></td>
      <td><Badge value={task.status}/></td><td>{task.assignee_name||task.assignee_id||'待指派'}</td>
      <td><ReportRecency task={task}/></td><td><span className="muted">{task.artifacts||0}</span></td></tr>)}</tbody></table></div>;
}
function ProjectAccessForm({id,close,canListGroups}:{id:string;close:()=>void;canListGroups:boolean}){
  const data=useData('/projects/'+id),groups=useData('/groups',canListGroups);
  const project=data.data?.project;
  return <ActionForm title="项目授权" close={close} action={async(v,key)=>{
    if(!project)throw new Error('项目权限尚未加载，请稍后再试');
    const member=val(v,'member_id'),group=val(v,'group_id');
    if(Boolean(member)===Boolean(group))throw new Error('请选择一位成员或一个群组');
    await write('/projects/'+id,{expected_version:project.version,member_id:member||undefined,
      group_id:group||undefined,role:val(v,'role')||null},'PATCH',key);
  }}>
    <ErrorMessage error={data.error||groups.error}/>
    {data.isPending?<Loading/>:project&&<p className="muted">{project.name} · 所有者 {project.owner_id}</p>}
    {data.data?.groups?.map((group:Row)=><p key={group.id}><span className="chip">{group.name}</span> {group.role}</p>)}
    {data.data?.members?.map((member:Row)=><p key={member.id}>{member.name} <span className="chip">{member.project_role}</span></p>)}
    <Field label="成员"><MemberSelect name="member_id" blank="选择成员"/></Field>
    <Field label="群组"><select name="group_id"><option value="">选择群组</option>{(groups.data?.groups||data.data?.groups||[]).map((group:Row)=>
      <option key={group.id} value={group.id}>{group.name}</option>)}</select></Field>
    <Field label="角色"><select name="role"><option value="contributor">参与者</option><option value="reviewer">审核者</option>
      <option value="viewer">查看者</option><option value="maintainer">维护者</option><option value="">移除所选的授权</option></select></Field>
  </ActionForm>;
}

const workStatuses=['ready','in_progress','blocked','in_review','done','cancelled','draft'];
const workCountStatuses=workStatuses.slice(0,4);
function ReopenReviewForm({task,close}:{task:Row;close:()=>void}){
  return <ActionForm title="回退到推进中" close={close} label="确认回退"
    action={(_,key)=>write('/tasks/'+task.id,{action:'reopen_review',expected_version:task.version},'PATCH',key)}>
    <p>TASK-{task.number} · {task.title}</p>
    <p className="muted">当前送审将结束，已提交的产物和记录会保留。补齐产物后可重新送审。</p>
  </ActionForm>;
}

export function WorkPage({me,mine=false}:{me:Identity;mine?:boolean}){
  const [search,setSearch]=useState(''),[stage,setStage]=useState(''),[assignee,setAssignee]=useState(''),[view,setView]=useState(mine?'table':'board');
  const [cursor,setCursor]=useState(''),[history,setHistory]=useState<string[]>([]),[modal,setModal]=useState('');
  const [reopening,setReopening]=useState<Row|null>(null);
  const route=useRoute(),projectId=new URLSearchParams(route.split('?')[1]).get('project')||'';
  const projects=me.projects.filter(p=>!p.personal),project=projects.find(p=>p.id===projectId);
  const managedProject=project||(projects.length===1?projects[0]:undefined);
  const canCreate=me.member.role!=='viewer'&&projects.some(p=>p.rank>=2);
  const scope=new URLSearchParams();
  if(search)scope.set('q',search);
  if(project)scope.set('project_id',project.id);
  const counts=useData<{counts:Record<string,number>}>('/tasks/status-counts?'+scope,mine);
  const members=useData<{members:Row[]}>('/members');
  const query=new URLSearchParams(scope);
  query.set('limit','50');
  if(mine)query.set('mine','1');
  if(stage)query.set('status',stage);
  if(assignee)query.set('assignee',assignee);
  if(cursor)query.set('cursor',cursor);
  const result=useData<{items:Row[];next_cursor:string|null}>('/tasks?'+query),rows=result.data?.items||[];
  const showBoard=view==='board'&&stage!=='cancelled';
  const groups=workStatuses.filter(state=>state!=='cancelled'&&(state!=='draft'||rows.some(row=>row.status===state)));
  const reset=()=>{setCursor('');setHistory([]);};
  const changeStage=(value:string)=>{setStage(value);reset();};
  const changeAssignee=(value:string)=>{setAssignee(value);reset();};
  const next=result.data?.next_cursor;
  return <>
    <header className="reading-toolbar work-toolbar">
      <p className="work-scope">{mine?'我创建、负责或待审核的任务':'查看任务进展、阻塞与验收'}</p>
      <div className="filters work-filters">
        <label className="search"><Icon name="search"/><input placeholder="搜索任务、目标或 TASK 编号" aria-label="搜索任务" value={search}
          onChange={e=>{setSearch(e.target.value);reset();}}/></label>
        {projects.length>1&&<select aria-label="项目" value={project?.id||''} onChange={e=>{
          reset();go((mine?'/':'/tasks')+(e.target.value?'?project='+encodeURIComponent(e.target.value):''));
        }}><option value="">所有授权项目</option>{projects.map(p=><option value={p.id} key={p.id}>{p.name}</option>)}</select>}
        <select aria-label="任务状态" value={stage} onChange={e=>changeStage(e.target.value)}>
          <option value="">全部状态</option>{workStatuses.map(value=><option key={value} value={value}>{pretty(value)}</option>)}</select>
        <select aria-label="负责人" value={assignee} onChange={e=>changeAssignee(e.target.value)}
          title="按负责人筛选任务">
          <option value="">全部负责人</option>
          <option value="none">未指派</option>
          {members.data?.members.map(member=><option key={member.id} value={member.id}>{member.name}</option>)}</select>
      </div>
      {mine&&<div className="work-counts" role="group" aria-label="任务状态统计">{workCountStatuses.map(state=>
        <button key={state} type="button" className="work-count" aria-pressed={stage===state} onClick={()=>changeStage(stage===state?'':state)}>
          <Badge value={state}/><strong>{counts.data?counts.data.counts[state]??0:'—'}</strong>
        </button>)}</div>}
      <div className="segmented reading-tabs" role="group" aria-label="任务视图">
        <button type="button" disabled={stage==='cancelled'} onClick={()=>setView('board')} aria-pressed={showBoard}><Icon name="board"/> 看板</button>
        <button type="button" onClick={()=>setView('table')} aria-pressed={!showBoard}><Icon name="audit"/> 列表</button>
      </div>
      {canCreate&&<div className="reading-actions">
        {!mine&&managedProject?.rank>=4&&<button type="button" className="button" onClick={()=>setModal('access')}>项目授权</button>}
        <button type="button" className="button primary" onClick={()=>setModal('create')}><Icon name="plus"/> 新建任务</button>
      </div>}
    </header>
    <ErrorMessage error={result.error||counts.error}/>
    {result.isPending?<Loading/>:rows.length?showBoard?
      <div className="board work-board" key={query.toString()} aria-label="任务看板">{groups.map(group=>{
        const cards=rows.filter(row=>row.status===group);
        return <section className="board-column" key={group}>
          <header><Badge value={group}/><span>{cards.length}</span></header>
          <div className="work-column-items" tabIndex={cards.length?0:undefined} aria-label={pretty(group)+'任务'}>
            {cards.map(task=><article key={task.id} className="task-card">
              <Link to={'/tasks/'+task.id} className="task-card-link">
                <small>TASK-{task.number} · {task.project_name}</small><strong>{task.title}</strong>
                <p>{task.recent_summary||task.goal}</p><footer><span>{task.assignee_name||'待指派'}</span><ReportRecency task={task}/></footer>
              </Link>
              {task.can_reopen_review&&<div className="task-card-actions">
                <button type="button" className="button small" onClick={()=>setReopening(task)}>回退到推进中</button>
              </div>}
            </article>)}
            {!cards.length&&<div className="column-empty">暂无任务</div>}
          </div>
        </section>;
      })}</div>:<div className="reading-table work-table" key={query.toString()}><Panel><TaskTable rows={rows}/></Panel></div>:
      !result.error&&<Panel><Empty title="暂无匹配任务" description={mine?'可在团队任务中查看其他授权工作。':'员工可使用 Agent 的组织 MCP 认领团队任务。'}
        action={canCreate&&<button className="button" onClick={()=>setModal('create')}>创建任务</button>}/></Panel>}
    <ReadingPager previous={history.length?()=>{setCursor(history.at(-1)||'');setHistory(history.slice(0,-1));}:undefined}
      next={next?()=>{setHistory([...history,cursor]);setCursor(next);}:undefined}/>
    {modal==='create'&&<CreateTask me={me} close={()=>setModal('')} defaultProject={project?.id}/>}
    {modal==='access'&&managedProject&&<ProjectAccessForm id={managedProject.id} canListGroups={['owner','admin'].includes(me.member.role)} close={()=>setModal('')}/>}
    {reopening&&<ReopenReviewForm task={reopening} close={()=>setReopening(null)}/>}
  </>;
}

export function ArtifactTable({rows,preview}:{rows:Row[];preview?:(id:string)=>void}){
  if(!rows.length)return <Empty title="暂无已提交产物" description="小文档可由现有 Agent 通过 MCP 发送正文，也可在任务详情上传文件。"/>;
  return <div className="table-scroll"><table className="table"><thead><tr><th>产物 / 版本</th><th>大小</th><th>提交时间</th><th>访问</th></tr></thead><tbody>
    {rows.map(row=><tr key={row.id}><td><strong>{row.filename}</strong><small className="sub">{row.task_title?row.task_title+' · ':''}v{row.version}{row.checkpoint_id?' · 来自检查点':''}
      {row.sha256&&<span className="mono" title={row.sha256}> · {row.sha256.slice(0,12)}</span>}</small></td>
      <td>{bytes(row.bytes)}</td><td>{chineseDate(row.created_at)}</td><td><div className="row-actions">
        {(row.preview_format||row.kind==='inline_text')&&preview&&<button className="button small" onClick={()=>preview(row.id)}>预览</button>}
        {['inline_text','object'].includes(row.kind)?<a className="button small" href={'/api/v1/artifact-versions/'+row.id+'/download'}>下载</a>:
          row.kind==='external_link'?<a className="button small" href={row.reference} target="_blank" rel="noreferrer">原存储</a>:<span className="muted">仅本地引用</span>}
        {row.task_id&&<Link className="button small" to={'/tasks/'+row.task_id+'?tab=artifacts'}>任务产物</Link>}
        </div></td></tr>)}
  </tbody></table></div>;
}
const tabs=[['overview','概览'],['progress','进展'],['runs','执行'],['artifacts','产物'],['repositories','仓库提交'],['collaboration','协作'],['knowledge','知识'],['sharing','共享与审计']];
const consent={confirmed:true,method:'native_conversation',policy_version:'1.1'};
const hasStandardUses=(binding:Row)=>Object.entries(workPolicy).every(([key,value])=>binding.policy?.[key]===value);

const executionFields = [
  ['target','目标机'],['access_ref','访问入口'],['container','容器或镜像'],
  ['workdir','工作目录'],['evidence_dir','过程文档与日志'],['devices','设备与卡位'],['card_ids','宿主计算卡'],['reservation','资源预约'],
];

function ContinuationDetails({value}:{value:Row}){
  const location=value.execution_context;
  const fields=location?executionFields.filter(([key])=>location[key]):[];
  return <>
    {fields.length>0&&<dl className="facts">
      {fields.map(([key,label])=><Fragment key={key}>
        <dt>{label}</dt><dd className="mono">{Array.isArray(location[key])?location[key].join('、'):location[key]}</dd>
      </Fragment>)}
    </dl>}
    {value.collaboration&&<p className="muted">协作需求 · {value.collaboration}</p>}
  </>;
}

const artifactFormats:Record<string,string>={'text/markdown':'markdown','text/plain':'text','application/json':'json','text/csv':'csv'};
function TextArtifactForm({root,bindingId,runId,selected,close}:{root:string;bindingId:string;runId?:string;selected?:Row;close:()=>void}){
  const previous=useData('/artifact-versions/'+selected?.id+'/preview',Boolean(selected));
  return <ActionForm title={selected?'保存新版本':'保存文本成果'} close={close} label="保存产物" wide
    action={(v,key)=>write(root+'/text-artifacts',{binding_id:bindingId,run_id:runId,title:val(v,'title'),format:val(v,'format'),
      content:val(v,'content'),document_id:selected?.document_id,expected_version:selected?.version,source_refs:selected?.source_refs},'POST',key)}>
    <div className="form-grid"><Field label="文档名称"><input name="title" required maxLength={160} defaultValue={selected?.filename||''}/></Field>
      <Field label="格式"><select name="format" defaultValue={artifactFormats[selected?.mime]||'markdown'}>
        {['markdown','text','json','csv'].map(f=><option value={f} key={f}>{f}</option>)}</select></Field></div>
    <ErrorMessage error={previous.error}/>{selected&&previous.isPending&&<Loading/>}
    <Field label="正文（UTF-8 上限 64 KiB）"><textarea key={previous.data?.id||'body'} className="mono" name="content" required rows={10} maxLength={65536}
      readOnly={Boolean(selected&&!previous.data)} defaultValue={previous.data?.content||''}/></Field>
  </ActionForm>;
}

export function TaskPage({me,id}:{me:Identity;id:string}){
  const result=useData('/tasks/'+id), data=result.data;
  const initialTab=new URLSearchParams(location.search).get('tab');
  const [tab,setTab]=useState(tabs.some(([key])=>key===initialTab)?initialTab:'overview'),[modal,setModal]=useState<{kind:string;record?:Row}|null>(null),[preview,setPreview]=useState('');
  const [error,setError]=useState<unknown>(null),[updating,setUpdating]=useState(false),[copiedTask,setCopiedTask]=useState('');
  const cache=useQueryClient(),root='/tasks/'+id;
  useEffect(()=>{
    const qt=new URLSearchParams(location.search).get('tab');
    if(qt&&tabs.some(([key])=>key===qt)) setTab(qt);
  },[id,location.search]);
  if(result.isPending)return <Loading/>;
  if(!data)return <ErrorMessage error={result.error}/>;
  const task:Row=data.task, member=me.member.id, flags=data.permissions;
  const binding=data.bindings?.find((b:Row)=>b.member_id===member&&b.state==='active');
  const run=data.runs?.find((r:Row)=>r.id===task.active_run_id);
  const closed=['done','cancelled'].includes(task.status), editable=flags.write&&!closed&&task.status!=='in_review';
  const canClaim=editable&&!run&&task.status==='ready'&&(!task.assignee_id||task.assignee_id===member);
  const ownerRun=run?.member_id===member;
  const continueInAgent=async()=>{
    setError(null);
    const prompt='继续 AgentMesh 的 TASK-'+task.number+'。请通过 MCP 读取任务目标和最近检查点。当前执行已由我认领，请用 run_join 接续同一执行并关联当前 Agent 会话。之后有关键进展、阻塞或本轮结论时，用 run_report 自动提交本任务的脱敏摘要、证据和下一步。中文任务的检查点标题、摘要和下一步用简体中文，技术名词、指标、阶段编号和证据路径保留原文。';
    try {await copy(prompt);setCopiedTask(id);}catch(cause){setError(cause);}
  };
  const artifacts:Row[]=data.artifacts||[];
  const docVersions=artifacts.filter(a=>a.kind!=='local_reference');
  const activeSubmission=task.status==='in_review'?data.submissions?.find((s:Row)=>!s.decision&&s.task_version===task.version):undefined;
  const canReviewSubmission = activeSubmission && flags.review && (task.owner_id === member || activeSubmission.member_id !== member);
  const pendingHandoff=data.handoffs?.find((x:Row)=>x.state==='pending');
  const update=async(path:string,body:Row,method='POST')=>{setError(null);setUpdating(true);try{
    await write(path,body,method);await cache.invalidateQueries({queryKey:['hub']});}catch(cause){setError(cause);}finally{setUpdating(false);}};
  const attach=(record?:Row)=>update('/bindings',{task_id:id,user_confirmation:consent,
    existing_binding_id:record?.id,expected_generation:record?.generation});
  const show=(kind:string,record?:Row)=>setModal({kind,record});
  const close=()=>setModal(null);
  const actions=(mode:string,selected?:Row)=>{
    if(mode==='reopen')return <ReopenReviewForm task={selected||task} close={close}/>;
    const invoke=(path:string,body:Row,method='POST')=>(v:Values,key:string)=>write(path,{...body,...(v.reason?{reason:val(v,'reason')}:{})},method,key);
    const generic=(title:string,path:string,body:Row,label:string)=> <ActionForm title={title} close={close} label={label} action={invoke(path,body)}>
      <label className="checkline"><input type="checkbox" required/>确认此操作及其共享范围</label>
    </ActionForm>;
    if(mode==='stop'||mode==='revoke')return generic(mode==='stop'?'停止继续上报':'撤回这次共享',
      '/bindings/'+selected?.id+'/'+mode,{expected_generation:selected?.generation},mode==='stop'?'停止上报':'撤回共享');
    if(mode==='document'&&binding)return <TextArtifactForm root={root} bindingId={binding.id} runId={ownerRun?run.id:undefined} selected={selected} close={close}/>;
    if(mode==='link'&&binding)return <ActionForm title="登记产物链接" close={close} action={(v,key)=>write(root+'/references',{
      binding_id:binding.id,run_id:ownerRun?run.id:undefined,title:val(v,'title'),reference:val(v,'reference'),reference_kind:'external_link',
    },'POST',key)}>
      <Field label="产物名称"><input name="title" required maxLength={160}/></Field>
      <Field label="HTTPS 链接"><input name="reference" type="url" required maxLength={1000}/></Field>
    </ActionForm>;
    if(mode==='git')return <CommitForm taskId={id} close={close}/>;
    if(mode==='withdraw-git')return generic('撤回提交登记','/git-commits/'+selected?.id+'/withdraw',{},'撤回登记');
    if(mode==='upload'&&binding)return <ActionForm title="上传选定文件" close={close} label="上传并提交版本"
      action={async (v,key)=>{
        const file=v.file;if(!(file instanceof File)||!file.size)throw new Error('请选择非空文件');
        const prep=await write('/uploads',{task_id:id,binding_id:binding.id,run_id:ownerRun?run.id:undefined,
          filename:file.name,bytes:file.size,mime:file.type||'application/octet-stream'},'POST',key);
        const ticket=prep.upload;
        if(ticket.state==='open'){
          const res=await fetch(ticket.upload_url,{method:'PUT',headers:{'content-type':'application/octet-stream','x-workspace-request':'1',
            authorization:'Bearer '+ticket.ticket},body:file});
          if(!res.ok){const body=await res.json().catch(()=>null);throw new Error(body?.error?.message||'文件上传失败');}
        }
        await write('/uploads/'+ticket.id+'/commit',{},'POST',ticket.id);
      }}>
      <Field label="文件（单个上限 50 MiB）"><input type="file" name="file" required/></Field>
    </ActionForm>;
    if(mode==='submit'&&binding&&run)return <ActionForm title="提交验收快照" close={close} label="送审" wide action={async (v,key)=>{
      const decisions=task.acceptance.map((criterion:Row)=>({criterion_id:criterion.id,result:'pass',
        evidence_refs:[val(v,'evidence_'+criterion.id)],note:val(v,'note_'+criterion.id)}));
      await write(root+'/submissions',{binding_id:binding.id,run_id:run.id,epoch:run.epoch,expected_version:task.version,
        summary:val(v,'summary'),environment:val(v,'environment'),source_revision:val(v,'revision'),
        acceptance_results:decisions,artifact_versions:[...new Set(decisions.flatMap((d:Row)=>d.evidence_refs))]},'POST',key);
    }}>
      <Field label="工作成果概要"><textarea name="summary" required rows={3}/></Field>
      {task.acceptance.map((row:Row)=><Field key={row.id} label={row.description}><select name={'evidence_'+row.id} required>
        <option value="">选择对应证据版本</option>{docVersions.map(a=><option key={a.id} value={a.id}>{a.filename} · v{a.version}</option>)}</select></Field>)}
      <Field label="执行环境（选填）"><input name="environment" placeholder="例如卡型、版本和负载"/></Field>
      <Field label="代码版本（选填）"><input name="revision"/></Field>
      <label className="checkline"><input type="checkbox" required/>确认全部验收项已通过，并已核对引用的证据</label>
    </ActionForm>;
    if(mode==='review'&&activeSubmission)return <ActionForm title="审核确定快照" close={close} label="提交审核意见"
      action={(v,key)=>write('/submissions/'+activeSubmission.id+'/reviews',{decision:val(v,'decision'),expected_version:task.version,note:val(v,'note')},'POST',key)}>
      <Field label="审核结论"><select name="decision"><option value="accepted">通过</option><option value="changes_requested">要求补充</option><option value="rejected">退回</option></select></Field>
      <Field label="审核意见"><textarea name="note" rows={4} required/></Field></ActionForm>;
    if(mode==='assign')return <ActionForm title="指派任务" close={close} label="保存负责人"
      action={(v,key)=>write(root,{action:'assign',expected_version:task.version,assignee_id:val(v,'assignee_id')||null},'PATCH',key)}>
      <Field label="负责人"><MemberSelect defaultValue={task.assignee_id}/></Field></ActionForm>;
    if((mode==='cancel'||mode==='release'))return <ActionForm title={mode==='cancel'?'取消任务':'释放执行责任'} close={close} label="确认"
      action={(v,key)=>write(root,{action:mode,expected_version:task.version,reconciled:v.checked==='on',reason:val(v,'reason')},'PATCH',key)}>
      <Field label="原因"><textarea name="reason" required rows={3}/></Field>
      {run&&<label className="checkline"><input name="checked" type="checkbox" required/>已核对实际执行和关联外部作业</label>}
      <p className="muted">只更新平台责任记录。本地进程由执行者管理。</p>
    </ActionForm>;
    if(mode==='comment'||mode==='question'||mode==='answer')return <ActionForm title={{comment:'添加留言',question:'提出问题',answer:'回答问题'}[mode]} close={close} label="发送"
      action={(v,key)=>write(mode==='answer'?'/questions/'+selected?.id+'/answers':root+'/questions',
        {...(mode==='answer'?{}:{kind:mode,target_id:val(v,'target_id')||undefined}),body:val(v,'body')},'POST',key)}>
      {mode==='question'&&<Field label="请求答复者"><MemberSelect name="target_id"/></Field>}
      <Field label="正文"><textarea name="body" rows={5} required/></Field>
    </ActionForm>;
    if(mode==='handoff'&&binding)return <ActionForm title="交接工作材料" close={close} label="发送交接请求"
      action={(v,key)=>write(root+'/handoffs',{binding_id:binding.id,to_member:val(v,'target_id'),expected_version:task.version,
        reconciled:v.checked==='on',capsule:{summary:val(v,'summary'),next_actions:lines(val(v,'next'))}},'POST',key)}>
      <Field label="接手人"><MemberSelect name="target_id" required/></Field>
      <Field label="已完成结果、阻塞和外部作业情况"><textarea name="summary" rows={4} required/></Field>
      <Field label="下一步"><textarea name="next" rows={2}/></Field>
      <label className="checkline"><input name="checked" type="checkbox"/>已核对原执行状态及外部作业</label>
    </ActionForm>;
    if(mode==='propose')return <ActionForm title="保存知识草稿" close={close} label="保存草稿" wide action={(v,key)=>write('/knowledge/proposals',{
      task_id:id,kind:val(v,'kind'),title:val(v,'title'),body:val(v,'body'),visibility:val(v,'visibility'),sharing_intent:'user_confirmed'},'POST',key)}>
      <div className="form-grid"><Field label="知识类型"><select name="kind"><option value="wiki">Wiki</option><option value="memory">工作记忆</option><option value="retrospective">复盘</option></select></Field>
        <Field label="可见用途" hint="Wiki 或复盘在确认发布后部门全员可见。工作记忆按任务与来源权限读取。"><select name="visibility"><option value="private">本人草稿</option><option value="task">任务范围</option></select></Field></div>
      <Field label="标题"><input name="title" required/></Field><Field label="摘要和证据来源"><textarea name="body" rows={7} required/></Field>
      <label className="checkline"><input type="checkbox" required/>确认提交这段正文及其所选知识用途</label>
    </ActionForm>;
    return null;
  };
  return <>
    <header className="reading-toolbar task-detail-heading">
      <div className="task-heading-copy"><h1 title={task.title}>{task.title}</h1>
        <p className="reading-description">{task.project_name} · 负责人 {run?.member_name||task.assignee_id||'待指派'} · {task.visibility==='private'?'仅本人':task.visibility==='restricted'?'指定成员':'项目成员'}</p>
      </div>
      <div className="reading-actions"><Badge value={task.status}/>{canClaim&&<button className="button primary" disabled={updating}
          onClick={()=>void update(root+'/claims',{binding_id:binding?.id,expected_version:task.version})}>认领任务</button>}
        {editable&&ownerRun&&<button className="button primary" onClick={()=>void continueInAgent()}><Icon name="copy"/>
          {copiedTask===id?'已复制，发给 Agent':'复制 Agent 接续指令'}</button>}
        {flags.reopen_review&&<button className="button" onClick={()=>show('reopen',task)}>回退到推进中</button>}
        {canReviewSubmission&&<button className="button primary" onClick={()=>show('review')}>审核验收</button>}
      </div>
    </header>
    <div className="tabs task-detail-tabs" role="tablist" aria-label="任务详情">{tabs.map(([value,label])=>{
      const openQCount=value==='collaboration'?(data.questions||[]).filter((q:Row)=>q.kind==='question'&&!q.answer).length:0;
      return <button role="tab" aria-selected={tab===value} key={value} onClick={()=>setTab(value)} data-testid={`task-tab-${value}`}>
        {label}{openQCount>0?<span className="tuning-pill warn" style={{marginLeft:6,padding:'1px 6px',fontSize:'.72rem'}}>{openQCount} 待答</span>:null}
      </button>;
    })}</div>
    {tab!=='collaboration'&&((data.questions||[]).filter((q:Row)=>q.kind==='question'&&!q.answer).length>0)&&(
      <div className="wf-status-banner tone-warn" style={{margin:'0 0 10px'}} data-testid="task-open-questions-banner">
        <div className="wf-status-banner-main">
          <strong>💬 当前任务有 {(data.questions||[]).filter((q:Row)=>q.kind==='question'&&!q.answer).length} 条待回答问题</strong>
          <div className="wf-status-banner-body">
            {String(((data.questions||[]).find((q:Row)=>q.kind==='question'&&!q.answer)?.body)||'').slice(0,180)}
          </div>
        </div>
        <div className="wf-status-banner-actions">
          <button type="button" className="button small primary" onClick={()=>setTab('collaboration')} data-testid="task-jump-collaboration-btn">
            前往「协作」页签查看并回答 →
          </button>
        </div>
      </div>
    )}
    <ErrorMessage error={error}/>
    <section className="reading-scroll task-detail-content" key={tab} tabIndex={0} role="tabpanel" aria-label="任务详情内容">
    {tab==='overview'&&<div className="two-panels">
      <Panel title="工作目标"><div className="tuning-md task-cp-md"><MarkdownDocument source={String(task.goal || '')}/></div>{task.constraints?.length>0&&<ul>{task.constraints.map((item:string)=><li key={item}>{item}</li>)}</ul>}
        <h3>验收项</h3><ul className="checklist">{task.acceptance.map((x:Row)=><li key={x.id}><Icon name="check"/>{x.description}</li>)}</ul>
        {data.submissions?.length>0&&<div className="section-separator"><h3>提交记录</h3>{data.submissions.map((s:Row)=><div className="summary" key={s.id}>
          <Badge value={s.decision||(activeSubmission?.id===s.id?'in_review':'review_withdrawn')}/><strong>任务版本 {s.task_version}</strong><div className="tuning-md"><MarkdownDocument source={String(s.snapshot.summary || '')}/></div>{s.note&&<p className="muted">审核意见 · {s.note}</p>}
          {s.snapshot.artifact_versions?.map((a:Row)=><p key={a.id}><a href={'/api/v1/artifact-versions/'+a.id+'/download'}>{a.filename} · v{a.version}</a></p>)}
        </div>)}</div>}
      </Panel>
      <Panel title="执行与交付">
        <dl className="facts"><dt>执行代次</dt><dd>{task.epoch||'—'}</dd><dt>最近上报</dt><dd>{run?<ReportRecency task={task} run={run}/>:'未收到更新'}</dd>
          <dt>当前自报阶段</dt><dd>{run?.stage||'—'}</dd><dt>审核者</dt><dd>{task.reviewer_id ? `任务归属人、${task.reviewer_id}` : '任务归属人及项目审核者'}</dd><dt>任务版本</dt><dd>{task.version}</dd></dl>
        <div className="row-actions">
          {editable&&!run&&(task.owner_id===member||flags.maintain)&&<button className="button" onClick={()=>show('assign')}>指派任务</button>}
          {editable&&ownerRun&&binding&&docVersions.length>0&&<button className="button" onClick={()=>show('submit')}>提交验收</button>}
          {canReviewSubmission&&<button className="button" onClick={()=>show('review')}>查看并审核</button>}
          {editable&&run&&(ownerRun||flags.maintain)&&<button className="button" onClick={()=>show('release')}>释放责任</button>}
          {!closed&&(task.owner_id===member||flags.maintain)&&<button className="button danger" onClick={()=>show('cancel')}>取消任务</button>}
        </div>
      </Panel>
    </div>}
    {tab==='progress'&&<Panel title="阶段检查点">
      {data.checkpoints.length?data.checkpoints.map((r:Row)=><article className="timeline" key={r.id}><small>{chineseDate(r.created_at,true)} · {r.member_name} · {r.source.toUpperCase()} · 第 {r.epoch} 次</small>
        <h3>{r.body.stage} <Badge value={r.body.reported_state}/></h3><div className="tuning-md task-cp-md" data-testid="task-checkpoint-md"><MarkdownDocument source={String(r.body.summary || '')}/></div>
        {r.body.turn&&<p className="muted">{r.body.turn.mode==='goal'?'Goal':'对话'}第 {r.body.turn.number} 轮 · {chineseDate(r.body.turn.occurred_at,true)} · {r.body.turn.task_point}</p>}
        <ContinuationDetails value={r.body}/>
        {r.body.blockers?.length>0&&<p className="muted">阻塞 · {r.body.blockers.join('；')}</p>}{r.body.next_actions?.length>0&&<p className="muted">下一步 · {r.body.next_actions.join('；')}</p>}
        {r.body.evidence_refs?.filter((x:string)=>artifacts.some(a=>a.id===x)).map((x:string)=><a className="chip" key={x} href={'/api/v1/artifact-versions/'+x+'/download'}>{artifacts.find(a=>a.id===x)?.filename}</a>)}
      </article>):<Empty title="还没有收到检查点" description="Agent 接续后，提交的进展、阻塞和阶段总结会显示在这里。"/>}
    </Panel>}
    {tab==='runs'&&<Panel title="执行记录">
      {data.runs.length?data.runs.map((r:Row)=><article className="summary" key={r.id}><h3>第 {r.epoch} 次 · {r.member_name} <Badge value={r.reported_state}/></h3>
        <p className="muted">{r.released_at?'责任已释放':'责任登记中'} · 认领来源 {r.source.toUpperCase()} · 最近上报 {chineseDate(r.last_reported_at)}</p>
        {r.update_due_at&&<p>约定更新时间 {chineseDate(r.update_due_at)} {!r.released_at&&new Date(r.update_due_at)<new Date()&&' · 已超过'}</p>}
      </article>):<Empty title="暂无执行记录"/>}
    </Panel>}
    {tab==='artifacts'&&<Panel title="产物版本" aside={editable&&binding&&<div className="row-actions">
      <button className="button small" onClick={()=>show('document')}>新建文档</button><button className="button small" onClick={()=>show('upload')}>上传文件</button>
      <button className="button small" onClick={()=>show('link')}>登记链接</button>
    </div>}><ArtifactTable rows={artifacts} preview={setPreview}/>
      {editable&&binding&&artifacts.filter(a=>a.member_id===member&&a.kind==='inline_text'&&!artifacts.some(b=>b.document_id===a.document_id&&b.version>a.version)).map(a=><button className="button small version-action" onClick={()=>show('document',a)} key={a.id}>新增版本 · {a.filename}</button>)}
    </Panel>}
    {tab==='repositories'&&<Panel title="GitHub 版本记录" aside={flags.write&&<button className="button small" onClick={()=>show('git')}>登记提交</button>}>
      <GitCommitTable commits={data.git_commits||[]} withdraw={row=>show('withdraw-git',row)} canWithdraw={row=>flags.write&&(flags.maintain||row.member_id===member)}/>
    </Panel>}
    {tab==='collaboration'&&<div className="two-panels">
      <Panel title="留言与问题" aside={flags.write&&<div className="row-actions"><button className="button small" onClick={()=>show('comment')}>留言</button><button className="button small" onClick={()=>show('question')}>提出问题</button></div>}>
        {data.questions.length?data.questions.map((q:Row)=><article className="summary" key={q.id} id={'q-'+q.id} data-testid={'task-question-'+q.id}><small>{q.author_name} · {chineseDate(q.created_at,true)}{q.kind==='question'&&!q.answer?' · 待回答':q.answer?' · 已答复':' · 留言'}</small>
          <div className="tuning-md"><MarkdownDocument source={String(q.body || '')}/></div>{q.answer?<div className="tuning-md muted"><div className="wb-qa-role-tag"><b>答复：</b></div><MarkdownDocument source={String(q.answer)}/></div>:q.kind==='question'&&flags.write&&<button className="button small primary" onClick={()=>show('answer',q)}>回答</button>}</article>):<Empty title="暂无留言或问题"/>}
      </Panel>
      <Panel title="任务交接" aside={editable&&ownerRun&&binding&&!pendingHandoff&&<button className="button small" onClick={()=>show('handoff')}>发起交接</button>}>
        {data.handoffs.length?data.handoffs.map((r:Row)=><article className="summary" key={r.id}><span>{r.from_member} 到 {r.to_member}</span> <Badge value={r.state}/>
          {r.capsule&&<><div className="tuning-md"><MarkdownDocument source={String(r.capsule.summary || '')}/></div><ContinuationDetails value={r.capsule}/></>}
          {r.state==='pending'&&r.to_member===member&&<div className="row-actions">
            <button className="button small primary" disabled={updating} onClick={()=>void update('/handoffs/'+r.id+'/accept',{binding_id:binding?.id,expected_version:task.version})}>接手</button>
            <button className="button small" onClick={()=>void update('/handoffs/'+r.id+'/reject',{expected_version:task.version})}>拒绝</button>
          </div>}
          {r.state==='pending'&&(r.from_member===member||flags.maintain)&&<button className="button small" onClick={()=>void update('/handoffs/'+r.id+'/cancel',{expected_version:task.version})}>取消交接</button>}
        </article>):<Empty title="暂无交接记录"/>}
      </Panel>
    </div>}
    {tab==='knowledge'&&<Panel title="关联知识" aside={flags.write&&<button className="button small" onClick={()=>show('propose')}>保存知识草稿</button>}>
      {data.knowledge.length?data.knowledge.map((k:Row)=><article className="summary" key={k.id}><strong>{k.title}</strong> <Badge value={k.state}/> <Badge value={k.index_state}/></article>):<Empty title="暂无关联知识"/>}
    </Panel>}
    {tab==='sharing'&&<Panel title="业务会话关联" aside={editable&&!binding&&!canClaim&&<button className="button small" disabled={updating} onClick={()=>void attach()}>加入任务工作</button>}>
      <p className="muted">标准提交用途包括{standardUses}，按本任务可见范围使用。</p>
      {data.bindings.length?data.bindings.map((b:Row)=><article className="summary" key={b.id}><h3>{b.member_id} <Badge value={b.state}/></h3>
        <small>{b.assurance==='agent_attested'?'Agent 转述用户同意':'Web 用户确认'} · 代次 {b.generation} · {chineseDate(b.created_at)}</small>
        <p className="mono">{b.work_session_id}</p>
        {b.member_id===member&&b.state!=='revoked'&&<div className="row-actions">
          {editable&&b.state==='active'&&!hasStandardUses(b)&&<button className="button small" disabled={updating} onClick={()=>void attach(b)}>启用标准提交</button>}
          {b.state==='active'&&<button className="button small" onClick={()=>show('stop',b)}>停止上报</button>}
          <button className="button small danger" onClick={()=>show('revoke',b)}>撤回共享</button>
        </div>}
      </article>):<Empty title="暂无业务关联" description="创建、认领或接手任务时自动建立工作关联。"/>}
    </Panel>}
    </section>
    {modal&&actions(modal.kind,modal.record)}
    {preview&&<Preview id={preview} close={()=>setPreview('')}/>}
  </>;
}
