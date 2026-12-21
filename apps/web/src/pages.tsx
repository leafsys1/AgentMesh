import {onboardingPrompt} from './onboarding';
import {formatResourceLogin} from './resource-login';
import {useDailyRuns} from './daily-status';
import {fileAccept,KnowledgeReader,uploadKnowledge} from './knowledge-content';
import {FolderField,FolderOverview,KnowledgeTree,MoveFolderForm,folderPageSizes,folderPath,useKnowledgeDrag,type FilePosition,type Folder,type FolderPlacement} from './knowledge-folders';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import accountLimits from '../../../packages/contracts/account-limits.json';
import {ActionForm, api, Badge, chineseDate, copy, DangerConfirm, Empty, ErrorMessage, Field, Icon, Link, Loading, MemberSelect, Panel, parts, pretty, today, type Identity, type Row, uid, useData, useRoute, val, write} from './core';
import {ArtifactTable} from './tasks';
import {Preview} from './artifact-preview';
import {defaultLogPageSize,LogPager,LogPageSize,LogRefresh,ReadingHeader,ReadingPager,ReadingTabs,ReaderSplit,type LogPagination} from './reading-workspace';

const passwordBounds={minLength:accountLimits.passwordMinLength,maxLength:accountLimits.passwordMaxLength};
const passwordMinLabel='至少 '+accountLimits.passwordMinLength+' 个字符';

function PasswordForm({close}:{close:()=>void}){
  return <ActionForm title="修改组织密码" close={close}
    action={async values=>{
      const next=val(values,'next');
      if(next!==val(values,'repeat'))throw new Error('两次输入的新密码不同');
      await api('/password','POST',{current:val(values,'current'),next});
    }}>
    <Field label="当前密码"><input type="password" name="current" autoComplete="current-password" required/></Field>
    <Field label="新密码" hint={passwordMinLabel}><input type="password" name="next" autoComplete="new-password" {...passwordBounds} required/></Field>
    <Field label="再次输入新密码"><input type="password" name="repeat" autoComplete="new-password" {...passwordBounds} required/></Field>
  </ActionForm>;
}

function TokenValidityField(){
  return <Field label="有效期（天）" hint={'1–'+accountLimits.tokenMaxDays.toLocaleString('zh-CN')+' 天'}>
    <input type="number" name="days" min={1} max={accountLimits.tokenMaxDays} defaultValue={accountLimits.tokenDefaultDays} required/>
  </Field>;
}

export function CopyBlock({text,label='复制',prepare}:{text:string;label?:string;prepare?:()=>void}){
  const [message,setMessage]=useState('');
  return <div className="copy-block"><button type="button" className="button small" onClick={()=>{prepare?.();void copy(text).then(()=>setMessage('已复制')).catch(e=>setMessage(e.message));}}><Icon name="copy"/> {label}</button>
    <pre>{text}</pre>{message&&<small role="status">{message}</small>}</div>;
}
function dshMcpConfig(url:string){
  return `- insert:
    - id: agentmesh-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: agentmesh
        transport: streamable-http
        url: ${JSON.stringify(url)}`;
}
function downloadSetupCredential(memory:Row,filename:string,mcp?:Row){
  const contents={member_id:memory.member_id,...(mcp?{mcp_url:mcp.mcp_url}:{}),
    memory:{recall_url:memory.memory_recall_url,token:memory.token}};
  const url=URL.createObjectURL(new Blob([JSON.stringify(contents,null,2)+'\n'],{type:'application/json'}));
  const link=document.createElement('a');link.href=url;link.download=filename;link.click();
  setTimeout(()=>URL.revokeObjectURL(url),60000);
}

function McpInstall({url,memberId}:{url:string;memberId:string}){
  const [choice,setChoice]=useState<'agent'|'codex'|'dsh'|'url'>('agent');
  const options={
    agent:{tab:'交给 Agent 安装',label:'复制安装提示词',hint:'将整段私下交给员工。Agent 会接入 MCP、配置会话续传，并在日常入口的新会话里验证。',text:onboardingPrompt({mcpUrl:url,memberId})},
    codex:{tab:'Codex CLI',label:'复制安装命令',hint:'首次接入可运行此命令。已有 team_hub 时，用安装提示词迁移原配置。',text:
      `codex mcp add agentmesh --url '${url.replaceAll("'", "'\\''")}'`},
    dsh:{tab:'DeepSeek Harness',label:'复制 DSH 配置',hint:'合并到员工现有的 DSH profile 或 patch。',text:dshMcpConfig(url)},
    url:{tab:'仅地址',label:'复制完整地址',hint:'粘贴到客户端的 Streamable HTTP URL 栏，也可以在浏览器验证员工身份。',text:url},
  } as const;
  const selected=options[choice];
  return <>
    <div className="segmented standalone mcp-install-options" role="group" aria-label="MCP 安装方式">
      {(Object.keys(options) as (keyof typeof options)[]).map(key=><button key={key} type="button"
        aria-pressed={key===choice} onClick={()=>setChoice(key)}>{options[key].tab}</button>)}
    </div>
    <p className="muted">{selected.hint}</p>
    <CopyBlock key={choice} text={selected.text} label={selected.label}/>
    <p className="muted">完整地址包含员工凭据，仅在本次签发时显示。</p>
  </>;
}
function SavedCredential({credential,close}:{credential:Row;close:()=>void}){
  const mcp=credential.scope==='mcp'?credential:credential.mcp;
  const memory=credential.scope==='memory'?credential:credential.memory;
  const bundled=Boolean(mcp&&memory);
  const filename=memory?'agentmesh-'+(bundled?'onboarding':'work-memory')+'-'+memory.member_id+'-'+memory.id.slice(0,8)+'.json':'';
  const title=bundled?'AgentMesh 一键接入':memory?'工作记忆召回配置':'MCP 安装配置';
  return <ActionForm title={title} close={close} label="完成" action={async()=>{}} wide>
    {memory?<>
      <p>请在准备接入的电脑上下载凭据，然后把复制的安装提示词发给正在使用的 Agent。</p>
      <CopyBlock label="下载凭据并复制安装提示词"
        text={onboardingPrompt({memberId:memory.member_id,credentialFile:filename,bundledMcp:bundled})}
        prepare={()=>downloadSetupCredential(memory,filename,mcp)}/>
      <details className="section-separator"><summary>手动召回接口</summary>
        <CopyBlock label="复制召回配置" text={JSON.stringify({
          url:memory.memory_recall_url,
          method:'POST',
          headers:{Authorization:'Bearer '+memory.token,'Content-Type':'application/json','x-hub-memory-member':memory.member_id},
          body:{query:'继续上次的任务'},
        },null,2)}/>
        <p className="muted">Hindsight 风格召回路径</p>
        <CopyBlock text={memory.memory_compatible_url}/>
      </details>
    </>:<McpInstall url={mcp.mcp_url} memberId={mcp.member_id}/>}
  </ActionForm>;
}
function TokenDeleteDialog({token,path,close}:{token:Row;path:string;close:()=>void}){
  return <ActionForm title="删除已撤回令牌" close={close} label="确认删除" action={()=>api(path+'/'+token.id,'DELETE')}>
    <p>删除「{token.label}」后，它会从令牌列表移除。历史接入日志和审计记录仍可查询。</p>
  </ActionForm>;
}
export function AccessPage(){
  const caps=useData('/capabilities'),tokens=useData('/tokens');
  const [modal,setModal]=useState(false),[password,setPassword]=useState(false),[client,setClient]=useState('codex'),[credential,setCredential]=useState<Row|null>(null),[error,setError]=useState<unknown>(null);
  const [scope,setScope]=useState('mcp');
  const [resumePrompt,setResumePrompt]=useState(false);
  const [deleting,setDeleting]=useState<Row|null>(null);
  const cache=useQueryClient();
  const mcp=caps.data?.mcp_url||'https://mcp.leafs.dpdns.org:8899/mcp';
  const mem=caps.data?.memory_url||new URL(mcp).origin;
  const snippet=client==='codex'?`[mcp_servers.agentmesh]\nurl = "${mcp}/<员工令牌>"`:
      dshMcpConfig(mcp+'/<员工令牌>');
  return <>
    <ReadingHeader description="让现有 Agent 认领任务、报告进展、提交选定产物和检索授权资料。"
      actions={<><button className="button" onClick={()=>setPassword(true)}>修改组织密码</button>
        <button className="button primary" onClick={()=>{setScope('mcp');setModal(true);}}><Icon name="plus"/> 签发组织令牌</button></>}/>
    <div className="two-panels">
      <Panel title="原生客户端配置" aside={caps.data?.tools&&<span className="chip">{caps.data.tools.length} 个工具</span>}>
        <div className="segmented standalone"><button aria-pressed={client==='codex'} onClick={()=>setClient('codex')}>Codex CLI</button><button aria-pressed={client==='dsh'} onClick={()=>setClient('dsh')}>DeepSeek Harness</button></div>
        <p className="muted">以下为配置示例。签发后可直接复制已填好个人 URL 的安装内容。</p>
        <CopyBlock text={snippet}/>
        <div className="section-separator"><h3>对话中的接入提示</h3><CopyBlock text="这次工作要接入团队工作台。请先查授权项目和任务，按我确认的目标创建或认领，并启用任务的标准提交用途。"/></div>
        <p className="muted">工具由原生客户端加载。任务关联和上报以服务端回执为准。</p>
      </Panel>
      <Panel title="入口与诊断">
        <dl className="facts stacked"><dt>组织 MCP</dt><dd className="mono">{mcp}</dd><dt>授权记忆 API</dt><dd className="mono">{mem}/api/v1/memory/recall</dd>
          <dt>记忆后端</dt><dd><Badge value={caps.data?.memory?.state||'unknown'}/></dd><dt>授权方式</dt><dd>个人组织访问令牌</dd></dl>
        <p className="muted">工作台通过独立的员工令牌确认身份，按任务及共享授权筛选可召回的资料。新任务记忆按任务分库，独立组织知识共用一个 Hindsight 库。</p>
        <button className="button" onClick={()=>void caps.refetch()}>刷新平台能力</button>
        <p className="muted">已接入的员工可复用现有令牌，原位升级或补装会话续传适配。</p>
        <button type="button" className="button" onClick={()=>setResumePrompt(true)}>升级或补装续传适配</button>
      </Panel>
    </div>
    <Panel title="我的组织令牌">
      <ErrorMessage error={error||caps.error||tokens.error}/>
      {tokens.data?.tokens.length?<div className="table-scroll"><table className="table"><thead><tr><th>标签</th><th>用途</th><th>有效期</th><th>最后成功连接</th><th>操作</th></tr></thead>
      <tbody>{tokens.data.tokens.map((t:Row)=><Fragment key={t.id}><tr><td><strong>{t.label}</strong></td><td>{t.scope==='mcp'?'上报 MCP':'授权记忆'}</td><td>{chineseDate(t.expires_at,true)}</td>
        <td>{chineseDate(t.last_used_at)}</td><td><div className="row-actions">
          {t.scope==='mcp'&&<Link className="button small" to={'/logs/mcp?token_id='+t.id}>接入日志</Link>}
          {t.revoked_at?<><Badge value="revoked"/><button className="button small danger" onClick={()=>setDeleting(t)}>删除</button></>:<button className="button small danger" onClick={async()=>{try{await api('/tokens/'+t.id+'/revoke','POST',{});await cache.invalidateQueries({queryKey:['hub','/tokens']});}catch(e){setError(e);}}}>撤销</button>}
        </div></td></tr>
      </Fragment>)}</tbody></table></div>:
        <Empty title="暂无组织令牌" description="选择用途和有效期，签发后在现有 Agent 配置对应入口。"/>}
    </Panel>
    {modal&&<ActionForm title="签发组织访问令牌" close={()=>setModal(false)} label="签发" action={async v=>{
      const primary=val(v,'scope'),paired=v.pair==='on';
      setCredential(await api('/tokens','POST',{label:val(v,'label'),scope:primary,days:Number(val(v,'days')),
        ...(primary==='mcp'?{with_memory:paired}:{with_mcp:paired})}));
    }}>
      <Field label="设备或用途标签"><input name="label" required maxLength={80} placeholder="例如 办公电脑 Codex"/></Field>
      <Field label="授权范围"><select name="scope" value={scope} onChange={e=>setScope(e.target.value)}><option value="mcp">组织 MCP 工具</option><option value="memory">工作记忆召回</option></select></Field>
      <label className="checkline"><input type="checkbox" name="pair" defaultChecked/>一并签发{scope==='mcp'?'工作记忆召回令牌':' MCP 令牌'}，复制一份提示词完成首次接入</label>
      <TokenValidityField/>
    </ActionForm>}
    {resumePrompt&&<ActionForm title="升级或补装续传适配" close={()=>setResumePrompt(false)} label="完成" action={async()=>{}} wide>
      <p>把提示词交给原来接入团队 MCP 的 Agent。升级沿用现有令牌、配置、会话关联和本机补报队列。</p>
      <CopyBlock text={onboardingPrompt({mcpUrl:mcp,existingMcp:true})} label="复制升级提示词"/>
    </ActionForm>}
    {credential&&!modal&&<SavedCredential credential={credential} close={()=>setCredential(null)}/>}
    {deleting&&<TokenDeleteDialog token={deleting} path="/tokens" close={()=>setDeleting(null)}/>}
    {password&&<PasswordForm close={()=>setPassword(false)}/>}
  </>;
}

