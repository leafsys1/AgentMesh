import { useEffect,useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ActionForm, DangerConfirm, Empty, ErrorMessage, Field, Icon, Link, Loading, Panel,
  chineseDate, go, useData, useRoute, val, write, type Identity, type Row } from './core';
import {ReadingHeader,ReadingPager,ReadingTabs} from './reading-workspace';
import {RepositoryMarkdown,RepositoryMirror,repositoryMirrorUrl} from './repository-mirror';
import {DockerHubBoard} from './dockerhub';

const hubTabs=[['github','GitHub'],['dockerhub','DockerHub']] as const;
type HubKind=(typeof hubTabs)[number][0];

const githubTabs=[['readme','仓库镜像'],['github','GitHub 提交'],['branches','分支'],['manual','登记记录']] as const;
type RepositoryTab=(typeof githubTabs)[number][0];

function GithubStatus({github,configured,compact=false}:{github?:Row;configured:boolean;compact?:boolean}){
  if(!github)return null;
  const labels:Record<string,string>={pending:configured?'等待同步':'自动同步未启用',ready:'同步正常',
    private:'详情仅限授权成员',restricted:'GitHub 读取权限不足',error:'同步失败，等待重试'};
  const label=labels[github.state];
  const status=[label,github.checked_at&&chineseDate(github.checked_at,true),
    github.branch_count!=null&&github.branch_count+' 个分支'].filter(Boolean).join(' · ');
  return <small className="sub" title={compact?status:undefined}>{compact?label:status}</small>;
}

function ReadmeBranchPicker({row}:{row?:Row}){
  const cache=useQueryClient();
  const saved=row?.readme_branch||'';
  const [branch,setBranch]=useState(saved),[busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null);
  useEffect(()=>setBranch(saved),[saved]);
  const branches:Row[]=row?.github?.snapshot?.branches||[];
  if(!row?.can_set_readme||!branches.length)return null;
  return <div className="repository-branch-settings">
      <form title={row.general?'保存后，部门全员可查看所选分支的 README':'保存后，项目成员可查看所选分支的 README'} onSubmit={async event=>{
        event.preventDefault();setBusy(true);setError(null);
        try{
          await write('/repositories/readme-branch',{repository:row.repository,project_id:row.project_id||undefined,
            branch:branch||null,expected_version:row.version});
          await cache.invalidateQueries({queryKey:['hub'],predicate:({queryKey})=>
            /^\/(?:repositories|repository-mirror)\?/.test(String(queryKey[1]))});
          go(repositoryMirrorUrl(row));
        }catch(cause){setError(cause);}finally{setBusy(false);}
      }}>
        <Field label="展示分支"><select value={branch} onChange={event=>setBranch(event.target.value)} disabled={busy}>
          <option value="">跟随仓库默认分支</option>
          {saved&&!branches.some(item=>item.name===saved)&&<option value={saved}>{saved}（分支不可用）</option>}
          {branches.map(item=><option value={item.name} key={item.name}>{item.name}</option>)}
        </select></Field>
        <button className="button small" disabled={busy||branch===saved}>{busy?'正在保存…':'保存展示分支'}</button>
      </form>
      <ErrorMessage error={error}/>
  </div>;
}

function RepositoryReadme({row,route,onEntry}:{row?:Row;route:string;onEntry?:(kind:string|null)=>void}){
  const readme=row?.github?.readme;
  return <section className="repository-readme" aria-label="仓库 README">
    {row?.can_browse_mirror?<RepositoryMirror row={row} route={route} onEntry={onEntry}/>:
      typeof readme?.markdown==='string'&&row?<><p className="muted repository-readme-scope">展示分支 · {readme.branch} · 仓库文件的浏览权限由仓库管理员设置</p>
        <RepositoryMarkdown source={readme.markdown} row={row} reference={{kind:'branch',name:readme.branch,sha:readme.sha}}
          path={readme.path||'README.md'}/></>:
      <Empty title={row?.github?.state==='private'?'仓库镜像尚未开放':row?.github?.state==='error'?'镜像同步失败，等待重试':'仓库镜像等待同步'}/>}
  </section>;
}

