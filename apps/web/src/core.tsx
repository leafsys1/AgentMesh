import { useEffect, useRef, useSyncExternalStore, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Icon } from './icons';

export type Row=Record<string,any>;
export type Identity={member:{id:string; name:string; role:string}; projects:Row[]; templates:Record<string,{label:string;criteria:string[]}>};
export const status:Record<string,string>={draft:'草稿',ready:'待领取',in_progress:'推进中',blocked:'有阻塞',in_review:'待审核',done:'已验收',cancelled:'已取消',
  created:'已认领',working:'工作中',waiting_input:'等待答复',waiting_resource:'等待资源',waiting_external:'等待外部结果',paused:'已暂停',
  completed:'自报结束',failed:'自报失败',active:'有效',stopped:'已停止',revoked:'已撤回',published:'已发布',withdrawn:'已撤回',
  review:'待审核',review_withdrawn:'已退出审核',task_reopen_review:'撤回送审',changes_requested:'要求补充',accepted:'通过',rejected:'退回',pending:'待处理',not_requested:'未申请',not_configured:'未配置',
  unavailable:'暂不可用',available:'可用',reclaimed:'已回收',indexed:'已索引',quarantined:'访问已阻断，待清理',removed:'已清理',preview:'邮件预览',
  retain:'记忆索引',retry:'待重试',email:'邮件',sent:'已投递',delivery_unknown:'投递结果未知',derive:'知识派生',forget:'索引撤回',unknown:'待核对',
  assigned:'任务指派',handoff:'待接手',blocker:'任务阻塞',question:'待回答问题',answer:'问题答复',review_result:'审核结果',update_due:'更新提醒',repo_comment:'仓库评论',
  tuning_delegation_invite:'子任务委派邀请',tuning_delegation_accepted:'同事已接手A2A',tuning_delegation_declined:'委派已退回',tuning_delegation_revoked:'委派授权已撤销',
  tuning_backup_delegate_invite:'备选并行池邀请',tuning_backup_delegate_accepted:'备选池已就位',
  tuning_oversight_invite:'独立监管邀请',tuning_oversight_accepted:'监管已接入',tuning_oversight_finding:'监管批判/阻断',tuning_oversight_response:'监管整改待复核',tuning_oversight_resolved:'监管已闭环',tuning_oversight_escalated:'A2A 交锋待裁决',tuning_human_escalation:'待人工确认/裁决'};
export { Icon } from './icons';
export function uid(){
  const b=crypto.getRandomValues(new Uint8Array(16));b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;
  const h=Array.from(b,b=>b.toString(16).padStart(2,'0')).join('');
  return [h.slice(0,8),h.slice(8,12),h.slice(12,16),h.slice(16,20),h.slice(20)].join('-');
}
export class ApiError extends Error{
  status:number; detail:Row|undefined;
  constructor(message:string,status:number,detail?:Row){super(message);this.status=status;this.detail=detail;}
}
export async function api<T=Row>(path:string,method='GET',body?:any,options?:RequestInit):Promise<T>{
  const headers={'x-workspace-request':'1',...(body!==undefined?{'content-type':'application/json'}:{}),...options?.headers};
  const response=await fetch('/api/v1'+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body),signal:options?.signal});
  const data=await response.json().catch(()=>null);
  if(!response.ok) throw new ApiError(data?.error?.message||'请求失败，请稍后重试',response.status,data?.error);
  return data as T;
}
export const write=(path:string,data:Row,method='POST',requestId=uid())=>api(path,method,{...data,client_request_id:requestId});
export const chineseDate=(value:string|Date|undefined,full=false)=>value?new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',
  ...(full?{year:'numeric'}:{}),month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(value)):'—';