export function ArtifactsPage({tabs}:{tabs:ReactNode}){
  const [preview,setPreview]=useState(''),[query,setQuery]=useState(''),[day,setDay]=useState('');
  const [page,setPage]=useState(1),[limit,setLimit]=useState(defaultLogPageSize);
  const params=new URLSearchParams({page:String(page),limit:String(limit)});
  if(query.trim())params.set('query',query.trim());
  if(day)params.set('day',day);
  const data=useData<{artifacts:Row[];pagination:LogPagination}>('/artifacts?'+params);
  return <><ReadingHeader
    controls={<div className="filters">{tabs}
      <label className="search"><Icon name="search"/><input aria-label="筛选产物" value={query} maxLength={160}
        onChange={e=>{setQuery(e.target.value);setPage(1);}} placeholder="搜索历史文件名或任务名称"/></label>
      <label className="filters">提交日期<input type="date" aria-label="提交日期" value={day}
        onChange={e=>{setDay(e.target.value);setPage(1);}}/></label>
      {day&&<button className="button small" onClick={()=>{setDay('');setPage(1);}}>全部日期</button>}
    </div>}
    actions={<><LogPageSize value={limit} onChange={size=>{setLimit(size);setPage(1);}}/>
      <LogPager label="产物分页" pagination={data.data?.pagination} busy={data.isFetching} onPage={setPage}/></>}/>
    <div className="reading-table" key={params.toString()}>
      <Panel title="产物目录"><ErrorMessage error={data.error}/>{data.isPending?<Loading/>:!data.error&&(
        data.data?.artifacts.length?<ArtifactTable rows={data.data.artifacts} preview={setPreview}/>:<Empty title="没有匹配的产物"/>)}</Panel>
    </div>
    {preview&&<Preview id={preview} close={()=>setPreview('')}/>}</>;
}

function KnowledgeDraftForm({id,close}:{id:string;close:()=>void}){
  const draft=useData('/knowledge/'+id+'/draft');
  if(!draft.data)return <ActionForm title="编辑知识草稿" close={close} label="关闭" action={async()=>{}}>
    <ErrorMessage error={draft.error}/>{draft.isPending&&<Loading/>}
  </ActionForm>;
  const {title,body,generation}=draft.data;
  return <ActionForm title="编辑知识草稿" close={close} wide action={(v,key)=>write('/knowledge/'+id+'/draft',{
    title:val(v,'title'),body:val(v,'body'),expected_generation:generation,
  },'PATCH',key)}>
    <Field label="标题"><input name="title" defaultValue={title} maxLength={160} required/></Field>
    <Field label="正文"><textarea name="body" rows={10} defaultValue={body} maxLength={8000} required/></Field>
  </ActionForm>;
}

function NewKnowledgeForm({serverDay,folders,initialFolder,close,onDraft,onCompile}:{
  serverDay?:string;folders:Folder[];initialFolder:string;close:()=>void;onDraft:(id:string,folder:string)=>void;onCompile:()=>void;
}){
  const [mode,setMode]=useState('manual'),[title,setTitle]=useState(''),[body,setBody]=useState('');
  const [file,setFile]=useState<File|null>(null),[fileKey,setFileKey]=useState('');
  return <ActionForm title="新建知识" close={close} wide label={mode==='codex'?'提交整理':mode==='upload'?'上传并保存':'保存草稿'}
    action={async(v,key)=>{
      const day=val(v,'day'),folderId=val(v,'folder_id')||undefined;
      if(mode==='manual'){
        const receipt=await write('/knowledge/manual',{day,title:val(v,'title'),body:val(v,'body'),folder_id:folderId},'POST',key);
        onDraft(receipt.knowledge.id,folderId||'root');
        return;
      }
      if(mode==='upload'){
        if(!file)throw new Error('请选择要上传的附件');
        const receipt=await uploadKnowledge(file,day,val(v,'title'),key,folderId);
        onDraft(receipt.knowledge.id,folderId||'root');
        return;
      }
      const receipt=await write('/knowledge/compile',{day},'POST',key);
      onCompile();
      if(receipt.generation?.message)throw new Error(receipt.generation.message);
    }}>
    <div className="form-grid">
      <Field label="日期（北京时间）"><input name="day" type="date" defaultValue={serverDay||today()} required/></Field>
      <Field label="编写方式"><select name="mode" value={mode} onChange={e=>setMode(e.target.value)}>
        <option value="manual">手工编写</option><option value="codex">智能整理</option><option value="upload">上传附件</option>
      </select></Field>
    </div>
    {mode!=='codex'&&<FolderField folders={folders} initial={initialFolder}/>}
    {mode==='manual'?<>
      <Field label="标题"><input name="title" maxLength={160} value={title} onChange={e=>setTitle(e.target.value)} required/></Field>
      <Field label="知识正文"><textarea name="body" rows={12} maxLength={8000} value={body} onChange={e=>setBody(e.target.value)} placeholder="支持 Markdown" required/></Field>
    </>:mode==='upload'?<>
      <Field label="附件" hint="支持 Markdown、HTML、PDF、Word、PowerPoint。单件上限 16 MiB，Markdown 上限 512 KiB。">
        <input type="file" accept={fileAccept} required onChange={e=>{
          const next=e.target.files?.[0]||null;
          setFile(next);setFileKey(uid());
          if(next)setTitle(next.name.replace(/\.[^.]+$/,'').slice(0,160));
        }}/>
      </Field>
      <input type="hidden" name="file_key" value={fileKey}/>
      <Field label="标题"><input name="title" maxLength={160} value={title} onChange={e=>setTitle(e.target.value)} required/></Field>
      <p className="muted">HTML 请上传内置脚本、样式及所需资源的单文件。</p>
    </>:<p className="muted">根据所选日期的授权任务记录与工作记忆整理草稿，保存到「团队任务」。</p>}
  </ActionForm>;
}

function SharedKnowledgeItems({id}:{id:string}){
  const [open,setOpen]=useState(false);
  const result=useData<{items:Row[]}>('/sharing-collections/'+id+'/items',open);
  return <details onToggle={event=>setOpen(event.currentTarget.open)}><summary>查看条目</summary>
    {open&&<><ErrorMessage error={result.error}/>{result.isPending?<Loading/>:
      result.data?.items.length?<ul>{result.data.items.map(item=><li key={item.id}>
        <Link to={'/knowledge?item='+item.id}>{item.title}</Link></li>)}</ul>:<p className="muted">暂无可查看条目</p>}</>}
  </details>;
}