function GithubDetails({repository,github,tab}:{repository:Row;github?:Row;tab:'github'|'branches'}){
  const snapshot=github?.snapshot;
  if(!snapshot)return <Empty title={github?.state==='private'?'同步详情仅限授权成员':'暂无 GitHub 同步记录'}/>;
  if(tab==='branches'){
    if(!snapshot.branches.length)return <Empty title="仓库暂无分支"/>;
    return <div className="table-scroll"><table className="table"><thead><tr><th>分支</th><th>最新提交</th><th>作者</th><th>Git 提交时间</th></tr></thead>
      <tbody>{snapshot.branches.map((row:Row)=><tr key={row.name}>
        <td>{repository.can_browse_mirror?<Link to={repositoryMirrorUrl(repository,{kind:'branch',ref:row.name,path:''})}>{row.name}</Link>:
          <span>{row.name}</span>}
          {row.name===snapshot.default_branch&&<> <span className="chip">默认分支</span></>}</td>
        <td><MirrorCommitLink row={repository} sha={row.sha}>{row.sha.slice(0,12)}</MirrorCommitLink></td>
        <td>{row.author}</td><td>{chineseDate(row.committed_at,true)}</td>
      </tr>)}</tbody></table></div>;
  }
  if(!snapshot.commits.length)return <Empty title="仓库暂无提交"/>;
  return <div className="table-scroll"><table className="table"><thead><tr><th>提交内容</th><th>Git 作者</th><th>Git 提交时间</th><th>提交</th></tr></thead>
    <tbody>{snapshot.commits.map((row:Row)=><tr key={row.sha}>
      <td><strong>{row.subject||'无提交说明'}</strong>{row.branches.length>0&&<small className="sub">{row.branches.join(' · ')}</small>}
        <details><summary>{row.file_count==null?'提交详情':'变更文件（'+row.file_count+'）'}</summary>
          {row.body&&<p className="body-text">{row.body}</p>}
          {row.files?.length>0&&<ul>{row.files.map((file:Row,index:number)=>
            <li key={index}>{repository.can_browse_mirror&&file.status!=='D'?
              <Link to={repositoryMirrorUrl(repository,{kind:'commit',ref:row.sha,path:file.path})}><code>{file.status} {file.path}</code></Link>:
              <code>{file.status} {file.path}</code>}</li>)}</ul>}
          {row.file_count==null&&<small>该提交的文件变更超出当前同步深度，可在 GitHub 查看。</small>}
          {row.file_count>row.files?.length&&<small>其余文件可在 GitHub 查看。</small>}
        </details></td>
      <td>{row.author}</td><td>{chineseDate(row.committed_at,true)}
        {row.authored_at!==row.committed_at&&<small className="sub">编写于 {chineseDate(row.authored_at,true)}</small>}</td>
      <td><MirrorCommitLink row={repository} sha={row.sha}>{row.sha.slice(0,12)}</MirrorCommitLink></td>
    </tr>)}</tbody></table></div>;
}

function MirrorCommitLink({row,sha,children}:{row:Row;sha:string;children:string}){
  return row.can_browse_mirror?<Link className="mono" to={repositoryMirrorUrl(row,{kind:'commit',ref:sha,path:''})}
    title={sha}>{children}</Link>:<code title={sha}>{children}</code>;
}

export function CommitForm({taskId,repository,close}:{
  taskId?:string;repository?:string;close:()=>void;
}){
  const [target,setTarget]=useState('');
  const general=target==='general';
  const tasks=useData<{items:Row[]}>('/tasks?limit=50',!taskId);
  return <ActionForm title={general?'登记 GitHub 仓库':'登记 GitHub 提交'} close={close} action={(v,key)=>{
    if(general)return write('/repositories/general',{repository:val(v,'repository'),
      label:val(v,'label'),notes:val(v,'note')},'POST',key);
    return write('/tasks/'+(taskId||target)+'/git-commits',{
      commit:{repository:val(v,'repository'),sha:val(v,'sha'),branch:val(v,'branch')||undefined,
        committed_at:new Date(val(v,'committed_at')).toISOString(),note:val(v,'note')},
    },'POST',key);
  }}>
    {!taskId&&<Field label="关联任务"><select name="task_id" value={target} onChange={e=>setTarget(e.target.value)} required>
      <option value="">选择任务</option><option value="general">通用任务</option>
      {tasks.data?.items.map(t=><option key={t.id} value={t.id}>TASK-{t.number} · {t.title}</option>)}
    </select></Field>}
    <Field label="GitHub 仓库"><input name="repository" placeholder="owner/repo 或 https://github.com/owner/repo" defaultValue={repository} required maxLength={256}/></Field>
    {general?<Field label="显示名称（选填）"><input name="label" maxLength={120}/></Field>:<>
      <Field label="Commit SHA"><input name="sha" className="mono" required pattern="[a-fA-F0-9]{40}" maxLength={40}/></Field>
      <div className="form-grid"><Field label="Git 提交时间（本机时区）"><input name="committed_at" type="datetime-local" step="1" required/></Field>
        <Field label="分支（选填）"><input name="branch" maxLength={160}/></Field></div>
    </>}
    <Field label={general?'仓库说明（选填）':'版本说明（选填）'}><textarea name="note" rows={3} maxLength={general?2000:500}/></Field>
    <label className="checkline" key={String(general)}><input type="checkbox" required/>{general?
      '我确认与部门全员共享此仓库链接及登记说明':'我已确认该提交已推送，并允许与任务受众共享'}</label>
    {!general&&<ErrorMessage error={tasks.error}/>}
  </ActionForm>;
}

