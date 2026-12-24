import {useState, type ReactNode} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {ActionForm, api, ApiError, chineseDate, copy, ErrorMessage, Field, Icon, Loading, useData, val, write} from './core';
import './agents.css';

export type Agent={
  id:string;
  name:string;
  kind:'managed'|'external';
  state:'provisioning'|'ready'|'failed';
  external_url?:string;
  failure?:string;
  builtin?:boolean;
  standalone?:boolean;
  direct_login_enabled?:boolean;
  direct_owner_email?:string|null;
  direct_key_configured?:boolean;
  direct_login_emailed_at?:string|null;
  direct_url?:string;
};
type Registry={
  agents:Agent[];
  managed_enabled:boolean;
  managed_launch_enabled:boolean;
  external_enabled:boolean;
  standalone_admin_enabled?:boolean;
  direct_mail_enabled?:boolean;
};
type Dialog={kind:'managed'|'external'|'managed_edit';agent?:Agent};
type IssuedReceipt={
  name:string;
  direct_url?:string|null;
  direct_key?:string;
  direct_owner_email?:string|null;
  email_sent?:boolean;
  rotated?:boolean;
};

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

function ManagedEditDialog({
  agent,
  mailEnabled,
  close,
  onIssued,
}:{
  agent:Agent;
  mailEnabled:boolean;
  close:()=>void;
  onIssued:(receipt:IssuedReceipt)=>void;
}){
  const [directEnabled,setDirectEnabled]=useState(Boolean(agent.direct_login_enabled));
  const [email,setEmail]=useState(agent.direct_owner_email||'');
  const [rotateKey,setRotateKey]=useState(false);
  const [sendEmail,setSendEmail]=useState(Boolean(mailEnabled && (!agent.direct_login_enabled || !agent.direct_login_emailed_at)));
  const [copiedUrl,setCopiedUrl]=useState(false);
  const [copiedKey,setCopiedKey]=useState(false);
  const [copyError,setCopyError]=useState<unknown>(null);
  const [copyBusy,setCopyBusy]=useState(false);

  const directUrl=(agent.direct_url||'').replace(/\/+$/,'');
  const emailTrimmed=email.trim();
  const willSend=Boolean(directEnabled && sendEmail && mailEnabled);

  return <ActionForm
    title="编辑托管 CodexWeb"
    label={willSend?'保存并发送邮件':'保存设置'}
    close={close}
    wide
    action={async (fields,requestId)=>{
      const name=val(fields,'name').trim();
      const resp=await write('/agents/'+agent.id+'/managed',{
        name,
        direct_login_enabled:directEnabled,
        direct_owner_email:emailTrimmed||null,
        rotate_key:directEnabled && rotateKey,
        send_email:willSend,
      },'PUT',requestId) as {data?:IssuedReceipt};
      const result=resp?.data;
      if(result && (result.email_sent || result.direct_key)) {
        onIssued({
          name,
          direct_url:result.direct_url||directUrl,
          direct_key:result.direct_key,
          direct_owner_email:result.direct_owner_email||emailTrimmed||null,
          email_sent:result.email_sent,
          rotated:result.rotated,
        });
      }
    }}>
    <Field label="实例名称">
      <input name="name" required maxLength={80} defaultValue={agent.name}/>
    </Field>
    <input type="hidden" name="_direct_enabled" value={directEnabled?'1':'0'}/>
    <input type="hidden" name="_rotate_key" value={rotateKey?'1':'0'}/>
    <input type="hidden" name="_send_email" value={willSend?'1':'0'}/>

    {directUrl&&(
      <div className="agent-managed-url-box">
        <div className="agent-managed-url-meta">
          <span className="agent-managed-label">独立登录域名</span>
          <code className="mono">{directUrl}</code>
        </div>
        <div className="agent-managed-url-btns">
          <button type="button" className="button small" onClick={()=>{
            setCopyError(null);
            void copy(directUrl).then(()=>{
              setCopiedUrl(true);
              setTimeout(()=>setCopiedUrl(false),1800);
            }).catch(e=>setCopyError(e));
          }}>
            <Icon name={copiedUrl?'check':'copy'}/>{copiedUrl?'已复制域名':'复制域名'}
          </button>
          {agent.direct_key_configured&&(
            <button type="button" className="button small" disabled={copyBusy} onClick={()=>{
              setCopyError(null);
              setCopyBusy(true);
              void api<{direct_key:string}>('/agents/'+agent.id+'/direct-key','POST')
                .then(async ({direct_key})=>{
                  await copy(direct_key);
                  setCopiedKey(true);
                  setTimeout(()=>setCopiedKey(false),1800);
                })
                .catch(e=>setCopyError(e))
                .finally(()=>setCopyBusy(false));
            }}>
              <Icon name={copiedKey?'check':'copy'}/>{copiedKey?'已复制 Key':'复制当前 Key'}
            </button>
          )}
        </div>
      </div>
    )}

    <label className="agent-check-row">
      <input
        type="checkbox"
        checked={directEnabled}
        onChange={e=>{
          const next=e.target.checked;
          setDirectEnabled(next);
          if(next && mailEnabled && !agent.direct_login_enabled) setSendEmail(true);
        }}
      />
      <span>
        <strong>允许独立直接登录（单 Key 自动解锁后台并自动信任设备）</strong>
        <small>开启后外部用户可通过独立域名输入单把登录 Key 进入 CodexWeb，网关会自动解锁后台管理权限并持久化信任当前手机/电脑（关机或隔天访问无需重输）；关闭开关或重置 Key 后所有已信任设备将立即失效。</small>
      </span>
    </label>

    <Field
      label="责任人邮箱"
      hint={willSend?'保存后将自动把独立登录域名和登录 Key 发送至此邮箱。':'记录该实例的外部责任人邮箱；开启邮件下发时必填。'}
    >
      <input
        name="direct_owner_email"
        type="email"
        maxLength={150}
        required={willSend}
        value={email}
        onChange={e=>setEmail(e.target.value)}
        placeholder="user@company.com"
      />
    </Field>

    {directEnabled&&agent.direct_key_configured&&(
      <label className="agent-check-row">
        <input
          type="checkbox"
          checked={rotateKey}
          onChange={e=>{
            const next=e.target.checked;
            setRotateKey(next);
            if(next && mailEnabled) setSendEmail(true);
          }}
        />
        <span>
          <strong>重置独立登录 Key</strong>
          <small>生成全新的独立登录 Key，旧 Key 与所有已登录的外部独立会话将立刻失效。</small>
        </span>
      </label>
    )}

    {directEnabled&&(
      <label className={`agent-check-row${mailEnabled?'':' disabled'}`}>
        <input
          type="checkbox"
          disabled={!mailEnabled}
          checked={willSend}
          onChange={e=>setSendEmail(e.target.checked)}
        />
        <span>
          <strong>确认后将独立登录域名和 Key 邮件发送给责任人</strong>
          <small>
            {mailEnabled
              ? (agent.direct_login_emailed_at
                  ? `上次发件时间：${chineseDate(agent.direct_login_emailed_at,true)}。勾选后将重新发送最新登录凭证。`
                  : '使用系统管理员 SMTP 通道直接将独立登录域名与 Key 发给上方责任人邮箱。')
              : '当前环境尚未配置管理员发件服务（HUB_ADMIN_SMTP_URL / HUB_ADMIN_SMTP_FROM），保存后可直接复制域名与 Key 手动分发。'}
          </small>
        </span>
      </label>
    )}

    <ErrorMessage error={copyError}/>
  </ActionForm>;
}