export function KnowledgePage({me}:{me:Identity}){
  const [query,setQuery]=useState(''),[value,setValue]=useState(''),
    [error,setError]=useState<unknown>(null),[draft,setDraft]=useState('');
  const [tab,setTab]=useState<'knowledge'|'drafts'|'collections'>('knowledge'),[current,setCurrent]=useState('');
  const [history,setHistory]=useState<string[]>([]),[folder,setFolder]=useState('root');
  const [folderPage,setFolderPage]=useState(1),[folderLimit,setFolderLimit]=useState(folderPageSizes[0]);
  const [folderKeyword,setFolderKeyword]=useState(''),[folderView,setFolderView]=useState<'list'|'cards'>('list');
  const [creatingFolder,setCreatingFolder]=useState(false),[moving,setMoving]=useState<Row|null>(null);
  const [deletingFolder,setDeletingFolder]=useState<Folder|null>(null);
  const [renamingFolder,setRenamingFolder]=useState<Folder|null>(null),[movingFolder,setMovingFolder]=useState<Folder|null>(null);
  const [movePending,setMovePending]=useState(false);
  const directories=useData<{folders:Folder[]}>('/knowledge/folders');
  const folders=directories.data?.folders||[];
  const before=history.at(-1);
  const library=tab==='knowledge',reading=tab!=='collections',searching=library&&Boolean(value);
  const browsing=library&&!searching;
  const scope=library?'library':'drafts';
  const filter=new URLSearchParams({scope_selector:scope,...(library?{folder,page:String(folderPage),limit:String(folderLimit),
    ...(folderKeyword?{query:folderKeyword}:{})}:before?{before}:{})});
  const list=useData<{items:Row[];next_cursor?:string|null;pagination?:LogPagination;hindsight:Row}>('/knowledge?'+filter,reading&&!searching);
  const search=useData<{items:Row[];hindsight:Row}>('/knowledge/search?q='+encodeURIComponent(value)+'&scope_selector=library',searching);
  const sets=useData('/sharing-collections',!reading),body=searching?search:list,cache=useQueryClient();
  const {runs}=useDailyRuns('knowledge'),serverDate=useData('/daily-date');
  const [creating,setCreating]=useState(false),[publishing,setPublishing]=useState<Row|null>(null);
  const route=useRoute(),linked=new URLSearchParams(route.split('?')[1]).get('item')||'';
  const [linkedItem,setLinkedItem]=useState(linked);
  const focused=linkedItem||(searching&&!current?search.data?.items[0]?.id:'')||'';
  const detail=useData('/knowledge/'+focused,Boolean(focused));
  useEffect(()=>{
    setLinkedItem(linked);
    if(linked){setTab('knowledge');setValue('');setQuery('');setCurrent(linked);setHistory([]);setFolderPage(1);setFolderKeyword('');}
  },[linked]);
  useEffect(()=>{
    if(linked&&detail.data?.id===linked){
      setFolder(detail.data.folder_id||'root');
      if(['draft','in_review'].includes(detail.data.state)&&detail.data.member_id===me.member.id)setTab('drafts');
    }
  },[linked,detail.data?.id,detail.data?.folder_id,detail.data?.state,detail.data?.member_id,me.member.id]);
  const action=async(path:string)=>{
    setError(null);
    try{await write(path,{});await cache.invalidateQueries({queryKey:['hub']});}catch(error){setError(error);}
  };
  const closeItem=()=>{setCurrent('');setLinkedItem('');};
  const reset=()=>{closeItem();setHistory([]);setFolderPage(1);setFolderKeyword('');};
  const selectFolder=(id:string)=>{reset();setFolder(id);};
  const moveInTree=async(path:string,input:Row,onMoved:()=>void)=>{
    setMovePending(true);setError(null);
    try{
      await write(path,input,'PATCH');
      await cache.invalidateQueries({queryKey:['hub'],predicate:({queryKey})=>String(queryKey[1]).startsWith('/knowledge')});
      onMoved();
    }catch(error){setError(error);}
    finally{setMovePending(false);}
  };
  const moveFolder=(id:string,destination:FolderPlacement)=>
    moveInTree('/knowledge/folders/'+id,{destination},()=>selectFolder(id));
  const moveFile=(id:string,target:string|null,position:FilePosition)=>
    moveInTree('/knowledge/'+id+'/folder',{folder_id:target,position},()=>{if((target||'root')!==folder)selectFolder(target||'root');});
  const drag=useKnowledgeDrag({folders,onMove:moveFolder,onMoveFile:moveFile,movePending});
  const selectItem=(id:string,path=folder)=>{
    if(path!==folder){setFolder(path);setHistory([]);setFolderPage(1);setFolderKeyword('');}
    setCurrent(id);
    setLinkedItem(id);
  };
  const openDraft=(id:string,path:string)=>{
    reset();setTab('drafts');setQuery('');setValue('');setFolder(path);setLinkedItem(id);setCurrent(id);
  };
  const next=!searching?list.data?.next_cursor:null;
  const listed=body.data?.items||[];
  const entries=[
    ...listed.map(row=>({id:row.id,title:row.title,
      meta:[row.authored_on||row.compiled_on||chineseDate(row.created_at,true),row.author_name,pretty(row.state)].filter(Boolean).join(' · ')})),
  ];
  const active=current||(searching?entries[0]?.id:undefined);
  const row=!detail.error&&detail.data?.id===active?detail.data:undefined;
  const details=row&&[
    row.author_name,row.authored_on||row.compiled_on||chineseDate(row.created_at,true),
    row.group_name||(row.authored_on&&row.state==='draft'?'本人草稿':null),
    row.folder_id?folderPath(folders,row.folder_id):null,
    row.compiled_on?'整理自 '+row.source_count+' 条授权记录':null,
  ].filter(Boolean).join(' · ');
  return <>
    <ReadingHeader description="Wiki 与工作摘要"
      controls={<div className="knowledge-controls">
        {tab==='knowledge'&&<form className="filters" onSubmit={e=>{e.preventDefault();reset();setValue(query.trim());}}>
          <label className="search"><Icon name="search"/><input aria-label="知识关键词" placeholder="搜索已发布知识" value={query} onChange={e=>setQuery(e.target.value)}/></label>
          <button className="button">搜索</button>
          {value&&<button type="button" className="button" onClick={()=>{reset();setValue('');setQuery('');}}>清除搜索</button>}
        </form>}
        <ReadingTabs label="知识视图" tabs={ [['knowledge','组织知识'],['drafts','待发布草稿'],['collections','共享记录']] } value={tab}
          onChange={view=>{setTab(view);reset();setValue('');setQuery('');}}/>
      </div>}
      actions={<><Badge value={body.data?.hindsight?.state||'unknown'}/>
        {me.member.role!=='viewer'&&<button type="button" className="button primary" onClick={()=>setCreating(true)}>新建知识</button>}</>}/>
    <ErrorMessage error={error||(reading?detail.error||body.error||directories.error:sets.error)}/>
    {reading?<ReaderSplit key={value+'|'+scope}
      label={searching?'搜索结果':library?'知识目录':'待发布草稿'} entries={entries}
      active={active||(browsing?folder+'|'+folderPage+'|'+folderKeyword:undefined)} onSelect={selectItem}
      directoryContent={browsing?<KnowledgeTree folders={folders} folder={folder}
        selectFolder={selectFolder} drag={drag} movePending={movePending}/>:undefined}
      directoryAction={library&&!searching&&(folder!=='root'||current||me.member.role!=='viewer')?<div className="row-actions">
        {(folder!=='root'||current)&&<button type="button" className="button small icon-button"
          aria-label="返回目录首页" title="返回目录首页" onClick={()=>selectFolder('root')}><Icon name="home"/></button>}
        {me.member.role!=='viewer'&&<button type="button" className="button small icon-button"
          aria-label="新建目录" title="新建目录" onClick={()=>setCreatingFolder(true)}><Icon name="plus"/></button>}
      </div>:undefined}
      emptyTitle={library?'暂无匹配知识':'暂无待发布草稿'} footer={!library&&<ReadingPager
        previous={history.length?()=>{setCurrent('');setLinkedItem('');setHistory(history.slice(0,-1));}:undefined}
        next={next?()=>{setCurrent('');setLinkedItem('');setHistory([...history,next]);}:undefined}/>}>
      {(!browsing&&body.isPending)||focused&&detail.isPending?<Loading/>:row?<KnowledgeReader key={row.id} row={row}
        header={<Badge value={row.state}/>} details={details} actions={<>
        {browsing&&<button type="button" className="button small" onClick={closeItem}>返回本目录</button>}
        {row.can_move&&<button className="button small icon-button" type="button"
          aria-label="移动目录" title="移动目录" onClick={()=>setMoving(row)}><Icon name="files"/></button>}
        {row.can_publish&&<button className="button small primary"
          onClick={()=>row.publish_scope==='organization'?setPublishing(row):void action('/knowledge/'+row.id+'/publish')}>发布</button>}
      </>}
      footer={<div className="row-actions report-footer">
        {row.task_id&&<Link className="button small" to={'/tasks/'+row.task_id}>查看来源</Link>}
        {me.member.role!=='viewer'&&row.member_id===me.member.id&&row.state==='draft'&&row.kind!=='memory'&&!row.attachment&&
          <button className="button small" onClick={()=>setDraft(row.id)}>编辑草稿</button>}
        {row.member_id===me.member.id&&<button className="button small danger" onClick={()=>void action('/knowledge/'+row.id+'/withdraw')}>撤回</button>}
      </div>}/>:browsing&&<FolderOverview key={folder} openDraft={openDraft} folders={folders} folder={folder} items={listed}
          selectFolder={selectFolder} selectItem={selectItem} drag={drag} view={folderView} onView={setFolderView}
          pagination={list.data?.pagination} busy={list.isFetching} loading={list.isPending} pageError={list.error}
          onPage={setFolderPage} onLimit={limit=>{setFolderLimit(limit);setFolderPage(1);}}
          keyword={folderKeyword} onSearch={query=>{setFolderKeyword(query);setFolderPage(1);}}
          onRename={setRenamingFolder} onMove={setMovingFolder} onDelete={setDeletingFolder}/>}
    </ReaderSplit>:<section className="panel reading-scroll reading-collection-list" aria-label="共享记录">
      {sets.isPending?<Loading/>:sets.data?.collections.length?sets.data.collections.map((set:Row)=><article className="summary" key={set.id}><strong>{set.name}</strong>
        <p className="muted">{set.items.length} 条 · {set.revoked_at?'已撤回':set.member_id===me.member.id?'我发出的共享':'同事分享给我'}</p>
        {!set.revoked_at&&<SharedKnowledgeItems id={set.id}/>}
        {set.member_id===me.member.id&&!set.revoked_at&&<button className="button small danger" onClick={()=>void action('/sharing-collections/'+set.id+'/revoke')}>撤回集合共享</button>}
      </article>):<Empty title="暂无共享记录"/>}
    </section>}
    {creating&&<NewKnowledgeForm serverDay={serverDate.data?.day} folders={folders} initialFolder={folder} close={()=>setCreating(false)}
      onDraft={openDraft}
      onCompile={()=>void runs.refetch()}/>}
    {publishing&&<ActionForm title="发布知识" close={()=>setPublishing(null)} label="确认发布"
      action={async(_,key)=>{
        await write('/knowledge/'+publishing.id+'/publish',{confirm:true},'POST',key);
        reset();setFolder(publishing.folder_id||'root');setTab('knowledge');
        setCurrent(publishing.id);setLinkedItem(publishing.id);
      }}>
      <p>发布《{publishing.title}》后，部门全员可以查看正文、预览附件和下载原件。</p>
    </ActionForm>}
    {creatingFolder&&<ActionForm title="新建目录" label="创建目录" close={()=>setCreatingFolder(false)}
      action={async(v,key)=>{
        const saved=await write('/knowledge/folders',{name:val(v,'name'),parent_id:val(v,'parent_id')||null},'POST',key);
        selectFolder(saved.folder.id);
      }}>
      <FolderField folders={folders} initial={folder} name="parent_id" label="上级目录"/>
      <Field label="目录名称"><input name="name" required maxLength={80}/></Field>
      <p className="muted">新目录会出现在部门全员的知识目录中。</p>
    </ActionForm>}
    {renamingFolder&&<ActionForm title="重命名目录" close={()=>setRenamingFolder(null)}
      action={(v,key)=>write('/knowledge/folders/'+renamingFolder.id,{name:val(v,'name')},'PATCH',key)}>
      <Field label="目录名称"><input name="name" defaultValue={renamingFolder.name} required maxLength={80}/></Field>
    </ActionForm>}
    {movingFolder&&<MoveFolderForm folders={folders} folder={movingFolder} close={()=>setMovingFolder(null)}/>}
    {deletingFolder&&<ActionForm title="删除空目录" label="确认删除" close={()=>setDeletingFolder(null)}
      action={async(_,key)=>{
        const result=await write('/knowledge/folders/'+deletingFolder.id,{},'DELETE',key);
        selectFolder(result.folder.parent_id||'root');
      }}>
      <p>删除「{folderPath(folders,deletingFolder.id)}」？</p>
    </ActionForm>}
    {moving&&<ActionForm title="移动知识" label="移动" close={()=>setMoving(null)}
      action={async(v,key)=>{
        const target=val(v,'folder_id')||null;
        await write('/knowledge/'+moving.id+'/folder',{folder_id:target},'PATCH',key);
        setFolder(target||'root');setHistory([]);setValue('');setQuery('');
        setCurrent(moving.id);setLinkedItem(moving.id);
      }}>
      <p>{moving.title}</p><FolderField folders={folders} initial={moving.folder_id||'root'}/>
    </ActionForm>}
    {draft&&<KnowledgeDraftForm key={draft} id={draft} close={()=>setDraft('')}/>}
  </>;
}

