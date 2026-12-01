import {ReadingPager} from './reading-workspace';
import {useEffect,useState,type DragEvent,type ReactNode} from 'react';
import {ActionForm,Empty,ErrorMessage,Field,Icon,Loading,useData,val,write,type Row} from './core';

export type Folder={id:string;parent_id:string|null;name:string;system:boolean;can_manage:boolean;can_delete:boolean};
export type FolderPlacement={parent_id:string|null;before_id?:string};
export type FilePosition={anchor_id?:string;side?:'before'|'after'};
type DropZone='before'|'after'|'inside';
type DragSource={kind:'folder'|'file';id:string};
type DropTarget=DragSource&{parent:string|null;system?:boolean};

function folderContains(index:Map<string,Folder>,ancestor:string,id:string|null){
  for(let current=id;current;current=index.get(current)?.parent_id??null){
    if(current===ancestor)return true;
  }
  return false;
}

export function folderPath(folders:Folder[],id:string){
  const names:string[]=[];
  const index=new Map(folders.map(folder=>[folder.id,folder]));
  for(let node=index.get(id);node;node=index.get(node.parent_id||'')) names.unshift(node.name);
  return names.join(' / ')||'顶层';
}

export function FolderField({folders,initial='root',name='folder_id',label='目录路径'}:{
  folders:Folder[];initial?:string;name?:string;label?:string;
}){
  const choices=folders.map(folder=>({id:folder.id,path:folderPath(folders,folder.id)})).sort((a,b)=>a.path.localeCompare(b.path,'zh'));
  return <Field label={label}><select name={name} defaultValue={initial==='root'?'':initial}>
    <option value="">顶层</option>
    {choices.map(choice=><option key={choice.id} value={choice.id}>{choice.path}</option>)}
  </select></Field>;
}

export function MoveFolderForm({folders,folder,close}:{folders:Folder[];folder:Folder;close:()=>void}){
  const index=new Map(folders.map(node=>[node.id,node]));
  const choices=folders.filter(node=>!folderContains(index,folder.id,node.id))
    .map(node=>({id:node.id,path:folderPath(folders,node.id)})).sort((a,b)=>a.path.localeCompare(b.path,'zh'));
  const [parent,setParent]=useState(folder.parent_id||'');
  const [before,setBefore]=useState(()=>{
    const siblings=folders.filter(node=>!node.system&&node.parent_id===folder.parent_id);
    return siblings[siblings.findIndex(node=>node.id===folder.id)+1]?.id||'';
  });
  const siblings=folders.filter(node=>!node.system&&node.id!==folder.id&&node.parent_id===(parent||null));
  return <ActionForm title="移动目录" label="确认移动" close={close}
    action={(v,key)=>write('/knowledge/folders/'+folder.id,{
      destination:{parent_id:val(v,'parent_id')||null,before_id:val(v,'before_id')||undefined},
    },'PATCH',key)}>
    <p>移动「{folderPath(folders,folder.id)}」</p>
    <Field label="目标目录"><select name="parent_id" value={parent} onChange={e=>{setParent(e.target.value);setBefore('');}}>
      <option value="">顶层</option>
      {choices.map(choice=><option key={choice.id} value={choice.id}>{choice.path}</option>)}
    </select></Field>
    {siblings.length>0&&<Field label="摆放位置"><select name="before_id" value={before} onChange={e=>setBefore(e.target.value)}>
      <option value="">放在末尾</option>
      {siblings.map(node=><option key={node.id} value={node.id}>放在「{node.name}」之前</option>)}
    </select></Field>}
  </ActionForm>;
}

function TreeNotes({folder,scope,items,renderNote}:{
  folder:string;scope:string;items?:Row[];renderNote:(entry:Row,folder:string)=>ReactNode;
}){
  const params=new URLSearchParams({scope_selector:scope,folder});
  const notes=useData<{items:Row[]}>('/knowledge?'+params,items===undefined);
  return (items||notes.data?.items||[]).map(entry=>renderNote(entry,folder));
}

