import {useEffect,useState} from 'react';
import Markdown,{defaultUrlTransform} from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {Empty,ErrorMessage,Field,Icon,Link,Loading,bytes,go,useData,type Row} from './core';
import './markdown-document.css';

type Ref={kind:'branch'|'tag'|'commit';name:string;sha:string};
type Entry={name:string;sha:string;kind:'directory'|'file'|'symlink'|'submodule';url?:string|null};
type MirrorView={ref?:string;kind?:Ref['kind'];path?:string};
type MirrorData={refs:Ref[];selected:Ref|null;preferred?:string;path:string;entry:Entry|null;entries?:Entry[];
  bytes?:number;source?:string;format?:'markdown'|'text'|'html'|'pdf'|'image'|'binary'};

function params(row:Row,view:MirrorView={}){
  const result=new URLSearchParams({repository:row.repository});
  if(row.project_id)result.set('project_id',row.project_id);
  if(view.ref)result.set('ref',view.ref);
  if(view.kind)result.set('kind',view.kind);
  if(view.path!==undefined)result.set('path',view.path);
  return result;
}

export const repositoryMirrorUrl=(row:Row,view:MirrorView={})=>'/repositories?'+params(row,view);
const viewFor=(ref:Ref,path?:string):MirrorView=>({ref:ref.name,kind:ref.kind,path});
const mirrorApi=(row:Row,view:MirrorView)=>'/repository-mirror?'+params(row,view);
const contents=(row:Row,view:MirrorView,inline=false)=>
  '/api/v1/repository-mirror/content?'+params(row,view)+(inline?'&inline=1':'');
const encodePath=(value:string)=>value.split('/').map(encodeURIComponent).join('/');

function mirrorLink(row:Row,ref:Ref,filename:string,refs:Ref[],url:string,attribute:string){
  const external=/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url);
  let view:MirrorView;
  try{
    if(external){
      const absolute=new URL(url,location.origin);
      if(absolute.origin!=='https://github.com')return attribute==='href'?url:'';
      const [owner,name,action,...rest]=absolute.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      if((owner+'/'+name).toLowerCase()!==row.repository)return attribute==='href'?url:'';
      if(!action)return attribute==='href'?repositoryMirrorUrl(row):'';
      const requested=rest.join('/');
      if(action==='commit'&&/^[a-f0-9]{40}$/.test(requested))view={kind:'commit',ref:requested,path:''};
      else if(['tree','blob','raw'].includes(action)){
        const known=[...refs].sort((a,b)=>b.name.length-a.name.length)
          .find(candidate=>requested===candidate.name||requested.startsWith(candidate.name+'/'));
        const candidate=known||(/^[a-f0-9]{40}$/.test(rest[0])?{kind:'commit' as const,name:rest[0],sha:rest[0]}:
          rest[0]?{kind:'branch' as const,name:rest[0],sha:''}:undefined);
        if(!candidate)return attribute==='href'?url:'';
        view=viewFor(candidate,requested.slice(candidate.name.length).replace(/^\/|\/$/g,''));
      }else return attribute==='href'?url:'';
    }else{
      const base='https://repository.invalid/'+encodePath(filename);
      const target=new URL(url,base);
      const path=target.pathname.split('/').filter(Boolean).map(decodeURIComponent).join('/');
      view=viewFor(ref,path);
      if(attribute==='href'&&url.startsWith('#'))return url;
    }
  }catch{return '';}
  return attribute==='src'?(view.path?contents(row,view,true):''):repositoryMirrorUrl(row,view);
}

export function RepositoryMarkdown({source,row,reference,path,refs=[]}:{
  source:string;row:Row;reference:Ref;path:string;refs?:Ref[];
}){
  return <div className="md-document"><Markdown skipHtml remarkPlugins={[remarkGfm]} urlTransform={(url,attribute)=>{
    const safe=defaultUrlTransform(url);
    return safe?mirrorLink(row,reference,path,refs,safe,attribute):'';
  }} components={{
    table:({node:_,...props})=><div className="md-table"><table {...props}/></div>,
    a:({node:_,href,children,...props})=>href?.startsWith('/repositories?')?
      <Link to={href} {...props}>{children}</Link>:
      <a href={href} {...props} target={href?.startsWith('#')?undefined:'_blank'} rel="noreferrer">{children}</a>,
    img:({alt,src})=>src?.startsWith('/api/v1/repository-mirror/content?')?
      <img src={src} alt={alt||''} loading="lazy" referrerPolicy="no-referrer"/>:<span>{alt}</span>,
  }}>{source}</Markdown></div>;
}

function TreeNodes({row,reference,folder,active,entries}:{row:Row;reference:Ref;folder:string;active:string;entries:Entry[]}){
  return <ul>{entries.map(entry=>{
    const path=[folder,entry.name].filter(Boolean).join('/');
    return <TreeNode key={path} row={row} reference={reference} path={path} active={active} entry={entry}/>;
  })}</ul>;
}