const keyAccept='.pem,.key,.ppk,text/plain,application/x-pem-file';

function localLeaseTime(value?:string) {
  if(!value)return '';
  const date=new Date(value);
  return new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().slice(0,19);
}

function ResourceLoginCopy({resource,close,onCopied}:{resource:Row;close:()=>void;onCopied:()=>void}){
  return <ActionForm title={'复制登录方式 · '+resource.label} close={close} label="确认复制"
    action={async()=>{
      // 每次复制都重新向服务端授权；不缓存明文，也不在页面上展示私钥。
      const credentials=await api<Row>('/resources/'+resource.id+'/credentials','POST',{});
      await copy(formatResourceLogin(credentials));
      onCopied();
    }}>
    <p>复制内容包含地址、端口、账户以及已保存的密码、私钥和私钥口令；有跳板机时包含两跳的信息。</p>
    <p className="muted">这些内容可用于终端或交给可信 Agent。剪贴板包含敏感凭据，请勿粘贴到公开聊天或日志中。</p>
  </ActionForm>;
}

function CredentialPolicyEditor({groups,policy,close}:{groups:Row[];policy:Row;close:()=>void}){
  const [selected,setSelected]=useState<string[]>(policy.group_ids||[]);
  const [confirmAll,setConfirmAll]=useState(false);
  const allSelected=groups.some(group=>group.all_members&&selected.includes(group.id));
  return <ActionForm title="登录方式群组权限" close={close} wide
    action={async(_,key)=>{
      if(allSelected&&!confirmAll)throw new Error('请选择确认，允许全体成员复制所有资源的登录凭据。');
      await write('/resources/credential-policy',{group_ids:selected,expected_version:policy.version},'PUT',key);
    }}>
    <p>统一设置所有计算资源（包括今后新增资源）的登录方式可复制范围。管理员和所有者始终可复制；未选择群组时仅管理员和所有者可复制。</p>
    <p className="muted">所选群组的有效成员可以复制完整密码、私钥和跳板机凭据。撤销权限只阻止后续复制，无法收回已经复制的内容；必要时请轮换凭据。</p>
    <div className="checks" role="group" aria-label="允许复制登录方式的群组">
      {groups.length?groups.map(group=><label key={group.id}><input type="checkbox" checked={selected.includes(group.id)}
        onChange={event=>setSelected(current=>event.target.checked?[...current,group.id]:current.filter(id=>id!==group.id))}/>
        <span>{group.name}{group.all_members?'（所有当前及未来有效成员，包括查看者）':''}</span></label>):<p>暂无群组，可在成员与设置中创建。</p>}
    </div>
    {allSelected&&<label className="checkline"><input type="checkbox" checked={confirmAll} onChange={event=>setConfirmAll(event.target.checked)}/>
      我确认允许所有有效成员复制所有计算资源的登录凭据</label>}
  </ActionForm>;
}

function CredentialPolicyDialog({close}:{close:()=>void}){
  const policy=useData('/resources/credential-policy'),groups=useData<{groups:Row[]}>('/groups');
  if(policy.data&&groups.data)return <CredentialPolicyEditor groups={groups.data.groups} policy={policy.data} close={close}/>;
  return <ActionForm title="登录方式群组权限" close={close} label="关闭" action={async()=>{}}>
    {policy.error||groups.error?<ErrorMessage error={policy.error||groups.error}/>:<Loading/>}
  </ActionForm>;
}

function reservationOpen(row:Row,now:number){
  return !row.released_at&&Date.parse(row.end_at)>now;
}

function reservationStatus(row:Row,now:number){
  if(row.released_at)return '已释放';
  if(!reservationOpen(row,now))return '已到期自动结束';
  return new Date(row.start_at).getTime()>now?'待开始':'预约有效';
}

function reservationWindow(row:Row){
  return chineseDate(row.start_at,true)+' 至 '+chineseDate(row.end_at,true);
}

const cardStateLabel:Record<string,string>={idle:'空闲',allocated:'占用未计算',computing:'计算中',unhealthy:'健康异常',unknown:'采集异常'};
const cardStateOrder=['computing','allocated','unhealthy','idle','unknown'];

function CardStateStrip({resource}:{resource:Row}){
  const cards:Row[]=resource.cards_status??[];
  if(!cards.length)return <p className="muted resource-health">卡状态待采集{resource.health_message?' · '+resource.health_message:''}</p>;
  return <>
    <div className="resource-cards" aria-label={resource.label+' 每张卡的状态'}>
      {cards.slice().sort((a,b)=>(cardStateOrder.indexOf(a.state)-cardStateOrder.indexOf(b.state))||Number(a.card)-Number(b.card))
        .map(card=><span key={card.card} className={'card-pill '+card.state}
          title={[cardStateLabel[card.state]||card.state,card.aicore!=null&&('AICore '+card.aicore+'%'),
            card.hbm_total_mb?('HBM '+Math.round(card.hbm_used_mb/1024)+'/'+Math.round(card.hbm_total_mb/1024)+' GiB'):'',
            card.processes?.length?card.processes.map((process:Row)=>process.name).join('、'):'',card.message||''].filter(Boolean).join(' · ')}>
          <i className="dot"/>{card.card} 号 · {cardStateLabel[card.state]||card.state}
        </span>)}
    </div>
    <p className="muted resource-health">{resource.health_checked_at?'采集于 '+chineseDate(resource.health_checked_at,true):'尚未采集'}
      {resource.health_message?' · '+resource.health_message:''} · 每 5 分钟采集</p>
  </>;
}

