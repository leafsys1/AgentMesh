"""The supported MemFabric config-store launcher and its bounded readiness fact.

A successful native create_config_store return plus an owned listening socket
is application startup, not a KV transfer or inference result.
"""
from __future__ import annotations
import os
import signal
import socket
import struct
import time
from pathlib import Path
from urllib.parse import urlsplit
from .core import CoreError, atomic_json, identity, load_json, digest, same_process


def store_url(value):
    try:
        parsed=urlsplit(value)
        valid=(parsed.scheme=='tcp' and parsed.hostname and parsed.port and
               1024<=parsed.port<=65535 and not parsed.username and not parsed.password
               and not parsed.query and not parsed.fragment and parsed.path in ('','/')
               and parsed.hostname not in ('0.0.0.0','::'))
    except (ValueError,TypeError,AttributeError):valid=False
    if not valid:
        raise CoreError('adapter_gap','MemFabric store requires explicit credential-free tcp://local-address:port in MF_CONFIG_STORE_URL','prepare')
    return parsed


def _local_addresses():
    import fcntl
    result={'127.0.0.1','localhost','::1'}
    with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as probe:
        for _,name in socket.if_nameindex():
            try:
                packed=fcntl.ioctl(probe.fileno(),0x8915,struct.pack('256s',name[:15].encode()))
                result.add(socket.inet_ntoa(packed[20:24]))
            except OSError:pass
    return result


def main():
    url=os.environ.get('MF_CONFIG_STORE_URL');store_url(url)
    if not os.environ.get('AIT_EXPERIMENT_COOKIE'):
        raise CoreError('scope','Dependency launcher needs its original operation cookie','dependency/start')
    # Invoke the installed adapter's exact native create call. It raises/exits
    # on failure; never write the application marker before successful return.
    from memfabric_hybrid.launch_ascend_mf_store import launch_ascend_mf_store
    def exit_requested(*_):raise SystemExit(0)
    signal.signal(signal.SIGTERM,exit_requested);signal.signal(signal.SIGINT,exit_requested)
    launch_ascend_mf_store()
    atomic_json(Path.cwd()/'dependency-ready.json',{
        'schema':1,'kind':'memfabric_store','url':url,'identity':identity(os.getpid()),
        'cookie':os.environ['AIT_EXPERIMENT_COOKIE'],'native_create_returned_success':True,
        'backend_entry':'memfabric_hybrid.launch_ascend_mf_store.launch_ascend_mf_store',
        'at':time.time(),'meaning':'Native config-store creation returned success; not KV transfer validation'})
    while True:signal.pause()


def ready(store,operation_id,url,observed):
    manifest=observed.get('request') or {};parsed=store_url(url)
    expected=manifest.get('env',{}).get('MF_CONFIG_STORE_URL')
    if manifest.get('kind')!='memfabric_store' or url!=expected or parsed.hostname not in _local_addresses():
        raise CoreError('scope','Dependency readiness must use the original local store endpoint','participant/ready')
    child=(observed.get('state') or {}).get('child');marker_path=store.path(operation_id)/'dependency-ready.json'
    result={'ready':False,'operation_id':operation_id,'manifest_digest':digest(manifest),
        'storage_identity':store.storage_identity,'observed_at':time.time(),'generates_inference':False,
        'meaning':'Original launcher plus successful native store creation and owned reachable listener; no KV/PD request proof'}
    if not child or not same_process(child):
        result['fact']='Original launcher is not a matching live process'
    elif not marker_path.exists():result['fact']='Application create success has not been observed; process liveness alone is insufficient'
    else:
        marker=load_json(marker_path);writer=marker.get('identity') or {}
        if (marker.get('kind')!='memfabric_store' or marker.get('url')!=expected
                or marker.get('cookie')!=child.get('cookie') or writer.get('cookie')!=child.get('cookie')
                or not marker.get('native_create_returned_success')
                or any(writer.get(k)!=child.get(k) for k in ('process_group_id','session_id','container_identity','boot_id'))):
            raise CoreError('state_unknown','Dependency ready marker differs from original operation','participant/ready')
        from .runtime import _owned_listener
        before=_owned_listener(url,child['cookie'])
        if same_process(writer) and before:
            try:
                with socket.create_connection((parsed.hostname,parsed.port),timeout=.5):pass
                after=_owned_listener(url,child['cookie'])
                result['ready']=bool(before==after and same_process(writer) and same_process(child))
                result['proof']={'application':marker,'application_digest':digest(marker),'listener_ownership':after,'tcp_connect':True}
            except OSError as exc:result['fact']='Store listener unavailable: '+type(exc).__name__
        else:result['fact']='Application marker writer or owned listening socket is not live'
    atomic_json(store.path(operation_id)/'readiness'/(str(time.time_ns())+'.json'),result)
    atomic_json(store.path(operation_id)/'ready-proof.json',result)
    return result


if __name__=='__main__':main()