export function KnowledgeTree({folders,folder,scope,current,entries,selectFolder,selectItem,onMove,onMoveFile,movePending}:{
  folders:Folder[];folder:string;scope:string;current:string;entries:Row[];
  selectFolder:(id:string)=>void;selectItem:(id:string,folder:string)=>void;
  onMove:(id:string,placement:FolderPlacement)=>void;
  onMoveFile:(id:string,folder:string|null,position:FilePosition)=>void;movePending:boolean;
}){
  const [opened,setOpened]=useState<Set<string>>(new Set());
  const [dragging,setDragging]=useState<DragSource|null>(null);
  const [drop,setDrop]=useState<{id:string;zone:DropZone}|null>(null);
  useEffect(()=>{
    const ancestors=new Set<string>();
    const nodes=new Map(folders.map(entry=>[entry.id,entry]));
    for(let id=folder;id&&id!=='root';id=nodes.get(id)?.parent_id||'root')ancestors.add(id);
    setOpened(previous=>Array.from(ancestors).every(id=>previous.has(id))?previous:new Set([...previous,...ancestors]));
  },[folder,folders]);
  const children=new Map<string,Folder[]>();
  for(const entry of folders){
    const parent=entry.parent_id||'root';
    children.set(parent,[...(children.get(parent)||[]),entry]);
  }
  const index=new Map(folders.map(entry=>[entry.id,entry]));
  const endDrag=()=>{setDragging(null);setDrop(null);};
  function handleDrop(event:DragEvent<HTMLElement>,target:DropTarget|null,commit=false){
    if(!dragging||movePending||(target?.kind===dragging.kind&&target.id===dragging.id))return;
    if(target?.kind==='file'&&dragging.kind!=='file')return;
    const {top,height}=event.currentTarget.getBoundingClientRect();
    const offset=(event.clientY-top)/height;
    let zone:DropZone='inside';
    if(target?.kind==='file')zone=offset<.5?'before':'after';
    if(target?.kind==='folder'&&dragging.kind==='folder')zone=offset<.28?'before':offset>.72?'after':'inside';
    const parent=zone==='inside'?target?.id||null:target?.parent||null;
    if(dragging.kind==='folder'&&folderContains(index,dragging.id,parent))return;
    event.preventDefault();
    event.dataTransfer.dropEffect='move';
    if(!commit){
      setDrop(previous=>previous?.id===(target?.id||'root')&&previous.zone===zone?previous:{id:target?.id||'root',zone});
      return;
    }
    endDrag();
    if(dragging.kind==='file'){
      onMoveFile(dragging.id,parent,target?.kind==='file'&&zone!=='inside'?{anchor_id:target.id,side:zone}:{});
      return;
    }
    const siblings=(children.get(parent||'root')||[]).filter(node=>!node.system&&node.id!==dragging.id);
    const before=zone==='inside'?undefined:target?.system?siblings[0]?.id:
      siblings[siblings.findIndex(node=>node.id===target?.id)+(zone==='after'?1:0)]?.id;
    onMove(dragging.id,{parent_id:parent,before_id:before});
  }
  function leaveDrop(event:DragEvent<HTMLElement>,id:string){
    if(event.relatedTarget instanceof Node&&event.currentTarget.contains(event.relatedTarget))return;
    setDrop(previous=>previous?.id===id?null:previous);
  }
  function dropProps(target:DropTarget|null){
    const id=target?.id||'root';
    return {
      'data-drop':drop?.id===id?drop.zone:undefined,
      onDragOver:(event:DragEvent<HTMLElement>)=>handleDrop(event,target),
      onDrop:(event:DragEvent<HTMLElement>)=>handleDrop(event,target,true),
      onDragLeave:(event:DragEvent<HTMLElement>)=>leaveDrop(event,id),
    };
  }
  function dragProps(source:DragSource,allowed:boolean){
    return {
      draggable:allowed&&!movePending,
      onDragStart:(event:DragEvent<HTMLElement>)=>{
        if(!allowed||movePending){event.preventDefault();return;}
        event.dataTransfer.setData('text/plain',source.id);event.dataTransfer.effectAllowed='move';setDragging(source);
      },
      onDragEnd:endDrag,
    };
  }
  const renderNote=(entry:Row,path:string)=>{
    const source:DragSource={kind:'file',id:entry.id};
    const manageable=Boolean(entry.can_move);
    return <li className="knowledge-tree-row" key={entry.id}
      {...dropProps({...source,parent:path==='root'?null:path})}>
      <button className="knowledge-tree-name knowledge-tree-note" type="button" title={entry.title}
        aria-current={current===entry.id?'true':undefined} {...dragProps(source,manageable)} onClick={()=>selectItem(entry.id,path)}>
        <Icon name="artifact"/><span>{entry.title}</span></button>
    </li>;
  };
  const toggle=(id:string)=>setOpened(previous=>{
    const next=new Set(previous);
    if(next.has(id))next.delete(id);else next.add(id);
    return next;
  });
  const branch=(node:Folder)=>{
    const {id,name,can_manage}=node;
    const source:DragSource={kind:'folder',id};
    const expanded=opened.has(id);
    return <li key={id}>
      <div className="knowledge-tree-row" {...dropProps({...source,parent:node.parent_id,system:node.system})}>
        <button className="knowledge-tree-toggle" type="button" title={expanded?'折叠':'展开'}
          aria-label={(expanded?'折叠':'展开')+name} aria-expanded={expanded} onClick={()=>toggle(id)}>
          <Icon name={expanded?'down':'right'}/></button>
        <button className="knowledge-tree-name" type="button" title={name} aria-current={folder===id&&!current?'true':undefined}
          {...dragProps(source,can_manage)}
          onClick={()=>{setOpened(previous=>new Set([...previous,id]));selectFolder(id);}}>
          <Icon name="files"/><span>{name}</span></button>
      </div>
      {expanded&&<ul>
        {(children.get(id)||[]).map(branch)}
        <TreeNotes folder={id} scope={scope} items={id===folder?entries:undefined} renderNote={renderNote}/>
      </ul>}
    </li>;
  };
  return <ul className="knowledge-tree" aria-busy={movePending}>
    {(children.get('root')||[]).map(branch)}
    <TreeNotes folder="root" scope={scope} items={folder==='root'?entries:undefined} renderNote={renderNote}/>
    {dragging&&<li className="knowledge-tree-root-drop" {...dropProps(null)}>
      移到顶层
    </li>}
  </ul>;
}