function ResourceForm({row,kind,close,onSave}:{row?:Row;kind:string;close:()=>void;
  onSave:(values:Row,key:string)=>Promise<unknown>}){
  const [jump,setJump]=useState(Boolean(row?.jump_host));
  const [targetKey,setTargetKey]=useState(''),[jumpKey,setJumpKey]=useState('');
  const [keyErrors,setKeyErrors]=useState<Record<string,string>>({});
  const [keyLoading,setKeyLoading]=useState<Record<string,boolean>>({});
  const generations=useRef<Record<string,number>>({});
  const loadKey=async(file:File|undefined,hop:'target'|'jump')=>{
    const generation=(generations.current[hop]||0)+1;generations.current[hop]=generation;
    const setKey=hop==='target'?setTargetKey:setJumpKey;
    setKey('');setKeyErrors(current=>({...current,[hop]:''}));
    if(!file){setKeyLoading(current=>({...current,[hop]:false}));return;}
    if(file.size>64*1024){setKeyLoading(current=>({...current,[hop]:false}));setKeyErrors(current=>({...current,[hop]:'私钥文件不能超过 64 KiB。'}));return;}
    setKeyLoading(current=>({...current,[hop]:true}));
    try{
      const text=await file.text();
      if(generations.current[hop]!==generation)return;
      if(!text.trim())throw new Error('私钥文件为空。');
      setKey(text);
    }catch(error){if(generations.current[hop]===generation)setKeyErrors(current=>({...current,[hop]:error instanceof Error?error.message:'无法读取私钥文件。'}));}
    finally{if(generations.current[hop]===generation)setKeyLoading(current=>({...current,[hop]:false}));}
  };
  return <ActionForm title={kind==='edit'?'编辑计算资源':'登记计算资源'} close={close} wide
    keepOpenLabel={kind==='create'?'继续添加':undefined}
    keepOpenNote="密码、私钥与跳板机设置会沿用，请核对后再添加下一台。"
    action={(v,key)=>{
    const password=val(v,'password'),clear=val(v,'clear_password')==='on',lease=val(v,'lease_expires_at');
    const jumpPassword=val(v,'jump_password'),clearJumpPassword=val(v,'clear_jump_password')==='on';
    const clearKey=val(v,'clear_private_key')==='on',clearJumpKey=val(v,'clear_jump_private_key')==='on';
    const passphrase=val(v,'private_key_passphrase'),jumpPassphrase=val(v,'jump_private_key_passphrase');
    if(keyLoading.target||(jump&&keyLoading.jump))throw new Error('私钥文件尚在读取，请稍后保存。');
    if(keyErrors.target||(jump&&keyErrors.jump))throw new Error(keyErrors.target||keyErrors.jump);
    if((clear&&password)||(jump&&clearJumpPassword&&jumpPassword))throw new Error('请在清除密码和设置新密码之间选择一项。');
    if((clearKey&&targetKey)||(jump&&clearJumpKey&&jumpKey))throw new Error('请在清除私钥和上传新私钥之间选择一项。');
    if((passphrase&&val(v,'clear_key_passphrase')==='on')||(jump&&jumpPassphrase&&val(v,'clear_jump_key_passphrase')==='on'))
      throw new Error('请在清除私钥口令和设置新口令之间选择一项。');
    if((passphrase||val(v,'clear_key_passphrase')==='on')&&clearKey)throw new Error('清除目标机私钥时不能同时修改其口令。');
    if(jump&&(jumpPassphrase||val(v,'clear_jump_key_passphrase')==='on')&&clearJumpKey)throw new Error('清除跳板机私钥时不能同时修改其口令。');
    if(passphrase&&!targetKey&&!row?.has_private_key)throw new Error('请先上传目标机私钥再设置私钥口令。');
    if(jump&&jumpPassphrase&&!jumpKey&&!row?.has_jump_private_key)throw new Error('请先上传跳板机私钥再设置私钥口令。');
    return onSave({
      label:val(v,'label'),node:val(v,'node'),cards:parts(val(v,'cards')),tags:parts(val(v,'tags')),verified:val(v,'verified')==='on',
      ip_address:val(v,'ip_address').trim()||null,port:Number(val(v,'port'))||22,
      account_name:val(v,'account_name').trim()||null,
      jump_host:jump?val(v,'jump_host').trim()||null:null,
      jump_port:jump?Number(val(v,'jump_port'))||22:null,
      jump_account:jump?val(v,'jump_account').trim()||null:null,
      customer:val(v,'customer').trim()||null,notes:val(v,'notes').trim()||null,
      lease_expires_at:lease?new Date(lease).toISOString():null,
      password:clear?null:password||undefined,
      private_key:clearKey?null:targetKey||undefined,
      private_key_passphrase:clearKey||val(v,'clear_key_passphrase')==='on'?null:passphrase|| (targetKey?null:undefined),
      jump_password:jump?(clearJumpPassword?null:jumpPassword||undefined):null,
      jump_private_key:jump?(clearJumpKey?null:jumpKey||undefined):null,
      jump_private_key_passphrase:jump?(clearJumpKey||val(v,'clear_jump_key_passphrase')==='on'?null:jumpPassphrase||(jumpKey?null:undefined)):null,
    },key);
  }}>
    <div className="form-grid">
      <Field label="资源名称"><input name="label" required maxLength={120} defaultValue={row?.label||row?.node||''}/></Field>
      <Field label="节点标识"><input name="node" required maxLength={160} defaultValue={row?.node||''}/></Field>
      <Field label="地址（IP 或域名）" hint="堡垒机可以填域名，例如 bastion.aiops.baai.ac.cn。"><input name="ip_address" maxLength={255} spellCheck={false} defaultValue={row?.ip_address||''}/></Field>
      <Field label="SSH 端口"><input name="port" type="number" min={1} max={65535} defaultValue={row?.port??22}/></Field>
      <Field label="账户"><input name="account_name" autoComplete="off" maxLength={128} defaultValue={row?.account_name||''}/></Field>
      <Field label="密码" hint={row?.has_password?'留空保留原密码；可只填密码、只传私钥，或两者都填。':'可只填密码、只传私钥，或两者都填。'}>
        <input name="password" type="password" autoComplete="new-password" maxLength={1024}/></Field>
      <Field label="私钥（可选）" hint={row?.has_private_key?'已保存私钥；重新上传会替换，点下面的复选框可清除。':'OpenSSH 或 PEM 私钥，支持带口令的私钥，最大 64 KiB。'}>
        <input type="file" accept={keyAccept} onChange={event=>void loadKey(event.target.files?.[0],'target')}/>
        {keyLoading.target&&<small role="status">正在读取私钥…</small>}
        {keyErrors.target&&<small className="field-error" role="alert">{keyErrors.target}</small>}
        {targetKey&&<small>已读取：{String(targetKey).split('\n')[0].slice(0,60)}</small>}
      </Field>
      <Field label="私钥口令（可选）" hint={row?.has_key_passphrase?'已保存口令，留空保持不变。':'私钥本身带口令时填写；这不是登录密码。'}>
        <input name="private_key_passphrase" type="password" autoComplete="new-password" maxLength={1024}/></Field>
      <Field label="归属客户"><input name="customer" maxLength={160} defaultValue={row?.customer||''}/></Field>
      <Field label="租赁到期时间（本机时区）"><input name="lease_expires_at" type="datetime-local" step="1" defaultValue={localLeaseTime(row?.lease_expires_at)}/></Field>
      <Field label="卡号（逗号分隔）"><input name="cards" required defaultValue={row?.cards?.join(',')||''}/></Field>
    </div>
    <label className="checkline"><input type="checkbox" checked={jump} onChange={event=>setJump(event.target.checked)}/>
      经由跳板机登录（堡垒机 → 算力服务器，两跳）</label>
    {jump&&<div className="form-grid jump-grid">
      <Field label="跳板机地址" hint="第一跳。地址和端口相同的多台设备用不同账户区分时，可以重复登记。">
        <input name="jump_host" maxLength={45} spellCheck={false} defaultValue={row?.jump_host||''} required={jump}/></Field>
      <Field label="跳板机端口"><input name="jump_port" type="number" min={1} max={65535} defaultValue={row?.jump_port??22}/></Field>
      <Field label="跳板机账户"><input name="jump_account" autoComplete="off" maxLength={128} defaultValue={row?.jump_account||''} required={jump}/></Field>
      <Field label="跳板机密码" hint={row?.has_jump_password?'留空保留原密码。':'可只填密码、只传私钥，或两者都填。'}>
        <input name="jump_password" type="password" autoComplete="new-password" maxLength={1024}/></Field>
      <Field label="跳板机私钥（可选）" hint={row?.has_jump_private_key?'已保存跳板机私钥；重新上传会替换。':'仅当第一跳需要私钥时上传，最大 64 KiB。'}>
        <input type="file" accept={keyAccept} onChange={event=>void loadKey(event.target.files?.[0],'jump')}/>
        {keyLoading.jump&&<small role="status">正在读取私钥…</small>}
        {keyErrors.jump&&<small className="field-error" role="alert">{keyErrors.jump}</small>}
        {jumpKey&&<small>已读取：{String(jumpKey).split('\n')[0].slice(0,60)}</small>}
      </Field>
      <Field label="跳板机私钥口令（可选）" hint={row?.has_jump_key_passphrase?'已保存口令，留空保持不变。':'跳板机私钥本身带口令时填写。'}>
        <input name="jump_private_key_passphrase" type="password" autoComplete="new-password" maxLength={1024}/></Field>
    </div>}
    {row?.has_password&&<label className="checkline"><input type="checkbox" name="clear_password"/>清除已保存的目标机密码</label>}
    {row?.has_jump_password&&jump&&<label className="checkline"><input type="checkbox" name="clear_jump_password"/>清除已保存的跳板机密码</label>}
    {row?.has_private_key&&<label className="checkline"><input type="checkbox" name="clear_private_key"/>清除已保存的目标机私钥</label>}
    {row?.has_jump_private_key&&jump&&<label className="checkline"><input type="checkbox" name="clear_jump_private_key"/>清除已保存的跳板机私钥</label>}
    {row?.has_key_passphrase&&<label className="checkline"><input type="checkbox" name="clear_key_passphrase"/>清除目标机私钥口令</label>}
    {row?.has_jump_key_passphrase&&jump&&<label className="checkline"><input type="checkbox" name="clear_jump_key_passphrase"/>清除跳板机私钥口令</label>}
    <Field label="标签（逗号分隔）"><input name="tags" defaultValue={row?.tags?.join(',')||''}/></Field>
    <Field label="备注"><textarea name="notes" rows={3} maxLength={2000} defaultValue={row?.notes||''}/></Field>
    <label className="checkline"><input type="checkbox" name="verified" defaultChecked={row?.verification==='verified'}/>已人工核对节点和卡号</label>
  </ActionForm>;
}

