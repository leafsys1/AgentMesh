"""Direct MCP smoke through the installed, unmodified Codex CLI app-server."""
import json
import os
import queue
import subprocess
import sys
import threading
from pathlib import Path
from uuid import uuid4

workspace = Path(".run/codex-workspace").absolute()
workspace.mkdir(parents=True, exist_ok=True)
logs = workspace / "logs"
logs.mkdir(exist_ok=True)
docker_assets = os.environ.get("HUB_TEST_CODEX_ASSETS")
if docker_assets:
    launch = ["docker", "run", "--rm", "-i", "--network=host", "--read-only", "--cap-drop=ALL",
        "--security-opt=no-new-privileges", "--tmpfs=/root:rw,nosuid,nodev,mode=0700,size=96m",
        "--tmpfs=/tmp:rw,nosuid,nodev,mode=1777,size=32m", "--tmpfs=/work:rw,nosuid,nodev,mode=0700,size=16m",
        "--workdir=/work", "--env=HUB_MCP_TOKEN", "--mount=type=bind,source="+docker_assets+",target=/opt/test,readonly",
        "team-agent-workspace:0.2.0", "/opt/test/codex"]
    work_inside = "/work"
else:
    launch = ["codex"]
    work_inside = str(workspace)
token = sys.stdin.readline().strip()
assert token.startswith("hub_")
env = dict(os.environ, HUB_MCP_TOKEN=token)
version = subprocess.check_output(launch + ["--version"], text=True,env=env).strip()
url = os.environ.get("HUB_NATIVE_MCP_URL", "http://127.0.0.1:18889/mcp")

with (workspace / "codex-stderr.log").open("w") as diagnostics:
    process = subprocess.Popen(
        launch + ["app-server", "--listen", "stdio://",
         "-c", 'mcp_servers={agentmesh={url=' + json.dumps(url) + ',bearer_token_env_var="HUB_MCP_TOKEN",required=true,startup_timeout_sec=15}}',
         "-c", "sqlite_home=" + json.dumps(work_inside, ensure_ascii=False),
         "-c", "log_dir=" + json.dumps(work_inside, ensure_ascii=False)],
        cwd=workspace,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=diagnostics,text=True,env=env,
    )
    incoming = queue.Queue()
    threading.Thread(target=lambda: ([incoming.put(line) for line in process.stdout],incoming.put(None)),daemon=True).start()
    counter = 0

    def send(message):
        process.stdin.write(json.dumps({"jsonrpc":"2.0",**message}) + "\n")
        process.stdin.flush()

    def call(method, params, timeout=30):
        global counter
        counter += 1
        send({"id": counter, "method": method, "params": params})
        while True:
            raw = incoming.get(timeout=timeout)
            if raw is None:
                raise RuntimeError("Codex output closed: " + str(process.poll()))
            received = json.loads(raw)
            if received.get("id") == counter and "method" not in received:
                if "error" in received:
                    raise RuntimeError(method + " returned RPC error " + str(received["error"].get("code")))
                return received["result"]

    def invoke(thread, name, params):
        response = call("mcpServer/tool/call", {"server":"agentmesh","threadId":thread,"tool":name,"arguments":params})
        body = response.get("structuredContent") or json.loads(response["content"][0]["text"])
        assert not response.get("isError"), str(body.get("error",{}).get("code","unknown"))
        return body["data"]

    try:
        call("initialize", {"clientInfo":{"name":"hub-native-acceptance","version":"1.0.0"}})
        send({"method":"initialized","params":{}})
        thread=call("thread/start",{"cwd":work_inside,"ephemeral":True,"approvalPolicy":"never","sandbox":"read-only"})["thread"]["id"]
        status=call("mcpServerStatus/list",{"threadId":thread,"serverName":"agentmesh"})
        match=next(row for row in status["data"] if row["name"]=="agentmesh")
        assert len(match["tools"])==23, (len(match["tools"]), match.get("authStatus"))
        org=invoke(thread,"org_context",{})
        project=next(row for row in org["projects"] if row["personal"])
        task=invoke(thread,"task_create",{"project_id":project["id"],"title":"合成 Codex 原生验收","goal":"验证客户端原生工具调用",
            "acceptance":["任务通过原生 MCP 写入"],"visibility":"private","sharing_intent":"user_confirmed","client_request_id":str(uuid4())})["task"]
        assert invoke(thread,"task_get",{"task_id":task["id"]})["task"]["title"]=="合成 Codex 原生验收"
        print("PASS",version,"Streamable HTTP, bearer, 23 tools, native read/write")
    finally:
        process.terminate()
        try: process.wait(timeout=5)
        except subprocess.TimeoutExpired: process.kill()
