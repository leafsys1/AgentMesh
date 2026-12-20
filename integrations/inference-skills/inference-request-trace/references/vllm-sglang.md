# vLLM 与 SGLang 的采集入口

先在实际服务的容器和 Python 环境核对框架、后端插件版本与 CLI 帮助。文件和符号用于搜索定位。确认请求头的 trace ID 真的出现在导出数据中；网关或服务另起 root 时从服务端请求标识建立映射。运行追踪时选择实验使用的本地 collector 或已配置的收集端点。

## vLLM

- V1 的 `OutputProcessor.do_tracing` 在完成时产生 `llm_request` span。以该版本的计算为例，queue 是 `scheduled_ts - queued_ts`，prefill 是 `first_token_ts - scheduled_ts`，decode 是 `last_token_ts - first_token_ts`。导入器只把已知秒数属性转成仅时长的行。推测解码、重排队等语义需到该版打点和更新处核对。即使看到 prefill 数值，拆各轮 forward 仍需要下游事件。按目标版本核对 `--otlp-traces-endpoint` 和可用的详细 tracing 选项。[V1 请求 span 计算](https://github.com/vllm-project/vllm/blob/7f11994f965e2f7a9e17abb1e241eb47a3f44566/vllm/v1/engine/output_processor.py) · [服务参数](https://docs.vllm.ai/en/v0.29.0/configuration/engine_args/)
- 支持 `--enable-per-request-metrics` 的版本也可从响应拿请求级指标。v0.30.0 文档将响应字段 `time_to_first_token_ms` 的起点定义为 scheduled，流式响应的 metrics 位于最终 usage chunk，须配置相应 usage 输出。探针保留实际返回的几项计时在 stdout 的 `server_metrics_ms`；与 `first_delta_ms` 分栏解读。[v0.30.0 请求级指标](https://docs.vllm.ai/en/v0.30.0/features/per_request_metrics/)
- 需要逐轮调度时，在 EngineCore 实际走到的 schedule 调用前后取 host 单调时间，从 `SchedulerOutput.num_scheduled_tokens` 取内部 req_id 到本轮 token 数的映射。先核实内部 ID、外部 ID 与 sequence 的关系。记录当轮成员、token 总数及目标 token 数。向 executor 派发时关联 step，异步队列消费结果时找回原 step。在运行的 CUDA/NPU model runner 中找到同一批的 launch，再向设备 flow 追踪。[SchedulerOutput](https://github.com/vllm-project/vllm/blob/7f11994f965e2f7a9e17abb1e241eb47a3f44566/vllm/v1/core/sched/output.py) · [EngineCore](https://github.com/vllm-project/vllm/blob/7f11994f965e2f7a9e17abb1e241eb47a3f44566/vllm/v1/engine/core.py)
- Worker 设备采集按实际后端配置 profiler。vLLM Ascend 有支持 `--profiler-config`、`POST /start_profile` 与 `POST /stop_profile` 的版本。确认输出 rank、设备活动和覆盖轮次。窗口内可以有其他请求。[vLLM profiling](https://docs.vllm.ai/en/latest/contributing/profiling/) · [vLLM Ascend v0.21.0rc 采集示例](https://docs.vllm.ai/projects/ascend/en/v0.21.0rc/developer_guide/performance_and_debug/service_profiling_guide.html)

## vLLM-Ascend

### 从已有服务采集客户端与角色计时

在技能根目录运行 Bash。预热后为一个目标 RID 留出独占窗口。`REQUEST_URL` 是单机或 P/D 代理的完整 `/v1/completions` 地址，`REQUEST_JSON` 含 `stream: true` 和 `stream_options.include_usage: true`。`MODEL` 取指标的精确 `model_name`，角色输入、输出 token 数取自已核对的实际请求、响应和角色记录。

```bash
set -eu
out=$(mktemp -d)
export RID=${RID:-trace-$(basename "$out")}
printf '采集目录 %s\n' "$out"
roles=(standalone); urls=("$BASE_URL"); inputs=("$INPUT_TOKENS"); outputs=("$OUTPUT_TOKENS")
# 双机 P/D 时用下一行替换上一行。256→1 和 256→16 是武清归档实例，按当前角色更换。
# roles=(prefill decode); urls=("$P_URL" "$D_URL"); inputs=(256 256); outputs=(1 16)
snapshot() { local i; for i in "${!roles[@]}"; do
  curl -fsS "${urls[i]%/}/metrics" -o "$out/${roles[i]}-$1.prom"
done; }
snapshot before
python3 scripts/probe.py --url "$REQUEST_URL" --request "$REQUEST_JSON" \
  --request-id "$RID" --out "$out/client.jsonl" > "$out/probe-summary.json"
snapshot after
for i in "${!roles[@]}"; do
  role=${roles[i]}
  python3 scripts/import_vllm_metrics.py "$out/$role-before.prom" "$out/$role-after.prom" \
    --request-id "$RID" --role "$role" --model "$MODEL" --input-tokens "${inputs[i]}" \
    --output-tokens "${outputs[i]}" -o "$out/$role.metrics.jsonl"
done
python3 scripts/timeline.py brief "$out/client.jsonl" "$out/"*.metrics.jsonl --request-id "$RID"
```

从探针摘要、服务日志和 P/D 的 KV 交接记录核对 RID。Prometheus 直方图按标签聚合。导入器核对两次快照空闲、标签一致、角色成功数增加 1、token 数符合预期及阶段直方图增量。若指标延迟刷新，保持窗口独占，重取后快照再导入。每个计时行保留原始快照行号。

### 在隔离的 V1 服务采集逐轮调度

已核对 `vllm 0.30.0+empty`、Ascend `0.30.0rc2` 的单 prompt、单 choice `/v1/completions` 源码。换版本先核对 `EngineCore` 构造 scheduler、外部 RID 到内部序列的映射、`schedule` / `update_from_output` 的实参和返回值。**逐轮实验先执行这段宿主命令**。`SOURCE_CONTAINER` 与实验用相同镜像，`CORE_PATH` 为镜像内实际加载的 `vllm/v1/engine/core.py` 绝对路径，`ROLE` 取 `standalone`、`prefill` 或 `decode`。

```bash
private=$(mktemp -d); mkdir "$private/events"
export RID=${RID:-trace-$(basename "$private")}
docker cp "$SOURCE_CONTAINER:$CORE_PATH" "$private/core.original.py"
cp scripts/vllm_scheduler_trace.py "$private/"
python3 scripts/vllm_scheduler_trace.py prepare "$private/core.original.py" "$private/core.py"
trace_args=(-v "$private:/trace-hook:ro" -v "$private/core.py:$CORE_PATH:ro" -v "$private/events:/trace-events:rw"
  -e "VLLM_STEP_TRACE_RID=$RID" -e "VLLM_STEP_TRACE_ROLE=$ROLE" -e VLLM_STEP_TRACE_DIR=/trace-events)
```

可选采集每个 TP rank 的 worker 主机调用。此模式一次登记一个目标 RID。在同一隔离服务启动前，再从实际镜像导出 `vllm_ascend/worker/worker.py`。`WORKER_PATH` 为其镜像内绝对路径。

```bash
docker cp "$SOURCE_CONTAINER:$WORKER_PATH" "$private/worker.original.py"
cp scripts/vllm_worker_trace.py "$private/"
python3 scripts/vllm_worker_trace.py prepare "$private/worker.original.py" "$private/worker.py"
trace_args+=(-v "$private/worker.py:$WORKER_PATH:ro" -e VLLM_STEP_TRACE_WORKER=1)
```

在隔离服务原有的 `docker run` 选项中加入 `"${trace_args[@]}"`，在容器入口执行原启动命令前运行 `export PYTHONPATH="/trace-hook${PYTHONPATH:+:$PYTHONPATH}"`。启动日志中的 `VLLM_STEP_TRACE_READY` 给出实际 scheduler 类和方法。`VLLM_STEP_TRACE_RID=$RID` 和 `--request-id "$RID"` 会传递同一个标记。只采调度时，可在启动前用逗号登记多个不同 RID。等前一个目标捕获完成后再发送下一个，每个 RID 只发送一次。每个 EngineCore 独立匹配实际收到的登记目标，同一个 EngineCore 同时只跟踪一个目标。文件后缀按该进程实际捕获顺序编号，DP 各副本通过 JSONL 内的 RID 和时钟标识确认归属。

回到技能根目录和原宿主 Bash。`REQUEST_URL` 为实验端点的完整 `/v1/completions` 地址，`REQUEST_JSON` 是包含 `stream: true` 和 `stream_options.include_usage: true` 的请求文件。

**只采客户端与逐轮调度时**，先创建本次输出目录和探针命令。

```bash
out=$(mktemp -d)
printf '采集目录 %s\n' "$out"
probe_request() {
  local rid=$1 request=$2 name=$3
  python3 scripts/probe.py --url "$REQUEST_URL" --request "$request" \
    --request-id "$rid" --out "$out/$name.jsonl" > "$out/$name-summary.json"
}
```

C1 运行 `probe_request "$RID" "$REQUEST_JSON" client`。C2 用同一端点发出两个请求，`PEER_RID` 取与目标不同且未登记的请求标识。陪跑请求可使用同一请求文件，或用 `PEER_REQUEST_JSON` 指定另一份。

```bash
probe_request "$PEER_RID" "${PEER_REQUEST_JSON:-$REQUEST_JSON}" peer &
peer_pid=$!
probe_request "$RID" "$REQUEST_JSON" client
wait "$peer_pid"
```

**还需要独占 C1 的角色计时时**，在已启动的插桩服务上沿用 `$RID`，直接执行[客户端与角色计时](#从已有服务采集客户端与角色计时)代码块，让该段探针发出本次唯一目标请求。该段会设置 `$out` 并生成 `client.jsonl` 与角色计时文件。并发窗口中的聚合直方图不能归属到单条目标请求。

多个容器分别使用各自的私有输出目录。请求结束后，将 `HOST_JSONL` 设为含本次目标 RID 的实际调度文件，逐角色核对该 RID 只有一条准入记录。P/D 有两侧逐轮记录时，在下面的输入列表中加入两个角色的调度文件。采了同一条独占 C1 的角色指标时，再把 `"$out/"*.metrics.jsonl` 加入输入列表。

```bash
python3 scripts/timeline.py brief "$out/client.jsonl" "$HOST_JSONL" --request-id "$RID"
```

换成 `show` 可查每轮。核对请求映射、成功终态、选中与回收轮数。单机再把累计输出与客户端 usage 对照，P/D 则分角色核对。并发时从 `batch_size`、全批与目标 token 数检查哪些目标轮次实际合批。`batch_size` 只计实际有调度 token 的成员。

普通 V1 单体生成的批次模式来自本轮所有正调度成员的原生证据。采集器在 `SchedulerOutput` 里读取每个成员的前向输入起点，与 scheduler 内的 prompt 长度及调度后的进度交叉核对。输入全在 prompt 区间记 `prefill`，输入全为生成阶段的单 token 步记 `decode`，两种成员同批记 `mixed`。只剩一个未缓存的 prompt token 时仍属于 `prefill`。遇到 P/D、推测解码、抢占重算、成员证据缺失或边界不清时，批事件保留原始计时，`mode` 留空。

`schedule` 进入至返回、该输出对象返回至进入 `update_from_output`、`update_from_output` 进入至返回是三段主机时间。中间区间可包含异步排队、模型执行和主机等待，异步调度中相邻轮次的这一段也可能重叠。已采 worker 时，按部署的实际 rank 清单离线归并。以下是 TP8 的命令。

```bash
python3 scripts/vllm_worker_trace.py map --scheduler "$HOST_JSONL" --request-id "$RID" \
  --ranks 0,1,2,3,4,5,6,7 --out "$out/workers.jsonl" "$private/events/"worker-"$ROLE"-rank*.raw.jsonl
python3 scripts/timeline.py brief "$out/client.jsonl" "$HOST_JSONL" "$out/workers.jsonl" --request-id "$RID"
```

归并逐项核对目标内部 RID、该步开始时已计算的 token 数、目标调度量、批大小与总调度量。键重复、目标步缺失或 rank 不齐时命令报错。映射行保留内部 RID 与 EngineCore 时钟标识，以便回放时核对来源。旧映射缺这两项时，可从原始 worker 文件重新运行 map。每条 worker 区间测量该进程 `NPUWorker.execute_model()` 的进入至返回，各 rank 的时长分别阅读。NPU kernel 的起止与归属仍需设备事件和 launch 关联。

武清双机 P/D 归档验证了代理流式请求、独占窗口角色计时与两端 KV 交接。2026-12-03 的单机 8×910B1、DeepSeek-V4.1-Flash W4A8 实测中，独占 256→16 请求的 16 轮选中与回收逐一闭合。另一次带陪跑请求的 C2 测量中，目标有 15 轮与另一请求同批，1 轮独占。单独开启 worker 的 C1 测量在 TP rank 0–7 各对齐 16 次调用，共 128 条主机区间。

## SGLang

- 缺少逐轮事件时，使用 [目标 RID 采集器](sglang-scheduler.md) 生成 JSONL。采集器直接记录当前 scheduler 里被选中的目标成员，并用原始结果对象关联 overlap 的回收轮次。适用的 P/D 分离版本可另外记录两侧 bootstrap、KV 和回收边界。
- 支持原生 tracing 的版本可在启动时指定 `--enable-trace --otlp-traces-endpoint 127.0.0.1:4317`，示例地址适用于同一网络命名空间内的 gRPC collector。需要嵌套切片时核对 `SGLANG_TRACE_LEVEL=3`。按目标请求导出 Jaeger query JSON 或 OTLP `resourceSpans` JSON，交给 `import_spans.py`。同一 trace 内的并行 span 按 process/resource 分开看。[SGLang 请求追踪及 collector](https://github.com/sgl-project/sglang/blob/00112d6981e1494a7256324de789ad630c23eb04/docs/docs/references/production_request_trace.mdx)
- `ReqTimeStats` 定义了 tokenize、prefill_waiting、chunked_prefill、decode_loop、KV 传输等候选阶段。读实际的 set/finish 调用点和导出，确定走过的阶段与计时边界。例如该版首次 prefill_waiting 的结束点来自 `set_forward_entry_time`；与另一框架“调度器选中”比较前核对二者之间是否还有派发。host 记录的 `decode_forward` 需要另有设备事件才能下钻到 kernel。[分段定义和边界](https://github.com/sgl-project/sglang/blob/00112d6981e1494a7256324de789ad630c23eb04/python/sglang/srt/observability/req_time_stats.py)
- 在实际 scheduler event loop 的 `get_next_batch_to_run` 返回后读取将执行的 batch、`reqs` 中的目标 rid、forward mode 和 token 工作量。跟踪 `run_batch`、采样、`process_batch_result` 直至 detokenizer/stream。开启 overlap 时 result queue 中可能是上一批；按返回的 batch 对象或传播标记关联。PD 分离时分别追 P/D、KV send/recv 及排队，单边 trace 要说明盲区。[调度循环](https://github.com/sgl-project/sglang/blob/00112d6981e1494a7256324de789ad630c23eb04/python/sglang/srt/managers/scheduler.py) · [设备及分离部署 profiling](https://github.com/sgl-project/sglang/blob/00112d6981e1494a7256324de789ad630c23eb04/docs/docs/developer_guide/benchmark_and_profiling.mdx)