function IssuedReceiptDialog({receipt,close}:{receipt:IssuedReceipt;close:()=>void}){
  const [copiedAll,setCopiedAll]=useState(false);
  const [copiedKey,setCopiedKey]=useState(false);
  const [err,setErr]=useState<unknown>(null);
  const summary=[
    `实例名称：${receipt.name}`,
    receipt.direct_url?`独立登录域名：${receipt.direct_url}`:'',
    receipt.direct_key?`独立登录 Key：${receipt.direct_key}`:'',
    receipt.direct_owner_email?`责任人邮箱：${receipt.direct_owner_email}`:'',
  ].filter(Boolean).join('\n');

  return <ActionForm title="独立登录配置已保存" label="完成" close={close} action={async()=>{}} wide>
    {receipt.email_sent&&(
      <div className="notice-ok" role="status">
        已将独立登录域名与登录 Key 发送至 <strong>{receipt.direct_owner_email}</strong>。
      </div>
    )}
    <dl className="facts stacked">
      <dt>实例名称</dt>
      <dd>{receipt.name}</dd>
      {receipt.direct_url&&<>
        <dt>独立登录域名</dt>
        <dd className="mono">{receipt.direct_url}</dd>
      </>}
      {receipt.direct_key&&<>
        <dt>{receipt.rotated?'新独立登录 Key（旧 Key 已失效）':'独立登录 Key'}</dt>
        <dd className="mono">{receipt.direct_key}</dd>
      </>}
      {receipt.direct_owner_email&&<>
        <dt>责任人邮箱</dt>
        <dd>{receipt.direct_owner_email}</dd>
      </>}
    </dl>
    <div className="agent-receipt-actions">
      {receipt.direct_key&&(
        <button type="button" className="button small" onClick={()=>{
          setErr(null);
          void copy(receipt.direct_key!).then(()=>{
            setCopiedKey(true);
            setTimeout(()=>setCopiedKey(false),1800);
          }).catch(e=>setErr(e));
        }}>
          <Icon name={copiedKey?'check':'copy'}/>{copiedKey?'已复制 Key':'复制 Key'}
        </button>
      )}
      <button type="button" className="button small" onClick={()=>{
        setErr(null);
        void copy(summary).then(()=>{
          setCopiedAll(true);
          setTimeout(()=>setCopiedAll(false),1800);
        }).catch(e=>setErr(e));
      }}>
        <Icon name={copiedAll?'check':'copy'}/>{copiedAll?'已复制全部信息':'复制全部登录信息'}
      </button>
    </div>
    <ErrorMessage error={err}/>
  </ActionForm>;
}

