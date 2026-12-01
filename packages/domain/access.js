import { many, one } from '../database/index.js';
import { ensure, forbid, hidden } from './errors.js';

// Priority is deterministic when explicit and group grants overlap.
export const projectRoles = `SELECT project_id,max(rank) AS rank FROM (
  SELECT p.id AS project_id,4 AS rank FROM projects p WHERE p.owner_id=$1
  UNION ALL
  SELECT project_id,CASE role WHEN 'maintainer' THEN 4 WHEN 'reviewer' THEN 3 WHEN 'contributor' THEN 2 ELSE 1 END
  FROM project_members WHERE member_id=$1
  UNION ALL
  SELECT pg.project_id,CASE pg.role WHEN 'maintainer' THEN 4 WHEN 'reviewer' THEN 3 WHEN 'contributor' THEN 2 ELSE 1 END
  FROM project_groups pg JOIN groups g ON g.id=pg.group_id
  WHERE g.all_members OR EXISTS(SELECT 1 FROM group_members gm WHERE gm.group_id=g.id AND gm.member_id=$1)
) rights GROUP BY project_id`;

export const visibleTask = `(t.visibility='project' OR t.owner_id=$1 OR
  (t.visibility='restricted' AND (t.assignee_id=$1 OR t.reviewer_id=$1 OR EXISTS (
    SELECT 1 FROM task_grants tg WHERE tg.task_id=t.id AND tg.member_id=$1))))`;

export const taskVisibleToGroup=group=>`(t.visibility='project' AND EXISTS (
  SELECT 1 FROM project_groups pg JOIN groups g ON g.id=pg.group_id
  WHERE pg.project_id=t.project_id AND (pg.group_id=${group} OR g.all_members)))`;

export const memberOfGroup=(group,actor)=>`(${group}.all_members OR EXISTS(
  SELECT 1 FROM group_members gm WHERE gm.group_id=${group}.id AND gm.member_id=${actor}))`;

export const organizationKnowledge=`(k.kind IN ('wiki','retrospective') AND k.state='published')`;

export function publicationGroups(cx,actor) {
  return many(`SELECT g.id,g.name,g.all_members FROM groups g
    WHERE ${memberOfGroup('g','$1')} ORDER BY g.all_members,g.name`,[actor.id],cx);
}

export const displayStatus = `(SELECT left(COALESCE(c.body->'display_zh'->>'summary',c.body->>'summary'),180) FROM checkpoints c
  JOIN bindings b ON b.id=c.binding_id AND b.state<>'revoked'
  WHERE c.task_id=t.id ORDER BY c.created_at DESC,c.id DESC LIMIT 1)`;

export function credentialFree(value) {
  if (typeof value !== 'string') return value;
  ensure(!/(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|hub_[a-zA-Z0-9_-]{32,})|\bBearer\s+[a-zA-Z0-9._~+/-]{15,}|(?:api[_ ]?key|password|密码|密钥)\s*[:=：]\s*["']?[^\s"']{8,})/iu.test(value),
    'SUSPECTED_CREDENTIAL','文本中包含疑似凭据。请移除后重新提交。',400);
  return value;
}

export async function actorCurrent(cx, actor, lock = false) {
  const member = await one('SELECT id,name,role FROM members WHERE id=$1 AND active' + (lock ? ' FOR SHARE' : ''), [actor.id], cx);
  if (!member) throw new Error('Actor no longer active');
  return { ...actor, ...member };
}

export function mayWrite(actor, rank) {
  if (actor.role === 'viewer' || Number(rank) < 2) throw forbid();
}

export async function projects(cx, actor) {
  return many(`SELECT p.id,p.name,p.goal,p.owner_id,p.personal,p.version,a.rank
    FROM projects p JOIN (${projectRoles}) a ON a.project_id=p.id WHERE NOT p.personal ORDER BY p.created_at,p.id`,[actor.id],cx);
}

export async function project(cx, actor, projectId, write = false) {
  const found = await one(`SELECT p.*,a.rank FROM projects p JOIN (${projectRoles}) a ON a.project_id=p.id WHERE p.id=$2`,[actor.id,projectId],cx);
  if (!found) throw hidden();
  if (write) mayWrite(actor,found.rank);
  return found;
}

export async function taskAccess(cx, actor, taskId, {write=false,lock=false} = {}) {
  const row = await one(`SELECT t.*,p.name AS project_name,
    CASE WHEN origin.personal AND t.owner_id=$1 THEN 4 ELSE a.rank END AS rank,
    (p.personal OR COALESCE(origin.personal,false)) AS personal
    FROM tasks t JOIN projects p ON p.id=t.project_id JOIN (${projectRoles}) a ON a.project_id=p.id
    LEFT JOIN projects origin ON origin.id=t.legacy_private_project_id
    WHERE t.id=$2 AND ${visibleTask}${lock ? ' FOR UPDATE OF t' : ''}`,[actor.id,taskId],cx);
  if (!row) throw hidden();
  if (write) mayWrite(actor,row.rank);
  return row;
}

export async function bindingAccess(cx, actor, bindingId, taskId, {active=true,lock=false}={}) {
  const binding = await one(`SELECT * FROM bindings WHERE id=$1 AND member_id=$2 AND ($3::uuid IS NULL OR task_id=$3)
    ${lock ? 'FOR UPDATE' : ''}`,[bindingId,actor.id,taskId ?? null],cx);
  if (!binding) throw hidden();
  if (active) ensure(binding.state === 'active', binding.state === 'revoked' ? 'CONSENT_REVOKED' : 'CONSENT_REQUIRED','该关联已停止上报或撤回');
  return binding;
}