export function GitCommitTable({commits,withdraw,canWithdraw,mirror}:{commits:Row[];withdraw?:(row:Row)=>void;
  canWithdraw?:(row:Row)=>boolean;mirror?:Row}){
  if(!commits.length)return <Empty title="暂无登记提交" description="员工可以手动登记，或在任务检查点中上报已推送的提交。"/>;
  return <div className="table-scroll"><table className="table"><thead><tr><th>仓库 / 提交</th><th>员工</th><th>Git 提交时间</th><th>任务与操作</th></tr></thead>
    <tbody>{commits.map(row=><tr key={row.id}>
      <td>{mirror?.can_browse_mirror?<Link to={repositoryMirrorUrl(mirror,{path:''})}><strong>{row.repository}</strong></Link>:
        <a href={'https://github.com/'+row.repository} target="_blank" rel="noreferrer"><strong>{row.repository}</strong></a>}
        <small className="sub">{row.branch||'分支未登记'} · {row.source==='mcp'?'Agent 上报':'手工登记'}</small>
        {row.note&&<small className="sub">{row.note}</small>}</td>
      <td>{row.member_name}</td><td>{chineseDate(row.committed_at,true)}<small className="sub">登记于 {chineseDate(row.created_at,true)}</small></td>
      <td><div className="row-actions">{mirror?.can_browse_mirror?<MirrorCommitLink row={mirror} sha={row.sha}>{row.sha.slice(0,12)}</MirrorCommitLink>:
        <a className="button small mono" href={row.url} title={row.sha} target="_blank" rel="noreferrer">{row.sha.slice(0,12)} <Icon name="link"/></a>}
        {row.task_id&&<Link to={'/tasks/'+row.task_id}>TASK-{row.task_number} {row.task_title}</Link>}
        {withdraw&&canWithdraw?.(row)&&<button className="button small" onClick={()=>withdraw(row)}>撤回登记</button>}</div></td>
    </tr>)}</tbody></table></div>;
}

