import {TaskLogsPage} from './task-logs';
import { lazy, Suspense, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider,useQueryClient } from '@tanstack/react-query';
import { ApiError, ErrorMessage, Field, Icon, Link, Loading, api, go, useData, useRoute, type Identity } from './core';
import { TaskPage, WorkPage } from './tasks';
import { AccessPage, ArtifactsPage, AuditPage, KnowledgePage, MembersPage, NotificationsPage, ResourcesPage } from './pages';
import { ReportsPage } from './reports-page';
import { ResultsPage, ResultDetailPage, resultsTabPath } from './results-page';
import { OverviewPage } from './overview';
import { ProjectMemoryPage } from './project-memory';
import { McpLogsPage } from './mcp-logs';
import { RepositoriesPage } from './repositories';
import { TuningDetailPage, TuningListPage } from './tuning';
import { BrandMark, MeshVisual } from './mesh-visual';
import { ThemeSwitcher } from './theme';
import './style.css';
import './mesh.css';
import './reading-workspace.css';
import './tuning.css';
import './theme.css';

const HelpPage=lazy(()=>import('./help').then(module=>({default:module.HelpPage})));

const sections=[
  {title:'工作空间',links:[['/','总览','home'],['/tasks','团队任务','board'],['/agents','智能体','terminal']]},
  {title:'成果与资源',links:[['/task-logs','任务检查点','logs'],['/knowledge','知识','knowledge'],['/reports','日报','reports'],['/resources','计算资源','resources'],['/repositories','仓库看板','code']]},
  {title:'组织管理',links:[['/access','MCP 接入','access'],['/logs/mcp','日志查看','logs'],['/members','成员与设置','people'],['/audit','操作审计','audit']]},
];
function TaskActivityPage({me,view}:{me:Identity;view:string|null}){
  const selected=view==='checkpoints'||view==='artifacts'||view==='memory'?view:'results';
  const tabs=<nav className="segmented reading-tabs reading-route-tabs" aria-label="任务检查点视图">
    <Link to={resultsTabPath} aria-current={selected==='results'?'page':undefined}>验收成果</Link>
    <Link to="/task-logs?view=checkpoints" aria-current={selected==='checkpoints'?'page':undefined}>检查点</Link>
    <Link to="/task-logs?view=artifacts" aria-current={selected==='artifacts'?'page':undefined}>产物</Link>
    <Link to="/task-logs?view=memory" aria-current={selected==='memory'?'page':undefined}>项目记忆</Link>
  </nav>;
  if(selected==='results')return <ResultsPage me={me} tabs={tabs}/>;
  if(selected==='artifacts')return <ArtifactsPage tabs={tabs}/>;
  if(selected==='memory')return <ProjectMemoryPage me={me} tabs={tabs}/>;
  return <TaskLogsPage me={me} tabs={tabs}/>;
}

