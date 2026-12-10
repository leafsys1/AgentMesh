import { many, one } from '../database/index.js';
import { credentialFree, project, projectRoles, taskAccess, visibleTask } from './access.js';
import { ensure, forbid, hidden } from './errors.js';
import { event } from './journal.js';
import { githubMonitorConfigured } from './github-monitor.js';

const repositoryUrl = repository => 'https://github.com/'+repository;
const commitView = row => ({...row, url:repositoryUrl(row.repository)+'/commit/'+row.sha});
const isAdmin=actor=>['admin','owner'].includes(actor.role);

function gitSharing(actor,input){
  if((input.share_git_metadata!==undefined||input.share_mirror!==undefined)&&!isAdmin(actor))throw forbid();
  return [input.share_git_metadata??null,input.share_mirror??null];
}

export async function recordGitCommits(cx,actor,task,entries,binding=null) {
  const results=[];
  for(const entry of entries??[]) {
    const row=await one(`INSERT INTO task_git_commits(task_id,member_id,binding_id,repository,sha,branch,committed_at,note,source)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(task_id,member_id,binding_id,repository,sha) WHERE withdrawn_at IS NULL DO NOTHING
      RETURNING id,repository,sha,branch,committed_at,note,source,created_at`,
    [task.id,actor.id,binding?.id??null,entry.repository,entry.sha,credentialFree(entry.branch)??null,
      entry.committed_at,credentialFree(entry.note)??'',actor.source],cx);
    if(row) {
      await event(cx,actor,'git_commit_recorded',task.id,{commit_id:row.id},binding?.id);
      results.push(commitView(row));
    }
  }
  return results;
}

export async function recordTaskCommit(cx,actor,input) {
  const task=await taskAccess(cx,actor,input.task_id,{write:true,lock:true});
  return {task_id:task.id,data:{commits:await recordGitCommits(cx,actor,task,[input.commit])}};
}

export async function withdrawTaskCommit(cx,actor,input) {
  const row=await one('SELECT task_id,member_id FROM task_git_commits WHERE id=$1 AND withdrawn_at IS NULL',[input.commit_id],cx);
  if(!row) throw hidden();
  const task=await taskAccess(cx,actor,row.task_id,{write:true,lock:true});
  if(row.member_id!==actor.id&&task.rank<4) throw forbid();
  const withdrawn=await one('UPDATE task_git_commits SET withdrawn_at=now() WHERE id=$1 AND withdrawn_at IS NULL RETURNING id',[input.commit_id],cx);
  if(!withdrawn) throw hidden();
  await event(cx,actor,'git_commit_withdrawn',task.id,{commit_id:withdrawn.id});
  return {task_id:task.id,data:{id:withdrawn.id}};
}

export async function taskGitCommits(cx,taskId) {
  const commits=await many(`SELECT g.id,g.repository,g.sha,g.branch,g.committed_at,g.created_at,g.note,g.source,g.member_id,m.name AS member_name
    FROM task_git_commits g JOIN members m ON m.id=g.member_id LEFT JOIN bindings b ON b.id=g.binding_id
    WHERE g.task_id=$1 AND g.withdrawn_at IS NULL AND b.state IS DISTINCT FROM 'revoked'
    ORDER BY g.committed_at DESC,g.created_at DESC,g.id DESC LIMIT 80`,[taskId],cx);
  return commits.map(commitView);
}

