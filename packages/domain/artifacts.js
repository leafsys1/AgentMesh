import {readLogPage} from './log-pagination.js';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { json, many, one, transaction } from '../database/index.js';
import { bindingAccess, credentialFree, projectRoles, taskAccess, visibleTask } from './access.js';
import { ensure, hidden } from './errors.js';
import { event } from './journal.js';
import {excelExtensions,renderOffice} from '../knowledge/office-preview.js';
import knowledgeFiles from '../contracts/knowledge-files.json' with {type:'json'};

const csv='text/csv';
const formats={markdown:['.md','text/markdown'],text:['.txt','text/plain'],json:['.json','application/json'],csv:['.csv',csv]};
const metadata = 'v.id,v.document_id,v.version,v.filename,v.mime,v.bytes,v.sha256,v.kind,v.reference,v.member_id,v.run_id,v.created_at,v.source_refs,v.checkpoint_id';
const objects=path.resolve(process.env.HUB_OBJECT_DIR || '.run/objects');
const images={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp'};
const textExtensions=new Set(['.txt','.log','.json','.csv','.tsv','.yaml','.yml']);
const officePreviews=new Map();

export function artifactPreviewFormat(row) {
  if(row.kind==='inline_text') return row.mime==='text/markdown'?'markdown':'text';
  if(row.kind!=='object') return null;
  const extension=path.extname(row.filename.toLowerCase());
  if(excelExtensions.has(extension)) return Number(row.bytes)<=knowledgeFiles.maxFileBytes?'excel':null;
  const format=Object.hasOwn(knowledgeFiles.formats,extension)?knowledgeFiles.formats[extension]:null;
  if(format==='word'||format==='powerpoint') return Number(row.bytes)<=knowledgeFiles.maxFileBytes?'office':null;
  if(format) return format;
  if(Object.hasOwn(images,extension)) return 'image';
  if(row.mime==='text/markdown') return 'markdown';
  if(textExtensions.has(extension)) return 'text';
  return null;
}

export function objectPath(id) {
  ensure(/^[a-f0-9-]{36}$/i.test(id),'INVALID_OBJECT','无效对象引用',400);
  return path.join(objects,id);
}
function fileName(value) {
  const name=value.replace(/[\\/\u0000-\u001f\u007f]/g,'_').trim();
  ensure(name&&!['.','..'].includes(name),'INVALID_FILENAME','文件名无效',400);
  return name;
}

export async function artifactDirectory(cx,actor,{page=1,limit=100,query='',day}={}) {
  const {records,pagination}=await readLogPage(cx,`SELECT v.id,v.filename,v.kind,v.mime,v.bytes,v.sha256,v.version,v.created_at,
    v.reference,v.checkpoint_id,t.id AS task_id,t.title AS task_title,t.number
    FROM artifact_versions v JOIN tasks t ON t.id=v.task_id
    JOIN (${projectRoles}) a ON a.project_id=t.project_id LEFT JOIN bindings b ON b.id=v.binding_id
    WHERE ${visibleTask} AND b.state IS DISTINCT FROM 'revoked'
      AND ($2='' OR strpos(lower(v.filename),lower($2))>0 OR strpos(lower(t.title),lower($2))>0)
      AND ($3::date IS NULL OR (v.created_at>=($3::date::timestamp AT TIME ZONE 'Asia/Shanghai')
        AND v.created_at<(($3::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai')))`,
    [actor.id,query,day??null],{page,limit,order:'created_at DESC,id DESC'});
  return {artifacts:records.map(row=>({...row,preview_format:artifactPreviewFormat(row)})),pagination};
}

export async function artifactList(cx,taskId) {
  const rows=await many(`SELECT ${metadata},d.title FROM artifact_versions v JOIN documents d ON d.id=v.document_id
    LEFT JOIN bindings b ON b.id=v.binding_id WHERE v.task_id=$1 AND b.state IS DISTINCT FROM 'revoked'
    ORDER BY v.created_at DESC,v.version DESC LIMIT 100`,[taskId],cx);
  return rows.map(row=>({...row,preview_format:artifactPreviewFormat(row)}));
}

export async function checkArtifactRefs(cx,taskId,ids,{committed=false}={}) {
  if(ids.length===0) return [];
  const unique=[...new Set(ids)];
  const rows=await many(`SELECT ${metadata} FROM artifact_versions v LEFT JOIN bindings b ON b.id=v.binding_id
    WHERE v.task_id=$1 AND v.id=ANY($2::uuid[]) AND b.state IS DISTINCT FROM 'revoked'`,[taskId,unique],cx);
  ensure(rows.length===unique.length,'INVALID_REFERENCE','存在未提交、已撤回或不属于当前任务的产物',400);
  if(committed) ensure(rows.every(row=>['inline_text','object','external_link'].includes(row.kind)),
    'ARTIFACT_NOT_COMMITTED','本地路径引用不能用作可复核的验收产物',400);
  const byId=new Map(rows.map(row=>[row.id,row]));
  return unique.map(id=>byId.get(id));
}

async function nextDocument(cx,actor,task,title,documentId,expectedVersion,binding) {
  if(!documentId) return one('INSERT INTO documents(task_id,member_id,title) VALUES($1,$2,$3) RETURNING *',
    [task.id,actor.id,title],cx);
  const row=await one(`SELECT d.* FROM documents d JOIN artifact_versions v ON v.document_id=d.id AND v.version=d.latest
    LEFT JOIN bindings b ON b.id=v.binding_id WHERE d.id=$1 AND d.task_id=$2 AND d.member_id=$3
    AND b.state IS DISTINCT FROM 'revoked' FOR UPDATE OF d`,[documentId,task.id,actor.id],cx);
  if(!row) throw hidden();
  ensure(row.latest===expectedVersion,'VERSION_CONFLICT','文档已产生新版本',409,{current_version:row.latest});
  return one('UPDATE documents SET latest=latest+1 WHERE id=$1 RETURNING *',[row.id],cx);
}

export async function docSave(cx,actor,task,binding,runId,doc,checkpointId=null) {
  ensure(binding.policy.allow_selected_artifacts,'CONSENT_REQUIRED','当前关联未授权提交产物');
  const size=Buffer.byteLength(doc.content,'utf8');
  ensure(size<=65536,'PAYLOAD_TOO_LARGE','正文 UTF-8 大小超过 64 KiB',413);
  ensure(!doc.content.includes('\0'),'INVALID_INPUT','正文包含无效控制字符',400);
  if(doc.format==='json') {
    try { JSON.parse(doc.content); }
    catch { ensure(false,'INVALID_JSON','正文不是有效 JSON',400); }
  }
  credentialFree(doc.title); credentialFree(doc.content);
  await checkArtifactRefs(cx,task.id,doc.source_refs);
  const document=await nextDocument(cx,actor,task,doc.title,doc.document_id,doc.expected_version,binding);
  const [ext,mime]=formats[doc.format];
  const base=fileName(doc.title);
  const filename=base.toLowerCase().endsWith(ext)?base:base+ext;
  const version=await one(`INSERT INTO artifact_versions(task_id,document_id,version,binding_id,run_id,checkpoint_id,member_id,
    filename,mime,bytes,sha256,source_refs,kind,inline_text)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'inline_text',$13)
    RETURNING id,document_id,version,filename,mime,bytes,sha256,kind,created_at`,
    [task.id,document.id,document.latest,binding.id,runId||null,checkpointId,actor.id,filename,mime,size,
      createHash('sha256').update(doc.content).digest('hex'),json(doc.source_refs),doc.content],cx);
  return {...version,download_url:'/api/v1/artifact-versions/'+version.id+'/download'};
}

async function assetAccess(cx,actor,taskId,bindingId,runId) {
  const task=await taskAccess(cx,actor,taskId,{write:true,lock:true});
  ensure(task.status!=='in_review','INVALID_STATE','任务正在待审核。请在网页回退到推进中后补交产物。');
  ensure(!['done','cancelled'].includes(task.status),'INVALID_STATE','当前任务阶段不能添加产物');
  const binding=await bindingAccess(cx,actor,bindingId,task.id,{lock:true});
  ensure(binding.policy.allow_selected_artifacts,'CONSENT_REQUIRED','当前关联未授权提交产物');
  if(runId) {
    const valid=await one(`SELECT r.id FROM runs r JOIN run_bindings rb ON rb.run_id=r.id AND rb.role='reporter'
      WHERE r.id=$1 AND r.task_id=$2 AND r.member_id=$3 AND rb.binding_id=$4 AND r.released_at IS NULL`,
      [runId,task.id,actor.id,binding.id],cx);
    ensure(valid&&runId===task.active_run_id,'STALE_EPOCH','指定运行已结束或与当前责任不符');
  }
  return {task,binding};
}

export async function documentSave(cx,actor,input) {
  const {task,binding}=await assetAccess(cx,actor,input.task_id,input.binding_id,input.run_id);
  const artifact=await docSave(cx,actor,task,binding,input.run_id,input);
  await event(cx,actor,'artifact_saved',task.id,{artifact_id:artifact.id},binding.id);
  return {task_id:task.id,data:{artifact}};
}

function uploadTicket(id,member) {
  const signingKey=process.env.HUB_UPLOAD_SECRET;
  ensure(signingKey&&signingKey.length>=32,'DEPENDENCY_UNAVAILABLE','文件上传签名暂不可用',503);
  return 'hubu_'+createHmac('sha256',signingKey).update(id+'|'+member).digest('base64url');
}
const digest=value=>createHash('sha256').update(value).digest('hex');

export async function artifactManage(cx,actor,input) {
  if(input.action==='commit') {
    const found=await one('SELECT * FROM uploads WHERE id=$1 AND member_id=$2',[input.upload_id,actor.id],cx);
    if(!found) throw hidden();
    const {task,binding}=await assetAccess(cx,actor,found.task_id,found.binding_id,found.run_id);
    const row=await one('SELECT * FROM uploads WHERE id=$1 FOR UPDATE',[found.id],cx);
    if(row.state==='committed') return {task_id:task.id,operation_binding_id:binding.id,data:{artifact:{
      ...(await checkArtifactRefs(cx,task.id,[row.version_id]))[0],download_url:'/api/v1/artifact-versions/'+row.version_id+'/download'}}};
    ensure(row.state==='stored'&&row.expires_at>new Date(),'ARTIFACT_NOT_COMMITTED','请先上传完整文件，或重新申请已过期的票据');
    const info=await stat(objectPath(row.id)).catch(()=>null);
    ensure(info?.isFile()&&info.size===Number(row.bytes),'ARTIFACT_NOT_COMMITTED','上传的文件还不可用');
    const stream=createReadStream(objectPath(row.id));
    const hash=createHash('sha256'); for await(const chunk of stream) hash.update(chunk);
    ensure(hash.digest('hex')===row.actual_hash,'ARTIFACT_NOT_COMMITTED','上传文件完整性校验失败');
    const doc=await nextDocument(cx,actor,task,row.filename);
    const artifact=await one(`INSERT INTO artifact_versions(task_id,document_id,version,binding_id,run_id,member_id,
      filename,mime,bytes,sha256,kind,object_key) VALUES($1,$2,1,$3,$4,$5,$6,$7,$8,$9,'object',$10)
      RETURNING id,document_id,version,filename,mime,bytes,sha256,kind,created_at`,
      [task.id,doc.id,binding.id,row.run_id,actor.id,row.filename,row.mime,row.bytes,row.actual_hash,row.id],cx);
    await cx.query("UPDATE uploads SET state='committed',version_id=$2 WHERE id=$1",[row.id,artifact.id]);
    await event(cx,actor,'artifact_committed',task.id,{artifact_id:artifact.id},binding.id);
    return {task_id:task.id,operation_binding_id:binding.id,data:{artifact:{...artifact,download_url:'/api/v1/artifact-versions/'+artifact.id+'/download'}}};
  }
  const {task,binding}=await assetAccess(cx,actor,input.task_id,input.binding_id,input.run_id);
  if(input.action==='prepare') {
    const quota=await one(`SELECT count(*)::int AS count,COALESCE(sum(bytes),0)::bigint AS bytes FROM uploads
      WHERE member_id=$1 AND state IN ('open','stored') AND expires_at>now()`,[actor.id],cx);
    ensure(quota.count<10 && Number(quota.bytes)+input.bytes<=250*1024*1024,'UPLOAD_QUOTA','请先完成或等待此前的上传过期',409);
    const id=randomUUID();
    const upload=await one(`INSERT INTO uploads(id,task_id,binding_id,run_id,member_id,filename,mime,bytes,sha256,ticket_hash,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now()+interval '20 minutes')
      RETURNING id,filename,bytes,expires_at,state`,[id,task.id,binding.id,input.run_id||null,actor.id,fileName(credentialFree(input.filename)),
      input.mime,input.bytes,input.sha256||null,digest(uploadTicket(id,actor.id))],cx);
    return {task_id:task.id,data:{upload}};
  }
  credentialFree(input.reference); credentialFree(input.title);
  if(input.reference_kind==='external_link') {
    let url;
    try {url=new URL(input.reference);} catch {}
    ensure(url?.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash,'INVALID_LINK','仅登记无账户和查询参数的 HTTPS 链接',400);
  }
  const doc=await nextDocument(cx,actor,task,input.title);
  const row=await one(`INSERT INTO artifact_versions(task_id,document_id,version,binding_id,run_id,member_id,filename,mime,sha256,kind,reference)
    VALUES($1,$2,1,$3,$4,$5,$6,'application/octet-stream',$7,$8,$9) RETURNING id,filename,kind,reference,sha256`,
    [task.id,doc.id,binding.id,input.run_id||null,actor.id,fileName(input.title),input.sha256 ?? null,input.reference_kind,input.reference],cx);
  await event(cx,actor,'artifact_reference_registered',task.id,{artifact_id:row.id},binding.id);
  return {task_id:task.id,data:{artifact:row,next:'外部引用留在原处。团队访问取决于原存储授权。'}};
}

export async function uploadAccess(cx,actor,result) {
  if(!result.upload) return result;
  const row=await one('SELECT state,expires_at FROM uploads WHERE id=$1 AND member_id=$2',
    [result.upload.id,actor.id],cx);
  if(!row) throw hidden();
  const upload={...result.upload,state:row.state};
  if(row.state==='open' && row.expires_at>new Date()) {
    upload.upload_url='/api/v1/uploads/'+upload.id+'/content';
    upload.ticket=uploadTicket(upload.id,actor.id);
    upload.authorization='Bearer';
    upload.content_type='application/octet-stream';
  }
  return {...result,upload};
}

export async function storeUpload(id,authorization,body,length,memberId) {
  const match=/^Bearer (hubu_[\w-]{43})$/.exec(authorization||'');
  if(!match) throw hidden();
  const hash=digest(match[1]);
  const uploaded=await one(`SELECT u.*,m.name,m.role FROM uploads u JOIN members m ON m.id=u.member_id AND m.active
    WHERE u.id=$1 AND ticket_hash=$2 AND state='open' AND expires_at>now()`,[id,hash]);
  if(!uploaded || (memberId&&uploaded.member_id!==memberId) ||
    !timingSafeEqual(Buffer.from(uploaded.ticket_hash),Buffer.from(hash))) throw hidden();
  const actor={id:uploaded.member_id,name:uploaded.name,role:uploaded.role,source:'upload'};
  await taskAccess(undefined,actor,uploaded.task_id,{write:true});
  await bindingAccess(undefined,actor,uploaded.binding_id,uploaded.task_id);
  const expected=Number(uploaded.bytes);
  ensure(Number(length)===expected,'INVALID_LENGTH','上传字节数与声明不一致',400);
  await mkdir(objects,{recursive:true,mode:0o700});
  const tmp=objectPath(id)+'.'+randomUUID()+'.part';
  const checksum=createHash('sha256'); let bytes=0;
  const validate=new Transform({transform(chunk,_enc,callback){
    bytes+=chunk.length;
    if(bytes>expected) return callback(new Error('upload_length'));
    checksum.update(chunk); callback(null,chunk);
  }});
  try {
    await pipeline(body,validate,createWriteStream(tmp,{flags:'wx',mode:0o600}),{signal:AbortSignal.timeout(90000)});
    const fingerprint=checksum.digest('hex');
    ensure(bytes===expected&&(!uploaded.sha256||uploaded.sha256===fingerprint),'HASH_MISMATCH','文件字节或 SHA-256 校验失败',400);
    return await transaction(async cx=>{
      const current=await one('SELECT id,name,role FROM members WHERE id=$1 AND active FOR SHARE',[actor.id],cx);
      if(!current) throw hidden();
      await assetAccess(cx,{...actor,...current},uploaded.task_id,uploaded.binding_id,uploaded.run_id);
      const row=await one("SELECT id FROM uploads WHERE id=$1 AND state='open' AND expires_at>now() FOR UPDATE",[id],cx);
      if(!row) throw hidden();
      await rename(tmp,objectPath(id));
      await cx.query("UPDATE uploads SET state='stored',actual_hash=$2 WHERE id=$1",[id,fingerprint]);
      return {upload_id:id,bytes,sha256:fingerprint,state:'stored'};
    });
  } catch(error) {
    if(error.message==='upload_length') ensure(false,'INVALID_LENGTH','上传字节数超过声明',400);
    throw error;
  } finally { await unlink(tmp).catch(()=>{}); }
}

async function authorizedArtifact(cx,actor,id) {
  const row=await one(`SELECT v.* FROM artifact_versions v LEFT JOIN bindings b ON b.id=v.binding_id
    WHERE v.id=$1 AND b.state IS DISTINCT FROM 'revoked'`,[id],cx);
  if(!row) throw hidden();
  await taskAccess(cx,actor,row.task_id);
  return row;
}
async function storedPath(row) {
  const filename=objectPath(row.object_key);
  const info=await stat(filename).catch(()=>null);
  ensure(info?.isFile()&&info.size===Number(row.bytes),'DEPENDENCY_UNAVAILABLE','产物存储暂不可用',503);
  return filename;
}
async function artifactBody(row) {
  if(row.kind==='inline_text') return Buffer.from(row.inline_text,'utf8');
  if(row.kind==='object') return createReadStream(await storedPath(row));
  throw hidden();
}

export async function download(cx,actor,id,preview=false) {
  const row=await authorizedArtifact(cx,actor,id);
  if(preview) {
    if(row.kind==='inline_text') {
      return {id:row.id,filename:row.filename,content:row.inline_text,mime:row.mime,sha256:row.sha256};
    }
    if(row.kind==='object') {
      const ext=path.extname(String(row.filename||'').toLowerCase());
      const mime=String(row.mime||'').toLowerCase();
      const maybeText=mime.startsWith('text/')||['application/json','application/yaml','application/xml','application/javascript','application/x-ndjson'].includes(mime)
        ||['.md','.markdown','.txt','.log','.json','.jsonl','.yaml','.yml','.toml','.ini','.cfg','.conf','.csv','.tsv','.xml','.html','.htm','.py','.js','.mjs','.cjs','.ts','.tsx','.jsx','.sh','.bash','.c','.cc','.cpp','.h','.hpp','.cu','.rs','.go','.java','.sql','.diff','.patch'].includes(ext);
      if(maybeText) {
        const limit=262144;
        const totalBytes=Number(row.bytes||0);
        const file=await open(await storedPath(row),'r');
        try {
          const readLen=Math.min(totalBytes,limit);
          const {buffer,bytesRead}=await file.read({buffer:Buffer.alloc(readLen)});
          const slice=buffer.subarray(0,bytesRead);
          if(!slice.includes(0)) {
            const truncated=totalBytes>limit;
            const content=new TextDecoder('utf-8',{fatal:false}).decode(slice,{stream:truncated});
            return {id:row.id,filename:row.filename,content,mime:row.mime,sha256:row.sha256,bytes:totalBytes,truncated};
          }
        } finally { await file.close(); }
      }
    }
    ensure(false,'PREVIEW_UNAVAILABLE','此产物可通过下载或原始链接访问',409);
  }
  return {row,body:await artifactBody(row)};
}

export async function artifactPreview(cx,actor,id,render=false) {
  const row=await authorizedArtifact(cx,actor,id);
  const format=artifactPreviewFormat(row);
  ensure(format,'PREVIEW_UNAVAILABLE','此格式可下载后在本地打开',409);
  if(render) {
    if(format==='office'||format==='excel') {
      let pending=officePreviews.get(row.id);
      if(!pending) {
        ensure(officePreviews.size<2,'PREVIEW_BUSY','文档预览暂忙，请稍后重试',503);
        pending=storedPath(row).then(filename=>readFile(filename)).then(content=>renderOffice(content,row.filename))
          .finally(()=>officePreviews.delete(row.id));
        officePreviews.set(row.id,pending);
      }
      const body=await pending.catch(()=>null);
      ensure(body,'PREVIEW_UNAVAILABLE','无法转换此文档，可下载原文件',409);
      await authorizedArtifact(cx,actor,id);
      return format==='excel'?{mime:'text/html; charset=utf-8',body,allowScripts:false}:{mime:'application/pdf',body};
    }
    const mime=format==='html'?'text/html; charset=utf-8':format==='pdf'?'application/pdf':
      format==='image'?images[path.extname(row.filename.toLowerCase())]:undefined;
    ensure(mime,'PREVIEW_UNAVAILABLE','此产物使用文本预览',409);
    return {mime,body:await artifactBody(row)};
  }
  const info={id:row.id,filename:row.filename,mime:row.mime,sha256:row.sha256,format};
  if(!['markdown','text'].includes(format)) return info;
  if(row.kind==='inline_text') return {...info,content:row.inline_text};
  const limit=knowledgeFiles.maxMarkdownBytes;
  const truncated=Number(row.bytes)>limit;
  const file=await open(await storedPath(row),'r');
  try {
    const {buffer,bytesRead}=await file.read({buffer:Buffer.alloc(Math.min(Number(row.bytes),limit))});
    const content=new TextDecoder().decode(buffer.subarray(0,bytesRead),{stream:truncated});
    return {...info,content,truncated};
  } finally {await file.close();}
}
