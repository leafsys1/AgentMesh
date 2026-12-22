import {publishOrganizationKnowledge,withdrawOrganizationKnowledge,retainOrganizationKnowledge,recallOrganizationMemory} from './organization-knowledge.js';
import { db, one } from '../database/index.js';
import { tools } from '../contracts/index.js';
import { executeWrite, operationGet } from './journal.js';
import { artifactManage, documentSave, download, uploadAccess } from './artifacts.js';
import { browseKnowledge, searchOrganizationKnowledge, knowledgePropose, knowledgeSearch, knowledgeUpdate } from './knowledge.js';
import { answer, createResource, question, releaseReservation, reservations, reserve, taskEdit } from './admin.js';
import { reportGenerate, reportGroups, reportList, reportUpdate } from './reports.js';
import { bindingAccess, taskAccess } from './access.js';
import { hidden } from './errors.js';
import {
  orgContext, projectList, reviewSubmission, runJoin, runReport, sessionAttach, sessionDetach, sessionStatus,
  taskClaim, taskCreate, taskGet, taskHandoff, taskSearch, taskSubmit,
} from './tasks.js';
import * as tuning from './tuning.js';

async function discuss(cx,actor,input) {
  await taskAccess(cx,actor,input.task_id,{write:true,lock:true});
  await bindingAccess(cx,actor,input.binding_id,input.task_id,{lock:true});
  if(input.kind!=='answer') return question(cx,actor,input);
  const item=await one('SELECT 1 FROM questions WHERE id=$1 AND task_id=$2',[input.question_id,input.task_id],cx);
  if(!item) throw hidden();
  return answer(cx,actor,input);
}

async function listReports(cx,actor,input) {
  const reports=await reportList(cx,actor);
  if(input.report_id) {
    const report=reports.find(row=>row.id===input.report_id);
    if(!report) throw hidden();
    return {report};
  }
  return {reports:reports.map(({body,sources,...row})=>row),groups:await reportGroups(cx,actor)};
}

const handlers = {
  org_context:orgContext, project_list:projectList, task_search:taskSearch, task_get:taskGet, task_create:taskCreate,
  task_assign:(cx,actor,input)=>taskEdit(cx,actor,{...input,action:'assign'}),task_discuss:discuss,
  session_attach:sessionAttach, session_status:sessionStatus, task_claim:taskClaim, run_join:runJoin,
  run_report:runReport, document_save:documentSave, artifact_manage:artifactManage, task_submit:taskSubmit,task_review:reviewSubmission,
  document_read:(cx,actor,input)=>download(cx,actor,input.artifact_version_id,true),
  operation_get:operationGet, knowledge_search:(cx,actor,input)=>knowledgeSearch(cx,actor,{...input,dashboard:actor.source==='web'}), knowledge_propose:knowledgePropose,
  knowledge_browse:browseKnowledge,org_knowledge_search:searchOrganizationKnowledge,org_knowledge_write:publishOrganizationKnowledge,
  org_knowledge_withdraw:withdrawOrganizationKnowledge,org_memory_retain:retainOrganizationKnowledge,org_memory_recall:recallOrganizationMemory,
  session_detach:sessionDetach, task_handoff:taskHandoff,
  knowledge_publish:(cx,actor,input)=>knowledgeUpdate(cx,actor,{...input,action:'publish'}),
  report_generate:reportGenerate,report_list:listReports,report_update:reportUpdate,
  resource_register:createResource,resource_list:reservations,
  reservation_manage:(cx,actor,input)=>input.action==='reserve'?reserve(cx,actor,input):releaseReservation(cx,actor,input),
  tuning_status:(_cx,actor,input)=>input.workflow_id?tuning.getWorkflowDetail(actor,input.workflow_id):tuning.listWorkflows(actor),
  tuning_decide:async(_cx,actor,input)=>{
    const data=input.action==='dispatch_branch'
      ? await tuning.dispatchBranchFromMcp(actor,input.workflow_id,input)
      : await tuning.executeControlAction(actor,input.workflow_id,input);
    return {task_id:data.workflow?.task_id??null,data};
  },
  tuning_ask:async(_cx,actor,input)=>{const data=await tuning.executeControlAction(actor,input.workflow_id,{...input,action:'ask_branch'});return {task_id:data.workflow?.task_id??null,data};},
  tuning_answer:async(_cx,actor,input)=>{const data=await tuning.executeControlAction(actor,input.workflow_id,{...input,action:'answer_branch'});return {task_id:data.workflow?.task_id??null,data};},
  tuning_dispatch_branch:async(_cx,actor,input)=>{const data=await tuning.dispatchBranchFromMcp(actor,input.workflow_id,input);return {task_id:data.workflow?.task_id??null,data};},
  tuning_split_branch:async(_cx,actor,input)=>{const data=await tuning.splitBranchFromMcp(actor,input.workflow_id,input);return {task_id:data.workflow?.task_id??null,data};},
  tuning_terminate_branch:async(_cx,actor,input)=>{const data=await tuning.terminateBranchFromMcp(actor,input.workflow_id,input);return {task_id:data.workflow?.task_id??null,data};},
  tuning_sync_compute_env:async(_cx,actor,input)=>{const data=await tuning.syncComputeEnvFromMcp(actor,input.workflow_id,input);return {task_id:null,data};},
  tuning_report_milestone:async(_cx,actor,input)=>{
    const {workflow_id,client_request_id:_,...rest}=input;
    const data=await tuning.reportBranchMilestone(actor,workflow_id,rest);
    return {task_id:data.workflow?.task_id??null,data};
  },
  tuning_closeout_update:async(_cx,actor,input)=>{
    const {workflow_id,client_request_id:_,...rest}=input;
    const data=await tuning.executeControlAction(actor,workflow_id,{...rest,action:'update_closeout'});
    return {task_id:data.workflow?.task_id??null,data};
  },
  tuning_closeout_complete:async(_cx,actor,input)=>{
    const {workflow_id,client_request_id:_,...rest}=input;
    const data=await tuning.executeControlAction(actor,workflow_id,{...rest,action:'complete_closeout'});
    return {task_id:data.workflow?.task_id??null,data};
  },
  tuning_oversight_respond:async(_cx,actor,input)=>{
    const {workflow_id,client_request_id:_,...rest}=input;
    const data=await tuning.respondOversightFromMcp(actor,workflow_id,rest);
    return {task_id:data.workflow?.task_id??null,data};
  },
  tuning_dual_send:async(_cx,actor,input)=>{
    const {workflow_id,client_request_id:_,...rest}=input;
    const data=await tuning.sendDualPeerMessage(actor,workflow_id,rest);
    return {task_id:data.workflow?.task_id??null,data};
  },
};

export async function invoke(name,actor,body) {
  const tool=tools[name];
  const args=tool.schema.parse(body);
  const handler=handlers[name];
  let response=tool.read ? await handler(db,actor,args) : await executeWrite(actor,name,args,handler);
  if(name==='artifact_manage' || name==='operation_get') response=await uploadAccess(db,actor,response);
  return response;
}
