import {one} from '../database/index.js';
import {taskAccess} from './access.js';

export async function sourceCurrent(cx,id,generation) {
  const source=await one(`SELECT k.*, b.state AS binding_state,b.policy,m.active,c.delivery_manifest
    FROM knowledge k JOIN members m ON m.id=k.member_id
    LEFT JOIN checkpoints c ON c.id=k.checkpoint_id LEFT JOIN bindings b ON b.id=k.binding_id
    WHERE k.id=$1 AND k.generation=$2 AND k.kind='memory' AND k.state<>'withdrawn'
      AND b.state IS DISTINCT FROM 'revoked' AND NOT EXISTS(SELECT 1
        FROM artifact_versions a JOIN bindings v ON v.id=a.binding_id AND v.state='revoked'
        WHERE a.id::text IN (SELECT jsonb_array_elements_text(k.source_refs)))`,[id,generation],cx);
  if(!source?.active||(source.binding_id&&!source.policy?.allow_memory_derivation)) return null;
  try {await taskAccess(cx,{id:source.member_id},source.task_id);}
  catch(error) {if(error.status===404)return null;throw error;}
  return source;
}
