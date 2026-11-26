const repositoryPattern=/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;
const shaPattern=/^[a-f0-9]{40}$/i;
const published=/(已(?:经)?(?:正常|成功)?推送|推送(?:已)?成功|已(?:经)?提交(?:到|至)\s*GitHub|\bpushed\b)/iu;
const uncertain=/(未推送|没有推送|待推送|不要登记|计划|示例|参考|\bnot pushed\b|\bexample\b|\breference\b)/iu;
const githubCommitUrl=/https:\/\/github\.com\/([a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100})\/commit\/([a-f\d]{40})(?![a-z\d_/?#-])/gi;
const timePattern=/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)/;
const time=value=>typeof value==='string'&&timePattern.test(value)&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():undefined;
const commitKey=value=>value.repository+'@'+value.sha;

export function commitEvidence(text,clean) {
  if(typeof text!=='string'||text.length>32000||!clean(text,32000)) return [];
  const found=[];
  for(const line of text.split(/\r?\n/)) {
    const prose=line.replace(githubCommitUrl,' ');
    if(!published.test(prose)||uncertain.test(prose)) continue;
    const stamp=time(prose.match(/(?:提交时间|committed_at)\s*[:：=]?\s*(\S+)/iu)?.[1]?.match(timePattern)?.[0]);
    for(const match of line.matchAll(githubCommitUrl)) {
      found.push({repository:match[1].toLowerCase(),sha:match[2].toLowerCase(),committed_at:stamp});
      if(found.length>=4) return found;
    }
  }
  return found;
}

export function typedCommits(values,clean) {
  if(!Array.isArray(values)) return [];
  return values.slice(0,6).flatMap(value=>{
    if(!value||!repositoryPattern.test(value.repository??'')||!shaPattern.test(value.sha??'')||!time(value.committed_at)) return [];
    return [{repository:value.repository.toLowerCase(),sha:value.sha.toLowerCase(),committed_at:time(value.committed_at),
      ...(clean(value.branch,160)?{branch:value.branch}:{}),...(clean(value.note,500)?{note:value.note}:{})}];
  });
}

export function unionCommits(items) {
  const entries=new Map();
  for(const item of items) {
    const key=commitKey(item);
    if(!entries.get(key)?.committed_at) entries.set(key,item);
  }
  return [...entries.values()].slice(0,6);
}

export async function resolveCommits(candidates) {
  const results=await Promise.all(candidates.map(async value=>{
    if(value.committed_at) return value;
    try {
      const url='https://api.github.com/repos/'+value.repository+'/commits/'+value.sha;
      const res=await fetch(url,{headers:{accept:'application/vnd.github+json'},redirect:'error',signal:AbortSignal.timeout(1500)});
      if(!res.ok) return null;
      const content=await res.json();
      const stamp=time(content.commit?.committer?.date);
      return content.sha===value.sha&&stamp?{...value,committed_at:stamp}:null;
    } catch {return null;}
  }));
  return {commits:results.filter(Boolean),unverified:candidates.filter((_,index)=>!results[index])};
}

export function missingCommits(values,recorded=[]) {
  const keys=new Set(recorded.map(commitKey));
  return values.filter(value=>!keys.has(commitKey(value)));
}