export function ResourcesPage({me}:{me:Identity}){
  const data=useData('/resources',true,15000),tasks=useData<{items:Row[]}>('/tasks?limit=50');
  const [modal,setModal]=useState<{kind:string;row?:Row}|null>(null);
  const [copied,setCopied]=useState('');
  const canManage=['owner','admin'].includes(me.member.role);
  const [view,setView]=useState<'nodes'|'reservations'|'observations'>('nodes');
  const [pages,setPages]=useState<string[]>([]);
  const history=useData<{reservations:Row[];next_cursor:string|null}>(
    '/reservations'+(pages.length?'?before='+pages.at(-1):''),view==='reservations',15000);
  const nextReservationPage=history.data?.next_cursor;
  const now=Date.now();
  // 在最近的起止时刻重绘，页面无需等到下一轮轮询。
  const [tick,redraw]=useState(0);
  const rows:Row[]=view==='reservations'?history.data?.reservations??[]:data.data?.reservations??[];
  let nextChange=Infinity;
  for(const row of rows){
    if(!reservationOpen(row,now))continue;
    const start=Date.parse(row.start_at);
    nextChange=Math.min(nextChange,start>now?start:Date.parse(row.end_at));
  }
  useEffect(()=>{
    if(!Number.isFinite(nextChange))return;
    const timer=window.setTimeout(()=>redraw(n=>n+1),Math.min(2147483647,Math.max(0,nextChange-Date.now())));
    return ()=>window.clearTimeout(timer);
  },[nextChange,tick]);
  const bookings=new Map<string,Row[]>();
  for(const row of data.data?.reservations||[]){
    if(!reservationOpen(row,now))continue;
    const existing=bookings.get(row.resource_id);
    if(existing)existing.push(row);else bookings.set(row.resource_id,[row]);
  }
  return <><ReadingHeader controls={<div className="resource-tabs"><ReadingTabs label="计算资源视图"
    tabs={ [['nodes','节点与卡'],['reservations','预约记录'],['observations','任务上报线索']] } value={view} onChange={setView}/></div>}
    actions={canManage&&<div className="row-actions">
      <button className="button small" onClick={()=>setModal({kind:'policy'})}>登录方式权限</button>
      <button className="button small" onClick={async()=>{await api('/resources/probe','POST',{});}}>立即采集</button>
      <button className="button primary" onClick={()=>setModal({kind:'create'})}>登记资源</button></div>}/>
    <ErrorMessage error={data.error}/>
    {copied&&<div className="notice-ok" role="status">{copied} <button type="button" className="button small" onClick={()=>setCopied('')}>关闭提示</button></div>}
    <p className="resource-legend">卡状态：{[['computing','计算中'],['allocated','占用未计算'],['idle','空闲'],['unhealthy','健康异常'],['unknown','采集异常']]
      .map(([state,label])=><span key={state} className={'card-pill '+state}><i className="dot"/>{label}</span>)}
      <small className="sub">每 5 分钟采集一次，本页每 15 秒自动刷新</small></p>
    <div className="reading-scroll" key={view}>{data.isPending?<Loading/>:view==='nodes'?(
      data.data?.resources.length?<div className="resource-grid">{data.data.resources.map((r:Row)=><article className="panel resource-card" key={r.id}>
        <div className="resource-card-title"><h3>{r.label}</h3>
          <span className="chip">{r.verification==='verified'?'已人工核对':'待核对'}</span>
          {r.lease_status==='reclaimed'&&<Badge value="reclaimed"/>}
        </div>
        <p>{r.node} · 卡号 {r.cards.join('、')}</p><p className="muted">{r.tags.join(' · ')||'无标签'} {r.checked_at&&' · 核对于 '+chineseDate(r.checked_at,true)}</p>
        {(r.customer||r.lease_expires_at)&&<p className="muted">{[r.customer&&'归属客户 '+r.customer,
          r.lease_expires_at&&'租赁到期 '+chineseDate(r.lease_expires_at,true)].filter(Boolean).join(' · ')}</p>}
        {canManage&&(r.ip_address||r.account_name)&&<p className="muted">{[r.ip_address&&'地址 '+r.ip_address,
          r.port&&r.port!==22&&'端口 '+r.port,r.account_name&&'账户 '+r.account_name,
          r.jump_host&&'经跳板机 '+r.jump_host+(r.jump_port?':'+r.jump_port:'')].filter(Boolean).join(' · ')}</p>}
        {r.notes&&<p>{r.notes}</p>}
        <CardStateStrip resource={r}/>
        {bookings.get(r.id)?.map(booking=><div className="resource-reservation" key={booking.id}>
          <strong>{booking.member_name}</strong> · 卡 {booking.cards.join('、')} · {reservationStatus(booking,now)}
          <small className="sub">有效期 {reservationWindow(booking)}</small>
        </div>)}
        <div className="row-actions">
          {me.member.role!=='viewer'&&r.lease_status!=='reclaimed'&&<button className="button small" onClick={()=>setModal({kind:'reserve',row:r})}>预约计算卡</button>}
          {canManage&&<button className="button small" onClick={()=>setModal({kind:'edit',row:r})}>编辑资源</button>}
          {me.member.role==='owner'&&<button className="button small danger" onClick={()=>setModal({kind:'remove',row:r})}>删除资源</button>}
          {r.can_copy_credentials&&<button className="button small" onClick={()=>setModal({kind:'login',row:r})}>复制登录方式</button>}
        </div></article>)}</div>:<Panel><Empty title="暂无登记节点"/></Panel>
      ):view==='reservations'?<Panel>
        <ErrorMessage error={history.error}/>
        {history.isPending?<Loading/>:history.data?.reservations.length?<div className="table-scroll"><table className="table">
          <thead><tr><th>资源与卡号</th><th>预约人</th><th>有效期</th><th>状态</th><th>任务与操作</th></tr></thead>
          <tbody>{history.data.reservations.map(r=><tr key={r.id}><td><strong>{r.resource_label}</strong><small className="sub">卡 {r.cards.join('、')}</small></td>
            <td>{r.member_name}</td><td>{reservationWindow(r)}</td><td>{reservationStatus(r,now)}
              {r.released_at&&<small className="sub">{chineseDate(r.released_at,true)}</small>}</td>
            <td><div className="row-actions">
              {r.task_id&&<Link to={'/tasks/'+r.task_id}>关联任务</Link>}
              {r.task_id&&reservationOpen(r,now)&&r.member_id===me.member.id&&me.member.role!=='viewer'&&
                <button className="button small" onClick={()=>setModal({kind:'release',row:r})}>提前结束</button>}
            </div></td></tr>)}</tbody></table></div>:!history.error&&<Empty title="暂无预约记录"/>}
        <ReadingPager previous={pages.length?()=>setPages(pages.slice(0,-1)):undefined}
          next={nextReservationPage?()=>setPages([...pages,nextReservationPage]):undefined}/>
      </Panel>:<Panel>
      {data.data?.observations.length?data.data.observations.map((r:Row)=>{
        const existing=data.data.resources.find((resource:Row)=>resource.node.toLowerCase()===r.node.toLowerCase());
        return <article className="summary" key={r.id}><strong>{r.node}</strong><small className="sub">{r.member_name} · {chineseDate(r.created_at,true)}</small>
          <p>{[r.card_ids?.join('、'),r.devices].filter(Boolean).join(' · ')||'暂未上报卡号'}</p>
          <div className="row-actions"><Link to={'/tasks/'+r.task_id+'?tab=progress'}>{r.task_title}</Link>
            {canManage&&<button className="button small" onClick={()=>setModal(existing?{kind:'edit',row:existing}:{kind:'create',row:{node:r.node,cards:r.card_ids||[]}})}>
              {existing?'核对已登记资源':'核对并登记'}</button>}</div>
        </article>;
      }):<Empty title="暂无资源线索" description="员工在授权检查点中填写目标机和卡位后，这里会显示可核对的线索。"/>}
    </Panel>}</div>
    {modal?.kind==='login'&&modal.row&&<ResourceLoginCopy resource={modal.row} close={()=>setModal(null)}
      onCopied={()=>{setModal(null);setCopied('已复制「'+(modal.row?.label||'')+'」的登录方式。粘贴到终端或交给 Agent 即可登录。');}}/>}
    {modal?.kind==='policy'&&<CredentialPolicyDialog close={()=>setModal(null)}/>}
    {(modal?.kind==='create'||modal?.kind==='edit')&&<ResourceForm key={modal.row?.id||'create'} kind={modal.kind} row={modal.row}
      close={()=>setModal(null)} onSave={(fields:Row,key:string)=>modal.kind==='edit'
        ?write('/resources/'+modal.row?.id,{...fields,expected_version:modal.row?.version},'PATCH',key)
        :write('/resources',fields,'POST',key)}/>}
    {modal?.kind==='remove'&&modal.row&&<DangerConfirm title={'删除计算资源 '+modal.row.label} confirm={modal.row.label}
      close={()=>setModal(null)} action={(key)=>write('/resources/'+modal.row?.id,{force:true},'DELETE',key)}>
      <p>将删除 <strong>{modal.row.label}</strong> 的登记信息、卡状态、登录凭据和预约记录，删除后无法恢复。</p>
      <p className="muted">如果只是信息填错，建议先用「编辑资源」修正；确实重复或误登记时再删除。</p>
    </DangerConfirm>}
    {modal?.kind==='reserve'&&<ActionForm title={'预约 '+modal.row?.label} close={()=>setModal(null)} action={(v,key)=>write('/reservations',{
      resource_id:modal.row?.id,task_id:val(v,'task_id'),cards:parts(val(v,'cards')),
      start_at:new Date(val(v,'start_at')).toISOString(),end_at:new Date(val(v,'end_at')).toISOString()},'POST',key)}>
      <Field label="卡号（逗号分隔）" hint="同一时段，多位成员可以为各自的任务预约相同卡号。"><input name="cards" defaultValue={modal.row?.cards.join(',')} required/></Field>
      <Field label="关联任务"><select name="task_id" required><option value="">选择任务</option>{tasks.data?.items.map(t=><option key={t.id} value={t.id}>{t.title}</option>)}</select></Field>
      <Field label="开始时间"><input name="start_at" type="datetime-local" required/></Field><Field label="结束时间" hint="预约到期自动结束，无需手动释放。"><input name="end_at" type="datetime-local" required/></Field>
    </ActionForm>}
    {modal?.kind==='release'&&<ActionForm title="提前结束预约" close={()=>setModal(null)} action={(v,key)=>write('/reservations/'+modal.row?.id+'/release',{evidence:val(v,'evidence')},'POST',key)}>
      <Field label="提前结束的依据" hint="预约到期会自动结束。提前结束预约不会停止机器上的作业。"><textarea name="evidence" rows={4} required/></Field></ActionForm>}
  </>;
}

function MemberMcpTokens({member,close,onIssue}:{member:Row;close:()=>void;onIssue:(credential:Row)=>void}){
  const url='/members/'+member.id+'/mcp-tokens';
  const records=useData<{tokens:Row[]}>(url);
  const [error,setError]=useState<unknown>(null);
  const [revoking,setRevoking]=useState<string|null>(null);
  const [deleting,setDeleting]=useState<Row|null>(null);
  return <><ActionForm title={member.name+' 的 MCP 令牌'} close={close} label="签发地址" wide
    action={async v=>onIssue(await api(url,'POST',{label:val(v,'label'),days:Number(val(v,'days'))}))}>
    <ErrorMessage error={error||records.error}/>
    {records.isPending?<Loading/>:Boolean(records.data?.tokens.length)&&<div className="table-scroll"><table className="table">
      <thead><tr><th>标签</th><th>到期时间</th><th>操作</th></tr></thead>
      <tbody>{records.data?.tokens.map(t=><Fragment key={t.id}><tr><td>{t.label}</td><td>{chineseDate(t.expires_at,true)}</td>
        <td><div className="row-actions"><Link className="button small" to={'/logs/mcp?token_id='+t.id}>接入日志</Link>
          {t.revoked_at?<><Badge value="revoked"/><button type="button" className="button small danger" onClick={()=>setDeleting(t)}>删除</button></>:<button type="button" className="button small danger" disabled={revoking!==null}
          onClick={async()=>{setError(null);setRevoking(t.id);try{await api(url+'/'+t.id+'/revoke','POST',{});await records.refetch();}
            catch(e){setError(e);}finally{setRevoking(null);}}}>撤销</button>}</div></td></tr>
      </Fragment>)}</tbody>
    </table></div>}
    <Field label="设备或用途标签"><input name="label" required maxLength={80} placeholder="例如 办公电脑 Codex"/></Field>
    <TokenValidityField/>
  </ActionForm>{deleting&&<TokenDeleteDialog token={deleting} path={url} close={()=>setDeleting(null)}/>}</>;
}
function MemberSettingsForm({member,canSetAdmin,canSendMail,close,onSaved}:{
  member:Row;canSetAdmin:boolean;canSendMail:boolean;close:()=>void;onSaved:(result:Row)=>void;
}){
  const [mode,setMode]=useState('keep'),[email,setEmail]=useState(member.email??''),[send,setSend]=useState(false);
  const canEmail=canSendMail&&member.active&&Boolean(email.trim());
  return <ActionForm title={'编辑成员 · '+member.name} close={close} label={mode==='random'&&canEmail&&send?'保存并发送密码':'保存账号设置'}
    action={async values=>{
      const next=val(values,'next');
      if(mode==='manual'&&next!==val(values,'repeat'))throw new Error('两次输入的新密码不同');
      const result=await api('/members/'+member.id+'/settings','PATCH',{
        role:val(values,'role'),email:email.trim()||null,
        password:mode==='random'?{kind:'random',send_email:canEmail&&send}:mode==='manual'?{kind:'manual',next}:undefined,
      });
      onSaved(result);
    }}>
    <Field label="组织角色"><select name="role" defaultValue={member.role}>
      <option value="member">成员</option><option value="viewer">查看者</option>{canSetAdmin&&<option value="admin">管理员</option>}
    </select></Field>
    <Field label="成员邮箱"><input name="email" type="email" value={email} maxLength={150} onChange={event=>{setEmail(event.target.value);setSend(false);}}/></Field>
    <Field label="密码设置"><select value={mode} onChange={event=>{setMode(event.target.value);setSend(false);}}>
      <option value="keep">保留现有密码</option><option value="manual">手动设置新密码</option><option value="random">生成随机密码</option>
    </select></Field>
    {mode==='manual'&&<>
      <Field label="新密码" hint={passwordMinLabel}><input type="password" name="next" autoComplete="new-password" {...passwordBounds} required/></Field>
      <Field label="再次输入新密码"><input type="password" name="repeat" autoComplete="new-password" {...passwordBounds} required/></Field>
    </>}
    {mode==='random'&&<>
      <label className="checkline"><input type="checkbox" checked={canEmail&&send} disabled={!canEmail}
        onChange={event=>setSend(event.target.checked)}/>将随机密码发送至成员邮箱</label>
      <p className="muted">{!canSendMail?'管理员发件服务尚未配置。':!member.active?'恢复成员账号后可发送邮件。':!email.trim()?'填写成员邮箱后可发送邮件。':
        send?'发件服务器接受后，成员可用新密码登录。':'保存后可在本页复制一次生成的密码。'}</p>
    </>}
    {mode!=='keep'&&<p className="muted">重置密码会使该成员的现有网页会话退出。</p>}
  </ActionForm>;
}

