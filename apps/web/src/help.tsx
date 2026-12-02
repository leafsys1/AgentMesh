import {useEffect,useState,useSyncExternalStore} from 'react';
import type {Components} from 'react-markdown';
import {version} from '../../../package.json';
import guideSource from '../../../docs/help/guide.md?raw';
import {CopyMarkdown,MarkdownDocument} from './markdown-document';
import {Empty} from './core';
import './help.css';

type HelpTool={name:string;description:string;readOnly:boolean};
declare const __AGENTMESH_HELP_TOOLS__:HelpTool[];
const tools=__AGENTMESH_HELP_TOOLS__;

function anchor(title:string){
  return title.toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu,'').replaceAll(' ','-');
}
const chapters=(()=>{
  const headings:{id:string;title:string}[]=[];
  let fenced=false;
  for(const line of guideSource.split('\n')){
    if(line.startsWith('```'))fenced=!fenced;
    if(!fenced&&line.startsWith('## ')){
      const title=line.slice(3).trim();
      headings.push({id:anchor(title),title});
    }
  }
  return headings;
})();
const toolsAnchor=anchor('附录 B. MCP 工具索引');
const legacyAnchors:Record<string,string>={
  architecture:'guide-title',connect:anchor('1. 接入与自检'),tasks:anchor('2. 建立和接续任务'),
  resume:anchor('3. 执行与交接'),resources:anchor('查询资源并预约'),delivery:anchor('4. 交付与审核'),
  memory:anchor('5. 知识与工作记忆'),logs:anchor('7. 日志与排障'),troubleshooting:anchor('7. 日志与排障'),
  'knowledge-skill':anchor('附录 A. 知识 Skill 开发'),'mcp-tools':toolsAnchor,
  'employee-prompts':anchor('2. 建立和接续任务'),
};

function subscribeTopic(notify:()=>void){
  window.addEventListener('hashchange',notify);
  return ()=>window.removeEventListener('hashchange',notify);
}

function readTarget(){
  const value=location.hash.slice(1);
  try{
    const id=decodeURIComponent(value);
    return Object.hasOwn(legacyAnchors,id)?legacyAnchors[id]:id;
  }catch{
    return '';
  }
}

function MarkdownDownload({source,filename,label}:{source:string;filename:string;label:string}){
  const [url,setUrl]=useState('');
  useEffect(()=>{
    const file=URL.createObjectURL(new Blob([source],{type:'text/markdown;charset=utf-8'}));
    setUrl(file);
    return ()=>URL.revokeObjectURL(file);
  },[source]);
  return url?<a className="button small" download={filename} href={url}>{label}</a>:null;
}

function ToolSearch(){
  const [query,setQuery]=useState(''),[mode,setMode]=useState('all');
  const term=query.trim().toLowerCase();
  const visible=tools.filter(tool=>(mode==='all'||tool.readOnly===(mode==='read'))&&
    (tool.name+' '+tool.description).toLowerCase().includes(term));
  return <div className="guide-catalog">
    <div className="filters">
      <input type="search" placeholder="搜索工具名或用途" aria-label="搜索 MCP 工具" value={query} onChange={e=>setQuery(e.target.value)}/>
      <select aria-label="工具类型" value={mode} onChange={e=>setMode(e.target.value)}>
        <option value="all">全部类型</option><option value="read">只读查询</option><option value="write">写入操作</option>
      </select>
      <small className="muted" aria-live="polite">{visible.length} / {tools.length} 个工具</small>
    </div>
    {(term||mode!=='all')&&(
      visible.length?<ul className="guide-tool-results" aria-label="匹配的工具">{visible.map(tool=><li key={tool.name}>
        <a href={'#'+anchor(tool.name)}><code>{tool.name}</code></a>
      </li>)}</ul>:<Empty title="没有匹配的 MCP 工具"/>
    )}
  </div>;
}

const guideComponents:Components={
  h1:({node:_,children,...props})=><h1 {...props} id="guide-title">{children}</h1>,
  h2:({node:_,children,...props})=>{
    const id=anchor(String(children));
    return <><h2 {...props} id={id}>{children}</h2>{id===toolsAnchor&&<ToolSearch/>}</>;
  },
  h3:({node:_,children,...props})=><h3 {...props} id={anchor(String(children))}>{children}</h3>,
  pre:({node,children,...props})=>{
    const code=node?.children[0];
    if(code?.type!=='element'||code.tagName!=='code')return <pre {...props}>{children}</pre>;
    const classes=code.properties.className;
    const text=code.children[0];
    if(!Array.isArray(classes)||text?.type!=='text')return <pre {...props}>{children}</pre>;
    if(classes.includes('language-prompt'))return <div className="guide-prompt">
      <pre {...props}>{children}</pre>
      <CopyMarkdown source={text.value.trimEnd()} label="复制提示词"/>
    </div>;
    if(classes.includes('language-schema'))return <details className="guide-source">
      <summary>输入 JSON Schema</summary>
      <pre {...props} tabIndex={0}>{children}</pre>
    </details>;
    if(classes.includes('language-skill'))return <details className="guide-source">
      <summary>查看 SKILL.md 原文</summary>
      <div className="row-actions">
        <CopyMarkdown source={text.value} label="复制 SKILL.md"/>
        <MarkdownDownload source={text.value} filename="SKILL.md" label="下载 SKILL.md"/>
      </div>
      <pre {...props} tabIndex={0}>{children}</pre>
    </details>;
    return <pre {...props}>{children}</pre>;
  },
};

export function HelpPage(){
  const target=useSyncExternalStore(subscribeTopic,readTarget);
  useEffect(()=>{
    if(target)document.getElementById(target)?.scrollIntoView({block:'start'});
  },[target]);
  const current=chapters.find(item=>item.id===target)?.id;
  return <div className="guide-layout">
    <nav className="panel guide-nav" aria-label="手册目录">
      <span className="guide-version">AgentMesh 使用手册 · v{version}</span>
      <div className="guide-nav-list">{chapters.map(item=><a key={item.id} href={'#'+item.id}
        aria-current={current===item.id?'location':undefined}>{item.title}</a>)}</div>
      <select aria-label="选择帮助章节" value={current??''} onChange={e=>{location.hash=e.target.value;}}>
        <option value="" disabled>跳转到章节</option>
        {chapters.map(item=><option value={item.id} key={item.id}>{item.title}</option>)}
      </select>
    </nav>
    <article className="panel guide-chapter" aria-labelledby="guide-title">
      <div className="row-actions guide-actions">
        <CopyMarkdown source={guideSource} label="复制整份 Markdown"/>
        <MarkdownDownload source={guideSource} filename="AgentMesh-使用手册.md" label="下载 Markdown"/>
      </div>
      <MarkdownDocument source={guideSource} components={guideComponents}/>
    </article>
  </div>;
}
