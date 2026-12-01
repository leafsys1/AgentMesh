import {githubRepository} from '../contracts/repositories.js';
import {resultLimits} from '../contracts/results.js';
import {browseMirror,readMirrorBlob,requireResultMirror} from './repository-mirror.js';
import {gitCommand} from './github-reader.js';
import {ensure} from './errors.js';

const shaPattern=/^[a-f\d]{40}$/i;
const useful=/\.(?:md|markdown|rst|txt|csv|tsv|json|jsonl|xlsx?|pdf|ya?ml|log)$/i;
const readme=/^readme(?:\.|$)/i;
const encoded=segments=>segments.map(encodeURIComponent).join('/');

export function parseResultGitHub(value){
  let url,parts;
  try{
    url=new URL(value);
    parts=url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  }catch{ensure(false,'INVALID_GITHUB_LINK','请输入有效的 GitHub 仓库、分支或文件链接',400);}
  const raw=url.hostname==='raw.githubusercontent.com';
  ensure(url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&!url.search&&
    (raw||url.hostname==='github.com')&&parts.length>=2&&
    parts.every(value=>value!=='.'&&value!=='..'&&!/[/\\\p{Cc}]/u.test(value)),
  'INVALID_GITHUB_LINK','请输入不含凭据或查询参数的 GitHub 仓库、分支或文件链接',400);
  const repository=githubRepository.safeParse(parts.slice(0,2).join('/'));
  ensure(repository.success,'INVALID_GITHUB_LINK','GitHub 仓库无效',400);
  const kind=raw?'blob':parts[2]||'repository';
  const tail=parts.slice(raw?2:3);
  ensure(kind==='repository'||kind==='tree'&&tail.length>=1||
    ['blob','raw'].includes(kind)&&tail.length>=2||
    kind==='commit'&&tail.length===1&&shaPattern.test(tail[0]),
  'INVALID_GITHUB_LINK','支持 GitHub 仓库、分支、文件或完整 SHA 的提交链接',400);
  url.hash='';
  return {url:url.href,repository:repository.data,kind:kind==='raw'?'blob':kind,tail};
}

async function mirrorFiles(cx,actor,link) {
  const repository=link.repository;
  const root=await browseMirror(cx,actor,{repository,path:''});
  if(!root.selected)return [];
  let selector={repository,ref:root.selected.name,kind:root.selected.kind};
  let filename='';
  if(link.kind==='commit')selector={repository,ref:link.tail[0].toLowerCase(),kind:'commit'};
  else if(link.tail.length){
    const match=root.refs.filter(ref=>link.tail.join('/')===ref.name||link.tail.join('/').startsWith(ref.name+'/'))
      .sort((a,b)=>b.name.length-a.name.length).find(ref=>link.kind!=='blob'||ref.name.split('/').length<link.tail.length);
    const ref=match?.name??link.tail[0];
    selector={repository,ref,kind:match?.kind??(shaPattern.test(ref)?'commit':'branch')};
    filename=link.tail.slice(ref.split('/').length).join('/');
  }
  if(link.kind==='commit'){
    const info=await browseMirror(cx,actor,{...selector,path:''});
    const {cwd}=await requireResultMirror(cx,actor,repository);
    const commit=await gitCommand(['show','-s','--format=%H%n%an%n%aI%n%B',info.selected.sha],{cwd});
    return [{filename:'GitHub 提交 '+info.selected.sha,buffer:Buffer.from(commit),revision:info.selected.sha}];
  }
  let entries=[filename];
  if(link.kind!=='blob'){
    const found=await browseMirror(cx,actor,{...selector,path:filename});
    const files=(found.entries??[]).filter(item=>item.kind==='file'&&(readme.test(item.name)||useful.test(item.name)));
    entries=files.sort((a,b)=>Number(readme.test(b.name))-Number(readme.test(a.name))).slice(0,4)
      .map(item=>[filename,item.name].filter(Boolean).join('/'));
  }
  const found=[];
  for(const name of entries){
    const file=await readMirrorBlob(cx,actor,{...selector,path:name});
    if(file.bytes>resultLimits.fileBytes){found.push({filename:name,status:'too_large'});continue;}
    found.push({filename:name,revision:file.revision,
      buffer:await gitCommand(['cat-file','blob',file.sha],{cwd:file.cwd,encoding:'buffer'})});
  }
  return found;
}

async function fetchBytes(url,fetcher){
  const res=await fetcher(url,{redirect:'error',signal:AbortSignal.timeout(9000),
    headers:{accept:'application/vnd.github+json, */*','user-agent':'AgentMesh result extraction'}});
  if(!res.ok){await res.body?.cancel();return null;}
  if(Number(res.headers.get('content-length'))>resultLimits.fileBytes){
    await res.body?.cancel();return {status:'too_large'};
  }
  const chunks=[];
  let size=0;
  for await(const chunk of res.body??[]){
    size+=chunk.length;
    if(size>resultLimits.fileBytes)return {status:'too_large'};
    chunks.push(chunk);
  }
  return {buffer:Buffer.concat(chunks,size)};
}

export async function readResultGitHub(cx,actor,link,{fetcher=fetch}={}){
  try {
    const files=await mirrorFiles(cx,actor,link);
    if(files.length)return {mirrored:true,files};
  }catch(error){if(error.status!==404)throw error;}
  if(link.kind==='commit'){
    const [sha]=link.tail;
    const payload=await fetchBytes('https://api.github.com/repos/'+link.repository+'/commits/'+sha,fetcher);
    if(!payload?.buffer)return {mirrored:false,files:[]};
    const data=JSON.parse(payload.buffer.toString('utf8'));
    const content={sha:data.sha,message:data.commit?.message,author:data.commit?.author?.name,date:data.commit?.author?.date,
      files:data.files?.slice(0,30).map(file=>({filename:file.filename,status:file.status}))};
    return {mirrored:false,files:[{filename:'GitHub 提交 '+sha,revision:sha,buffer:Buffer.from(JSON.stringify(content,null,2))}]};
  }
  const root='https://raw.githubusercontent.com/'+link.repository+'/';
  if(link.kind==='blob'){
    const file=await fetchBytes(root+encoded(link.tail),fetcher);
    return {mirrored:false,files:file?[{filename:link.tail.at(-1),...file}]:[]};
  }
  const branch=link.kind==='repository'?['HEAD']:link.tail;
  for(const name of ['README.md','README.rst','README']){
    const file=await fetchBytes(root+encoded([...branch,name]),fetcher);
    if(file)return {mirrored:false,files:[{filename:name,...file}]};
  }
  return {mirrored:false,files:[]};
}
