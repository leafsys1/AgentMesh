import {useState,type ReactNode} from 'react';
import {Empty,ErrorMessage,Link,Loading,Panel,useData,type Row} from './core';
import {defaultLogPageSize,LogPager,LogPageSize,LogRefresh,ReadingHeader,ReadingTabs,type LogPagination} from './reading-workspace';

const logTime=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',
  hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
const time=(value:string)=>logTime.format(new Date(value));
type Feed={records:Row[];pagination:LogPagination};

export function McpLogsPage(){
  const view=new URLSearchParams(location.search).get('view');
  if(view==='organization')return <OrganizationLogs/>;
  return view==='memory'?<MemoryLogs/>:<McpLogs/>;
}

function LogsToolbar({view='mcp',children,actions}:{view?:'mcp'|'memory'|'organization';children:ReactNode;actions:ReactNode}){
  return <ReadingHeader controls={<div className="log-controls">
    <nav className="segmented reading-tabs log-view-tabs" aria-label="日志范围">
      <Link to="/logs/mcp" aria-current={view==='mcp'?'page':undefined}>MCP 接入与工具</Link>
      <Link to="/logs/mcp?view=memory" aria-current={view==='memory'?'page':undefined}>工作记忆</Link>
      <Link to="/logs/mcp?view=organization" aria-current={view==='organization'?'page':undefined}>组织知识与记忆</Link>
    </nav>
    {children}
  </div>} actions={actions}/>;
}

function LogTable({headers,label,children}:{headers:string[];label:string;children:ReactNode}){
  return <div className="table-scroll" aria-label={label} tabIndex={0}><table className="table">
    <thead><tr>{headers.map(item=><th key={item}>{item}</th>)}</tr></thead><tbody>{children}</tbody>
  </table></div>;
}

function McpLogs(){
  const [category,setCategory]=useState<'request'|'access'>('request');
  const [token,setToken]=useState(()=>new URLSearchParams(location.search).get('token_id')||'');
  const [agent,setAgent]=useState(''),[limit,setLimit]=useState(defaultLogPageSize),[page,setPage]=useState(1);
  const directory=useData('/logs/mcp/directory');
  const query=new URLSearchParams({category,limit:String(limit),page:String(page)});
  if(token)query.set('token_id',token);
  if(agent)query.set('agent',agent);
  const feed=useData<Feed>('/logs/mcp?'+query);
  const records=feed.data?.records??[];
  return <>
    <LogsToolbar actions={<><LogRefresh busy={feed.isFetching||directory.isFetching}
      onRefresh={()=>{void feed.refetch();void directory.refetch();}}/>
      <LogPager pagination={feed.data?.pagination} busy={feed.isFetching} onPage={setPage}/></>}>
      <ReadingTabs label="日志类型" tabs={ [['access','接入日志'],['request','工具请求日志']] }
        value={category} onChange={value=>{setCategory(value);setPage(1);}}/>
      <div className="filters">
        <select aria-label="令牌" value={token} onChange={event=>{setToken(event.target.value);setPage(1);}}>
          <option value="">全部可见令牌</option>
          {directory.data?.tokens.map((item:Row)=><option key={item.id} value={item.id}>
            {item.member_name} · {item.label}{item.revoked_at?'（已撤销）':Date.parse(item.expires_at)<Date.now()?'（已过期）':''}
          </option>)}
        </select>
        <select aria-label="Agent" value={agent} onChange={event=>{setAgent(event.target.value);setPage(1);}}>
          <option value="">全部 Agent</option><option value="unknown">未知 Agent（含历史未标识请求）</option>
          {directory.data?.agents.map((item:Row)=><option key={item.key} value={item.key}>{item.name}{item.version?' / '+item.version:''}</option>)}
        </select>
        <LogPageSize value={limit} onChange={size=>{setLimit(size);setPage(1);}}/>
      </div>
    </LogsToolbar>
    <ErrorMessage error={directory.error||feed.error}/>
    <div className="reading-table log-results" key={query.toString()}><Panel>
      {feed.isPending?<Loading/>:!feed.error&&(records.length?
        <LogTable headers={['时间','成员 / 令牌','Agent','操作','结果','请求 ID']} label={category==='request'?'工具请求记录':'MCP 接入记录'}>
          {records.map(record=><tr key={record.id}>
            <td>{time(record.created_at)}</td>
            <td>{record.member_name}<small className="sub">{record.token_label}</small></td>
            <td>{record.client_name||'未知 Agent'}{record.client_version&&<small className="sub">{record.client_version}</small>}</td>
            <td>{record.action_description}<small className="sub"><code>{record.tool_name||record.operation}</code></small></td>
            <td>{record.result_code==='OK'?'成功':record.result_code}<small className="sub">HTTP {record.http_status}</small></td>
            <td><code className="token-request-id">{record.request_id}</code></td>
          </tr>)}
        </LogTable>:<Empty title="暂无匹配日志" description="可切换日志类型或调整筛选条件。"/>)}
    </Panel></div>
  </>;
}

