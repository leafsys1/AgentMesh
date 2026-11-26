import {json,one} from '../database/index.js';
import path from 'node:path';
import {readGitHub} from './github-reader.js';

const registered=`SELECT repository,member_id,share_git_metadata,share_mirror,readme_branch FROM organization_repositories
  UNION ALL SELECT repository,member_id,share_git_metadata,share_mirror,readme_branch FROM project_repositories`;

export const githubMonitorConfigured=()=>Boolean(process.env.HUB_GITHUB_SYNC_DIR);
export const githubMirrorsDirectory=()=>process.env.HUB_GITHUB_MIRROR_DIR||path.resolve(process.env.HUB_GITHUB_SYNC_DIR,'../repositories');

export function scheduleGitHubSync(cx){
  if(!githubMonitorConfigured())return;
  return cx.query(`WITH registered AS (${registered})
    INSERT INTO jobs(kind,dedupe,payload)
    SELECT 'github_sync','github_sync:'||r.repository,
      jsonb_build_object('repository',r.repository)
    FROM (SELECT DISTINCT repository FROM registered) r LEFT JOIN repository_git_sync s ON s.repository=r.repository
    WHERE s.checked_at IS NULL OR s.checked_at<=now()-interval '1 hour'
      OR (s.state='ready' AND (s.readmes IS NULL OR s.mirror IS NULL))
    ON CONFLICT(dedupe) DO UPDATE SET state='pending',attempts=0,run_after=now(),
      locked_until=NULL,error=NULL,finished_at=NULL WHERE jobs.state IN ('done','failed','skipped')`);
}

export async function syncGitHub(cx,repository,signal,read=readGitHub){
  if(!githubMonitorConfigured())return {state:'skipped'};
  const current=await one(`WITH registered AS (${registered})
    SELECT COALESCE(bool_or(r.share_git_metadata OR r.share_mirror OR (m.active AND m.role IN ('owner','admin'))),false) AS allow_private,
      array_agg(DISTINCT r.readme_branch) FILTER (WHERE r.readme_branch IS NOT NULL) AS featured,
      s.signature,s.snapshot,s.readmes,s.mirror FROM registered r JOIN members m ON m.id=r.member_id
    LEFT JOIN repository_git_sync s ON s.repository=r.repository WHERE r.repository=$1
    GROUP BY s.signature,s.snapshot,s.readmes,s.mirror`,[repository],cx);
  if(!current)return {state:'skipped'};
  let result;
  try {
    result=await read(repository,{root:githubMirrorsDirectory(),identity:process.env.HUB_GITHUB_SSH_IDENTITY,
      allowPrivate:current.allow_private,previous:current,featured:current.featured||[],signal});
  } catch(error) {
    if(signal?.aborted)return {state:'retry',delay:5};
    result={state:'error'};
  }
  await cx.query(`INSERT INTO repository_git_sync(repository,state,is_public,synced_at,signature,snapshot,readmes,mirror)
    VALUES($1,$2,$3,CASE WHEN $2='ready' THEN now() END,$4,$5,$6,$7)
    ON CONFLICT(repository) DO UPDATE SET checked_at=now(),state=excluded.state,is_public=excluded.is_public,
      synced_at=COALESCE(excluded.synced_at,repository_git_sync.synced_at),
      signature=COALESCE(excluded.signature,repository_git_sync.signature),
      snapshot=COALESCE(excluded.snapshot,repository_git_sync.snapshot),
      readmes=COALESCE(excluded.readmes,repository_git_sync.readmes),
      mirror=COALESCE(excluded.mirror,repository_git_sync.mirror)`,
    [repository,result.state,result.isPublic===true,result.signature??null,result.snapshot?json(result.snapshot):null,
      result.readmes?json(result.readmes):null,result.mirror?json(result.mirror):null]);
  return {state:result.state==='ready'?'done':'failed',...(result.state!=='ready'&&{error:result.state==='restricted'?'GITHUB_ACCESS':'GITHUB_READ_FAILED'})};
}