export function RepositoriesPage({me}:{me:Identity}){
  const [query,setQuery]=useState(''),[search,setSearch]=useState(''),[member,setMember]=useState(''),[cursor,setCursor]=useState(0);
  const [catalog,setCatalog]=useState<Row|null>(null),[record,setRecord]=useState(false);
  const route=useRoute(),routeSp=new URLSearchParams(route.split('?')[1]),selected=routeSp.get('repository');
  const hub:HubKind=routeSp.get('hub')==='dockerhub'&&!selected?'dockerhub':'github';
  const [tab,setTab]=useState<RepositoryTab>('readme');
  const [removing,setRemoving]=useState<Row|null>(null);
  useEffect(()=>setTab('readme'),[route]);
  const isAdmin=['admin','owner'].includes(me.member.role);
  const filters=new URLSearchParams({cursor:String(cursor)});
  if(member)filters.set('member_id',member);
  if(search)filters.set('query',search);
  const board=useData('/repositories?'+filters,true,20000);
  const directory=useData<{members:Row[]}>('/members');
  const detailParams=new URLSearchParams(selected?{repository:selected}:{});
  const scopedProject=new URLSearchParams(route.split('?')[1]).get('project_id');
  if(scopedProject)detailParams.set('project_id',scopedProject);
  if(member)detailParams.set('member_id',member);
  const detail=useData('/repositories?'+detailParams,Boolean(selected),20000);
  const active=detail.data?.repositories?.find((row:Row)=>row.repository===selected);
  const [copied,setCopied]=useState(false);
  const [entryKind,setEntryKind]=useState<string|null>(null);
  useEffect(()=>setEntryKind(null),[route]);
  // 原仓地址与复制地址都跟随当前浏览的分支和目录层级，而不是永远指向 main。
  const routeQuery=new URLSearchParams(route.split('?')[1]);
  const currentRef=routeQuery.get('ref')||active?.readme_branch||'';
  const currentPath=(routeQuery.get('path')||'').replace(/^\/+|\/+$/g,'');
  const githubLocation=(()=>{
    if(!active)return '';
    const base=active.url.replace(/\.git$/,'');
    const segment=entryKind==='file'||entryKind==='symlink'?'blob':entryKind==='submodule'?'tree':'tree';
    const ref=currentRef?encodeURIComponent(currentRef):'';
    if(!ref)return base;
    return [base,segment,ref,currentPath].filter(Boolean).join('/');
  })();
  async function copyRepositoryUrl(){
    if(!active||!githubLocation)return;
    try{await navigator.clipboard.writeText(githubLocation);setCopied(true);setTimeout(()=>setCopied(false),2000);}
    catch{/* 浏览器拒绝剪贴板时保持按钮原样 */}
  }
  const reset=()=>{setCursor(0);if(selected)go('/repositories');};
  const switchHub=(next:HubKind)=>{
    go(next==='dockerhub'?'/repositories?hub=dockerhub':'/repositories');
  };
  const hubTabsEl = <ReadingTabs label="仓库类型" tabs={hubTabs} value={hub} onChange={switchHub}/>;
  return <>
    {!selected && hub !== 'dockerhub' && <div className="repo-hub-tabs-bar" data-testid="repositories-hub-tabs">
      {hubTabsEl}
    </div>}
    {hub==='dockerhub'&&!selected?<DockerHubBoard me={me} tabsSlot={hubTabsEl}/>:<>
    {!selected&&<ReadingHeader description="GitHub 仓库、提交与任务"
      controls={<form className="filters" onSubmit={e=>{e.preventDefault();reset();setSearch(query.trim());}}>
      <label className="search"><Icon name="search"/><input aria-label="仓库关键词" placeholder="搜索仓库、任务或员工" value={query} onChange={e=>setQuery(e.target.value)} maxLength={160}/></label>
      <select aria-label="员工" value={member} onChange={e=>{reset();setMember(e.target.value);}}>
        <option value="">全部员工</option>{directory.data?.members.map(m=><option key={m.id} value={m.id}>{m.name}</option>)}
      </select><button className="button">搜索</button>
    </form>}
      actions={<>{['owner','admin'].includes(me.member.role)&&<button className="button" onClick={()=>setCatalog({general:true})}>登记仓库</button>}
        {me.member.role!=='viewer'&&<button className="button primary" onClick={()=>setRecord(true)}><Icon name="plus"/> 登记提交</button>}</>}/>}
    <div className="reading-table" key={selected||filters.toString()}>
    {selected?<section className="panel repository-detail">
      <header className="repository-detail-bar">
        <h2>{active?.label||selected}</h2>
        <ReadingTabs label="仓库详情" tabs={githubTabs} value={tab} onChange={setTab}/>
        {tab==='readme'&&<ReadmeBranchPicker row={active}/>}
        <div className="row-actions repository-detail-actions">
          <GithubStatus github={active?.github} configured={Boolean(detail.data?.github_configured)} compact/>
          {active&&<a className="button small" href={githubLocation} target="_blank" rel="noreferrer">GitHub 原仓</a>}
          {active&&<button className="button small" onClick={()=>void copyRepositoryUrl()}>{copied?'已复制':'复制仓库地址'}</button>}
          {active&&me.member.role==='owner'&&<button className="button small danger" onClick={()=>setRemoving(active)}>删除仓库</button>}
          <Link className="button small" to="/repositories">返回仓库</Link>
        </div>
      </header>
      <ErrorMessage error={detail.error}/>{detail.isPending?<Loading/>:tab==='manual'?<GitCommitTable commits={detail.data?.history||[]} mirror={active}/>:
        tab==='readme'?<RepositoryReadme row={active} route={route} onEntry={setEntryKind}/>:active&&<GithubDetails repository={active} github={active.github} tab={tab}/>}
    </section>:
    <Panel><ErrorMessage error={board.error||directory.error}/>
      {board.isPending?<Loading/>:board.data?.repositories.length?<div className="table-scroll repository-list"><table className="table" aria-label="GitHub 仓库">
        <thead><tr><th>仓库</th><th>最近 GitHub 提交</th><th>登记人和任务</th><th>操作</th></tr></thead>
        <tbody>{board.data.repositories.map((r:Row)=><tr key={r.repository}>
          <td><Link to={repositoryMirrorUrl(r)}><strong>{r.label}</strong></Link><small className="sub">{[r.general?'部门全员':r.project_name,r.label!==r.repository?r.repository:null].filter(Boolean).join(' · ')}</small>{r.notes&&<small className="sub">{r.notes}</small>}</td>
          <td>{r.github?.latest&&<><MirrorCommitLink row={r} sha={r.github.latest.sha}>{r.github.latest.subject||r.github.latest.sha.slice(0,12)}</MirrorCommitLink>
            <small className="sub">{r.github.latest.author} · {chineseDate(r.github.latest.committed_at,true)}</small></>}
            <GithubStatus github={r.github} configured={Boolean(board.data.github_configured)}/></td>
          <td>{r.latest?<>{r.latest.member_name}<small className="sub"><Link to={'/tasks/'+r.latest.task_id}>TASK-{r.latest.task_number} {r.latest.task_title}</Link></small></>:r.general&&<span className="muted">通用任务</span>}</td>
          <td><div className="row-actions"><Link className="button small" to={repositoryMirrorUrl(r,{path:''})}>打开镜像</Link>
            {me.member.role!=='viewer'&&r.can_edit&&<button className="button small" onClick={()=>setCatalog(r)}>编辑仓库</button>}</div></td>
        </tr>)}</tbody></table></div>:<Empty title="暂无可见仓库" description="可登记部门共享仓库，也可在任务中上报提交。"/>}
      <ReadingPager previous={cursor>0?()=>setCursor(Math.max(0,cursor-80)):undefined}
        next={board.data?.next_cursor?()=>setCursor(board.data.next_cursor):undefined}/>
    </Panel>}
    </div>
    {removing&&<DangerConfirm title={'删除仓库 '+removing.label} confirm={removing.repository}
      close={()=>setRemoving(null)} action={(key)=>write('/repositories',{repository:removing.repository},'DELETE',key)}>
      <p>将移除 <strong>{removing.repository}</strong> 的部门级与项目级登记和 GitHub 抓取缓存，
        并把该仓库下的提交记录归档（不再显示在看板，数据仍保留）。</p>
      <p className="muted">任务本身不受影响；如果只是名称或说明写错，请用「编辑仓库」修正。</p>
    </DangerConfirm>}
    {catalog&&<ActionForm title={catalog.version?'编辑仓库':'登记仓库'} close={()=>setCatalog(null)} action={(v,key)=>write(catalog.general?'/repositories/general':'/repositories',{
      project_id:catalog.general?undefined:catalog.project_id,repository:catalog.repository||val(v,'repository'),
      label:val(v,'label'),notes:val(v,'notes'),expected_version:catalog.version||undefined,
      share_git_metadata:isAdmin?Boolean(v.share_git_metadata):undefined,
      share_mirror:isAdmin?Boolean(v.share_mirror):undefined},'POST',key)}>
      <Field label="GitHub 仓库"><input name="repository" defaultValue={catalog.repository} readOnly={Boolean(catalog.repository)} required maxLength={256} placeholder="owner/repo 或 GitHub 仓库链接"/></Field>
      <Field label={catalog.general?'显示名称（选填）':'显示名称'}><input name="label" defaultValue={catalog.label} required={!catalog.general} maxLength={120}/></Field>
      <Field label="维护说明"><textarea name="notes" rows={4} defaultValue={catalog.notes||''} maxLength={2000}/></Field>
      {catalog.general&&<label className="checkline"><input type="checkbox" required/>我确认与部门全员共享此仓库链接及登记说明</label>}
      {isAdmin&&<label className="checkline"><input type="checkbox" name="share_git_metadata" defaultChecked={catalog.share_git_metadata}/>
        向{catalog.general?'部门全员':'项目成员'}开放此仓库的 GitHub 提交说明、变更文件名和分支</label>}
      {isAdmin&&<label className="checkline"><input type="checkbox" name="share_mirror" defaultChecked={catalog.share_mirror}/>
        允许{catalog.general?'部门全员':'项目成员'}浏览和下载私有仓库镜像中的文件</label>}
    </ActionForm>}
    {record&&<CommitForm repository={selected||undefined} close={()=>setRecord(false)}/>}
    </>}
  </>;
}
