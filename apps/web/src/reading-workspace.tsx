import {useEffect,useRef,type ReactNode} from 'react';
import {Empty,Icon} from './core';
import logPagination from '../../../packages/contracts/log-pagination.json';

export function ReadingHeader({description,controls,actions}:{
  description?:string;controls?:ReactNode;actions?:ReactNode;
}){
  return <header className="reading-toolbar">
    {description&&<p className="reading-description">{description}</p>}
    {controls&&<div className="reading-controls">{controls}</div>}
    {actions&&<div className="reading-actions">{actions}</div>}
  </header>;
}

export function ReadingTabs<T extends string>({label,tabs,value,onChange}:{
  label:string;tabs:ReadonlyArray<readonly [T,string]>;value:T;onChange:(value:T)=>void;
}){
  return <div className="segmented reading-tabs" role="group" aria-label={label}>
    {tabs.map(([key,title])=><button type="button" key={key} aria-pressed={value===key} onClick={()=>onChange(key)}>{title}</button>)}
  </div>;
}

type Entry={id:string;title:string;meta?:string;mark?:ReactNode};
export function ReaderSplit({label,entries,active,onSelect,footer,children,emptyTitle,directoryContent,directoryAction}:{
  label:string;entries:Entry[];active?:string;onSelect:(id:string)=>void;
  footer?:ReactNode;children?:ReactNode;emptyTitle:string;directoryContent?:ReactNode;directoryAction?:ReactNode;
}){
  const directory=useRef<HTMLDivElement>(null),reader=useRef<HTMLElement>(null);
  useEffect(()=>{reader.current?.scrollTo(0,0);},[active]);
  useEffect(()=>{
    const choice=directory.current?.querySelector<HTMLButtonElement>('[aria-current]');
    const list=directory.current;
    if(!choice||!list)return;
    const bounds=list.getBoundingClientRect(),row=choice.getBoundingClientRect();
    if(row.top<bounds.top)list.scrollTop+=row.top-bounds.top;
    if(row.bottom>bounds.bottom)list.scrollTop+=row.bottom-bounds.bottom;
  },[active]);
  return <div className="panel reader-split">
    <nav className="reader-directory" aria-label={label}>
      {directoryAction?<div className="reader-directory-head"><h2>{label}</h2>{directoryAction}</div>:<h2>{label}</h2>}
      <div className="reader-index" ref={directory} tabIndex={0}>
        {directoryContent??entries.map(entry=><button type="button" key={entry.id} className="reader-entry" title={entry.title}
          aria-current={active===entry.id?'true':undefined} onClick={()=>onSelect(entry.id)}>
          <span>{entry.title}</span>
          {(entry.meta||entry.mark)&&<small>{entry.meta&&<span className="reader-entry-meta" title={entry.meta}>{entry.meta}</span>}{entry.mark}</small>}
        </button>)}
      </div>
      {footer}
    </nav>
    <section className="reader-document" aria-label="阅读区" tabIndex={0} ref={reader}>
      {children||<Empty title={emptyTitle}/>}
    </section>
  </div>;
}

export function ReadingPager({previous,next}:{previous?:()=>void;next?:()=>void}){
  if(!previous&&!next)return null;
  return <div className="reading-pager">
    <button type="button" className="button small" disabled={!previous} onClick={previous}>上一页</button>
    <button type="button" className="button small" disabled={!next} onClick={next}>下一页</button>
  </div>;
}

export const defaultLogPageSize=logPagination.default;
export type LogPagination={page:number;pages:number;total:number;limit:number};

export function LogPager({pagination,busy,onPage,label='日志分页'}:{
  label?:string;pagination?:LogPagination;busy?:boolean;onPage:(page:number)=>void;
}){
  const current=pagination?.page??1;
  const last=pagination?.pages??1;
  const buttons=[
    {icon:'first',label:'首页',target:1,disabled:current<=1},
    {icon:'left',label:'上一页',target:current-1,disabled:current<=1},
    {icon:'right',label:'下一页',target:current+1,disabled:current>=last},
    {icon:'last',label:'末页',target:last,disabled:current>=last},
  ];
  return <div className="log-pager" role="group" aria-label={label}>
    <span className="muted log-page-position" aria-live="polite" title={pagination?'共 '+pagination.total+' 条':undefined}>
      {pagination?current+' / '+last:'—'}
    </span>
    {buttons.map(button=><button type="button" className="button small icon-button" key={button.icon}
      aria-label={button.label} title={button.label} disabled={busy||!pagination||button.disabled}
      onClick={()=>onPage(button.target)}><Icon name={button.icon}/></button>)}
  </div>;
}

export function LogRefresh({busy,onRefresh}:{busy:boolean;onRefresh:()=>void}){
  return <button type="button" className="button small icon-button" aria-label="刷新日志" title="刷新日志"
    disabled={busy} onClick={onRefresh}><Icon name="refresh"/></button>;
}

export function LogPageSize({value,onChange}:{value:number;onChange:(size:number)=>void}){
  return <select className="log-page-size" aria-label="每页条数" value={value} onChange={event=>onChange(Number(event.target.value))}>
    {logPagination.options.map(size=><option key={size} value={size}>{size} 条/页</option>)}
  </select>;
}
