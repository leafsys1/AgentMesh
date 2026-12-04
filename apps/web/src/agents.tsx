import {useState} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {ActionForm, api, ApiError, copy, Empty, ErrorMessage, Field, Icon, Loading, useData, val, write} from './core';
import './agents.css';

type Agent={
  id:string;
  name:string;
  kind:'managed'|'external';
  state:'provisioning'|'ready'|'failed';
  external_url?:string;
  failure?:string;
};
type Registry={agents:Agent[];managed_enabled:boolean;managed_launch_enabled:boolean;external_enabled:boolean};
type Dialog={kind:'managed'|'external';agent?:Agent};

const failureLabels:Record<string,string>={
  TOKEN_LIMIT:'本人团队访问令牌已达上限，撤销不用的令牌后可重试。',
  MEMBER_DISABLED:'员工账号未启用。',
  AGENT_PROXY_CONFIG_REQUIRED:'托管代理配置不可用，请联系维护者后重试。',
  AGENT_IMAGE_PULL_FAILED:'Docker Hub 镜像拉取失败。',
  AGENT_STORAGE_INVALID:'实例存储目录不可用。',
  AGENT_PORT_UNAVAILABLE:'容器端口不可用。',
  AGENT_START_TIMEOUT:'CodexWeb 启动超时。',
  AGENT_CONSOLE_LOGIN_FAILED:'CodexWeb 登录失败。',
  AGENT_CONSOLE_ADMIN_FAILED:'CodexWeb 控制台验证失败。',
};

function AgentCard({agent,managedEnabled,launchEnabled,edit}:{
  agent:Agent;managedEnabled:boolean;launchEnabled:boolean;edit:()=>void;
}){
  const cache=useQueryClient();
  const [busy,setBusy]=useState(false);
  const [copied,setCopied]=useState(false);
  const [error,setError]=useState<unknown>(null);
  const managed=agent.kind==='managed';
  const endpoint='/agents/'+agent.id;
  const waitingForIngress=managed&&agent.state==='ready'&&!launchEnabled;
  const visibleError=launchEnabled&&error instanceof ApiError&&error.detail?.code==='AGENT_ROUTE_UNAVAILABLE'?null:error;
  const current=waitingForIngress?'入口待接通':agent.state==='ready'?'可用':agent.state==='failed'?'创建失败':'正在创建';
  async function perform(action:()=>Promise<void>){
    setError(null);
    setBusy(true);
    try {await action();} catch(error){setError(error);} finally{setBusy(false);}
  }
  async function openManagedAgent(){
    // Open while the browser still recognizes the click, before requesting the launch URL.
    const tab=window.open('about:blank','_blank');
    if(!tab)throw new Error('请允许此站点打开新标签页后重试。');
    tab.opener=null;
    try {
      const {url}=await api<{url:string}>(endpoint+'/launch','POST');
      if(!tab.closed)tab.location.replace(url);
    } catch(error){
      tab.close();
      throw error;
    }
  }
  return <article className="agent-card panel">
    <header>
      <div className="agent-card-title"><Icon name={managed?'terminal':'link'}/><h2>{agent.name}</h2></div>
      <span className={'agent-state '+(waitingForIngress?'waiting':agent.state)} role="status">{current}</span>
    </header>
    <p className="agent-type">{managed?'托管 CodexWeb':'外部 CodexWeb'}</p>
    {agent.external_url&&<p className="agent-address" title={agent.external_url}>{agent.external_url}</p>}
    {agent.state==='provisioning'&&<p className="agent-detail">正在准备容器、工作区和登录配置。</p>}
    {agent.state==='failed'&&<p className="agent-detail">{failureLabels[agent.failure||'']||'容器配置失败，请重试。'}</p>}
    {waitingForIngress&&!visibleError&&<p className="agent-detail">容器已启动。公网 HTTPS 入口接通后即可打开。</p>}
    <ErrorMessage error={visibleError}/>
    <div className="row-actions">
      {managed&&agent.state==='ready'&&<button className={waitingForIngress?'button':'button primary'} disabled={busy||!managedEnabled}
        onClick={()=>void perform(openManagedAgent)}>{busy?'正在连接…':waitingForIngress?'检查 HTTPS 入口':'打开 CodexWeb'}<Icon name={waitingForIngress?'refresh':'link'}/></button>}
      {managed&&agent.state==='failed'&&<button className="button" disabled={busy||!managedEnabled}
        onClick={()=>void perform(async()=>{await write(endpoint+'/retry',{});await cache.invalidateQueries({queryKey:['hub','/agents']});})}>
        <Icon name="refresh"/>重试创建</button>}
      {!managed&&agent.external_url&&<>
        <a className="button primary" href={agent.external_url} target="_blank" rel="noopener noreferrer">打开 CodexWeb<Icon name="link"/></a>
        <button className="button" disabled={busy} onClick={()=>void perform(async()=>{
          const {access_key}=await api<{access_key:string}>(endpoint+'/key','POST');
          await copy(access_key);
          setCopied(true);
        })}><Icon name={copied?'check':'copy'}/>{copied?'已复制':'复制访问密钥'}</button>
        <button className="button" onClick={edit}>编辑</button>
      </>}
    </div>
  </article>;
}