const memoryActions:Record<string,string>={retain:'写入索引',recall:'召回',forget:'撤回索引',reconcile:'后台回补'};
const memoryResults:Record<string,string>={success:'成功',submitted:'Hindsight 已接收',indexed:'索引完成',retry:'等待重试',
  failed:'失败',skipped:'已跳过',removed:'已移除',hit:'有命中',miss:'无命中',unavailable:'后端不可用',rejected:'已拒绝',recovered:'已回补'};
const memoryChannels:Record<string,string>={worker:'后台任务',api:'会话适配器 / API',compatible:'兼容接口',mcp:'MCP 知识搜索',web:'网页知识搜索'};
const memoryBackends:Record<string,string>={available:'Hindsight 可用',degraded:'Hindsight 部分不可用',unavailable:'Hindsight 不可用',not_configured:'Hindsight 未配置'};

function MemoryLogs(){
  const [operation,setOperation]=useState(''),[result,setResult]=useState(''),[member,setMember]=useState('');
  const [limit,setLimit]=useState(defaultLogPageSize),[page,setPage]=useState(1);
  const directory=useData('/logs/memory/members');
  const query=new URLSearchParams({limit:String(limit),page:String(page)});
  if(member)query.set('member_id',member);
  if(operation)query.set('operation',operation);
  if(result)query.set('result',result);
  const feed=useData<Feed>('/logs/memory?'+query);
  const records=feed.data?.records??[];
  return <>
    <LogsToolbar view="memory" actions={<><LogRefresh busy={feed.isFetching||directory.isFetching}
      onRefresh={()=>{void feed.refetch();void directory.refetch();}}/>
      <LogPager pagination={feed.data?.pagination} busy={feed.isFetching} onPage={setPage}/></>}>
      <div className="filters">
        <select aria-label="成员" value={member} onChange={event=>{setMember(event.target.value);setPage(1);}}>
          <option value="">全部可见成员</option>
          {directory.data?.members.map((item:Row)=><option key={item.id} value={item.id}>{item.name} · {item.id}</option>)}
        </select>
        <select aria-label="动作" value={operation} onChange={event=>{setOperation(event.target.value);setPage(1);}}>
          <option value="">全部动作</option>
          {Object.entries(memoryActions).map(([key,label])=><option key={key} value={key}>{label}</option>)}
        </select>
        <select aria-label="结果" value={result} onChange={event=>{setResult(event.target.value);setPage(1);}}>
          <option value="">全部结果</option>
          {Object.entries(memoryResults).map(([key,label])=><option key={key} value={key}>{label}</option>)}
        </select>
        <LogPageSize value={limit} onChange={size=>{setLimit(size);setPage(1);}}/>
      </div>
    </LogsToolbar>
    <ErrorMessage error={directory.error||feed.error}/>
    <div className="reading-table log-results" key={query.toString()}><Panel>
      {feed.isPending?<Loading/>:!feed.error&&(records.length?
        <LogTable headers={['时间','成员 / 来源','动作','结果','任务','追踪 ID']} label="工作记忆记录">
          {records.map(record=><tr key={record.id}>
            <td>{time(record.created_at)}</td>
            <td>{record.member_name}<small className="sub">{memoryChannels[record.channel]}</small>
              {(record.client_name||record.token_label)&&<small className="sub">{[record.client_name,record.token_label].filter(Boolean).join(' · ')}</small>}</td>
            <td>{memoryActions[record.operation]}</td>
            <td>{memoryResults[record.result]}
              {record.hits!==null&&<small className="sub">命中 {record.hits} · 语义命中 {record.semantic_hits}</small>}
              {record.backend_state&&<small className="sub">{memoryBackends[record.backend_state]}</small>}
              {record.result_code&&<small className="sub"><code>{record.result_code}</code></small>}</td>
            <td>{record.task_id?<Link to={'/tasks/'+record.task_id}>TASK-{record.task_number}</Link>:'—'}</td>
            <td><code className="token-request-id">{record.request_id}</code></td>
          </tr>)}
        </LogTable>:<Empty title="暂无匹配的工作记忆日志"/>)}
    </Panel></div>
  </>;
}


