import { useEffect,useState } from 'react';
import { ActionForm, Badge, ErrorMessage, Field, Loading, api,
  today, useData, useRoute, val, write, type Identity, type Row } from './core';

import {useDailyRuns} from './daily-status';
import {CopyMarkdown,MarkdownDocument,reportMarkdown} from './markdown-document';
import {ReadingHeader,ReaderSplit} from './reading-workspace';
import {PublicationAudience} from './publication-audience';
import reportDraft from '../../../packages/contracts/report-draft.json';

const modeLabels:Record<string,string>={manual:'手工编写',codex:'智能整理',template:'授权检查点模板',dsh:'DSH 智能整理',hindsight:'Hindsight 记忆整理'};
const generationLabels:Record<string,string>={pending:'已排队，等待生成',working:'正在生成，请稍候',retry:'生成暂时失败，等待重试',failed:'生成失败，可手工编辑或重新生成',skipped:'生成已停止',done:'生成完成'};
export function ReportsPage({me}:{me:Identity}) {
  const data=useData<{reports:Row[]}>('/reports');
  const [modal,setModal]=useState<{kind:string;row?:Row}|null>(null),[mode,setMode]=useState('manual');
  const reports=data.data?.reports||[];
  const projects=me.projects.filter(p=>!p.personal&&p.rank>=3);
  const route=useRoute();
  const [current,setCurrent]=useState(()=>new URLSearchParams(route.split('?')[1]).get('item')||'');
  const {runs}=useDailyRuns('report'),serverDate=useData('/daily-date');
  const preference=useData<{auto_publish:boolean;publish_group_id:string|null}>('/reports/preference');
  const autoPublish=Boolean(preference.data?.auto_publish);
  const toggleAutoPublish=async(enable:boolean)=>{
    setModal(null);
    if(enable) { setModal({kind:'preference'}); return; }
    try { await api('/reports/preference','POST',{auto_publish:false}); await preference.refetch(); }
    catch(error) { setSubmission({message:error instanceof Error?error.message:'保存失败，请稍后重试'}); }
  };
  const [day,setDay]=useState(''),[body,setBody]=useState<string|null>(null);
  const [prompt,setPrompt]=useState(reportDraft.default_prompt);
  const [submission,setSubmission]=useState<{message:string}|null>(null);
  useEffect(()=>{
    if(!submission)return;
    const timer=window.setTimeout(()=>setSubmission(null),8000);
    return ()=>window.clearTimeout(timer);
  },[submission]);
  const date=day||serverDate.data?.day||today();
  const reportTitle=(r:Row)=>r.day+' · '+(r.author_name||me.member.name);
  const reportMeta=(r:Row)=>'v'+r.revision+' · '+(r.state==='draft'?
    (r.draft_group_name?'拟发布到 '+r.draft_group_name:'仅本人'):
    (r.group_name||(r.project_id?'项目授权成员':'仅本人')));
  const row=reports.find(report=>report.id===current)||reports[0];
  const source=row&&row.state!=='withdrawn'?reportMarkdown(row):'';
  const own=row?.member_id===me.member.id;
  const canPublish=own&&(!row?.project_id||projects.some(p=>p.id===row.project_id))&&row?.state==='draft'&&Boolean(source)&&['done','skipped',undefined].includes(row.generation_state)&&me.member.role!=='viewer';
  return <><ReadingHeader description="每天 18:00（北京时间）自动整理日报"
    controls={submission&&<span className="muted" role="status">{submission.message}</span>}
    actions={me.member.role!=='viewer'&&<div className="row-actions">
      <label className={'auto-publish'+(autoPublish?' on':'')}
        title={autoPublish?'已开启：自动整理的日报会直接发布到所选群组':'默认只生成草稿，需要你手动发布'}>
        <input type="checkbox" checked={autoPublish} disabled={preference.isPending}
          onChange={event=>void toggleAutoPublish(event.target.checked)}/>
        <span>自动发布日报</span>
      </label>
      <button className="button primary" onClick={()=>{setMode('manual');setDay('');setBody(null);setPrompt(reportDraft.default_prompt);setModal({kind:'create'});}}>新建日报</button>
    </div>}/>
    <ErrorMessage error={data.error}/>
    <ReaderSplit label="日报目录" entries={reports.map(report=>({
      id:report.id,title:reportTitle(report),meta:reportMeta(report),mark:<Badge value={report.state}/>,
    }))} active={row?.id} onSelect={setCurrent} emptyTitle="暂无日报">
      {data.isPending?<Loading/>:row?<article key={row.id}>
        <header className="reading-document-head">
          <div><h2>{reportTitle(row)} <Badge value={row.state}/></h2><small className="sub">{reportMeta(row)}</small></div>
          <div className="row-actions">
            <CopyMarkdown source={source}/>
            {own&&<button className="button small danger" aria-label={'删除 '+row.day+' 的日报 v'+row.revision}
              onClick={()=>setModal({kind:'delete',row})}>删除</button>}
          </div>
        </header>
        <p className="report-meta">{modeLabels[row.mode]||'日报'}{row.shared_variant?' · 群组共享版':''}
          {row.state!=='withdrawn'&&row.mode!=='manual'?' · '+(generationLabels[row.generation_state]||row.generation_state||''):''}</p>
        {source?<MarkdownDocument source={source}/>:<p className="muted">{row.state==='withdrawn'?'来源权限已撤回，正文已停止展示。':
          ['pending','working','retry'].includes(row.generation_state)?'后台整理中，完成后会显示草稿。':'暂无正文，可编辑草稿。'}</p>}
        {own&&row.state!=='withdrawn'&&me.member.role!=='viewer'&&<div className="row-actions report-footer">
          <button className="button small" onClick={()=>setModal({kind:'edit',row})}>{row.state==='published'?'编辑为新草稿版本':'编辑草稿'}</button>
          {canPublish&&<button className="button small" onClick={()=>setModal({kind:'publish',row})}>发布日报</button>}
        </div>}
      </article>:null}
    </ReaderSplit>
    {modal?.kind==='create'&&<ActionForm title="新建日报草稿" close={()=>setModal(null)} wide label={mode==='codex'?'提交生成':'保存草稿'}
      action={async(v,key)=>{
        const receipt=await write('/reports/generate',{day:val(v,'day'),project_id:val(v,'project_id')||undefined,
          draft_group_id:val(v,'draft_group_id')||null,mode,body:mode==='manual'?val(v,'body'):undefined,
          prompt:mode==='codex'?val(v,'prompt'):undefined},'POST',key);
        void runs.refetch();
        const generation=receipt.generation;
        if(generation?.message)throw new Error(generation.message);
        if(generation?.state==='done'&&generation.item_id) {
          setCurrent(generation.item_id);
          setSubmission({message:generation.day+' 日报已有生成结果'});
        } else if(generation&&['pending','working','retry'].includes(generation.state)) {
          setSubmission({message:generation.day+' 日报已提交生成，完成后会收到站内通知'});
        }
      }}>
      <Field label="日期（北京时间）"><input type="date" name="day" value={date} onChange={e=>{
        const next=e.target.value;
        setBody(value=>value?.replace('汇报日期：'+date,'汇报日期：'+next)??null);
        setDay(next);
      }} required/></Field>
      <PublicationAudience name="draft_group_id" empty="发布时选择" required={false}/>
      <p className="muted">草稿仅本人可见。发布前可再次确认或调整受众。</p>
      {projects.length>0&&<Field label="来源项目"><select name="project_id"><option value="">本人工作记录</option>
        {projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>}
      <Field label="编写方式"><select name="mode" value={mode} onChange={e=>setMode(e.target.value)}><option value="manual">手工编写</option><option value="codex">智能整理</option></select></Field>
      {mode==='manual'?<Field label="日报正文"><textarea name="body" rows={12} maxLength={64000}
        value={body??['汇报日期：'+date,'汇报人：'+me.member.name,'今日工作：','工作成果和进展：','明日计划：'].join('\n')}
        onChange={e=>setBody(e.target.value)} required/></Field>:<Field label="提示词"
          hint="可修改本次日报的整理重点，清空时使用默认提示词。">
          <textarea name="prompt" rows={7} maxLength={reportDraft.prompt_limit} value={prompt} onChange={e=>setPrompt(e.target.value)}/>
        </Field>}
    </ActionForm>}
    {modal?.kind==='edit'&&<ActionForm title={modal.row?.state==='published'?'编辑为新草稿版本':'编辑日报草稿'} close={()=>setModal(null)} wide
      action={(v,key)=>write('/reports/'+modal.row?.id+'/edit',{body:val(v,'body'),expected_body:modal.row?.body},'POST',key)}>
      {modal.row?.state==='published'&&<p className="muted">保存后生成新版本草稿，当前已发布版本会保留。新版本需要再次确认发布。</p>}
      {['pending','working','retry'].includes(modal.row?.generation_state)&&<p className="muted">保存编辑会停止这份草稿的后台生成，避免生成结果覆盖你的修改。</p>}
      <Field label="日报正文"><textarea name="body" rows={16} maxLength={64000} defaultValue={modal.row?.body} required/></Field>
    </ActionForm>}
    {modal?.kind==='publish'&&<ActionForm title="确认发布日报" close={()=>setModal(null)} label="确认发布"
      action={(v,key)=>write('/reports/'+modal.row?.id+'/publish',{confirm:true,expected_body:modal.row?.body,
        group_id:val(v,'group_id')||undefined},'POST',key)}>
      <p>将发布 {modal.row?.day} 的 v{modal.row?.revision} 日报。</p>
      <PublicationAudience initial={modal.row?.draft_group_id} required={!modal.row?.project_id}
        empty={modal.row?.project_id?'项目授权成员':'请选择群组或部门全员'}/>
      <p className="muted">含受限来源的自动日报会按所选受众的权限生成共享版。</p>
    </ActionForm>}
    {modal?.kind==='preference'&&<ActionForm title="自动发布日报" close={()=>setModal(null)} label="开启自动发布"
      action={async(v)=>{
        await api('/reports/preference','POST',{auto_publish:true,publish_group_id:val(v,'group_id')||null});
        await preference.refetch();
        setSubmission({message:'已开启自动发布：每天整理完成后会直接发布到所选群组'});
      }}>
      <p>开启后，每天 18:00 自动整理出来的日报会直接发布到你选择的群组；关闭时只生成草稿，需要你手动发布。</p>
      <PublicationAudience initial={preference.data?.publish_group_id||''}/>
      <p className="muted">发布后该群组成员即可看到。可随时点回开关关闭，关闭只影响之后生成的日报。</p>
    </ActionForm>}
    {modal?.kind==='delete'&&<ActionForm title="删除日报" close={()=>setModal(null)} label="确认删除"
      action={(_,key)=>write('/reports/'+modal.row?.id+'/delete',{expected_body:modal.row?.state==='withdrawn'?undefined:modal.row?.body},'POST',key)}>
      <p>删除 {modal.row?.day} 的 v{modal.row?.revision} 日报后，该条目会从列表移除，已发布正文也会关闭。任务检查点仍然保留。</p>
    </ActionForm>}
  </>;
}