// 删除登记错的仓库：部门级/项目级登记与抓取缓存清掉，同时把该仓库下的提交记录归档
// （withdrawn_at 软删除），否则看板仍会把“只在提交里出现过”的仓库列出来。
export async function deleteRepository(cx,actor,input) {
  ensure(actor.role==='owner','FORBIDDEN','只有组织所有者可以删除仓库',403);
  const org=await cx.query('DELETE FROM organization_repositories WHERE repository=$1 RETURNING repository',[input.repository]);
  const project=await cx.query('DELETE FROM project_repositories WHERE repository=$1 RETURNING project_id',[input.repository]);
  const commits=await cx.query(`UPDATE task_git_commits SET withdrawn_at=now()
    WHERE repository=$1 AND withdrawn_at IS NULL RETURNING id`,[input.repository]);
  await cx.query('DELETE FROM github_feed_items WHERE repository=$1',[input.repository]);
  await cx.query('DELETE FROM github_feed_state WHERE repository=$1',[input.repository]);
  const scopes=org.rowCount+project.rowCount;
  ensure(scopes||commits.rowCount,'NOT_FOUND_OR_NOT_VISIBLE','未找到该仓库登记或提交记录',404);
  return {data:{deleted:input.repository,scopes,commits:commits.rowCount}};
}

// 谁接收仓库 PR/Issue 评论通知。读所有人可见，改只有 owner/admin。
export async function repositoryWatch(cx,actor) {
  const rows=await many('SELECT w.member_id,m.name FROM repository_watch w JOIN members m ON m.id=w.member_id ORDER BY m.name',[],cx);
  return {watchers:rows.map(row=>({member_id:row.member_id,name:row.name}))};
}

export async function setRepositoryWatch(cx,actor,input) {
  ensure(['owner','admin'].includes(actor.role),'FORBIDDEN','只有管理员可以修改通知设置',403);
  const ids=[...new Set(input.member_ids)];
  if(ids.length) {
    const known=await many('SELECT id FROM members WHERE id=ANY($1::text[]) AND active',[ids],cx);
    ensure(known.length===ids.length,'NOT_FOUND_OR_NOT_VISIBLE','有成员不存在或已停用',404);
  }
  await cx.query('DELETE FROM repository_watch WHERE NOT (member_id=ANY($1::text[]))',[ids],cx);
  if(ids.length) await cx.query(`INSERT INTO repository_watch(member_id)
    SELECT unnest($1::text[]) ON CONFLICT(member_id) DO NOTHING`,[ids],cx);
  return {data:{member_ids:ids}};
}

// 评论通知只发给“订阅了、并且登记过这个仓库”的成员。
async function repositoryWatchers(cx,repository) {
  return many(`SELECT DISTINCT w.member_id FROM repository_watch w WHERE EXISTS(
      SELECT 1 FROM organization_repositories r WHERE r.repository=$1 AND r.member_id=w.member_id
      UNION ALL SELECT 1 FROM project_repositories p WHERE p.repository=$1 AND p.member_id=w.member_id)`,[repository],cx);
}

export {repositoryWatchers};

export async function repositorySave(cx,actor,input) {
  const access=await project(cx,actor,input.project_id,true);
  if(access.rank<4) throw forbid();
  const values=[access.id,input.repository,credentialFree(input.label),credentialFree(input.notes),actor.id,...gitSharing(actor,input)];
  const row=input.expected_version===undefined
    ? await one(`INSERT INTO project_repositories(project_id,repository,label,notes,member_id,share_git_metadata,share_mirror)
      VALUES($1,$2,$3,$4,$5,COALESCE($6,false),COALESCE($7,false))
      ON CONFLICT DO NOTHING RETURNING *`,values,cx)
    : await one(`UPDATE project_repositories SET label=$3,notes=$4,member_id=$5,share_git_metadata=COALESCE($6,share_git_metadata),
      share_mirror=COALESCE($7,share_mirror),
      version=version+1,updated_at=now() WHERE project_id=$1 AND repository=$2 AND version=$8 RETURNING *`,[...values,input.expected_version],cx);
  ensure(row,'VERSION_CONFLICT','仓库已存在或已更新，请刷新后继续',409);
  return {data:{repository:{...row,url:repositoryUrl(row.repository)}}};
}

