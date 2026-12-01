import { readFile } from 'node:fs/promises';
import { createResume } from './resume.mjs';

async function main() {
  const [client,configPath]=process.argv.slice(2);
  let input='';
  for await(const chunk of process.stdin) input+=chunk;
  const event=JSON.parse(input);
  const kind=event.hook_event_name??event.hookEventName;
  const id=event.session_id??event.sessionId;
  if(!['SessionStart','UserPromptSubmit','PostToolUse','Stop'].includes(kind)||!id||event.agent_id||event.agentId||
    event.interrupted||event.is_interrupt) return {};
  const resume=createResume(JSON.parse(await readFile(configPath,'utf8')),client);
  if(kind==='PostToolUse'){
    const name=event.tool_name??event.toolName??'';
    if(/(^|[._-])(agentmesh|team_hub)[._-]+run_report$/.test(name)) {
      await resume.noteReport(id,event.turn_id??event.turnId,event.tool_input??event.toolInput);
    }
    return {};
  }
  if(kind==='Stop'){
    const reviewRecovery=client==='codex'&&!(event.stop_hook_active??event.stopHookActive);
    const result=await resume.complete(id,event.turn_id??event.turnId,event.last_assistant_message??event.lastAssistantMessage,{reviewRecovery});
    if(result.review) return {decision:'block',reason:result.review};
    return result.warning?{systemMessage:result.warning}:{};
  }
  // Plain text is also supported by both hosts here, but structured output keeps
  // the event attribution explicit and exposes no input prompt or transcript.
  const state=await (kind==='UserPromptSubmit'&&client==='zcode'?resume.begin(id):resume.restore(id));
  if(client==='codex'&&kind==='SessionStart'&&['resume','compact'].includes(event.source)) await resume.armRecovery(state);
  if(kind==='UserPromptSubmit')await resume.rememberDelivery(state,event.prompt,event.turn_id??event.turnId);
  const guidance=kind==='UserPromptSubmit'?await resume.intake(state,event.prompt):'';
  const memory=kind==='UserPromptSubmit'?await resume.memoryContext(state,event.prompt):'';
  return {hookSpecificOutput:{hookEventName:kind,additionalContext:[resume.context(state),guidance,memory].filter(Boolean).join('\n')}};
}
try {console.log(JSON.stringify(await main()));}
catch {console.log(JSON.stringify({systemMessage:'团队工作台会话续传暂不可用，请检查本机适配配置。'}));}
