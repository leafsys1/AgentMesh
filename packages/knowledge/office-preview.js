import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {chmod,mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {one} from '../database/index.js';
import limits from '../contracts/knowledge-files.json' with {type:'json'};

const run=promisify(execFile);
const image=process.env.HUB_KNOWLEDGE_OFFICE_IMAGE||'agentmesh-office-preview:1.3.21';
const excelImage=process.env.HUB_CALC_PREVIEW_IMAGE||'agentmesh-calc-preview:1.0';
export const excelExtensions=new Set(['.xls','.xlsx']);
export const excelContentPolicy="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
const objects=path.resolve(process.env.HUB_OBJECT_DIR||'.run/objects');
const excelStyle=`<style>
  body { margin: 12px; color: #28263a; }
  body > center { position: sticky; top: 0; display: flex; gap: 6px; overflow-x: auto; padding: 8px 0; background: white; }
  body > center > h1, body > center > br, body > hr:first-child { display: none; }
  body > center > a { white-space: nowrap; padding: 5px 9px; border: 1px solid #dcd8ee; border-radius: 5px; color: #5144a6; text-decoration: none; }
  body > center > a:hover { background: #f2effb; }
  body > a[name] { display: block; scroll-margin-top: 54px; }
  table { border-collapse: collapse; }
  td, th { padding: 3px 6px; border: 1px solid #dedbe7; font-size: 13px; }
</style>`;

export async function renderOffice(content,filename) {
  const extension=path.extname(filename).toLowerCase();
  const excel=excelExtensions.has(extension);
  const container='hub-knowledge-preview-'+randomUUID();
  await mkdir(objects,{recursive:true,mode:0o700});
  const work=await mkdtemp(path.join(objects,'.office-preview-'));
  try {
    const input=path.join(work,'source'+extension);
    await writeFile(input,content,{flag:'wx',mode:0o444});
    await chmod(input,0o444);
    const {stdout}=await run('docker',[
      'run','--rm','--pull','never','--name',container,
      '--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges',
      '--pids-limit','100','--cpus','1','--memory','640m','--memory-swap','640m','--log-driver','none',
      '--user','65534:65534','--tmpfs','/tmp:rw,nosuid,nodev,noexec,size=192m',
      '--mount','type=bind,source='+input+',target=/tmp/input'+extension+',readonly',
      '--entrypoint','/bin/sh',excel?excelImage:image,'-ec',
      'mkdir /tmp/output; soffice -env:UserInstallation=file:///tmp/profile --headless --convert-to "$2" --outdir /tmp/output "$1" >&2; cat "/tmp/output/input.$3"',
      'convert','/tmp/input'+extension,excel?'html:HTML (StarCalc)':'pdf',excel?'html':'pdf',
    ],{encoding:'buffer',timeout:75000,maxBuffer:limits.maxFileBytes});
    const header=stdout.subarray(0,256).toString();
    if(excel?!/^\s*<(?:!doctype html\b|html\b)/i.test(header):!header.startsWith('%PDF-')) throw new Error('PREVIEW_INVALID');
    if(excel) return Buffer.from(stdout.toString('utf8').replace(/<\/head>/i,excelStyle+'</head>'));
    return stdout;
  } finally {
    await run('docker',['rm','-f',container],{timeout:6000}).catch(()=>{});
    await rm(work,{recursive:true,force:true});
  }
}

export async function renderKnowledgePreview(cx,job) {
  const id=job.payload.knowledge_id;
  const file=await one(`SELECT a.filename,a.content FROM knowledge_attachments a JOIN knowledge k ON k.id=a.knowledge_id
    WHERE a.knowledge_id=$1 AND a.preview_state='pending' AND k.state<>'withdrawn'`,[id],cx);
  if(!file) return {state:'skipped'};
  const pdf=await renderOffice(file.content,file.filename).catch(()=>null);
  await cx.query(`UPDATE knowledge_attachments SET preview_state=$2,preview_pdf=$3
    WHERE knowledge_id=$1 AND preview_state='pending'`,[id,pdf?'ready':'failed',pdf]);
  return pdf?{state:'done'}:{state:'failed',error:'OFFICE_PREVIEW_FAILED'};
}