function GroupForm({row,close}:{row?:Row;close:()=>void}){
  const people=useData<{members:Row[]}>('/members');
  const existing:string[]=row?.members||[];
  const [selected,setSelected]=useState<string[]>(existing);
  const directory=people.data?.members||[];
  // 已停用但仍留在群组里的账号也列出来，避免保存时被静默丢掉。
  const options=[...directory.map(member=>({id:String(member.id),name:String(member.name||member.id),role:String(member.role||'')})),
    ...existing.filter(id=>!directory.some(member=>String(member.id)===id)).map(id=>({id,name:id+'（已停用）',role:''}))];
  const toggle=(id:string,on:boolean)=>setSelected(current=>on?[...current.filter(item=>item!==id),id]:current.filter(item=>item!==id));
  return <ActionForm title={row?'编辑群组':'新建组织群组'} close={close} wide
    action={(v,key)=>write('/groups',{group_id:row?.id,name:val(v,'name'),members:selected},'POST',key)}>
    <Field label="名称"><input name="name" defaultValue={row?.name} required maxLength={80}/></Field>
    <div className="member-field">
      <b>成员</b>
      <div className="member-field-head">
        <small className="muted">已选 {selected.length} 人</small>
        <span className="row-actions">
          <button type="button" className="button small" onClick={()=>setSelected(options.map(option=>option.id))}>全选</button>
          <button type="button" className="button small" onClick={()=>setSelected([])}>清空</button>
        </span>
      </div>
      <div className="member-picker" role="group" aria-label="选择群组成员">
        {people.isPending?<Loading/>:people.error?<ErrorMessage error={people.error}/>:
          options.length?options.map(option=><label className="member-option" key={option.id}>
            <input type="checkbox" checked={selected.includes(option.id)} onChange={event=>toggle(option.id,event.target.checked)}/>
            <span className="member-name">{option.name}</span>
            <small className="sub">{option.id}{option.role?' · '+option.role:''}</small>
          </label>):<p className="muted">还没有可加入的成员。</p>}
      </div>
      <small className="muted">群组用于项目授权和登录方式可见范围，保存后立即生效。</small>
    </div>
  </ActionForm>;
}

