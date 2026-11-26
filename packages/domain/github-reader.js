import {execFile,spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir,readFile,stat} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {credentialFree} from './access.js';
import {githubRepository} from '../contracts/repositories.js';

const execute=promisify(execFile);
const shaPattern=/^[a-f0-9]{40}$/;
const limit=120;

function safeText(value,size){
  const plain=value.replace(/[\x00-\x08\x0b-\x1f\x7f]/g,'').trim();
  try {return credentialFree(plain).slice(0,size);}
  catch(error){if(error.code==='SUSPECTED_CREDENTIAL')return '［疑似凭据已隐藏］';throw error;}
}

export function parseGitLog(output,shallow=new Set()){
  const tokens=output.split('\0'),commits=[];
  let offset=0;
  while(offset<tokens.length-1){
    if(tokens[offset++]!==''||!shaPattern.test(tokens[offset]))throw new Error('Invalid Git commit metadata');
    const [sha,parents,author,authoredAt,committedAt,message]=tokens.slice(offset,offset+6);
    offset+=7;
    const changes=[];
    let fileCount=0;
    while(tokens[offset]){
      const change=tokens[offset++].trim(),filename=tokens[offset++];
      if(!filename||!/^[ADMTUXB]$/.test(change))throw new Error('Invalid Git file metadata');
      if(++fileCount<=100)changes.push({status:change,path:safeText(filename,300)});
    }
    const [subject,...body]=message.trim().split('\n');
    commits.push({sha,parents:parents.split(' ').filter(Boolean),author:safeText(author,160),
      authored_at:authoredAt,committed_at:committedAt,subject:safeText(subject,400),body:safeText(body.join('\n'),3000),
      files:shallow.has(sha)?null:changes,file_count:shallow.has(sha)?null:fileCount});
  }
  return commits;
}

function gitEnvironment(identity){
  const env={PATH:process.env.PATH,HOME:process.env.HOME,LC_ALL:'C.UTF-8',GIT_CONFIG_GLOBAL:'/dev/null',
    GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0',GIT_HTTP_LOW_SPEED_TIME:'10',GIT_HTTP_LOW_SPEED_LIMIT:'100',
    GIT_NO_LAZY_FETCH:'1'};
  if(identity){
    const key="'"+identity.replaceAll("'","'\\''")+"'";
    env.GIT_SSH_COMMAND='ssh -oBatchMode=yes -oIdentitiesOnly=yes -oStrictHostKeyChecking=yes -oConnectTimeout=8 -i '+key;
  }
  return env;
}

const gitOptions=['--no-replace-objects','--literal-pathspecs','-c','credential.helper=','-c','core.hooksPath=/dev/null',
  '-c','gc.auto=0','-c','protocol.allow=never','-c','protocol.https.allow=always','-c','protocol.ssh.allow=always'];

export async function gitCommand(args,{cwd,identity,signal,timeout=12000,encoding='utf8'}={}){
  const result=await execute('git',[...gitOptions,...args],{
    cwd,signal,timeout,encoding,maxBuffer:16*1024*1024,env:gitEnvironment(identity),killSignal:'SIGKILL',
  });
  return result.stdout;
}

export function mirrorDirectory(root,repository,isPublic){
  const normalized=githubRepository.parse(repository);
  if(normalized!==repository)throw new Error('Noncanonical GitHub repository');
  return path.join(root,isPublic?'public':'restricted',normalized+'.git');
}

export function gitBlob(cwd,sha){
  if(!shaPattern.test(sha))throw new Error('Invalid Git blob');
  return spawn('git',[...gitOptions,'cat-file','blob',sha],{cwd,env:gitEnvironment(),stdio:['ignore','pipe','ignore']});
}

