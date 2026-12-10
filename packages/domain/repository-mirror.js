import path from 'node:path';
import {one} from '../database/index.js';
import {projectRoles} from './access.js';
import {ensure,hidden} from './errors.js';
import {gitCommand,mirrorDirectory} from './github-reader.js';
import {githubMonitorConfigured,githubMirrorsDirectory} from './github-monitor.js';

const shaPattern=/^[a-f0-9]{40}$/;
const markdown=/\.(?:md|markdown|mdown|mkd)$/i;
const images={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif',
  '.webp':'image/webp','.avif':'image/avif','.svg':'image/svg+xml','.ico':'image/x-icon'};

function treePath(value){
  ensure(!value||value.split('/').every(segment=>segment&&segment!=='.'&&segment!=='..'&&!segment.includes('\0')),
    'INVALID_REPOSITORY_PATH','仓库路径无效',400);
  return value;
}

async function mirrorAccess(cx,actor,input){
  if(!githubMonitorConfigured())throw hidden();
  const row=await one(`WITH rights AS (${projectRoles})
    SELECT s.is_public,s.mirror,s.synced_at,s.readmes,
      CASE WHEN org.repository IS NOT NULL THEN org.readme_branch ELSE proj.readme_branch END AS readme_branch
    FROM repository_git_sync s
    LEFT JOIN organization_repositories org ON org.repository=s.repository AND $3::uuid IS NULL
    LEFT JOIN LATERAL (
      SELECT p.repository,p.readme_branch,bool_or(p.share_mirror) OVER() AS shared
      FROM project_repositories p JOIN rights a ON a.project_id=p.project_id
      WHERE p.repository=s.repository AND ($3::uuid IS NULL OR p.project_id=$3)
      ORDER BY p.updated_at DESC,p.project_id LIMIT 1
    ) proj ON true
    WHERE s.repository=$2 AND s.state='ready' AND s.mirror->>'signature'=s.signature
      AND (org.repository IS NOT NULL OR proj.repository IS NOT NULL)
      AND (s.is_public OR $4::boolean OR COALESCE(org.share_mirror,false) OR COALESCE(proj.shared,false))`,
    [actor.id,input.repository,input.project_id??null,['admin','owner'].includes(actor.role)],cx);
  if(!row)throw hidden();
  const cwd=mirrorDirectory(githubMirrorsDirectory(),input.repository,row.is_public);
  const refs=row.mirror.refs.filter(ref=>shaPattern.test(ref.sha||''));
  const preferred=refs.find(ref=>ref.kind==='branch'&&ref.name===row.readme_branch)
    ||refs.find(ref=>ref.kind==='branch'&&ref.name===row.mirror.default_branch)||refs[0];
  let selected=preferred;
  if(input.ref){
    selected=refs.find(ref=>ref.name===input.ref&&ref.kind===(input.kind||'branch'));
    if(input.kind==='commit'&&shaPattern.test(input.ref)){
      const published=refs.some(ref=>ref.sha===input.ref);
      let reachable=published;
      if(!reachable){
        const actual=await gitCommand(['for-each-ref','--contains='+input.ref,'--format=%(refname)%09%(objectname)',
          'refs/heads','refs/tags'],{cwd}).catch(()=>null);
        const advertised=new Set(refs.map(ref=>'refs/'+(ref.kind==='branch'?'heads':'tags')+'/'+ref.name+'\t'+ref.object));
        reachable=Boolean(actual?.split('\n').some(ref=>advertised.has(ref)));
      }
      if(reachable)selected={kind:'commit',name:input.ref,sha:input.ref};
    }
    if(!selected)throw hidden();
  }
  return {cwd,refs,selected,synced_at:row.synced_at,preferred:preferred?.name,
    home:selected?.kind==='branch'&&row.readmes?.branches?.[selected.name]?.path};
}

export async function requireResultMirror(cx,actor,repository){
  return mirrorAccess(cx,actor,{repository});
}

async function listTree(cwd,object){
  const raw=await gitCommand(['ls-tree','-z',object],{cwd});
  return raw.split('\0').filter(Boolean).map(line=>{
    const entry=/^(\d+) (blob|tree|commit) ([a-f0-9]{40})\t(.+)$/s.exec(line);
    if(!entry)throw new Error('Invalid tree entry');
    const [,mode,type,sha,name]=entry;
    return {name,sha,kind:type==='tree'?'directory':type==='commit'?'submodule':mode==='120000'?'symlink':'file'};
  }).sort((a,b)=>Number(b.kind==='directory')-Number(a.kind==='directory')||a.name.localeCompare(b.name));
}

