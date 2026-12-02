import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { taskSummaryTemplate, tools, workflow } from '../contracts/index.js';
import { invoke } from '../domain/service.js';
import { errorBody } from '../domain/errors.js';
import { auditFailure } from '../domain/journal.js';
import { captureMcpResult } from './activity.js';
import { issueClientSession } from './client-session.js';
import { observeRecall } from '../knowledge/activity.js';
import manifest from '../../package.json' with { type:'json' };

export const serverVersion=manifest.version;
export const envelope = {
  schema_version:z.literal(1), request_id:z.string(), server_time:z.string(), data:z.record(z.string(),z.unknown()),
};
export function responseEnvelope(id,data) {
  return {schema_version:1,request_id:id,server_time:new Date().toISOString(),data};
}

function makeServer(actor,request) {
  const requestId=request.id;
  const server=new McpServer({name:'agentmesh',title:'AgentMesh',version:serverVersion},{instructions:workflow});
  for(const [name,tool] of Object.entries(tools)) {
    server.registerTool(name,{
      description:tool.desc,inputSchema:tool.schema,outputSchema:envelope,
      annotations:{readOnlyHint:Boolean(tool.read),idempotentHint:true,openWorldHint:false,
        destructiveHint:name==='session_detach'||name==='org_knowledge_withdraw'},
    },async args=>{
      try {
        const run=()=>invoke(name,actor,args);
        const data=name==='knowledge_search'?await observeRecall({actor,requestId,channel:'mcp',taskId:args.task_id,
          client:{name:request.mcpActivity?.clientName,version:request.mcpActivity?.clientVersion}},run):await run();
        const value=responseEnvelope(requestId,data);
        return {structuredContent:value,content:[{type:'text',text:JSON.stringify(value)}]};
      } catch(error) {
        const {body}=errorBody(error);
        await auditFailure(actor,name,body.code);
        if(body.code==='INTERNAL_ERROR') console.error('MCP operation failed',name,error.code||error.name);
        return {isError:true,content:[{type:'text',text:JSON.stringify({...responseEnvelope(requestId,{}),error:body})}]};
      }
    });
  }
  server.registerResource('workflow','hub://workflow/1.1',{title:'团队协作工作流',mimeType:'text/plain'},uri=>({
    contents:[{uri:uri.toString(),text:workflow}],
  }));
  server.registerResource('task-summary-template',taskSummaryTemplate.uri,{title:'团队任务总结模板',mimeType:'text/markdown'},uri=>({
    contents:[{uri:uri.toString(),mimeType:'text/markdown',text:taskSummaryTemplate.text}],
  }));
  server.registerPrompt('organization_work',{title:'接入团队工作'},()=>({messages:[{role:'user',content:{type:'text',
    text:'按用户要求先查询授权项目或任务。新建团队任务先用 project_list，按名称选择。有缺项时一次发出整组原生问答。明确创建、认领或接手时，直接用对应工具建立标准工作关联。'}}]}));
  return server;
}

export async function handleMcp(actor,request,reply) {
  // The stateless server only sends events in response to POST requests.
  if (request.method==='GET' && request.headers.accept?.includes('text/event-stream')) {
    return reply.code(405).header('allow','POST, DELETE').send({
      jsonrpc:'2.0',id:null,error:{code:-32000,message:'Standalone event streams are not supported'},
    });
  }
  const server=makeServer(actor,request);
  const transport=new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
  try {
    await server.connect(transport);
    const requestUrl=new URL('/mcp','http://localhost');
    const headers=new Headers();
    for (const [key,value] of Object.entries(request.headers)) {
      if(value!==undefined&&!['content-length','transfer-encoding','authorization','cookie'].includes(key)) headers.set(key,String(value));
    }
    const method=request.method;
    const streamRequest=new Request(requestUrl,{method,headers,
      ...(method==='POST'?{body:JSON.stringify(request.body||{})}:{})});
    const response=await transport.handleRequest(streamRequest,{parsedBody:request.body});
    reply.code(response.status);
    response.headers.forEach((value,key)=>reply.header(key,value));
    const responseBody=response.body?Buffer.from(await response.arrayBuffer()):undefined;
    captureMcpResult(request.mcpActivity,response.status,responseBody);
    const clientSession=issueClientSession(request.mcpActivity);
    if(clientSession) reply.header('mcp-session-id',clientSession);
    return reply.send(responseBody);
  } finally {
    await server.close();
  }
}