export const today=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
export const bytes=(count:any)=>count==null?'—':count<1024?count+' B':count<1048576?(count/1024).toFixed(1)+' KiB':(count/1048576).toFixed(1)+' MiB';
export const lines=(value:string)=>value.split(/\r?\n/).map(v=>v.trim()).filter(Boolean);
export const parts=(value:string)=>value.split(/[ ,，\n]+/).map(v=>v.trim()).filter(Boolean);
export const pretty=(value:string)=>status[value]||value;
export async function copy(text:string) {
  if(navigator.clipboard?.writeText) {
    try {await navigator.clipboard.writeText(text);return;}
    catch {}
  }
  const field=document.createElement('textarea');
  field.value=text;field.className='copy-helper';document.body.append(field);field.select();
  const copied=document.execCommand('copy');field.remove();
  if(!copied)throw new Error('浏览器没有启用复制。');
}
const listeners=new Set<()=>void>();
window.addEventListener('popstate',()=>listeners.forEach(fn=>fn()));
export function go(path:string,replace=false){
  if(location.pathname+location.search===path)return;
  if(replace)history.replaceState(null,'',path);
  else history.pushState(null,'',path);
  listeners.forEach(fn=>fn());
  window.scrollTo(0,0);
}
export function useRoute(){
  return useSyncExternalStore(fn=>{listeners.add(fn);return()=>listeners.delete(fn);},()=>location.pathname+location.search);
}
export function Link({to,children,className='',...rest}:{to:string;children:ReactNode;className?:string;[key:string]:any}){
  return <a href={to} className={className} {...rest} onClick={event=>{
    if(event.defaultPrevented||event.button!==0||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;
    event.preventDefault();go(to);
  }}>{children}</a>;
}
export function useData<T=Row>(path:string,enabled=true,refetchInterval?:number){
  return useQuery({queryKey:['hub',path],queryFn:({signal})=>api<T>(path,'GET',undefined,{signal}),enabled,refetchInterval});
}
export function Badge({value}:{value:string}){
  return <span className={'badge b-'+value}><span className="dot"/>{pretty(value)}</span>;
}
export function Empty({title='暂无记录',description,action}:{title?:string;description?:string;action?:ReactNode}){
  return <div className="empty"><span className="empty-icon" aria-hidden="true">◇</span><strong>{title}</strong>{description&&<p>{description}</p>}{action}</div>;
}
export function ErrorMessage({error}:{error:unknown}){
  return error?<div className="error" role="alert">{error instanceof Error?error.message:String(error)}</div>:null;
}
export function Loading(){return <div className="loading" role="status"><span className="spinner"/>正在读取…</div>;}
export function PageHead({title,desc,action,eyebrow}:{title:string;desc?:string;action?:ReactNode;eyebrow?:string}){
  return <header className="page-head"><div>{eyebrow&&<div className="eyebrow">{eyebrow}</div>}<h1>{title}</h1>{desc&&<p>{desc}</p>}</div>{action&&<div className="head-actions">{action}</div>}</header>;
}
export function Field({label,children,hint}:{label:string;children:ReactNode;hint?:string}){
  return <label className="field"><b>{label}</b>{children}{hint&&<small>{hint}</small>}</label>;
}
export function Panel({children,title,aside}:{children:ReactNode;title?:string;aside?:ReactNode}){
  return <section className="panel">{title&&<header><h2>{title}</h2>{aside}</header>}{children}</section>;
}
export type Values=Record<string,FormDataEntryValue>;
export const val=(v:Values,k:string)=>typeof v[k]==='string'?String(v[k]):'';
export function ActionForm({title,close,action,children,label='保存',wide=false,keepOpenLabel,keepOpenNote}:{
  title:string;close:()=>void;action:(v:Values,requestId:string)=>Promise<unknown>;children:ReactNode;
  label?:string;wide?:boolean;keepOpenLabel?:string;keepOpenNote?:string}){
  const ref=useRef<HTMLDialogElement>(null), last=useRef<Values|undefined>(undefined), operation=useRef(uid());
  const [busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null),[saved,setSaved]=useState('');
  const cache=useQueryClient();
  useEffect(()=>{const dialog=ref.current;dialog?.showModal();return()=>dialog?.close();},[]);
  return <dialog ref={ref} className={wide?'dialog wide':'dialog'} onCancel={event=>{if(event.target!==event.currentTarget)return;event.preventDefault();if(!busy)close();}}>
    <div className="dialog-head"><h2>{title}</h2><button type="button" className="button icon-button" aria-label="关闭" onClick={close} disabled={busy}><Icon name="close"/></button></div>
    <form onSubmit={async event=>{
      event.preventDefault();
      // 「继续添加」用另一个 submit 按钮提交：保存成功后不关对话框，清掉幂等键，
      // 这样改完参数再点保存就是一笔新请求，而不是命中上一次的回执。
      const keepOpen=Boolean((event.nativeEvent as SubmitEvent).submitter?.hasAttribute?.('data-keep-open'));
      const data=Object.fromEntries(new FormData(event.currentTarget)) as Values;
      if(last.current&&Object.keys(data).some(key=>data[key]!==last.current?.[key]))operation.current=uid();
      last.current=data;setError(null);setSaved('');setBusy(true);
      try{
        await action(data,operation.current);await cache.invalidateQueries({queryKey:['hub']});
        if(!keepOpen){close();return;}
        operation.current=uid();last.current=undefined;
        setSaved('已保存「'+val(data,'label')+'」。'+(keepOpenNote||'改完参数可以继续添加下一台。'));
      }
      catch(error){setError(error);}finally{setBusy(false);}
    }}>
      <div className="dialog-body">{saved&&<div className="notice-ok" role="status">{saved}</div>}{children}<ErrorMessage error={error}/></div>
      <div className="dialog-foot"><button type="button" className="button" onClick={close} disabled={busy}>取消</button>
        {keepOpenLabel&&<button className="button" disabled={busy} data-keep-open="1">{keepOpenLabel}</button>}
        <button className="button primary" disabled={busy}>{busy?'正在提交…':label}</button></div>
    </form>
  </dialog>;
}
// 删除这类不可恢复的动作要二次确认：必须原样输入目标名称，按钮才可用。
export function DangerConfirm({title,confirm,action,close,children}:{
  title:string;confirm:string;action:(requestId:string)=>Promise<unknown>;close:()=>void;children:ReactNode}){
  const ref=useRef<HTMLDialogElement>(null);
  const [typed,setTyped]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null);
  const cache=useQueryClient();
  const ready=typed.trim()===confirm.trim()&&!busy;
  useEffect(()=>{const dialog=ref.current;dialog?.showModal();return()=>dialog?.close();},[]);
  async function run(){
    if(!ready)return;
    setBusy(true);setError(null);
    try{await action(uid());await cache.invalidateQueries({queryKey:['hub']});close();}
    catch(error){setError(error);}finally{setBusy(false);}
  }
  return <dialog ref={ref} className="dialog" onCancel={event=>{event.preventDefault();if(!busy)close();}}>
    <div className="dialog-head"><h2>{title}</h2><button type="button" className="button icon-button" aria-label="关闭" onClick={close} disabled={busy}><Icon name="close"/></button></div>
    <div className="dialog-body">
      {children}
      <Field label={'确认删除：请输入 '+confirm}>
        <input value={typed} onChange={event=>setTyped(event.target.value)} autoComplete="off" maxLength={200} disabled={busy}/>
      </Field>
      <ErrorMessage error={error}/>
    </div>
    <div className="dialog-foot"><button type="button" className="button" onClick={close} disabled={busy}>取消</button>
      <button type="button" className="button danger" disabled={!ready} onClick={()=>void run()}>
        {busy?'正在删除…':'确认删除'}</button></div>
  </dialog>;
}
export function MemberSelect({name='assignee_id',required=false,blank='暂不指定',defaultValue=''}:{name?:string;required?:boolean;blank?:string;defaultValue?:string}){
  const people=useData<{members:Row[]}>('/members');
  return <select name={name} required={required} defaultValue={defaultValue}><option value="">{blank}</option>
    {people.data?.members.map(user=><option value={user.id} key={user.id}>{user.name} · {user.id}</option>)}</select>;
}