// 子模块条目只带 sha，没有地址；从仓库根的 .gitmodules 里补出可点开的外站链接。
async function submoduleTargets(mirror){
  let raw;
  try{ raw=await gitCommand(['show',mirror.selected.sha+':.gitmodules'],{cwd:mirror.cwd}); }
  catch{ return new Map(); }
  const targets=new Map();
  let current=null;
  for(const line of String(raw).split('\n')){
    const name=/^\s*\[submodule\s+"([^"]+)"\]/.exec(line);
    if(name){ current=name[1]; targets.set(current,{path:null,url:null}); continue; }
    const field=/^\s*(path|url)\s*=\s*(.+?)\s*$/.exec(line);
    if(field&&current) targets.get(current)[field[1]]=field[2];
  }
  const byPath=new Map();
  for(const value of targets.values()) if(value.path&&value.url) byPath.set(value.path.replace(/^\/+|\/+$/g,''),normalizeGitUrl(value.url));
  return byPath;
}

function normalizeGitUrl(url){
  const scp=/^git@([^:]+):(.+?)(?:\.git)?$/.exec(url);
  if(scp) return 'https://'+scp[1]+'/'+scp[2].replace(/\.git$/,'');
  const ssh=/^ssh:\/\/git@([^/]+)\/(.+?)(?:\.git)?$/.exec(url);
  if(ssh) return 'https://'+ssh[1]+'/'+ssh[2].replace(/\.git$/,'');
  return url.replace(/\.git$/,'');
}

async function mirrorEntry(mirror,filename){
  let entry={sha:mirror.selected.sha,kind:'directory',name:''};
  for(const segment of filename?filename.split('/'):[]){
    if(entry.kind!=='directory')throw hidden();
    entry=(await listTree(mirror.cwd,entry.sha)).find(item=>item.name===segment);
    if(!entry)throw hidden();
  }
  return entry;
}

async function fileInfo(mirror,entry){
  const bytes=Number(await gitCommand(['cat-file','-s',entry.sha],{cwd:mirror.cwd}));
  if(!Number.isSafeInteger(bytes)||bytes<0)throw new Error('Invalid blob size');
  const ext=path.posix.extname(entry.name).toLowerCase();
  if(entry.kind==='file'){
    if(ext==='.html'||ext==='.htm')return {bytes,format:'html',mime:'text/html; charset=utf-8'};
    if(ext==='.pdf')return {bytes,format:'pdf',mime:'application/pdf'};
    if(Object.hasOwn(images,ext))return {bytes,format:'image',mime:images[ext]};
  }
  return {bytes,format:null,mime:null};
}

export async function browseMirror(cx,actor,input){
  const mirror=await mirrorAccess(cx,actor,input);
  const context={refs:mirror.refs.map(({object,...ref})=>ref),selected:mirror.selected??null,
    preferred:mirror.preferred,synced_at:mirror.synced_at};
  if(!mirror.selected)return {...context,path:'',entry:null,entries:[]};
  const filename=treePath(input.path??mirror.home??'');
  const entry=await mirrorEntry(mirror,filename);
  const result={...context,path:filename,entry};
  if(entry.kind==='directory'){
    const entries=await listTree(mirror.cwd,entry.sha);
    if(entries.some(item=>item.kind==='submodule')) {
      const targets=await submoduleTargets(mirror);
      const base=filename?filename.split('/').filter(Boolean):[];
      for(const item of entries) if(item.kind==='submodule')
        item.url=targets.get([...base,item.name].join('/'))||null;
    }
    return {...result,entries};
  }
  if(entry.kind==='submodule')return result;
  const {bytes,format}=await fileInfo(mirror,entry);
  if(format)return {...result,bytes,format};
  if(bytes<=384*1024){
    const raw=await gitCommand(['cat-file','blob',entry.sha],{cwd:mirror.cwd,encoding:'buffer'});
    try{
      const source=new TextDecoder('utf-8',{fatal:true}).decode(raw);
      if(!source.includes('\0'))return {...result,bytes,source,
        format:entry.kind==='file'&&markdown.test(entry.name)?'markdown':'text'};
    }catch(error){if(error.name!=='TypeError')throw error;}
  }
  return {...result,bytes,format:'binary'};
}

export async function readMirrorBlob(cx,actor,input){
  const mirror=await mirrorAccess(cx,actor,input);
  if(!mirror.selected)throw hidden();
  const entry=await mirrorEntry(mirror,treePath(input.path));
  if(entry.kind!=='file'&&entry.kind!=='symlink')throw hidden();
  const info=await fileInfo(mirror,entry);
  if(input.inline&&!info.mime)throw hidden();
  return {...info,name:entry.name,sha:entry.sha,cwd:mirror.cwd,revision:mirror.selected.sha};
}