export function AgentsPage(){
  const [dialog,setDialog]=useState<Dialog>();
  const [pendingRemoval,setPendingRemoval]=useState<Agent>();
  const data=useData<Registry>('/agents',true,4000);
  const registry=data.data;
  const external=dialog?.kind==='external';
  return <section className="agents-page">
    <header className="agents-heading">
      <h2>我的智能体</h2>
      <div className="head-actions">
        <button className="button" disabled={!registry?.external_enabled} onClick={()=>setDialog({kind:'external'})}><Icon name="link"/>添加外部 CodexWeb</button>
        <button className="button primary" disabled={!registry?.managed_enabled} onClick={()=>setDialog({kind:'managed'})}><Icon name="plus"/>创建托管智能体</button>
      </div>
    </header>
    <ErrorMessage error={data.error}/>
    {!registry&&!data.error&&<Loading/>}
    {registry&&!registry.managed_enabled&&<p className="agent-note" role="status">托管智能体尚未配置。</p>}
    {registry&&registry.agents.length===0&&<Empty title="还没有智能体"/>}
    <div className="agents-grid">{registry?.agents.map(agent=><AgentCard key={agent.id} agent={agent} managedEnabled={registry.managed_enabled} launchEnabled={registry.managed_launch_enabled}
      edit={()=>setDialog({kind:'external',agent})}/>)}</div>
    {dialog&&<ActionForm title={dialog.agent?'编辑外部 CodexWeb':external?'添加外部 CodexWeb':'创建托管智能体'}
      label={dialog.agent?'保存':external?'添加':'创建'} close={()=>setDialog(undefined)} action={(fields,requestId)=>{
        const name=val(fields,'name').trim();
        if(!external) return write('/agents',{name,kind:'managed'},'POST',requestId);
        const url=val(fields,'url').trim(),key=val(fields,'access_key').trim();
        if(dialog.agent) return write('/agents/'+dialog.agent.id,{name,url,...(key?{access_key:key}:{})},'PUT',requestId);
        return write('/agents',{name,kind:'external',url,access_key:key},'POST',requestId);
      }}>
      <Field label="名称"><input name="name" required maxLength={80} defaultValue={dialog.agent?.name}/></Field>
      {external?<><Field label="CodexWeb 地址"><input name="url" type="url" required maxLength={2048}
        defaultValue={dialog.agent?.external_url} placeholder="https://codexweb.example.com"/></Field>
        <Field label="访问密钥" hint={dialog.agent?'留空保留已保存的密钥。':'使用外部 CodexWeb 签发的访问密钥。'}>
          <input type="password" name="access_key" autoComplete="new-password" required={!dialog.agent} maxLength={512}/>
        </Field>
        {dialog.agent&&<button type="button" className="button small danger" onClick={()=>setPendingRemoval(dialog.agent)}>删除</button>}
      </>:<p className="agent-detail">AgentMesh 将创建独立的 CodexWeb 并配置团队任务连接。首次使用模型时，在 CodexWeb 中登录自己的模型账号。</p>}
    </ActionForm>}
    {pendingRemoval&&<ActionForm title="删除外部智能体" label="确认删除" close={()=>setPendingRemoval(undefined)}
      action={async(_,key)=>{await write('/agents/'+pendingRemoval.id,{},'DELETE',key);setDialog(undefined);}}>
      <p>删除「{pendingRemoval.name}」在 AgentMesh 中的登记和已保存的访问密钥。</p>
    </ActionForm>}
  </section>;
}