export async function listGitRefs(cwd,options={},git=gitCommand){
  const output=await git(['for-each-ref','--format=%(refname)%09%(objectname)%09%(objecttype)%09%(*objectname)%09%(*objecttype)',
    'refs/heads','refs/tags'],{...options,cwd});
  return output.trimEnd().split('\n').filter(Boolean).map(line=>{
    const [full,object,type,peeled,peeledType]=line.split('\t');
    const branch=full.startsWith('refs/heads/');
    return {kind:branch?'branch':'tag',name:full.slice(branch?11:10),object,
      sha:type==='commit'?object:peeledType==='commit'?peeled:null};
  });
}

async function findReadme(branch,git,options){
  const entries=async ref=>(await git(['ls-tree','-z',ref],options)).split('\0').filter(Boolean).flatMap(record=>{
    const match=/^(\d+) (blob|tree) ([a-f0-9]{40})\t(.+)$/s.exec(record);
    return match?[{mode:match[1],type:match[2],blob:match[3],name:match[4]}]:[];
  });
  const choose=rows=>rows.find(row=>/^100[67][0-7]{2}$/.test(row.mode)&&/^readme\.(md|markdown|mdown|mkd)$/i.test(row.name));
  const root=await entries(branch.sha);
  for(const directory of ['.github','','docs']){
    const tree=directory&&root.find(row=>row.type==='tree'&&row.name===directory);
    const match=choose(directory?(tree?await entries(tree.blob):[]):root);
    if(match)return {path:directory?directory+'/'+match.name:match.name,blob:match.blob};
  }
  return null;
}

async function readGitReadmes(snapshot,featured,git,options){
  const preferred=new Set([snapshot.default_branch,'main',...featured]);
  const branches=[...snapshot.branches].sort((a,b)=>Number(preferred.has(b.name))-Number(preferred.has(a.name))).slice(0,80);
  const locations=new Map();
  for(let start=0;start<branches.length;start+=8){
    const group=branches.slice(start,start+8);
    const found=await Promise.all(group.map(branch=>findReadme(branch,git,options)));
    group.forEach((branch,index)=>locations.set(branch.name,found[index]));
  }
  const blobs=[...new Set([...locations.values()].filter(Boolean).map(entry=>entry.blob))];
  const sources={};
  let remaining=8*1024*1024;
  for(let start=0;start<blobs.length;start+=20){
    const group=blobs.slice(start,start+20);
    for(const blob of group){
      const size=Number(await git(['cat-file','-s',blob],options));
      if(!Number.isSafeInteger(size)||size>256*1024||size>remaining)continue;
      const text=await git(['cat-file','blob',blob],options);
      if(text.includes('\0'))continue;
      try{sources[blob]=credentialFree(text);}
      catch(error){if(error.code!=='SUSPECTED_CREDENTIAL')throw error;}
      remaining-=size;
    }
  }
  return {branches:Object.fromEntries(locations),sources};
}

export async function readGitSnapshot(cwd,defaultBranch,options={},git=gitCommand){
  const refs=await git(['for-each-ref','--sort=-committerdate',
    '--format=%(refname:lstrip=2)%00%(objectname)%00%(authorname)%00%(committerdate:iso-strict)','refs/heads'],{...options,cwd});
  const branches=refs.trimEnd().split('\n').filter(Boolean).map(row=>{
    const [name,sha,author,date]=row.split('\0');
    if(!shaPattern.test(sha))throw new Error('Invalid Git branch metadata');
    return {name:safeText(name,300),sha,author:safeText(author,160),committed_at:date};
  });
  if(!branches.length)return {default_branch:null,branches,commits:[]};
  const raw=await git(['log','--branches','--date-order',`--max-count=${limit}`,'--root','--diff-merges=first-parent',
    '--no-renames','--name-status','-z','--format=%x00%H%x00%P%x00%an%x00%aI%x00%cI%x00%B%x00'],{...options,cwd,timeout:20000});
  const boundary=await readFile(path.join(cwd,'shallow'),'utf8').catch(error=>{if(error.code==='ENOENT')return '';throw error;});
  const records=parseGitLog(raw,new Set(boundary.split('\n')));
  const bySha=new Map(records.map(row=>[row.sha,row]));
  const membership=new Map();
  for(const branch of branches){
    const seen=new Set(),pending=[branch.sha];
    while(pending.length){
      const sha=pending.pop(),row=bySha.get(sha);
      if(!row||seen.has(sha))continue;
      seen.add(sha);
      if(!membership.has(sha))membership.set(sha,[]);
      const names=membership.get(sha);
      if(names.length<20)names.push(branch.name);
      pending.push(...row.parents);
    }
  }
  const defaultName=defaultBranch&&safeText(defaultBranch,300);
  return {default_branch:branches.some(branch=>branch.name===defaultName)?defaultName:null,branches,
    commits:records.map(({parents,...row})=>({...row,branches:membership.get(row.sha)||[]}))};
}