function CompactAgentCard({agent,managedEnabled,launchEnabled,standaloneAdmin,edit,editManaged}:{
  agent:Agent;
  managedEnabled:boolean;
  launchEnabled:boolean;
  standaloneAdmin:boolean;
  edit:()=>void;
  editManaged:()=>void;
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
  const managedUrl=(agent.direct_url||'').replace(/\/+$/,'');
  const subtitle=displayUrl
    || (agent.state==='provisioning'
        ? '正在准备容器…'
        : agent.state==='failed'
          ? (failureLabels[agent.failure||'']||'配置失败')
          : (standaloneAdmin && agent.direct_login_enabled && managedUrl
              ? `${managedUrl}${agent.direct_owner_email ? ` · ${agent.direct_owner_email}` : ''}`
              : (standaloneAdmin && agent.direct_owner_email ? `责任人：${agent.direct_owner_email}` : '托管 CodexWeb')));

  return <article className="agent-mini-card" data-testid={`agent-card-${agent.id}`}>
    <div className="agent-mini-top">
      <div className="agent-mini-title">
        <Icon name={managed?'terminal':'link'}/>
        <strong title={agent.name}>{agent.name}</strong>
      </div>
      <div className="agent-mini-badges">
        <span className={`tuning-pill ${managed?'formal':'ext'}`}>{managed?'托管':'外部'}</span>
        {managed&&standaloneAdmin&&agent.standalone&&(
          <span className="tuning-pill agent-pill-standalone">独立模式</span>
        )}
        {managed&&standaloneAdmin&&agent.direct_login_enabled&&(
          <span className="tuning-pill agent-pill-direct">可独立登录</span>
        )}
        <span className={'agent-state '+(waitingForIngress?'waiting':agent.state)} role="status">{current}</span>
      </div>
    </div>
    <div className="agent-mini-bottom">
      <span className="agent-mini-url mono" title={subtitle}>
        {subtitle}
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
        {managed&&!builtin&&standaloneAdmin&&agent.direct_key_configured&&(
          <button type="button" className="button small" disabled={busy} title="复制独立登录 Key" onClick={()=>void perform(async()=>{
            const {direct_key}=await api<{direct_key:string}>(endpoint+'/direct-key','POST');
            await copy(direct_key);
            setCopied(true);
            setTimeout(()=>setCopied(false),1800);
          })}><Icon name={copied?'check':'copy'}/>{copied?'已复制':'Key'}</button>
        )}
        {managed&&!builtin&&standaloneAdmin&&(
          <button type="button" className="button small" onClick={editManaged}>编辑</button>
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
  const [receipt,setReceipt]=useState<IssuedReceipt>();
  const [createStandalone,setCreateStandalone]=useState(true);
  const data=useData<Registry>('/agents',true,4000);
  const instancesQ=useData<{instances:Array<{id:string;name:string;kind:'managed'|'external';state:string;url?:string}>}>('/tuning/codexweb/instances',true,8000);
  const registry=data.data;
  const standaloneAdmin=Boolean(registry?.standalone_admin_enabled);
  const directMailEnabled=Boolean(registry?.direct_mail_enabled);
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
          <button type="button" className="button small" onClick={()=>{
            setCreateStandalone(true);
            setDialog({kind:'managed'});
          }}>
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
              standaloneAdmin={standaloneAdmin}
              edit={()=>setDialog({kind:'external',agent})}
              editManaged={()=>setDialog({kind:'managed_edit',agent})}
            />
          ))}
        </div>
      </div>
    )}

    {dialog&&dialog.kind!=='managed_edit'&&<ActionForm title={dialog.agent?'编辑外部 CodexWeb':external?'添加外部 CodexWeb':'创建托管智能体'}
      label={dialog.agent?'保存':external?'添加':'创建'} close={()=>setDialog(undefined)} action={(fields,requestId)=>{
        const name=val(fields,'name').trim();
        if(!external) return write('/agents',{
          name,
          kind:'managed',
          ...(standaloneAdmin?{standalone:createStandalone}:{}),
        },'POST',requestId);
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
      </>:(
        standaloneAdmin
          ? <>
              <label className="agent-check-row">
                <input
                  type="checkbox"
                  checked={createStandalone}
                  onChange={e=>setCreateStandalone(e.target.checked)}
                />
                <input type="hidden" name="_standalone" value={createStandalone?'1':'0'}/>
                <span>
                  <strong>独立模式（不绑定 AgentMesh MCP，供外部独立发放）</strong>
                  <small>容器内不注入组织 MCP 令牌与团队规则，完全隔离组织数据且不受单账号 20 个令牌上限限制。创建后可点「编辑」开启独立直接登录并邮件发送域名与 Key 给责任人。</small>
                </span>
              </label>
              {!createStandalone&&<p className="agent-detail">AgentMesh 将创建独立的 CodexWeb 并配置团队任务连接。首次使用模型时，在 CodexWeb 中登录自己的模型账号。</p>}
            </>
          : <p className="agent-detail">AgentMesh 将创建独立的 CodexWeb 并配置团队任务连接。首次使用模型时，在 CodexWeb 中登录自己的模型账号。</p>
      )}
    </ActionForm>}

    {dialog?.kind==='managed_edit'&&dialog.agent&&(
      <ManagedEditDialog
        agent={dialog.agent}
        mailEnabled={directMailEnabled}
        close={()=>setDialog(undefined)}
        onIssued={info=>setReceipt(info)}
      />
    )}

    {receipt&&(
      <IssuedReceiptDialog receipt={receipt} close={()=>setReceipt(undefined)}/>
    )}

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