export function MembersPage({me}:{me:Identity}){
  const system=useData('/system',true,30000),groups=useData('/groups');const cache=useQueryClient();
  const model=system.data?.knowledge_model;
  const [modal,setModal]=useState<{kind:string;row?:Row}|null>(null),[error,setError]=useState<unknown>(null);
  const [credential,setCredential]=useState<Row|null>(null);
  const [savedSettings,setSavedSettings]=useState<Row|null>(null);
  const memberNames=new Map<string,string>((system.data?.members||[]).map((member:Row)=>[String(member.id),String(member.name||member.id)]));
  const ops=async(id:string,active:boolean)=>{
    try{await api('/members/'+id,'PATCH',{active});await cache.invalidateQueries({queryKey:['hub']});}catch(e){setError(e);}
  };
  return <><ReadingHeader description="管理组织身份、项目授权群组与服务器作业。"
    actions={<button className="button primary" onClick={()=>setModal({kind:'member'})}>添加成员</button>}/>
    <ErrorMessage error={error||system.error||groups.error}/>
    {savedSettings&&<Panel title={savedSettings.email_sent?'密码邮件已发送':'账号设置已保存'}
      aside={<button className="button small" onClick={()=>setSavedSettings(null)}>关闭提示</button>}>
      <p role="status">{savedSettings.email_sent?'收件邮箱 '+savedSettings.member.email:'成员 '+savedSettings.member.name}</p>
      {savedSettings.generated_password&&<CopyBlock text={savedSettings.generated_password} label="复制随机密码"/>}
    </Panel>}
    <div className="two-panels">
      <Panel title="成员">
        <div className="table-scroll"><table className="table"><thead><tr><th>姓名和账号</th><th>组织角色</th><th>状态</th><th>管理</th></tr></thead>
          <tbody>{system.data?.members.map((m:Row)=><tr key={m.id}><td><strong>{m.name}</strong><small className="sub">{m.id}</small></td><td>{m.role}</td>
            <td><Badge value={m.active?'active':'stopped'}/></td><td>{m.id===me.member.id?
              <button className="button small" onClick={()=>setModal({kind:'password'})}>修改密码</button>:
              m.role!=='owner'&&(m.role!=='admin'||me.member.role==='owner')&&
              <div className="row-actions"><button className="button small" onClick={()=>{setSavedSettings(null);setModal({kind:'settings',row:m});}}>编辑成员</button>
                {m.active&&<button className="button small" onClick={()=>setModal({kind:'mcp',row:m})}>MCP 令牌</button>}
                <button className="button small" onClick={()=>void ops(m.id,!m.active)}>{m.active?'停用':'恢复使用'}</button>
                <button className="button small danger" onClick={()=>setModal({kind:'delete',row:m})}>删除</button></div>}</td></tr>)}</tbody></table></div>
      </Panel>
      <div className="panels-stack">
      <Panel title="群组" aside={<button className="button small" onClick={()=>setModal({kind:'group'})}>新建群组</button>}>
        {groups.data?.groups.map((g:Row)=><article className="summary" key={g.id}><strong>{g.name}</strong>
          {g.all_members?<p className="muted">当前全部有效成员</p>:
            (g.members||[]).length?<div className="member-scroll">{g.members.map((id:string)=>
              <span className="chip" key={id} title={id}>{memberNames.get(id)||id}</span>)}</div>:<p className="muted">暂无成员</p>}
          {!g.all_members&&<button className="button small" onClick={()=>setModal({kind:'group',row:g})}>编辑群组</button>}</article>)}
      </Panel>
      <Panel title="通知设置" aside={<span className="sub">PR / Issue 评论</span>}>
        <p className="muted">仓库看板里所有已登记的仓库有新的 PR 或 Issue 评论时，给选中的成员发邮件和站内通知。</p>
        <RepositoryWatchForm me={me}/>
      </Panel>
      </div>
    </div>
    <Panel title="后台状态" aside={<Link className="button small" to="/audit">查看审计</Link>}>
      <div className="facts stacked"><span>Hindsight <Badge value={system.data?.hindsight?.state||'unknown'}/></span>
        <span>通知邮件 <Badge value={system.data?.mail||'unknown'}/></span>
        <span>成员密码邮件 <Badge value={system.data?system.data.member_password_mail?'available':'not_configured':'unknown'}/></span>
        <span>存储 <strong>PostgreSQL · 产物卷</strong></span></div>
      <section className="summary" aria-label="知识大模型">
        <div className="row-actions"><strong>知识大模型</strong><Badge value={model?.state||'unknown'}/></div>
        {model&&<>
          <p className="muted">{model.agent}{model.provider?' · '+model.provider.replace(/^custom:/,''):''}{model.model?' · '+model.model:''}</p>
          {model.fallbacks?.length>0&&<p className="muted">备用顺序 · {model.fallbacks.map((entry:Row)=>entry.model).join(' → ')}</p>}
          {model.recent?.length>0?<div className="table-scroll"><table className="table">
            <thead><tr><th>最近整理</th><th>实际模型</th><th>结果</th><th>耗时</th><th>输入 / 输出 token</th><th>完成时间</th></tr></thead>
            <tbody>{model.recent.map((item:Row)=><tr key={item.kind}>
              <td>{item.kind==='report'?'日报':'知识'}</td><td>{item.run.model||'—'}{item.run.fallback?' · 备用':''}</td>
              <td title={item.error||undefined}>{item.state==='done'?'完成':item.state==='failed'?'失败':'已跳过'}</td>
              <td>{Number.isFinite(item.run.latency_ms)?(item.run.latency_ms/1000).toFixed(1)+' 秒':'—'}</td>
              <td>{item.run.input_tokens??'—'} / {item.run.output_tokens??'—'}</td><td>{chineseDate(item.finished_at,true)}</td>
            </tr>)}</tbody>
          </table></div>:<p className="muted">暂无 Hermes 整理记录。</p>}
        </>}
      </section>
      {system.data?.jobs.length?<div className="chip-list">{system.data.jobs.map((j:Row)=><span className="chip" key={j.kind+j.state}>{pretty(j.kind)} · {pretty(j.state)} · {j.count}</span>)}</div>:<p className="muted">后台暂未收到作业。</p>}
    </Panel>
    {modal?.kind==='member'&&<ActionForm title="添加组织成员" close={()=>setModal(null)} label="创建账户" action={(v)=>api('/members','POST',{
      id:val(v,'id'),name:val(v,'name'),email:val(v,'email')||undefined,role:val(v,'role'),password:val(v,'password')})}>
      <Field label="账号 ID"><input name="id" required pattern={String.raw`[a-z][a-z0-9\-]{0,31}`} placeholder="小写字母开头"/></Field><Field label="姓名"><input name="name" required maxLength={30}/></Field>
      <Field label="角色"><select name="role"><option value="member">成员</option><option value="viewer">查看者</option>{me.member.role==='owner'&&<option value="admin">管理员</option>}</select></Field>
      <Field label="邮件（选填）"><input name="email" type="email"/></Field><Field label="组织登录密码" hint={passwordMinLabel}><input name="password" type="password" {...passwordBounds} required autoComplete="new-password"/></Field>
    </ActionForm>}
    {modal?.kind==='mcp'&&modal.row&&<MemberMcpTokens member={modal.row} close={()=>setModal(null)} onIssue={setCredential}/>}
    {credential&&!modal&&<SavedCredential credential={credential} close={()=>setCredential(null)}/>}
    {modal?.kind==='password'&&<PasswordForm close={()=>setModal(null)}/>}
    {modal?.kind==='delete'&&modal.row&&<ActionForm title={'删除 '+modal.row.name} close={()=>setModal(null)} label="确认删除"
      action={()=>api('/members/'+modal.row?.id,'DELETE')}>
      <p>账号 <strong>{modal.row.id}</strong> 将从成员列表移除，登录会话和令牌随即失效。已有任务和审计记录会保留。</p>
    </ActionForm>}
    {modal?.kind==='settings'&&modal.row&&<MemberSettingsForm member={modal.row} canSetAdmin={me.member.role==='owner'}
      canSendMail={system.data?.member_password_mail===true} close={()=>setModal(null)} onSaved={setSavedSettings}/>}
    {modal?.kind==='group'&&<GroupForm key={modal.row?.id||'new'} row={modal.row} close={()=>setModal(null)}/>}
  </>;
}
export function NotificationsPage(){
  const data=useData('/notifications'),cache=useQueryClient();
  const [error,setError]=useState<unknown>(null);
  const [busy,setBusy]=useState(false);
  const unread=(data.data?.notifications||[]).filter((item:Row)=>!item.read_at).length;
  async function mark(id:string){
    setError(null);
    try{await api('/notifications/'+id+'/read','POST',{});await cache.invalidateQueries({queryKey:['hub','/notifications']});}
    catch(error){setError(error);}
  }
  async function markAll(){
    setError(null);setBusy(true);
    try{await api('/notifications/read-all','POST',{});await cache.invalidateQueries({queryKey:['hub','/notifications']});}
    catch(error){setError(error);}
    finally{setBusy(false);}
  }
  return <><ReadingHeader description="任务提醒、仓库评论和知识、日报生成结果"
    actions={<button className="button primary" disabled={busy||!unread} onClick={()=>void markAll()}>
      {busy?'正在标记…':unread?'全部已读（'+unread+'）':'没有未读'}</button>}/>
    <div className="reading-scroll"><Panel title="我的通知"><ErrorMessage error={data.error||error}/>
      {data.data?.notifications.length?data.data.notifications.map((item:Row)=><article className="summary notification" key={item.id}>
        {item.kind==='daily_generation'?<div>
          <Link to={(item.target==='report'?'/reports':'/knowledge')+(item.item_id?'?item='+item.item_id:'')}>
            <strong>{item.title}</strong></Link>
          <small className="sub">{item.day} · {chineseDate(item.created_at,true)}</small>
          {item.message&&<p className="muted">{item.message}</p>}
        </div>:item.kind==='repo_comment'?<div>
          <Badge value={item.kind}/>
          <Link to={'/repositories?repository='+encodeURIComponent(item.payload.repository)}><strong>
            {item.payload.repository} {item.payload.kind==='pull'?'PR':'Issue'} #{item.payload.number} 有新评论</strong></Link>
          <p className="muted">{item.payload.author}：{(item.payload.excerpt||'').slice(0,160)}</p>
          <small className="sub">{chineseDate(item.created_at)} · {pretty(item.mail_state)}</small>
        </div>:item.kind?.startsWith('tuning_')&&(item.payload?.url||item.payload?.workflow_id)?<div>
          <Badge value={item.kind}/>
          <Link to={String(item.payload.url||('/tuning/'+item.payload.workflow_id))}><strong>{item.title}</strong></Link>
          {(item.payload.message||item.payload.summary)&&<p className="muted" style={{margin:'4px 0 2px'}}>{String(item.payload.message||item.payload.summary)}</p>}
          <small className="sub">{chineseDate(item.created_at,true)} · <Link to={String(item.payload.url||('/tuning/'+item.payload.workflow_id))} data-testid={`notice-cta-${item.kind}`}>前往 A2A 协作工作台处理 →</Link></small>
        </div>:(item.kind==='question'||item.kind==='answer')?<div>
          <Badge value={item.kind}/>
          <Link to={String(item.payload?.url||(`/tasks/${item.task_id}?tab=collaboration${item.question_id?'#q-'+item.question_id:''}`))}><strong>{item.title}</strong></Link>
          {(item.payload?.excerpt||item.question_body)&&<p className="muted" style={{margin:'4px 0 2px',whiteSpace:'pre-line'}} data-testid={`notice-question-excerpt-${item.id}`}>{String(item.payload?.excerpt||item.question_body).slice(0,220)}</p>}
          <small className="sub">
            {chineseDate(item.created_at,true)} · {pretty(item.mail_state)} ·{' '}
            <Link to={String(item.payload?.url||(`/tasks/${item.task_id}?tab=collaboration${item.question_id?'#q-'+item.question_id:''}`))} data-testid={`notice-question-cta-${item.id}`}>
              {item.kind==='question'?(item.question_answer?'已答复 · 查看记录 →':'前往「协作」页签回答 →'):'查看问题答复 →'}
            </Link>
          </small>
        </div>:<div><Badge value={item.kind}/><Link to={'/tasks/'+item.task_id}><strong>{item.title}</strong></Link>
          <small className="sub">{chineseDate(item.created_at)} · {pretty(item.mail_state)}</small></div>}
        {!item.read_at&&<button className="button small" onClick={()=>void mark(item.id)}>标为已读</button>}
      </article>):!data.isPending&&<Empty title="暂无站内通知"/>}
    </Panel></div></>;
}
function RepositoryWatchForm({me}:{me:Identity}){
  const people=useData<{members:Row[]}>('/members');
  const watch=useData<{watchers:Row[]}>('/repository-watch');
  const cache=useQueryClient();
  const [picked,setPicked]=useState<Set<string>|null>(null);
  const [busy,setBusy]=useState(false),[saved,setSaved]=useState(''),[error,setError]=useState<unknown>(null);
  const current=new Set((watch.data?.watchers||[]).map((row:Row)=>row.member_id as string));
  const selected=picked??current;
  const canEdit=['owner','admin'].includes(me.member.role);
  const toggle=(id:string)=>{const next=new Set(selected);next.has(id)?next.delete(id):next.add(id);setPicked(next);setSaved('');};
  async function save(){
    setBusy(true);setError(null);setSaved('');
    try{
      await api('/repository-watch','POST',{client_request_id:crypto.randomUUID(),member_ids:[...selected]});
      await cache.invalidateQueries({queryKey:['hub','/repository-watch']});
      setPicked(null);setSaved('已保存通知设置。');
    }catch(err){setError(err);}finally{setBusy(false);}
  }
  if(watch.isPending)return <Loading/>;
  const members=(people.data?.members||[]).filter((m:Row)=>m.active!==false);
  const changed=picked!==null;
  return <div className="member-field">
    {saved&&<div className="notice-ok" role="status">{saved}</div>}
    <ErrorMessage error={watch.error||error}/>
    <div className="watch-summary"><strong>已选 {selected.size} 人</strong>
      {canEdit&&members.length>0&&<span className="row-actions">
        <button className="button small" disabled={busy} onClick={()=>{setPicked(new Set(members.map((m:Row)=>m.id as string)));setSaved('');}}>全选</button>
        <button className="button small" disabled={busy} onClick={()=>{setPicked(new Set());setSaved('');}}>清空</button></span>}</div>
    <div className="member-picker watch-picker" role="group" aria-label="接收 PR 和 Issue 评论通知的成员">
      {members.map((m:Row)=><label className="member-option" key={m.id}>
        <input type="checkbox" checked={selected.has(m.id)} disabled={!canEdit||busy} onChange={()=>toggle(m.id)}/>
        <span>{m.name}<small className="sub"> · {m.id}</small></span></label>)}
    </div>
    {canEdit?<div className="row-actions">
      <button className="button" disabled={busy||!changed} onClick={()=>void save()}>{busy?'正在保存…':'保存通知设置'}</button>
    </div>:<p className="muted">只有管理员可以修改通知设置。</p>}
  </div>;
}

export function AuditPage(){
  const [page,setPage]=useState(1),[limit,setLimit]=useState(defaultLogPageSize);
  const data=useData<{events:Row[];pagination:LogPagination}>('/audit-events?'+new URLSearchParams({page:String(page),limit:String(limit)}));
  const events=data.data?.events||[];
  return <><ReadingHeader controls={<div className="filters"><LogPageSize value={limit} onChange={size=>{setLimit(size);setPage(1);}}/></div>}
    actions={<><LogRefresh busy={data.isFetching} onRefresh={()=>void data.refetch()}/>
      <LogPager pagination={data.data?.pagination} busy={data.isFetching} onPage={setPage}/></>}/>
    <ErrorMessage error={data.error}/>
    <div className="reading-table log-results" key={page+':'+limit}><Panel>
      {data.isPending?<Loading/>:!data.error&&(events.length?
        <div className="table-scroll" aria-label="操作审计记录" tabIndex={0}>
          <table className="table"><thead><tr><th>时间</th><th>操作者</th><th>操作</th><th>结果</th></tr></thead>
            <tbody>{events.map(row=><tr key={row.id}><td>{chineseDate(row.created_at,true)}</td><td>{row.actor||'—'}</td>
              <td><code>{row.action}</code></td><td>{row.result}</td></tr>)}</tbody></table>
        </div>:<Empty title="暂无审计记录"/>)}
    </Panel></div></>;
}
