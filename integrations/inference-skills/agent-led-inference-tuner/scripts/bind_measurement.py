"""Record the observed measurement namespace, within the already declared task."""
import argparse,os,socket,time
from agent_tuner.core import Store,identity,atomic_json,load_json,file_lock,CoreError
p=argparse.ArgumentParser();p.add_argument('--root',required=True);p.add_argument('--node',required=True);p.add_argument('--container',required=True);a=p.parse_args()
s=Store(a.root);declared=s.task.get('measurement_binding',{})
if declared.get('node')!=a.node or declared.get('container')!=a.container:raise SystemExit('Outside task measurement target')
v={'scope_digest':s.scope_digest,'node':a.node,'container':a.container,'container_identity':identity(os.getpid())['container_identity'],'hostname':socket.gethostname()}
with file_lock(s.root/'.measurement-binding.lock'):
 target=s.root/'measurement-container-binding.json'
 if target.exists() and load_json(target)!=v:raise CoreError('conflict','Existing measurement namespace differs; inspect original binding','bind')
 if not target.exists():atomic_json(target,v)
print(target)
