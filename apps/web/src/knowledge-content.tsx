import {useEffect,useRef,useState,type ReactNode} from 'react';
import {ApiError,bytes,Empty,ErrorMessage,Icon,Loading,useData,type Row} from './core';
import {CopyMarkdown,MarkdownDocument} from './markdown-document';
import limits from '../../../packages/contracts/knowledge-files.json';

export const fileAccept=Object.keys(limits.formats).join(',');

export async function uploadKnowledge(file:File,day:string,title:string,key:string,folderId?:string){
  const extension=file.name.slice(file.name.lastIndexOf('.')).toLowerCase();
  const format=limits.formats[extension as keyof typeof limits.formats];
  const max=format==='markdown'?limits.maxMarkdownBytes:limits.maxFileBytes;
  if(file.size>max)throw new Error('文件不能超过 '+bytes(max));
  const response=await fetch('/api/v1/knowledge/attachments',{method:'POST',headers:{
    'x-workspace-request':'1','content-type':'application/octet-stream',
    'x-hub-file-metadata':encodeURIComponent(JSON.stringify({day,title,filename:file.name,client_request_id:key,folder_id:folderId})),
  },body:file});
  const data=await response.json().catch(()=>null);
  if(!response.ok)throw new ApiError(data?.error?.message||'上传失败，请稍后重试',response.status);
  return data;
}

export function KnowledgeReader({row,header,details,actions,footer}:{row:Row;header?:ReactNode;details?:string;actions?:ReactNode;footer?:ReactNode}){
  const [expanded,setExpanded]=useState(false);
  const dialog=useRef<HTMLDialogElement>(null),toggle=useRef<HTMLButtonElement>(null);
  const file=row.attachment;
  const root='/knowledge/'+row.id;
  const progress=useData(root,file?.preview_state==='pending');
  const state=progress.data?.attachment?.preview_state||file?.preview_state;
  useEffect(()=>{
    if(state!=='pending')return;
    const timer=window.setInterval(()=>void progress.refetch(),3000);
    return ()=>window.clearInterval(timer);
  },[state,progress.refetch]);
  const markdown=useData<{content:string}>(root+'/attachment/markdown',file?.format==='markdown');
  const source=file?.format==='markdown'?markdown.data?.content:!file?row.body:undefined;
  function expand(next:boolean){
    const reader=dialog.current;
    if(!reader)return;
    reader.close();
    if(next)reader.showModal();
    else reader.show();
    setExpanded(next);
    toggle.current?.focus({preventScroll:true});
  }
  const meta=[details,file&&file.filename,file&&bytes(file.bytes)].filter(Boolean).join(' · ');
  return <dialog ref={dialog} open className="knowledge-reader" aria-label={row.title} onCancel={e=>{e.preventDefault();expand(false);}}>
    <header className="knowledge-reader-head">
      <div className="knowledge-reader-heading">
        <h2 title={row.title}>{row.title}</h2>{header}
        {meta&&<small className="knowledge-reader-meta" title={meta}>{meta}</small>}
      </div>
      <div className="row-actions knowledge-reader-tools">
        {actions}
        {source&&<CopyMarkdown source={source}/>}
        {file&&<a className="button small icon-button" aria-label="下载原文件" title="下载原文件"
          href={'/api/v1'+root+'/attachment/download'} download><Icon name="download"/></a>}
        <button type="button" ref={toggle} className="button small icon-button knowledge-reader-toggle"
          aria-label={expanded?'退出全屏':'全屏查看'} title={expanded?'退出全屏':'全屏查看'} onClick={()=>expand(!expanded)}>
          <Icon name={expanded?'close':'expand'}/></button>
      </div>
    </header>
    <div className="knowledge-reader-body">
    {source?<MarkdownDocument source={source}/>:file?.format==='markdown'?
      markdown.isPending?<Loading/>:<ErrorMessage error={markdown.error}/>:
      file&&state==='ready'?<iframe className="knowledge-preview-frame" title={file.filename+' 预览'}
        src={'/api/v1'+root+'/attachment/preview'} sandbox={file.format==='html'?'allow-scripts':undefined}
        referrerPolicy="no-referrer"/>:
      file&&<Empty title={state==='pending'?'正在准备预览':'预览不可用'}
        description={state==='pending'?'文件已保存，可先下载原文件。':'可下载原文件，在本地打开。'}/>}
    </div>
    {footer&&<div className="knowledge-reader-footer">{footer}</div>}
  </dialog>;
}
