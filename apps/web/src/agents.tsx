import {useState, type ReactNode} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {ActionForm, api, ApiError, copy, ErrorMessage, Field, Icon, Loading, useData, val, write} from './core';
import './agents.css';

export type Agent={
  id:string;
  name:string;
  kind:'managed'|'external';
  state:'provisioning'|'ready'|'failed';
  external_url?:string;
  failure?:string;
  builtin?:boolean;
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

function CompactAgentCard({agent,managedEnabled,launchEnabled,edit}:{
  agent:Agent;managedEnabled:boolean;launchEnabled:boolean;edit:()=>void;
}){
  const cache=useQueryClient();
  const [busy,setBusy]=useState(false);
  const [copied,setCopied]=useState(false);
  const [error,setError]=useState<unknown>(null);
  const managed=agent.kind==='managed';
  const builtin=Boolean(agent.builtin);
  const endpoint='/agents/'+agent.id;
  const waitingForIngress=managed&&!builtin&&agent.state==='ready'&&!launchEnabled;
  const visibleError=launchEnabled&&error instanceof ApiError&&error.detail?.code==='AGENT_ROUTE_UNAVAILABLE'?null:error;
  const current=waitingForIngress?'待接通':agent.state==='ready'?'可用':agent.state==='failed'?'失败':'创建中';

  async function perform(action:()=>Promise<void>){
    setError(null);
    setBusy(true);
    try {await action();} catch(e){setError(e);} finally{setBusy(false);}
  }
  async function openManagedAgent(){
    const tab=window.open('about:blank','_blank');
    if(!tab)throw new Error('请允许此站点打开新标签页后重试。');
    tab.opener=null;
    try {
      const {url}=await api<{url:string}>(endpoint+'/launch','POST');
      if(!tab.closed)tab.location.replace(url);
    } catch(e){
      tab.close();
      throw e;
    }
  }

  const displayUrl=(agent.external_url||'').replace(/\/+$/,'');
  return <article className="agent-mini-card" data-testid={`agent-card-${agent.id}`}>
    <div className="agent-mini-top">
      <div className="agent-mini-title">
        <Icon name={managed?'terminal':'link'}/>
        <strong title={agent.name}>{agent.name}</strong>
      </div>
      <div className="agent-mini-badges">
        <span className={`tuning-pill ${managed?'formal':'ext'}`}>{managed?'托管':'外部'}</span>
        <span className={'agent-state '+(waitingForIngress?'waiting':agent.state)} role="status">{current}</span>
      </div>
    </div>
    <div className="agent-mini-bottom">
      <span className="agent-mini-url mono" title={displayUrl||agent.name}>
        {displayUrl||(agent.state==='provisioning'?'正在准备容器…':agent.state==='failed'?(failureLabels[agent.failure||'']||'配置失败'):'托管 CodexWeb')}
      </span>
      <div className="agent-mini-actions">
        {builtin&&displayUrl&&(
          <a className="button small primary" href={displayUrl} target="_blank" rel="noopener noreferrer">打开<Icon name="link"/></a>
        )}
        {managed&&!builtin&&agent.state==='ready'&&(
          <button type="button" className={waitingForIngress?'button small':'button small primary'} disabled={busy||!managedEnabled}
            onClick={()=>void perform(openManagedAgent)}>
            {busy?'连接中…':waitingForIngress?'检查入口':'打开'}<Icon name={waitingForIngress?'refresh':'link'}/>
          </button>
        )}
        {managed&&!builtin&&agent.state==='failed'&&(
          <button type="button" className="button small" disabled={busy||!managedEnabled}
            onClick={()=>void perform(async()=>{await write(endpoint+'/retry',{});await cache.invalidateQueries({queryKey:['hub','/agents']});})}>
            <Icon name="refresh"/>重试
          </button>
        )}
        {!managed&&displayUrl&&<>
          <a className="button small primary" href={displayUrl} target="_blank" rel="noopener noreferrer">打开<Icon name="link"/></a>
          <button type="button" className="button small" disabled={busy} title="复制访问密钥" onClick={()=>void perform(async()=>{
            const {access_key}=await api<{access_key:string}>(endpoint+'/key','POST');
            await copy(access_key);
            setCopied(true);
            setTimeout(()=>setCopied(false),1800);
          })}><Icon name={copied?'check':'copy'}/>{copied?'已复制':'密钥'}</button>
          <button type="button" className="button small" onClick={edit}>编辑</button>
        </>}
      </div>
    </div>
    <ErrorMessage error={visibleError}/>
  </article>;
}

/** Compact CodexWeb Instances Strip — used inside the merged「智能体」command center. */
export function AgentsCompactSection({
  toolbarMetrics,
  primaryAction,
}:{
  toolbarMetrics?:ReactNode;
  primaryAction?:ReactNode;
}){
  const [dialog,setDialog]=useState<Dialog>();
  const [pendingRemoval,setPendingRemoval]=useState<Agent>();
  const data=useData<Registry>('/agents',true,4000);
  const instancesQ=useData<{instances:Array<{id:string;name:string;kind:'managed'|'external';state:string;url?:string}>}>('/tuning/codexweb/instances',true,8000);
  const registry=data.data;
  const external=dialog?.kind==='external';

  // Combine registered /agents entries with built-in preview managed CodexWeb (when no upstream managed agent exists)
  const rawAgents:Agent[]=registry?.agents||[];
  const hasRealManaged=rawAgents.some(a=>a.kind==='managed');
  const builtinManaged=(instancesQ.data?.instances||[]).find(i=>i.kind==='managed'&&i.id==='managed-default');
  const displayAgents:Agent[]=[
    ...(!hasRealManaged&&builtinManaged?[{
      id:builtinManaged.id,
      name:builtinManaged.name,
      kind:'managed' as const,
      state:'ready' as const,
      external_url:builtinManaged.url,
      builtin:true,
    }]:[]),
    ...rawAgents,
  ];

  return <>
    <header className="agents-unified-bar" data-testid="agents-unified-toolbar">
      <div className="agents-unified-left">
        <div className="agents-inline-kpis">
          <span className="tuning-pill">CodexWeb {displayAgents.length}</span>
          {toolbarMetrics}
        </div>
      </div>
      <div className="agents-unified-actions">
        <button type="button" className="button small" disabled={registry? !registry.external_enabled : false} onClick={()=>setDialog({kind:'external'})}>
          <Icon name="link"/>添加外部 CodexWeb
        </button>
        {registry?.managed_enabled&&(
          <button type="button" className="button small" onClick={()=>setDialog({kind:'managed'})}>
            <Icon name="plus"/>创建托管智能体
          </button>
        )}
        {primaryAction}
      </div>
    </header>

    <ErrorMessage error={data.error}/>
    {!registry&&!data.error&&!builtinManaged&&<Loading/>}

    {displayAgents.length>0&&(
      <div className="agents-compact-strip" data-testid="agents-instances-strip">
        <div className="agents-strip-grid">
          {displayAgents.map(agent=>(
            <CompactAgentCard
              key={agent.id}
              agent={agent}
              managedEnabled={Boolean(registry?.managed_enabled)}
              launchEnabled={Boolean(registry?.managed_launch_enabled)}
              edit={()=>setDialog({kind:'external',agent})}
            />
          ))}
        </div>
      </div>
    )}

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
  </>;
}

/** Standalone export kept for backward compatibility */
export function AgentsPage(){
  return <section className="agents-page"><AgentsCompactSection/></section>;
}
