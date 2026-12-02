import {useState} from 'react';
import Markdown, {type Components} from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {copy,type Row} from './core';
import './markdown-document.css';

const sections=['今日工作','工作成果和进展','明日计划'];
const escapeText=(text:string)=>text.replace(/[\\`*_{}\[\]<>|]/g,'\\$&').replace(/\s+/g,' ').trim();

export function reportMarkdown(report:Row) {
  const raw=String(report.body||'').trim();
  const fields=[...raw.matchAll(/^(汇报日期|汇报人|今日工作|工作成果和进展|明日计划)\s*[:：][ \t]*/gm)];
  if(fields.length!==5||fields[0].index!==0) return raw;
  const values=Object.fromEntries(fields.map((match,index)=>[match[1],
    raw.slice(match.index+match[0].length,fields[index+1]?.index??raw.length).trim(),
  ]));
  if(!['汇报日期','汇报人',...sections].every(label=>label in values)) return raw;
  return [
    '# 工作日报',
    '- **汇报日期**：'+escapeText(values['汇报日期'])+'\n- **汇报人**：'+escapeText(values['汇报人']),
    ...sections.map(label=>'## '+label+(values[label]?'\n\n'+values[label]:'')),
  ].join('\n\n');
}

export function MarkdownDocument({source,components}:{source:string;components?:Components}){
  return <div className="md-document"><Markdown skipHtml remarkPlugins={[remarkGfm]} components={{
    table:({node:_,...props})=><div className="md-table"><table {...props}/></div>,
    img:({alt})=><span>{alt}</span>,
    ...components,
  }}>{source}</Markdown></div>;
}

export function CopyMarkdown({source,label='复制 Markdown'}:{source:string;label?:string}){
  const [feedback,setFeedback]=useState('');
  if(!source)return null;
  return <div className="md-copy">
    <button type="button" className="button small" onClick={()=>void copy(source).then(
      ()=>setFeedback('已复制'),()=>setFeedback('复制失败'))}>{label}</button>
    <span className="sr-only" role="status">{feedback}</span>
    {feedback&&<small aria-hidden="true">{feedback}</small>}
  </div>;
}

export function taskLogMarkdown(row:Row,date:string) {
  const body=row.body;
  const lines=[
    '# TASK-'+row.number+' '+escapeText(row.title),
    '- **阶段**：'+escapeText(body.stage),
    '- **上报时间**：'+escapeText(date),
    '- **上报人**：'+escapeText(row.author_name),
    '- **执行代次**：'+row.epoch,
  ];
  if(body.turn)lines.push('- **轮次**：'+(body.turn.mode==='goal'?'Goal':'对话')+' 第 '+body.turn.number+' 轮');
  if(body.turn?.task_point)lines.push('- **当前目标**：'+escapeText(body.turn.task_point));
  const environment=([['target','目标节点'],['container','容器'],['workdir','工作目录'],['evidence_dir','证据目录'],
    ['card_ids','宿主计算卡'],['devices','设备映射'],['access_ref','访问入口']] as const).flatMap(([key,label])=>
    body.execution_context?.[key]?['- **'+label+'**：'+escapeText([body.execution_context[key]].flat().join('、'))]:[]);
  return [lines.join('\n'),body.user_context?'## 需求\n\n'+body.user_context:'',
    '## 上报内容\n\n'+body.summary,environment.length?'## 执行环境\n\n'+environment.join('\n'):'',
    ...([['decisions','决策'],['blockers','阻塞'],['next_actions','下一步']] as const).map(([key,label])=>
      body[key]?.length?'## '+label+'\n\n'+body[key].map((item:string)=>'- '+item.replace(/\n/g,'\n  ')).join('\n'):''),
  ].filter(Boolean).join('\n\n');
}
