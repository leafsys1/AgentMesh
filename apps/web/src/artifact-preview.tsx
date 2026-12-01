import {useEffect,useState} from 'react';
import {ActionForm,ErrorMessage,Loading,useData} from './core';
import {MarkdownDocument} from './markdown-document';

function OfficeFrame({url,title}:{url:string;title:string}){
  const [source,setSource]=useState(''),[error,setError]=useState<unknown>(null);
  useEffect(()=>{
    const controller=new AbortController();
    let objectUrl='';
    async function load(){
      const response=await fetch(url,{signal:controller.signal});
      if(!response.ok){
        const data=await response.json().catch(()=>null);
        throw new Error(data?.error?.message||'文档预览暂不可用');
      }
      const pdf=await response.blob();
      if(controller.signal.aborted)return;
      objectUrl=URL.createObjectURL(pdf);
      setSource(objectUrl);
    }
    void load().catch(cause=>{if(!controller.signal.aborted)setError(cause);});
    return ()=>{controller.abort();if(objectUrl)URL.revokeObjectURL(objectUrl);};
  },[url]);
  if(error)return <ErrorMessage error={error}/>;
  return source?<iframe className="knowledge-preview-frame" title={title} src={source}/>:
    <p className="muted" role="status">正在转换文档预览…</p>;
}

export function Preview({id,close}:{id:string;close:()=>void}){
  const path='/artifact-versions/'+id, url='/api/v1'+path;
  const data=useData(path+'/preview'),file=data.data;
  return <ActionForm title={file?.filename||'产物预览'} close={close} label="关闭预览" action={async()=>{}} wide>
    <div className="artifact-preview">
      <div className="artifact-preview-tools">
        {file?.sha256&&<small className="mono" title={file.sha256}>SHA-256 · {file.sha256.slice(0,12)}</small>}
        <a className="button small" href={url+'/download'} download>下载原文件</a>
      </div>
      <ErrorMessage error={data.error}/>
      {data.isPending?<Loading/>:file&&
        <>
          {file.truncated&&<p className="muted">预览前 512 KiB。完整内容可下载原文件查看。</p>}
          {file.format==='markdown'?<MarkdownDocument source={file.content}/>:
            file.format==='image'?<img className="artifact-preview-image" alt={file.filename} src={url+'/preview/content'}/>:
            file.format==='office'?<OfficeFrame key={id} title={file.filename+' 预览'} url={url+'/preview/content'}/>:
            ['html','pdf','excel'].includes(file.format)?<iframe className="knowledge-preview-frame" title={file.filename+' 预览'}
              src={url+'/preview/content'+(file.format==='excel'?'?frame=excel':'')}
              sandbox={file.format==='html'?'allow-scripts':file.format==='excel'?'':undefined} referrerPolicy="no-referrer"/>:
            <pre className="text-preview">{file.content}</pre>}
        </>}
    </div>
  </ActionForm>;
}
