import {createHash} from 'node:crypto';
import {extname} from 'node:path';
import {one} from '../database/index.js';
import {credentialFree} from './access.js';
import {ensure,forbid,hidden} from './errors.js';
import {event,job} from './journal.js';
import {assertFolder} from './knowledge-folders.js';
import limits from '../contracts/knowledge-files.json' with {type:'json'};

const utf8=new TextDecoder('utf-8',{fatal:true});
const compound=Buffer.from('d0cf11e0a1b11ae1','hex');
export const officeFormat=format=>format==='word'||format==='powerpoint';

export async function readKnowledgeUpload(stream,filename) {
  ensure(stream?.pipe,'INVALID_INPUT','请选择要上传的原始文件',415);
  const extension=extname(filename).toLowerCase();
  const format=Object.hasOwn(limits.formats,extension)?limits.formats[extension]:undefined;
  ensure(format,'INVALID_INPUT','请选择 Markdown、HTML、PDF、Word 或 PowerPoint 文档',415);
  const chunks=[];
  let bytes=0;
  for await(const chunk of stream) {
    bytes+=chunk.length;
    const limit=format==='markdown'?limits.maxMarkdownBytes:limits.maxFileBytes;
    ensure(bytes<=limit,'PAYLOAD_TOO_LARGE',format==='markdown'?'Markdown 文件不能超过 512 KiB':'文件不能超过 16 MiB',413);
    chunks.push(chunk);
  }
  ensure(bytes>0,'INVALID_INPUT','文件为空',400);
  const content=Buffer.concat(chunks,bytes);
  let markdown='';
  if(format==='markdown'||format==='html') {
    let decoded;
    try { decoded=utf8.decode(content); }
    catch { ensure(false,'INVALID_INPUT','请将文件保存为 UTF-8 编码',400); }
    ensure(!decoded.includes('\0'),'INVALID_INPUT','文档包含无效控制字符',400);
    if(format==='markdown') markdown=credentialFree(decoded);
  }
  if(format==='pdf') ensure(content.subarray(0,5).toString()==='%PDF-','INVALID_INPUT','文件内容与 PDF 格式不符',415);
  if(officeFormat(format)) {
    const signature=extension.endsWith('x')?Buffer.from([0x50,0x4b,0x03,0x04]):compound;
    ensure(content.subarray(0,signature.length).equals(signature),'INVALID_INPUT','文件内容与 Office 格式不符',415);
  }
  return {format,content,bytes,markdown,sha256:createHash('sha256').update(content).digest('hex')};
}

export async function createKnowledgeAttachment(cx,actor,input,file) {
  if(actor.role==='viewer') throw forbid();
  const filename=credentialFree(input.filename.replace(/[\\/\x00-\x1f\x7f]/g,'_').trim());
  const folder=await assertFolder(cx,actor,input.folder_id,{lock:true});
  const row=await one(`INSERT INTO knowledge(member_id,kind,title,body,visibility,authored_on,folder_id)
    VALUES($1,'wiki',$2,$3,'private',$4,$5) RETURNING id,state,authored_on::text,folder_id`,
    [actor.id,credentialFree(input.title),file.markdown.slice(0,8000),input.day,folder],cx);
  const preview=officeFormat(file.format)?'pending':'ready';
  await cx.query(`INSERT INTO knowledge_attachments(knowledge_id,filename,format,bytes,content,preview_state)
    VALUES($1,$2,$3,$4,$5,$6)`,[row.id,filename,file.format,file.bytes,file.content,preview]);
  if(preview==='pending') await job(cx,'knowledge_preview','knowledge_preview:'+row.id,{knowledge_id:row.id});
  await event(cx,actor,'knowledge_proposed',null,{knowledge_id:row.id,kind:'wiki',mode:'attachment'});
  return {data:{knowledge:row}};
}

export async function attachment(cx,id,kind) {
  const binary=kind==='preview'?"CASE WHEN format IN ('word','powerpoint') THEN preview_pdf ELSE content END":'content';
  const row=await one(`SELECT filename,format,preview_state,${binary} AS content FROM knowledge_attachments WHERE knowledge_id=$1`,[id],cx);
  if(!row) throw hidden();
  if(kind==='preview') {
    ensure(row.format!=='markdown','INVALID_INPUT','Markdown 使用文本预览',415);
    ensure(row.preview_state==='ready'&&row.content,'PREVIEW_UNAVAILABLE','预览暂不可用，可下载原文件',409);
  }
  if(kind==='markdown') {
    if(row.format!=='markdown') throw hidden();
    return {content:utf8.decode(row.content)};
  }
  return row;
}
