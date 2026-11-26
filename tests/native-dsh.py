"""DSH headless compatibility with the installed harness and a local model fixture."""
import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from uuid import uuid4

token = sys.stdin.readline().strip()
assert token.startswith("hub_")
runtime = Path(os.environ["HUB_TEST_DSH_BIN"]).absolute()
workspace = Path(".run/dsh-native").absolute()
workspace.mkdir(parents=True, exist_ok=True)
mcp = os.environ.get("HUB_NATIVE_MCP_URL", "http://127.0.0.1:18889/mcp")
patch = workspace / "native-plugin.yml"
patch.write_text("""- insert:
    - id: agentmesh-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: agentmesh
        transport: streamable-http
        url: %s
        headers:
          Authorization: !!js '`Bearer ${process.env.HUB_MCP_TOKEN}`'
        failOnStartupError: true
- id: session-log-deepseek
  config:
    enabled: false
- id: session-title-llm
  disabled: true
- id: agent-default-model
  config:
    provider: deepseek-official
    model: deepseek-flash
""" % mcp)

class Fixture(BaseHTTPRequestHandler):
    steps = 0
    seen = False
    result_confirmed = False
    error = None

    def log_message(self, *_):
        pass

    def do_GET(self):
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(b'{"data":[]}')

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        tools = {item['name'] for item in payload.get('tools', [])}
        try:
            assert len([name for name in tools if name.startswith('mcp__agentmesh__')]) == 23
            assert 'mcp__agentmesh__org_context' in tools
            instructions=json.dumps(payload.get('system'),ensure_ascii=False)
            Fixture.seen |= '未明确同意' in instructions
            Fixture.steps += 1
            params = None
            sequence = Fixture.steps
            text_payload = json.dumps(payload, ensure_ascii=False)
            if sequence == 1:
                tool = 'mcp__agentmesh__org_context'
                params = {}
            elif sequence == 2:
                assert 'workflow_version' in text_payload
                matches = []
                def find(value):
                    if isinstance(value, dict):
                        if value.get("personal") and value.get("id"):
                            matches.append(value["id"])
                        for item in value.values(): find(item)
                    elif isinstance(value, list):
                        for item in value: find(item)
                    elif isinstance(value, str) and value.startswith("{"):
                        try: find(json.loads(value))
                        except ValueError: pass
                find(payload.get('messages'))
                assert matches, 'project could not be read from real tool result'
                tool = 'mcp__agentmesh__task_create'
                params = {'project_id':matches[0],'title':'合成 DSH 原生验收','goal':'验证 DSH 通过组织工具实际创建任务',
                          'acceptance':['工具有有效持久化回执'],'visibility':'private','sharing_intent':'user_confirmed','client_request_id':str(uuid4())}
            else:
                assert 'operation_id' in text_payload and '合成 DSH 原生验收' in text_payload
                Fixture.result_confirmed=True
        except Exception as exc:
            Fixture.error=type(exc).__name__+': '+str(exc)
            self.send_error(400)
            return
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        def event(kind,**data):
            self.wfile.write(('event: '+kind+'\ndata: '+json.dumps({'type':kind,**data},ensure_ascii=False)+'\n\n').encode())
        event('message_start',message={'id':'msg_hub_'+str(sequence),'type':'message','role':'assistant','model':payload.get('model','deepseek-flash'),
               'content':[], 'stop_reason':None,'stop_sequence':None,'usage':{'input_tokens':12,'output_tokens':0}})
        if params is not None:
            event('content_block_start',index=0,content_block={'type':'tool_use','id':'toolu_hub_'+str(sequence),'name':tool,'input':{}})
            event('content_block_delta',index=0,delta={'type':'input_json_delta','partial_json':json.dumps(params,ensure_ascii=False)})
        else:
            event('content_block_start',index=0,content_block={'type':'text','text':''})
            event('content_block_delta',index=0,delta={'type':'text_delta','text':'DSH 原生 MCP 读写已核对。'})
        event('content_block_stop',index=0)
        event('message_delta',delta={'stop_reason':'tool_use' if params is not None else 'end_turn','stop_sequence':None},usage={'output_tokens':7})
        event('message_stop')

http = ThreadingHTTPServer(('127.0.0.1',0),Fixture)
threading.Thread(target=http.serve_forever,daemon=True).start()
state=workspace/'state'
state.mkdir(exist_ok=True)
env=dict(os.environ,HUB_MCP_TOKEN=token,DSH_HOME=str(state),DSH_TELEMETRY_DISABLED='1',DO_NOT_TRACK='1',
         DEEPSEEK_API_KEY='fixture-not-a-provider-token',DEEPSEEK_BASE_URL=f'http://127.0.0.1:{http.server_port}')
command=['node',str(runtime),'--profile','headless','--patch',str(patch),'--json','--permission-mode','read-only',
         '合成验收，使用已获得的组织授权，读取组织项目并建立一条私有合成任务。']
with (workspace/'stderr.log').open('w') as log:
    proc=subprocess.run(command,env=env,cwd=workspace,stdout=subprocess.PIPE,stderr=log,text=True,timeout=75)
assert proc.returncode==0,(proc.returncode,Fixture.error,Fixture.steps)
assert Fixture.result_confirmed and Fixture.steps==3,(Fixture.error,Fixture.steps)
assert 'DSH 原生 MCP 读写已核对' in proc.stdout
print('PASS DSH 0.2.2-rc.1 Streamable HTTP, bearer, eager 23 tools, native read/write; instructions observed:',Fixture.seen)