export async function repositoryGeneral(cx,actor,input) {
  // 新增部门仓库是管理动作；具体项目仍由项目成员在项目里登记。
  if(input.expected_version===undefined&&!['owner','admin'].includes(actor.role))
    ensure(false,'FORBIDDEN','只有管理员可以登记新仓库',403);
  if(actor.role==='viewer') throw forbid();
  const label=credentialFree(input.label||input.repository),notes=credentialFree(input.notes);
  const share=gitSharing(actor,input);
  if(input.project_id) {
    const access=await project(cx,actor,input.project_id,true);
    if(access.personal) throw forbid();
    const inserted=await one(`INSERT INTO project_repositories(project_id,repository,label,notes,member_id,general,share_git_metadata,share_mirror)
      VALUES($1,$2,$3,$4,$5,true,COALESCE($6,false),COALESCE($7,false)) ON CONFLICT DO NOTHING RETURNING *`,
    [access.id,input.repository,label,notes,actor.id,...share],cx);
    const saved=inserted??await one('SELECT * FROM project_repositories WHERE project_id=$1 AND repository=$2',[access.id,input.repository],cx);
    return {data:{repository:{...saved,url:repositoryUrl(saved.repository)}}};
  }
  const values=[input.repository,label,notes,actor.id];
  let row;
  if(input.expected_version!==undefined) {
    const current=await one('SELECT member_id FROM organization_repositories WHERE repository=$1',[input.repository],cx);
    if(!current) throw hidden();
    if(current.member_id!==actor.id&&!isAdmin(actor)) throw forbid();
    row=await one(`UPDATE organization_repositories SET label=$2,notes=$3,share_git_metadata=COALESCE($4,share_git_metadata),
      share_mirror=COALESCE($5,share_mirror),
      version=version+1,updated_at=now() WHERE repository=$1 AND version=$6 RETURNING *`,[...values.slice(0,3),...share,input.expected_version],cx);
    ensure(row,'VERSION_CONFLICT','仓库已更新，请刷新后继续',409);
  } else {
    row=await one(`INSERT INTO organization_repositories(repository,label,notes,member_id,share_git_metadata,share_mirror)
      VALUES($1,$2,$3,$4,COALESCE($5,false),COALESCE($6,false)) ON CONFLICT DO NOTHING RETURNING *`,[...values,...share],cx);
    row??=await one('SELECT * FROM organization_repositories WHERE repository=$1',[input.repository],cx);
  }
  return {data:{repository:{...row,general:true,project_id:null,url:repositoryUrl(row.repository)}}};
}

export async function saveReadmeBranch(cx,actor,input) {
  if(actor.role==='viewer')throw forbid();
  const scope=input.project_id?await project(cx,actor,input.project_id,true):null;
  const table=scope?'project_repositories':'organization_repositories';
  const params=scope?[input.repository,scope.id]:[input.repository];
  const where='repository=$1'+(scope?' AND project_id=$2':'');
  const registration=await one(`SELECT member_id,version FROM ${table} WHERE ${where} FOR UPDATE`,params,cx);
  if(!registration)throw hidden();
  if(scope?scope.rank<4:registration.member_id!==actor.id&&!isAdmin(actor))throw forbid();
  const sync=await one("SELECT is_public,state,snapshot->'branches' AS branches FROM repository_git_sync WHERE repository=$1",
    [input.repository],cx);
  if(!sync?.is_public&&!isAdmin(actor))throw forbid();
  ensure(registration.version===input.expected_version,'VERSION_CONFLICT','仓库设置已更新，请刷新后继续',409);
  ensure(input.branch===null||sync?.state==='ready'&&sync.branches?.some(branch=>branch.name===input.branch),
    'BRANCH_NOT_AVAILABLE','分支当前不可用，请等待仓库同步后重试',409);
  const saved=await one(`UPDATE ${table} SET readme_branch=$${params.length+1},version=version+1,updated_at=now()
    WHERE ${where} RETURNING readme_branch,version`,[...params,input.branch],cx);
  return {data:{repository:saved}};
}