function Login(){
  const [busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null);
  const cache=useQueryClient();
  return <main className="login">
    <div className="login-content">
      <section className="login-identity" aria-label="AgentMesh AI智能体协同平台">
        <div className="brand"><BrandMark/><span>AgentMesh</span></div>
        <div className="mesh-intro"><h1>AI智能体协同平台</h1><p>让协作更自由，更高效</p></div>
        <MeshVisual/>
      </section>
      <section className="login-form"><div className="login-fields"><h2>登录 AgentMesh</h2><p>使用组织账号进入工作空间。</p>
        <form onSubmit={async event=>{
          event.preventDefault();setError(null);setBusy(true);
          const input=new FormData(event.currentTarget);
          try{await api('/login','POST',{id:String(input.get('username')).trim().toLowerCase(),password:input.get('password')});
            cache.removeQueries({queryKey:['hub'],predicate:q=>q.queryKey[1]!=='/me'});
            await cache.invalidateQueries({queryKey:['hub','/me']});
          }catch(error){setError(error);}finally{setBusy(false);}
        }}>
          <Field label="组织账号"><input name="username" required maxLength={32} autoComplete="username" autoFocus/></Field>
          <Field label="组织密码"><input type="password" name="password" autoComplete="current-password" required/></Field>
          <ErrorMessage error={error}/>
          <button className="button primary" disabled={busy}>{busy?'正在登录…':'登录 AgentMesh'}</button>
        </form>
      </div></section>
    </div>
  </main>;
}
function Layout({me}:{me:Identity}){
  const route=useRoute(),[pathname,search]=route.split('?'),cache=useQueryClient();
  const [drawer,setDrawer]=useState(false);
  const legacyProject=pathname==='/projects';
  const legacyActivity=pathname==='/artifacts'?'artifacts':pathname==='/project-memory'?'memory':pathname==='/results'?'results':null;
  const activity=pathname==='/task-logs'||Boolean(legacyActivity);
  const taskWorkspace=pathname==='/'||pathname==='/tasks'||legacyProject;
  const taskId=/^\/tasks\/([a-f0-9-]{36})$/.exec(pathname)?.[1];
  const tuningId=/^\/tuning\/([a-f0-9-]{36})$/.exec(pathname)?.[1];
  const resultId=/^\/results\/([a-f0-9-]{36})$/.exec(pathname)?.[1];
  const taskData=useData('/tasks/'+(taskId||''),Boolean(taskId));
  const tuningData=useData('/tuning/workflows/'+(tuningId||''),Boolean(tuningId));
  useEffect(()=>{
    if(legacyProject)go('/tasks'+route.slice('/projects'.length),true);
    if(legacyActivity){
      const params=new URLSearchParams(search);
      params.set('view',legacyActivity);
      go('/task-logs?'+params,true);
    }
  },[legacyProject,legacyActivity,route,search]);
  const notices=useData('/notifications',true,12000);
  const isAdmin=['admin','owner'].includes(me.member.role);
  const count=notices.data?.notifications?.filter((n:{read_at?:string})=>!n.read_at).length||0;
  const navPath=taskId||legacyProject?'/tasks':(pathname==='/tuning'||tuningId)?'/agents':activity||resultId?'/task-logs':pathname;
  const group=sections.find(g=>g.links.some(([url])=>url===navPath));
  const item=group?.links.find(([url])=>url===navPath);
  const memoryLogs=pathname==='/logs/mcp'&&new URLSearchParams(search).get('view')==='memory';
  useEffect(()=>{setDrawer(false);},[pathname]);
  useEffect(()=>{
    const events=new EventSource('/api/v1/events');
    let refill:ReturnType<typeof setTimeout>|undefined;
    events.addEventListener('update',()=>{
      if(!refill)refill=setTimeout(()=>{
        refill=undefined;
        void cache.invalidateQueries({queryKey:['hub'],predicate:query=>query.queryKey[1]!=='/me'});
      },300);
    });
    // 服务端判断这次追上进度需要全量重取（离线太久）时通知一次；平时只按增量推。
    events.addEventListener('resync',()=>void cache.invalidateQueries({queryKey:['hub']}));
    events.onerror=()=>void cache.invalidateQueries({queryKey:['hub','/me']});
    return()=>{events.close();clearTimeout(refill);};
  },[me.member.id,cache]);
  function content(){
    if(pathname==='/')return <OverviewPage me={me}/>;
    if(pathname==='/agents'||pathname==='/tuning')return <TuningListPage me={me}/>;
    if(tuningId)return <TuningDetailPage me={me} id={tuningId} key={tuningId}/>;
    if(resultId)return <ResultDetailPage me={me} id={resultId} key={resultId}/>;
    if(pathname==='/tasks'||legacyProject)return <WorkPage me={me} key="team"/>;
    if(taskId)return <TaskPage key={taskId} me={me} id={taskId}/>;
    if(activity)return <TaskActivityPage me={me} view={legacyActivity??new URLSearchParams(search).get('view')}/>;
    if(pathname==='/knowledge')return <KnowledgePage me={me}/>;
    if(pathname==='/reports')return <ReportsPage me={me}/>;
    if(pathname==='/resources')return <ResourcesPage me={me}/>;
    if(pathname==='/repositories')return <RepositoriesPage me={me}/>;
    if(pathname==='/access')return <AccessPage/>;
    if(pathname==='/help')return <Suspense fallback={<Loading/>}><HelpPage/></Suspense>;
    if(pathname==='/logs/mcp')return <McpLogsPage key={route}/>;
    if(pathname==='/members'&&isAdmin)return <MembersPage me={me}/>;
    if(pathname==='/audit'&&isAdmin)return <AuditPage/>;
    if(pathname==='/notifications')return <NotificationsPage/>;
    return <section><h2>页面无法访问</h2><Link className="button" to="/">回到总览</Link></section>;
  }
  const reading=taskWorkspace||Boolean(taskId||resultId)||group===sections[1]||['/logs/mcp','/notifications'].includes(pathname)||pathname==='/audit'&&isAdmin;
  const pageTitle=pathname==='/notifications'?'站内通知':pathname==='/help'?'帮助':item?.[1]||'页面无法访问';
  const parentTitle=group?.title||(pathname==='/notifications'||pathname==='/help'?sections[0].title:undefined);
  const taskNumber=taskData.data?.task?.number;
  const tuningTaskNumber=tuningData.data?.workflow?.task_number;
  const isAgentsOrTuning=pathname==='/agents'||pathname==='/tuning'||Boolean(tuningId);
  const nested=Boolean(taskId||tuningId||resultId||memoryLogs);
  return <div className={'app-layout compact-layout'+(reading?' reading-layout':'')+(taskId?' task-detail-layout':'')+(isAgentsOrTuning?' tuning-layout':'')}>
    {drawer&&<button className="drawer-overlay" aria-label="关闭导航" onClick={()=>setDrawer(false)}/>}
    <aside className={'sidebar'+(drawer?' open':'')} aria-label="主导航">
      <Link to="/" className="brand"><BrandMark/><span>AgentMesh</span></Link>
      <nav>{sections.map(g=><div className="nav-section" key={g.title}><span>{g.title}</span>{g.links.filter(([url])=>isAdmin||!['/members','/audit'].includes(url)).map(([url,label,icon])=>
        <Link to={url} key={url} aria-current={item?.[0]===url?'page':undefined}><Icon name={icon}/>{label}</Link>)}</div>)}</nav>
      <div className="account"><span className="avatar">{me.member.name.slice(0,1)}</span><div><strong>{me.member.name}</strong><small>{me.member.id} · {({admin:'管理员',owner:'管理员',member:'成员',viewer:'查看者'} as Record<string,string>)[me.member.role]}</small></div>
        <button title="退出登录" aria-label="退出登录" type="button" onClick={async()=>{
          await api('/logout','POST',{});
          window.location.replace('/');
        }}><Icon name="logout"/></button></div>
    </aside>
    <div className="workspace">
      <header className="topbar"><button className="button icon-button mobile-trigger" aria-label="打开导航" onClick={()=>setDrawer(true)}><Icon name="menu"/></button>
        <nav className="top-path" aria-label="面包屑">
          {parentTitle&&<><span>{parentTitle}</span><Icon name="right"/></>}
          {nested&&item&&<><Link to={resultId?resultsTabPath:item[0]}>{resultId?'验收成果':item[1]}</Link><Icon name="right"/></>}
          {taskId?<strong aria-current="page">{taskNumber?'TASK-'+taskNumber:'任务详情'}</strong>:
            tuningId?<strong aria-current="page">{tuningTaskNumber?'TASK-'+tuningTaskNumber:'调优工作台'}</strong>:
            <h1 aria-current="page">{resultId?'成果详情':memoryLogs?'工作记忆':pageTitle}</h1>}
        </nav>
        <div className="top-tools"><Link className="button small" to="/access"><Icon name="access"/> MCP 接入</Link>
          <Link className="button small top-help" to="/help" aria-label="帮助" title="帮助" aria-current={pathname==='/help'?'page':undefined}><Icon name="help"/><span>帮助</span></Link>
          <ThemeSwitcher/>
          <Link className="button icon-button notification-button" aria-label={count>0?'站内通知，'+count+' 条未读':'站内通知'} to="/notifications"><Icon name="bell"/>{count>0&&<small>{count}</small>}</Link></div>
      </header>
      <main className={reading?'main reading-main':'main'}>{content()}</main>
    </div>
  </div>;
}
const queries=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:12000,refetchOnWindowFocus:true}}});
function App(){
  const data=useData<Identity>('/me');
  if(data.isPending)return <div className="boot"><Loading/></div>;
  if(data.error instanceof ApiError&&data.error.status===401)return <Login/>;
  if(!data.data)return <div className="boot"><ErrorMessage error={data.error}/></div>;
  return <Layout me={data.data}/>;
}
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={queries}><App/></QueryClientProvider>);
