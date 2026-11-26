import {json,one,transaction} from '../database/index.js';
import {job} from './journal.js';
import {localizeCheckpoint} from '../knowledge/daily-compilation.js';

const han=/\p{Script=Han}/u;
export const checkpointBody=alias=>`(${alias}.body-'display_zh'||COALESCE(${alias}.body->'display_zh','{}'::jsonb))`;

export async function queueCheckpointLocalization(cx,task,binding,checkpoint,body) {
  if(!((han.test(task.title)||han.test(task.goal))&&(!han.test(body.stage)||!han.test(body.summary))&&binding.policy.allow_report_derivation))return false;
  await job(cx,'checkpoint_localize','checkpoint_localize:'+checkpoint.id,{checkpoint_id:checkpoint.id});
  return true;
}

const sourceFilter=`c.id=$1 AND c.body->'display_zh' IS NULL AND b.state='active'
  AND b.generation=c.binding_generation AND c.use_policy->>'allow_report_derivation'='true'
  AND b.policy->>'allow_report_derivation'='true'`;

export async function localizeCheckpointJob(db,work) {
  const source=await one(`SELECT c.body FROM checkpoints c JOIN bindings b ON b.id=c.binding_id WHERE ${sourceFilter}`,
    [work.payload.checkpoint_id],db);
  if(!source)return {state:'skipped'};
  let translation;
  try {translation=await localizeCheckpoint(source.body);}
  catch(error) {
    if(work.attempts>=3)return {state:'failed',error:error.code||'HERMES_GENERATION_FAILED'};
    throw error;
  }
  const applied=await transaction(async cx=>{
    const id=work.payload.checkpoint_id;
    const authorized=await one(`SELECT b.id FROM checkpoints c JOIN bindings b ON b.id=c.binding_id
      WHERE ${sourceFilter} FOR SHARE OF b`,[id],cx);
    if(!authorized)return null;
    return one(`UPDATE checkpoints c SET body=c.body||jsonb_build_object('display_zh',$2::jsonb)
      FROM jobs j WHERE c.id=$1 AND c.body->'display_zh' IS NULL
      AND j.id=$3 AND j.state='working' AND j.attempts=$4 RETURNING c.id`,[id,json(translation),work.id,work.attempts],cx);
  });
  return {state:applied?'done':'skipped'};
}