export async function repositoryBoard(cx,actor,{project_id,repository,query,member_id,cursor}) {
  const filter=query??'';
  const params=[actor.id,project_id??null,repository??null,member_id??null,filter,cursor??0];
  const visibleCommits=`FROM task_git_commits g JOIN tasks t ON t.id=g.task_id JOIN rights a ON a.project_id=t.project_id
    JOIN members m ON m.id=g.member_id LEFT JOIN bindings b ON b.id=g.binding_id
    WHERE g.withdrawn_at IS NULL AND b.state IS DISTINCT FROM 'revoked' AND ${visibleTask}
      AND ($2::uuid IS NULL OR t.project_id=$2) AND ($3::text IS NULL OR g.repository=$3) AND ($4::text IS NULL OR g.member_id=$4)`;
  const rows=await many(`WITH rights AS (${projectRoles}), visible_commits AS (
    SELECT g.*,t.title AS task_title,t.number AS task_number,m.name AS member_name ${visibleCommits}
  ), project_catalog AS (
    SELECT DISTINCT ON (r.repository) r.*,a.rank,p.name AS project_name,
      bool_or(r.share_git_metadata) OVER(PARTITION BY r.repository) AS visible_git_shared,
      bool_or(r.share_mirror) OVER(PARTITION BY r.repository) AS visible_mirror_shared FROM project_repositories r
    JOIN rights a ON a.project_id=r.project_id JOIN projects p ON p.id=r.project_id
    WHERE ($2::uuid IS NULL OR r.project_id=$2) AND ($3::text IS NULL OR r.repository=$3)
    ORDER BY r.repository,r.updated_at DESC,r.project_id
  ), public_catalog AS (
    SELECT * FROM organization_repositories r WHERE $2::uuid IS NULL AND ($3::text IS NULL OR r.repository=$3)
  ), catalog AS (
    SELECT repository FROM visible_commits UNION SELECT repository FROM project_catalog UNION SELECT repository FROM public_catalog
  ), activity AS (
    SELECT v.*,count(*) OVER(PARTITION BY v.repository)::int AS commit_count,
      row_number() OVER(PARTITION BY v.repository ORDER BY v.committed_at DESC,v.created_at DESC,v.id DESC) AS position
    FROM visible_commits v
  ) SELECT c.repository,CASE WHEN o.repository IS NULL THEN p.project_id END AS project_id,
    CASE WHEN o.repository IS NULL THEN p.project_name END AS project_name,
    COALESCE(o.label,p.label,c.repository) AS label,COALESCE(o.notes,p.notes) AS notes,
    COALESCE(o.version,p.version) AS version,o.repository IS NOT NULL AS general,p.rank,
    CASE WHEN o.repository IS NOT NULL THEN ($7::boolean OR o.member_id=$1) ELSE COALESCE(p.rank>=4,false) END AS can_edit,
    CASE WHEN o.repository IS NOT NULL THEN ($7::boolean OR o.member_id=$1) ELSE COALESCE(p.rank>=4,false) END
      AND ($7::boolean OR COALESCE(s.is_public,false)) AS can_set_readme,
    pref.selected AS readme_branch,
    COALESCE(o.share_git_metadata,p.share_git_metadata,false) AS share_git_metadata,
    COALESCE(o.share_mirror,p.share_mirror,false) AS share_mirror,
    COALESCE(s.state='ready' AND s.mirror->>'signature'=s.signature AND (
      s.is_public OR $7::boolean OR COALESCE(o.share_mirror,false) OR COALESCE(p.visible_mirror_shared,false)
    ),false) AS can_browse_mirror,
    CASE WHEN COALESCE(o.version,p.version) IS NOT NULL THEN jsonb_build_object(
      'state',CASE WHEN s.state='ready' AND git.snapshot IS NULL THEN 'private' ELSE COALESCE(s.state,'pending') END,
      'checked_at',s.checked_at,'synced_at',s.synced_at,
      'latest',CASE WHEN git.snapshot->'commits'->0 IS NOT NULL THEN jsonb_build_object(
        'sha',git.snapshot->'commits'->0->'sha','subject',git.snapshot->'commits'->0->'subject',
        'author',git.snapshot->'commits'->0->'author','committed_at',git.snapshot->'commits'->0->'committed_at')
      END,'branch_count',jsonb_array_length(git.snapshot->'branches'),
      'snapshot',CASE WHEN $3::text IS NOT NULL THEN git.snapshot END,
      'readme',CASE WHEN readme.branch IS NOT NULL THEN jsonb_build_object(
        'branch',readme.branch,'path',location.entry->>'path',
        'markdown',s.readmes->'sources'->>(location.entry->>'blob'),
        'scanned',COALESCE((s.readmes->'branches') ? readme.branch,false),
        'sha',(SELECT value->>'sha' FROM jsonb_array_elements(s.snapshot->'branches')
          WHERE value->>'name'=readme.branch LIMIT 1)
      ) END
    ) END AS github,
    COALESCE(v.commit_count,0) AS commit_count,jsonb_build_object('id',v.id,'sha',v.sha,'branch',v.branch,'committed_at',v.committed_at,
      'task_id',v.task_id,'task_title',v.task_title,'task_number',v.task_number,'member_id',v.member_id,'member_name',v.member_name) AS latest
    FROM catalog c LEFT JOIN public_catalog o ON o.repository=c.repository LEFT JOIN project_catalog p ON p.repository=c.repository
    LEFT JOIN activity v ON v.repository=c.repository AND v.position=1
    LEFT JOIN repository_git_sync s ON s.repository=c.repository AND COALESCE(o.version,p.version) IS NOT NULL
    LEFT JOIN LATERAL (SELECT s.snapshot WHERE s.state<>'restricted' AND (
      s.is_public OR $7::boolean OR COALESCE(o.share_git_metadata,false) OR COALESCE(p.visible_git_shared,false)
    )) git ON true
    LEFT JOIN LATERAL (SELECT CASE WHEN o.repository IS NOT NULL THEN o.readme_branch ELSE p.readme_branch END AS selected) pref ON true
    LEFT JOIN LATERAL (SELECT COALESCE(pref.selected,s.snapshot->>'default_branch') AS branch
      WHERE $3::text IS NOT NULL AND s.state<>'restricted' AND s.readmes->>'signature'=s.signature
      AND (s.is_public OR $7::boolean OR pref.selected IS NOT NULL)) readme ON true
    LEFT JOIN LATERAL (SELECT s.readmes->'branches'->readme.branch AS entry) location ON true
    WHERE (v.id IS NOT NULL OR ($4::text IS NULL AND COALESCE(o.version,p.version) IS NOT NULL))
      AND (strpos(c.repository,lower($5))>0 OR strpos(lower(COALESCE(o.label,p.label,'')),lower($5))>0
        OR EXISTS(SELECT 1 FROM visible_commits vc WHERE vc.repository=c.repository
          AND (strpos(lower(vc.task_title),lower($5))>0 OR strpos(lower(vc.member_name),lower($5))>0)))
    ORDER BY GREATEST(v.committed_at,(git.snapshot->'commits'->0->>'committed_at')::timestamptz) DESC NULLS LAST,c.repository LIMIT 81 OFFSET $6`,
  [...params,isAdmin(actor)],cx);
  const repositories=rows.slice(0,80).map(row=>({...row,url:repositoryUrl(row.repository),
    latest:row.latest.id?commitView({...row.latest,repository:row.repository}):null}));
  const history=repository?await many(`WITH rights AS (${projectRoles})
    SELECT g.id,g.repository,g.sha,g.branch,g.committed_at,g.created_at,g.note,g.source,g.member_id,
    m.name AS member_name,t.id AS task_id,t.title AS task_title,t.number AS task_number ${visibleCommits}
    ORDER BY g.committed_at DESC,g.created_at DESC,g.id DESC LIMIT 100`,params.slice(0,4),cx):[];
  return {repositories,history:history.map(commitView),github_configured:githubMonitorConfigured(),next_cursor:rows.length>80?(cursor??0)+80:null};
}