export async function readGitHub(repository,{root,identity,allowPrivate,previous,featured=[],signal},git=gitCommand){
  const name=githubRepository.parse(repository);
  const discover=(remote,key)=>git(['ls-remote','--symref',remote,'HEAD','refs/heads/*','refs/tags/*'],{signal,identity:key});
  let remote='https://github.com/'+name+'.git',isPublic=true,refs;
  try {refs=await discover(remote);}
  catch(error){
    if(signal?.aborted)throw error;
    if(!allowPrivate||!identity){
      return {state:/could not read Username|Repository not found|Authentication failed/i.test(error.stderr||'')?'restricted':'error'};
    }
    remote='git@github.com:'+name+'.git';
    isPublic=false;
    try {refs=await discover(remote,identity);}
    catch(error){
      if(signal?.aborted)throw error;
      return {state:/Permission denied|Repository not found|access denied|SAML/i.test(error.stderr||'')?'restricted':'error'};
    }
  }
  const fingerprint=text=>text.split('\n').filter(Boolean).sort().join('\n');
  const signature=createHash('sha256').update((isPublic?'public':'restricted')+'\n'+fingerprint(refs)).digest('hex');
  const cwd=mirrorDirectory(root,name,isPublic);
  const options={cwd,signal,identity:isPublic?undefined:identity};
  const initialized=await stat(path.join(cwd,'HEAD')).then(row=>row.isFile(),error=>{if(error.code==='ENOENT')return false;throw error;});
  const cached=previous?.readmes;
  if(initialized&&previous?.mirror?.signature===signature&&signature===previous?.signature&&cached?.signature===signature&&featured.every(branch=>
    Object.hasOwn(cached.branches,branch)||!previous.snapshot.branches.some(row=>row.name===branch)))
    return {state:'ready',isPublic,signature};
  const defaultBranch=/^ref: refs\/heads\/(.+)\tHEAD$/m.exec(refs)?.[1]??null;
  if(!initialized){
    await mkdir(cwd,{recursive:true,mode:0o700});
    await git(['init','--bare','--template=','.'],options);
  }
  await git(['fetch','--quiet','--atomic','--prune','--no-tags','--no-recurse-submodules','--no-auto-gc',
    remote,'+refs/heads/*:refs/heads/*','+refs/tags/*:refs/tags/*'],{...options,timeout:180000});
  const localRefs=await listGitRefs(cwd,options,git);
  const expected=refs.split('\n').filter(line=>/^[a-f0-9]{40}\trefs\/(?:heads|tags)\//.test(line)&&!line.endsWith('^{}')).sort();
  const actual=localRefs.map(row=>row.object+'\trefs/'+(row.kind==='branch'?'heads':'tags')+'/'+row.name).sort();
  if(expected.join('\n')!==actual.join('\n'))throw new Error('GitHub refs changed during synchronization');
  if(defaultBranch)await git(['symbolic-ref','HEAD','refs/heads/'+defaultBranch],options);
  const snapshot=await readGitSnapshot(cwd,defaultBranch,options,git);
  const readmes=await readGitReadmes(snapshot,featured,git,options);
  return {state:'ready',isPublic,signature,snapshot,readmes:{...readmes,signature},
    mirror:{signature,default_branch:defaultBranch,refs:localRefs}};
}
