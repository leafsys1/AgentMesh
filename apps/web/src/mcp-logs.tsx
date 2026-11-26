import {useState,type ReactNode} from 'react';
import {Empty,ErrorMessage,Link,Loading,Panel,useData,type Row} from './core';
import {defaultLogPageSize,LogPager,LogPageSize,LogRefresh,ReadingHeader,ReadingTabs,type LogPagination} from './reading-workspace';

const logTime=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',
  hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
const time=(value:string)=>logTime.format(new Date(value));
type Feed={records:Row[];pagination:LogPagination};

export function McpLogsPage(){
  return new URLSearchParams(location.search).get('view')==='memory'?<MemoryLogs/>:<McpLogs/>;
}

function LogsToolbar({memory=false,children,actions}:{memory?:boolean;children:ReactNode;actions:ReactNode}){
  return <ReadingHeader controls={<div className="log-controls">
    <nav className="segmented reading-tabs log-view-tabs" aria-label="日志范围">
      <Link to="/logs/mcp" aria-current={memory?undefined:'page'}>MCP 接入与工具</Link>
      <Link to="/logs/mcp?view=memory" aria-current={memory?'page':undefined}>工作记忆</Link>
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
const memoryResults:Record<string,string>={submitted:'Hindsight 已接收',indexed:'索引完成',retry:'等待重试',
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
    <LogsToolbar memory actions={<><LogRefresh busy={feed.isFetching||directory.isFetching}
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