export function FolderOverview({folders,folder,items,selectFolder,selectItem,onRename,onMove,onDelete,openDraft}:{
  folders:Folder[];folder:string;items:Row[];selectFolder:(id:string)=>void;selectItem:(id:string)=>void;
  openDraft:(id:string,path:string)=>void;onRename:(folder:Folder)=>void;onMove:(folder:Folder)=>void;onDelete:(folder:Folder)=>void;
}){
  const [history,setHistory]=useState<string[]>([]);
  const before=history.at(-1);
  const params=new URLSearchParams({scope_selector:'drafts',folder,...(before?{before}:{})});
  const drafts=useData<{items:Row[];next_cursor:string|null}>('/knowledge?'+params);
  const mine=drafts.data?.items||[];
  const next=drafts.data?.next_cursor;
  const current=folders.find(node=>node.id===folder);
  const children=folders.filter(node=>(node.parent_id||'root')===folder);
  return <section className="knowledge-folder-overview" aria-label="目录摘要">
    {current&&<header className="reading-document-head">
      <h2><Icon name="files"/> {folderPath(folders,folder)}</h2>
      {current.can_manage&&<div className="row-actions">
        <button type="button" className="button small" onClick={()=>onRename(current)}>重命名</button>
        <button type="button" className="button small" onClick={()=>onMove(current)}>移动目录</button>
        {current.can_delete&&<button type="button" className="button small danger" onClick={()=>onDelete(current)}>删除目录</button>}
      </div>}
    </header>}
    {children.length>0&&<div className="knowledge-folder-links">
      {children.map(node=><button type="button" className="button small" key={node.id} onClick={()=>selectFolder(node.id)}>
        <Icon name="files"/> {node.name}</button>)}
    </div>}
    {items.length>0?<div className="knowledge-summary-grid">
      {items.map(item=><article className="knowledge-summary-card" key={item.id}>
        <button type="button" onClick={()=>selectItem(item.id)}><Icon name="artifact"/>{item.title}</button>
        <small>{[item.author_name,item.authored_on||item.compiled_on,item.group_name].filter(Boolean).join(' · ')}</small>
        {item.body?.trim()?<p>{item.body.trim()}</p>:item.attachment&&<p>{item.attachment.filename}</p>}
      </article>)}
    </div>:null}
    {!items.length&&!children.length&&drafts.isPending&&<Loading/>}
    <ErrorMessage error={drafts.error}/>
    {(mine.length>0||before||next)&&<section aria-label="我的待发布草稿">
      <h3>我的待发布草稿</h3>
      <div className="knowledge-summary-grid">{mine.map(item=><article className="knowledge-summary-card" key={item.id}>
        <button type="button" onClick={()=>openDraft(item.id,folder)}><Icon name="artifact"/>{item.title}</button>
        <small>待发布{item.attachment?.filename?' · '+item.attachment.filename:''}</small>
      </article>)}</div>
      <ReadingPager previous={before?()=>setHistory(history.slice(0,-1)):undefined}
        next={next?()=>setHistory([...history,next]):undefined}/>
    </section>}
    {!items.length&&!children.length&&drafts.isSuccess&&!mine.length&&!before&&!next&&<Empty title="当前目录暂无可查看的知识"/>}
  </section>;
}
