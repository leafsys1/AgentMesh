import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {chmod,mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {one} from '../database/index.js';
import limits from '../contracts/knowledge-files.json' with {type:'json'};

const run=promisify(execFile);
const image=process.env.HUB_KNOWLEDGE_OFFICE_IMAGE||'agentmesh-office-preview:1.3.21';
const objects=path.resolve(process.env.HUB_OBJECT_DIR||'.run/objects');

export async function renderOffice(content,filename) {
  const extension=path.extname(filename).toLowerCase();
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
      '--entrypoint','/bin/sh',image,'-ec',
      'mkdir /tmp/output; soffice -env:UserInstallation=file:///tmp/profile --headless --convert-to pdf --outdir /tmp/output "$1" >&2; cat /tmp/output/input.pdf',
      'convert','/tmp/input'+extension,
    ],{encoding:'buffer',timeout:75000,maxBuffer:limits.maxFileBytes});
    if(stdout.subarray(0,5).toString()!=='%PDF-') throw new Error('PREVIEW_INVALID');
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