function TreeNode({row,reference,path,entry,active}:{row:Row;reference:Ref;path:string;entry:Entry;active:string}){
  const [expanded,setExpanded]=useState(active.startsWith(path+'/'));
  useEffect(()=>{if(active.startsWith(path+'/'))setExpanded(true);},[active,path]);
  const directory=entry.kind==='directory';
  const data=useData<MirrorData>(mirrorApi(row,viewFor(reference,path)),directory&&expanded,60000);
  return <li>
    <div className="repository-tree-row">
      {directory?<button type="button" aria-label={(expanded?'折叠':'展开')+entry.name} aria-expanded={expanded}
        onClick={()=>setExpanded(!expanded)}><Icon name={expanded?'down':'right'}/></button>:<span className="repository-tree-spacer"/>}
      {entry.kind==='submodule'&&entry.url?
        <a href={entry.url} target="_blank" rel="noreferrer" title={entry.name+' · 打开外部仓库'}>
          <Icon name="link"/><span>{entry.name}</span></a>:
        <Link to={repositoryMirrorUrl(row,viewFor(reference,path))} aria-current={active===path?'page':undefined} title={entry.name}>
          <Icon name={directory?'files':entry.kind==='file'?'artifact':'link'}/><span>{entry.name}</span></Link>}
    </div>
    {directory&&expanded&&<><ErrorMessage error={data.error}/>
      {data.isPending?<Loading/>:<TreeNodes row={row} reference={reference} folder={path} active={active} entries={data.data?.entries||[]}/>}</>}
  </li>;
}

function MirrorFile({row,data,reference}:{row:Row;data:MirrorData;reference:Ref}){
  const pinned=viewFor({kind:'commit',name:reference.sha,sha:reference.sha},data.path);
  const preview=contents(row,pinned,true);
  if(data.entry?.kind==='submodule')return <p>子模块提交 <code>{data.entry.sha}</code></p>;
  return <div className="repository-file">
    {data.format==='markdown'?<RepositoryMarkdown source={data.source||''} row={row} reference={reference} path={data.path} refs={data.refs}/>:
      data.format==='text'?<pre className="repository-source">{data.source}</pre>:
      data.format==='html'||data.format==='pdf'?<iframe title={data.entry?.name} src={preview}
        sandbox={data.format==='html'?'allow-scripts':undefined} referrerPolicy="no-referrer"/>:
      data.format==='image'?<img src={preview} alt={data.entry?.name} referrerPolicy="no-referrer"/>:
      <Empty title="可下载原文件查看"/>}
  </div>;
}

export function RepositoryMirror({row,route,onEntry}:{row:Row;route:string;onEntry?:(kind:string|null)=>void}){
  const query=new URLSearchParams(route.split('?')[1]);
  const kind=query.get('kind');
  const request:MirrorView={ref:query.get('ref')||undefined,
    kind:kind==='branch'||kind==='tag'||kind==='commit'?kind:undefined,path:query.get('path')??undefined};
  const view=useData<MirrorData>(mirrorApi(row,request),true,60000);
  const data=view.data,selected=data?.selected;
  const kindOfEntry=data?.entry?.kind||null;
  useEffect(()=>{onEntry?.(kindOfEntry);},[kindOfEntry]);
  const root=useData<MirrorData>(mirrorApi(row,selected?viewFor(selected,''):{path:''}),Boolean(selected)&&data?.path!=='',60000);
  if(view.isPending)return <Loading/>;
  if(view.error)return <><ErrorMessage error={view.error}/><Link to={repositoryMirrorUrl(row)}>返回镜像首页</Link></>;
  if(!data||!selected)return <Empty title="仓库暂无文件"/>;
  const segments=data.path.split('/').filter(Boolean);
  const names=data.refs.filter(ref=>ref.kind==='branch');
  const tags=data.refs.filter(ref=>ref.kind==='tag');
  const renderOption=(ref:Ref)=><option key={ref.kind+':'+ref.name} value={JSON.stringify([ref.kind,ref.name])}>{ref.name}</option>;
  return <div className="repository-mirror">
    <nav className="repository-tree" aria-label="仓库路径树">
      <Field label="浏览分支或标签"><select value={JSON.stringify([selected.kind,selected.name])} onChange={event=>{
        const [kind,ref]=JSON.parse(event.target.value) as [Ref['kind'],string];
        go(repositoryMirrorUrl(row,{kind,ref}));
      }}>
        {selected.kind==='commit'&&renderOption(selected)}
        <optgroup label="分支">{names.map(renderOption)}</optgroup>
        {tags.length>0&&<optgroup label="标签">{tags.map(renderOption)}</optgroup>}
      </select></Field>
      <ErrorMessage error={root.error}/>
      <TreeNodes key={selected.sha} row={row} reference={selected} folder="" active={data.path}
        entries={data.path===''?data.entries||[]:root.data?.entries||[]}/>
    </nav>
    <div className="repository-mirror-document">
      <header className="repository-file-bar">
        <nav className="repository-mirror-path" aria-label="当前仓库路径">
          <Link to={repositoryMirrorUrl(row,viewFor(selected,''))}>仓库根目录</Link>
          {segments.map((segment,index)=>{
            const current=segments.slice(0,index+1).join('/');
            return <span key={current}><Icon name="right"/>{index===segments.length-1?
              <strong aria-current="page">{segment}</strong>:<Link to={repositoryMirrorUrl(row,viewFor(selected,current))}>{segment}</Link>}</span>;
          })}
        </nav>
        {data.bytes!==undefined&&<div className="row-actions repository-file-tools">
          <small>{bytes(data.bytes)}</small>
          <a className="button small" href={contents(row,{kind:'commit',ref:selected.sha,path:data.path})}><Icon name="download"/> 下载原文件</a>
        </div>}
      </header>
      {data.entry?.kind==='directory'?<ul className="repository-directory">
        {data.entries?.map(entry=><li key={entry.name}>
          <Link to={repositoryMirrorUrl(row,viewFor(selected,[data.path,entry.name].filter(Boolean).join('/')))}>
            <Icon name={entry.kind==='directory'?'files':'artifact'}/> {entry.name}</Link></li>)}
      </ul>:<MirrorFile row={row} data={data} reference={selected}/>}
    </div>
  </div>;
}
