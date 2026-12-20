"""Bind the coordinating container; participants retain separate real bindings."""
import argparse,json,os,socket
from pathlib import Path
from agent_tuner.core import atomic_json,identity
p=argparse.ArgumentParser();p.add_argument('task');p.add_argument('output');p.add_argument('--node',required=True);p.add_argument('--container',required=True);a=p.parse_args()
task=json.loads(Path(a.task).read_text())
if a.node not in task['allowed']['nodes'] or a.container not in task['allowed']['containers']:raise SystemExit('Controller outside supplied task scope')
task['layout_api']=2
task['controller_binding']={'node':a.node,'container':a.container,'container_identity':identity(os.getpid())['container_identity'],'hostname':socket.gethostname()}
atomic_json(a.output,task)
print(a.output)
