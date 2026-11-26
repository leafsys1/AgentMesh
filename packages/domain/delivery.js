import { many, one } from '../database/index.js';
import { taskAccess } from './access.js';
import { docSave } from './artifacts.js';
import { event, job, requestHash } from './journal.js';
import { recordGitCommits } from './repositories.js';

export function checkpointArchive(report) {
  return {title:('阶段记录 · '+report.stage).slice(0,160),format:'markdown',content:report.summary,source_refs:report.evidence_refs};
}

export function deliveryManifest(report,input,binding) {
  const archive=binding.policy.allow_selected_artifacts&&binding.policy.auto_archive_progress&&['progress','handoff'].includes(report.kind);
  const wiki=false;
  const execution=report.execution_context?.target?report.execution_context:null;
  const commits=input.git_commits||[];
  if(!archive&&!wiki&&!execution&&!commits.length) return null;
  return {version:1,archive:archive?checkpointArchive(report).title:null,wiki,execution,commits};
}

export function checkpointMemory(report,manifest) {
  const commits=(manifest?.commits??[]).map(row=>'https://github.com/'+row.repository+'/commit/'+row.sha+' · '+row.committed_at);
  const exec=manifest?.execution;
  const environment=exec?[exec.target,exec.container,exec.card_ids?.length?'宿主卡 '+exec.card_ids.join('、'):null,exec.evidence_dir].filter(Boolean).join(' · '):'';
  return [...commits,environment,report.user_context,report.summary].filter(Boolean).join('\n');
}

export async function scheduleDeliveryRepairs(cx) {
  const rows=await many(`SELECT c.id,k.id AS knowledge_id,k.generation
    FROM checkpoints c JOIN bindings b ON b.id=c.binding_id AND b.state='active' AND b.generation=c.binding_generation
    JOIN members m ON m.id=c.member_id AND m.active AND m.role<>'viewer'
    JOIN knowledge k ON k.checkpoint_id=c.id AND k.kind='memory' AND k.state<>'withdrawn' AND k.index_state='indexed'
    WHERE c.delivery_manifest IS NOT NULL AND c.created_at>=now()-interval '30 days'
      AND b.policy->>'allow_memory_derivation'='true'
      AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.kind='delivery_reconcile' AND j.payload->>'knowledge_id'=k.id::text
        AND (j.state IN ('pending','working','retry') OR j.created_at>now()-interval '1 hour'))
      AND (
        (c.delivery_manifest->>'archive' IS NOT NULL AND NOT EXISTS(
          SELECT 1 FROM artifact_versions av JOIN documents d ON d.id=av.document_id
            WHERE av.checkpoint_id=c.id AND d.title=c.delivery_manifest->>'archive'))
        OR (c.delivery_manifest->'execution' IS DISTINCT FROM 'null'::jsonb
          AND NULLIF(c.body->'execution_context'->>'target','') IS NULL)
        OR EXISTS(SELECT 1 FROM jsonb_array_elements(c.delivery_manifest->'commits') entry
          WHERE NOT EXISTS(SELECT 1 FROM task_git_commits g WHERE g.task_id=c.task_id AND g.binding_id=c.binding_id
            AND g.member_id=c.member_id AND g.repository=entry->>'repository' AND g.sha=entry->>'sha')))
    ORDER BY c.created_at DESC,c.id LIMIT 8`,[],cx);
  const hour=Math.floor(Date.now()/3600000);
  for(const row of rows) await job(cx,'delivery_reconcile','delivery_reconcile:'+row.id+':'+hour,{
    checkpoint_id:row.id,knowledge_id:row.knowledge_id,generation:row.generation,
  });
}

export async function restoreCheckpointDelivery(cx,queued,document) {
  const lookup=await one('SELECT task_id FROM checkpoints WHERE id=$1',[queued.checkpoint_id],cx);
  if(!lookup) return null;
  await cx.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE',[lookup.task_id]);
  const source=await one(`SELECT c.*,m.role,b.generation AS current_generation,b.policy,b.state AS binding_state,
    k.generation AS knowledge_generation
    FROM checkpoints c JOIN bindings b ON b.id=c.binding_id
    JOIN members m ON m.id=c.member_id AND m.active AND m.role<>'viewer'
    JOIN knowledge k ON k.id=$2 AND k.checkpoint_id=c.id AND k.kind='memory' AND k.state<>'withdrawn' AND k.index_state='indexed'
    WHERE c.id=$1 FOR SHARE OF b,k`,[queued.checkpoint_id,queued.knowledge_id],cx);
  if(!source?.delivery_manifest||source.binding_state!=='active'||source.binding_generation!==source.current_generation||
    source.knowledge_generation!==queued.generation||!source.policy.allow_memory_derivation||!source.use_policy.allow_memory_derivation) return null;
  const actor={id:source.member_id,role:source.role,source:'hindsight'};
  let task;
  try {task=await taskAccess(cx,actor,source.task_id,{write:true});}
  catch(error) {if([403,404].includes(error.status)) return null; throw error;}
  const metadata=document?.document_metadata;
  let manifest;
  try {manifest=JSON.parse(metadata?.agentmesh_delivery);}
  catch {return null;}
  if(document.id!==queued.knowledge_id||metadata.task_id!==source.task_id||metadata.checkpoint_id!==source.id||
    requestHash(manifest)!==requestHash(source.delivery_manifest)) return null;

  const binding={id:source.binding_id,policy:source.policy};
  const counts={commits:0,archive:0,resources:0};
  if(source.policy.allow_selected_artifacts&&source.use_policy.allow_selected_artifacts) {
    const recorded=await many('SELECT repository,sha FROM task_git_commits WHERE task_id=$1 AND member_id=$2 AND binding_id=$3',
      [task.id,actor.id,binding.id],cx);
    const known=new Set(recorded.map(row=>row.repository+'@'+row.sha));
    counts.commits=(await recordGitCommits(cx,actor,task,manifest.commits.filter(row=>!known.has(row.repository+'@'+row.sha)),binding)).length;
    if(manifest.archive&&source.policy.auto_archive_progress&&source.use_policy.auto_archive_progress&&
      !await one(`SELECT 1 FROM artifact_versions v JOIN documents d ON d.id=v.document_id
        WHERE v.checkpoint_id=$1 AND d.title=$2`,[source.id,manifest.archive],cx)) {
      const archive=checkpointArchive(source.body);
      if(archive.title===manifest.archive) {
        await docSave(cx,actor,task,binding,source.run_id,archive,source.id);
        counts.archive=1;
      }
    }
  }
  if(manifest.execution?.target&&!source.body.execution_context?.target) {
    const execution={...manifest.execution,...source.body.execution_context,target:manifest.execution.target};
    await cx.query("UPDATE checkpoints SET body=jsonb_set(body,'{execution_context}',$2::jsonb) WHERE id=$1",
      [source.id,JSON.stringify(execution)]);
    counts.resources=1;
  }
  const changed=Object.values(counts).some(Boolean);
  if(changed) await event(cx,actor,'delivery_reconciled',task.id,{checkpoint_id:source.id,knowledge_id:queued.knowledge_id,...counts},binding.id);
  return changed?counts:null;
}
