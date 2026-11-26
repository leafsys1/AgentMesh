import { randomUUID } from 'node:crypto';
import { createResume } from './resume.mjs';

export const name='team-hub-session-resume';
export const inject=['agents'];

export function apply(ctx,config) {
  const resume=createResume(config,'dsh');
  const finalMessage=new WeakMap();
  const calls=new WeakMap();
  const pending=new WeakMap();
  const warnings=new WeakMap();
  ctx.on('agent/pre-step',async({agent,step,signal,messages},next)=>{
    const decision=await next();
    if(step!==1||signal.aborted||agent.session.header.parentSession||decision.kind==='reject') return decision;
    try {
      await pending.get(agent.session);
      const state=await resume.restore(agent.session.id);
      const warning=warnings.get(agent.session);
      warnings.delete(agent.session);
      // DSH publishes user/message surface events after the first pre-step.
      // Use the inputs claimed for this step before host context is appended.
      const userMessage=messages?.findLast(message=>message.source?.kind==='user');
      const prompt=userMessage?.content.filter(block=>block.type==='text').map(block=>block.text).join('\n');
      await resume.rememberDelivery(state,prompt);
      const guidance=await resume.intake(state,prompt);
      const memory=await resume.memoryContext(state,prompt);
      const text=[resume.context(state),guidance,memory,warning].filter(Boolean).join('\n');
      return {...decision,messages:[...decision.messages,{
        id:randomUUID(),role:'user',content:[{type:'text',text}],
        source:{kind:name,form:'snapshot',sections:[{name,text}]},
      }]};
    } catch {
      return decision;
    }
  });
  ctx.on('session/event',(session,event)=>{
    if(session.header.parentSession) return;
    if(event.type==='tool/call'&&['mcp__agentmesh__run_report','mcp__team_hub__run_report'].includes(event.data.name)) {
      try {
        const args=JSON.parse(event.data.arguments);
        if(args.checkpoint?.kind==='turn_end') calls.set(session,{turn:event.data.turn,id:event.data.callId,args});
      } catch {}
      return;
    }
    if(event.type==='tool/result') {
      const reported=calls.get(session);
      if(reported?.id!==event.data.callId) return;
      calls.delete(session);
      if(event.data.message.isError!==true) {
        pending.set(session,resume.noteReport(session.id,'dsh-turn:'+reported.turn,reported.args));
      }
      return;
    }
    if(event.type==='assistant/message') {
      const text=event.data.message.content.filter(block=>block.type==='text').map(block=>block.text).join('\n');
      if(!event.data.interrupted&&text) finalMessage.set(session,{turn:event.data.turn,text});
      else finalMessage.delete(session);
      return;
    }
    if(event.type!=='turn/end') return;
    const candidate=finalMessage.get(session);
    finalMessage.delete(session);
    if(event.data.reason.kind!=='completed'||candidate?.turn!==event.data.turn) return;
    const work=Promise.resolve(pending.get(session))
      .then(()=>resume.complete(session.id,'dsh-turn:'+event.data.turn,candidate.text))
      .then(result=>{if(result.warning) warnings.set(session,result.warning);})
      .catch(()=>{warnings.set(session,'本轮团队检查点尚未提交，请检查本机续传配置。');});
    pending.set(session,work);
  });
}