const orgActions:Record<string,string>={
  org_knowledge_search:'关键词检索',knowledge_browse:'读取知识或目录',org_knowledge_write:'发布组织知识',
  org_memory_retain:'请求收录或补索引',org_memory_recall:'语义召回',org_knowledge_withdraw:'撤回组织知识',org_retain:'后台写入索引',org_forget:'后台清理索引',
};
const orgResults:Record<string,string>={...memoryResults,success:'成功',published:'已发布 · 已排队',queued:'索引已排队',withdrawn:'已撤回'};
function OrganizationLogs(){
  const [action,setAction]=useState(''),[member,setMember]=useState(''),[issues,setIssues]=useState(false);
  const [draft,setDraft]=useState(''),[trace,setTrace]=useState('');
  const [limit,setLimit]=useState(defaultLogPageSize),[page,setPage]=useState(1);
  const directory=useData('/logs/memory/members');
  const params=new URLSearchParams({page:String(page),limit:String(limit)});
  if(action)params.set('action',action);
  if(member)params.set('member_id',member);
  if(issues)params.set('issues','1');
  if(trace)params.set('trace',trace);
  const feed=useData<Feed&{bank:string}>('/logs/organization-knowledge?'+params,true,10000);
  const records=feed.data?.records||[];
  function selectTrace(value:string){setTrace(value);setDraft(value);setPage(1);}
  return <>
    <LogsToolbar view="organization" actions={<><LogRefresh busy={feed.isFetching} onRefresh={()=>void feed.refetch()}/>
      <LogPager label="组织知识日志分页" pagination={feed.data?.pagination} busy={feed.isFetching} onPage={setPage}/></>}>
      <div className="filters">
        <select aria-label="成员" value={member} onChange={e=>{setMember(e.target.value);setPage(1);}}>
          <option value="">全部可见成员</option>
          {directory.data?.members.map((row:Row)=><option key={row.id} value={row.id}>{row.name} · {row.id}</option>)}
        </select>
        <select aria-label="组织知识操作" value={action} onChange={e=>{setAction(e.target.value);setPage(1);}}>
          <option value="">全部操作</option>
          {Object.entries(orgActions).map(([key,label])=><option value={key} key={key}>{label}</option>)}
        </select>
        <label><input type="checkbox" checked={issues} onChange={e=>{setIssues(e.target.checked);setPage(1);}}/> 仅看异常</label>
        <LogPageSize value={limit} onChange={value=>{setLimit(value);setPage(1);}}/>
      </div>
    </LogsToolbar>
    <div className="filters">
      <form className="filters" onSubmit={e=>{e.preventDefault();selectTrace(draft.trim());}}>
        <input aria-label="知识或追踪 ID" placeholder="知识或追踪 ID" value={draft} onChange={e=>setDraft(e.target.value)}
          pattern="[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}" maxLength={36}/>
        <button className="button small">筛选</button>
        {trace&&<button type="button" className="button small" onClick={()=>selectTrace('')}>清除 ID</button>}
      </form>
      {feed.data&&<small className="sub">Hindsight 库 <code>{feed.data.bank}</code></small>}
    </div>
    <ErrorMessage error={directory.error||feed.error}/>
    <div className="reading-table log-results" key={params.toString()}><Panel>
      {feed.isPending?<Loading/>:!feed.error&&(records.length?
        <LogTable headers={['时间','成员 / 来源','操作','结果','知识 ID','追踪 ID']} label="组织知识与记忆日志">
          {records.map(row=><tr key={row.id}>
            <td>{time(row.created_at)}</td><td>{row.member_name}<small className="sub">
              {row.channel==='worker'?'后台 Worker':row.channel==='web'?'工作台':row.client_name||'MCP 客户端'}</small></td>
            <td>{orgActions[row.action]}<small className="sub"><code>{row.action}</code></small></td>
            <td>{orgResults[row.result]||row.result}
              {row.hits!=null&&<small className="sub">命中 {row.hits} 条</small>}
              {row.backend_state&&<small className="sub">{memoryBackends[row.backend_state]}</small>}
              {row.result_code&&<small className="sub"><code>{row.result_code}</code></small>}</td>
            <td>{row.knowledge_id?<button type="button" className="button small" title={row.knowledge_id}
              onClick={()=>{setMember('');setIssues(false);setAction('');selectTrace(row.knowledge_id);}}>
              {row.knowledge_id.slice(0,8)}…</button>:'—'}</td>
            <td><code className="token-request-id">{row.request_id}</code></td>
          </tr>)}
        </LogTable>:<Empty title="暂无匹配的组织知识日志"/>)}
    </Panel></div>
  </>;
}
