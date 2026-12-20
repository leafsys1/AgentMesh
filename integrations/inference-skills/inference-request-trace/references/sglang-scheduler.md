# SGLang Scheduler 的目标 RID 采集

`scripts/sglang_scheduler_trace.py` 在单独的源码副本中打点。可测入队到选中、调度函数、选中到 dispatch、`run_batch`、其中的 worker forward 调用、返回到回收入口、结果处理和目标输出 ID 增量。普通事件循环及常见 overlap 事件循环可用。`fa21c172` 的 P/D 适配另读下节。PP 及其他回收路径先核对实际源码。

## 运行

在用户指定的复现容器中使用实际服务的 Python 环境。以下命令建立私有包副本。已有私有容器或工作树时，可直接在其副本中替换由脚本生成的 `scheduler.py`。

```sh
umask 077
trace_root=$(mktemp -d)
adapter=/path/to/inference-request-trace/scripts
package=$(python -c 'from pathlib import Path; import sglang; print(Path(sglang.__file__).resolve().parent)')
mkdir -p "$trace_root/python" "$trace_root/events"
cp -aL "$package" "$trace_root/python/sglang"
python "$adapter/sglang_scheduler_trace.py" \
  "$package/srt/managers/scheduler.py" "$trace_root/scheduler.py"
mv "$trace_root/scheduler.py" "$trace_root/python/sglang/srt/managers/scheduler.py"
export PYTHONPATH="$trace_root/python:$adapter${PYTHONPATH:+:$PYTHONPATH}"
export SGLANG_REQUEST_TRACE_RID=trace-target-001
export SGLANG_REQUEST_TRACE_DIR="$trace_root/events"
python -c 'from importlib.util import find_spec; print(find_spec("sglang.srt.managers.scheduler").origin)'
python -m sglang.launch_server <复现实验的服务参数>
```

核对最后打印的模块路径、AST 匹配的入队行和 worker 调用数。保留脚本报告的原始和插桩源码 SHA-256。语法或布局不匹配时检查当前源码并核对实际调用方，再修改探针。普通事件循环的 `get_next_batch_to_run` 可返回 batch 或 `NextBatchPlan`。共享批成员用 `batch.reqs` 而回收用原始 `result`，overlap 循环允许复制 `ScheduleBatch`。源码参照：[SGLang `fa21c172` Scheduler](https://github.com/sgl-project/sglang/blob/fa21c1723c9a913b3a5f9cb02830f2b806bbc107/python/sglang/srt/managers/scheduler.py)。

预热时使用其他 RID。保持原服务入口与并发形状时，先在实际服务中确认 RIDs 的映射，再把探针 RID 配成 scheduler 真正看到的值。独立 C1 可用原生 `/generate`，请求 JSON 包含 `stream: true` 与单个输入，`sampling_params.n` 默认为 1。探针会在 JSON 内读写 `rid`，并逐块校验响应 `meta_info.id`。测试 CLI 如下。

```sh
python "$adapter/probe.py" --protocol sglang-native \
  --url http://127.0.0.1:30000/generate --request request.json \
  --request-id "$SGLANG_REQUEST_TRACE_RID" --out "$trace_root/client.jsonl"
python "$adapter/timeline.py" show "$trace_root/client.jsonl" \
  "$trace_root"/events/scheduler-*.jsonl --request-id "$SGLANG_REQUEST_TRACE_RID"
```

运行第二条命令前等待已命中进程的 `scheduler-<pid>.jsonl` 出现。使用私有新目录和单次使用的 RID。每个匹配的 scheduler process 单独写文件，同 rank 的时间戳保持在对应进程的时钟域。采集器将元数据缓存在内存，由后台线程在完成及已关联结果回收后统一写入。`capture.status` 给出捕获、回收、缺失和丢弃数。没有文件时检查 RID、请求是否真正走到普通队列、是否中止、源码是否命中及进程是否在写盘前退出。异常退出与请求中止时可能缺少完整文件。

结果对象或回收批成员不匹配时，采集器导出截至该步的部分记录，避免把其他批次的回收时间归给目标。观察到框架的 `FINISH_ABORT` 时标记为中止。

原生 SSE 探针将每个通过校验的请求数据帧记录为 `client.chunk`。帧带有 `completion_tokens` 时，同时保留累计计数和相邻观测的增量，包括零增量。例如首帧已含 2 个 token 时，能定位这一帧的到达时间，第一个 token 的单独收包时刻仍缺测。每次探测有单独的客户端时钟标签。OpenAI 请求有多个 prompt 或多个 choice 时，`choice_count` 记录完成序列总数，首个和最后一个输出帧覆盖整个 HTTP 请求。

## P/D 分离

在 P 和 D 各自按上节建立隔离副本。在启动环境分别加 `SGLANG_REQUEST_TRACE_ROLE=prefill` 和 `SGLANG_REQUEST_TRACE_ROLE=decode`。两边使用相同的 `SGLANG_REQUEST_TRACE_RID` 报告别名及不同的 `SGLANG_REQUEST_TRACE_CLOCK_TAG` 节点别名。若两侧实际 RID 由路由重写，可同时设置 `SGLANG_REQUEST_TRACE_ROOM=<已确认的单次十进制 bootstrap_room>`。指定 room 后以该 room 捕获，两侧记录相同的报告别名和实际 room。使用原入口提交一次并检查两条链共同的 room。如果无法确认 router 的 RID 或 room 映射，先从转发请求或原生 span 取映射。仅用两次请求及日期相邻的文件无法验证属于同一请求。

同一 SGLang 提交下，P 和 D 的证据分别来自 `get_next_disagg_prefill_batch_to_run`、`get_next_disagg_decode_batch_to_run` 及 `SchedulerReqTimeStats` 的原生打点实参。检查版本及路径语义。分别读取 `scheduler-prefill-<pid>.jsonl` 和 `scheduler-decode-<pid>.jsonl`，和相关客户端 JSONL 一起输入 `timeline.py show`。保留 `role`、`bootstrap_room`、rank 和独立时钟。两机的本地时间点通过 room 和实际请求 ID 关联，时差只在各自时钟中求取。 [Prefill](https://github.com/sgl-project/sglang/blob/fa21c1723c9a913b3a5f9cb02830f2b806bbc107/python/sglang/srt/disaggregation/prefill.py) · [Decode](https://github.com/sgl-project/sglang/blob/fa21c1723c9a913b3a5f9cb02830f2b806bbc107/python/sglang/srt/disaggregation/decode.py) · [原生计时](https://github.com/sgl-project/sglang/blob/fa21c1723c9a913b3a5f9cb02830f2b806bbc107/python/sglang/srt/observability/req_time_stats.py)

- P 时间线包含 bootstrap 接入及本机观察到成功、prefill 等待和执行、`send_kv_chunk` host 调用、进入 transfer queue、poll 成功并清理 sender 后的原生完成标记。P 本地终态描述 transfer 退休。后端返回 `transfer_latency_s` 时单列时长与报告的总字节，回退语义由 `timing_source` 标为 `queue_entry_to_completion`。
- D 时间线包含 prealloc、bootstrap 观察、transfer queue、接收端成功 KV 元数据 commit、`PREBUILT` 处理和实际 decode batch。`PREBUILT` 是已到达 KV 的接入控制步。`pd.decode.imported_output` 记录 commit 后已存在的输出 ID 数量，结合实际后端确认第一个 token 的交接。
- Bootstrap 和 transfer 的等待区间包含本机 poll、排队、元数据和退休处理。按此边界解释计时。报告链路传输时长或吞吐前需要后端实际计时、字节范围及路径证据。涉及分块或乐观 prefill，计算与 bootstrap/KV 可重叠，按事件区间分别展示。
- 每个角色的 `capture.status` 单独报告本机覆盖。普通执行的 `host capture closed` 要求该角色的 bootstrap、KV 交接、终态、worker 调用及已运行的结果回收均有记录。缺失的角色事件列在 `missing_role_events`。D 端若在导入输出后完成 PREBUILT 并走原生 quick finish，可看到独立短路径终态及 `worker_forward_observed=False`。仅有终态或提前中止的记录标为 incomplete。客户端 SSE 完成和跨机归属需各自的证据。
- `fa21c172` 默认 profiler V1 中，`profile_by_stage=true,num_steps=1` 在本 rank 的首个符合阶段的 forward 前开始，在下一次同阶段 forward 或阶段切换时停止。`PREBUILT` 和 `IDLE` 不使 V1 阶段计数增加。若 P 只有一次符合条件的 forward，核实 `/stop_profile` 和实际落盘。P/D 分别配置 profiler。把原始 profile 的 host step、rank 与本次 RID 成员和 `scheduler_step` 关联后，再解释设备活动。 [SchedulerProfilerManager](https://github.com/sgl-project/sglang/blob/fa21c1723c9a913b3a5f9cb02830f2b806bbc107/python/sglang/srt/managers/scheduler_components/profiler_manager.py)

### 一条请求直连两个角色

沿用户实际网关复现时保留原转发路径。若使用受控原生直连，`pd_workload.py` 为一个逻辑请求并发向 P、D 两个完整 `/generate` URL 发送字节相同的 body。两个角色都收到 `stream:true`、同一 `rid`、同一 `bootstrap_room`、同一输入和采样参数。`bootstrap_host`、`bootstrap_port` 是 P 的实际 bootstrap 服务地址，从 D 可达。输入 JSON 写单个 `text` 或一组 `input_ids`，包含 `sampling_params.max_new_tokens`，采样并行数使用 `n=1`。脚本填路由字段。客户端校验两边返回的 RID、成功终态与 `[DONE]`。默认将 `max_new_tokens` 视为输出上限，按 D 端终态确认的实际 token 数计算吞吐和可用的 TPOT。该直连方式使用两条新连接，省去网关阶段。

```sh
python "$adapter/pd_workload.py" --prefill "$P_URL" --decode "$D_URL" \
  --bootstrap-host "$P_BOOTSTRAP_HOST" --bootstrap-port "$P_BOOTSTRAP_PORT" \
  --request request.json --room-base "$ROOM" --server-mode instrumented \
  --trace-room "$ROOM" --target-rid "$RID" --out pd-client.raw.jsonl
python "$adapter/pd_client_timeline.py" pd-client.raw.jsonl --rid "$RID" --out pd-client.jsonl
python "$adapter/timeline.py" brief pd-client.jsonl scheduler-prefill-*.jsonl scheduler-decode-*.jsonl --request-id "$RID"
```

`ROOM` 取本次两端配置的全新十进制 room。`RID` 与启动时配置相同。JSONL 同时保存两条 HTTP 发送时刻和 D 的输出观测。转换器核对两侧成功终态、帧次序与累计 token 数，分别标明从 D 发出及从两侧最早发出计算的边界。跨框架只对齐实际采用的一种客户端边界。输入和结果只保存摘要及可用计数。

固定输出长度的对照在每组采集命令中加 `--require-exact-output-tokens`，并选用目标服务支持的采样设置。原始记录的 `ok` 表示请求和流证据通过校验，`output_length_matches_request` 表示实际输出达到 `max_new_tokens`。每波报告 `ok` 请求数及纳入吞吐的 `accepted` 样本数。比如上限为 16、生成 3 个 token 后正常返回 `stop` 时，默认按 3 个 token 计量和转换。严格模式会写出该样本的原始记录，排除该样本并以非零状态退出。转换器按原始记录的模式校验，并单独报告严格模式的长度不符。

### 在一次服务启动中重复测量采集开销

在双方 scheduler 确实收到相同 room 和 RID 的原生 P/D 入口，可于启动前登记 1–64 对一次性目标。P 和 D 都使用同一份列表，保留各自的角色、时钟与私有空目录。例如为同并发的三波请求各选第一条，可配置：

```sh
unset SGLANG_REQUEST_TRACE_RID SGLANG_REQUEST_TRACE_ROOM
export SGLANG_REQUEST_TRACE_TARGETS='7102=pd-trace-7102,7104=pd-trace-7104,7106=pd-trace-7106'
```

此例采用 C2，房间从 7100 递增，第一波预热使用 7100–7101，随后三波均有一条全程跟踪、一条背景请求。客户端每个正式目标须发送表中的 room 和 RID。两者同时命中才占用一次采集名额；各自的 room 和 RID 在名单中均须唯一。进程为各目标分别维护队列、step 和在途结果。同批目标的事件各带该目标、同一批大小与共同的宿主机区间。文件名为 `scheduler-<role>-<pid>-s<序号>.jsonl`，序号从 1 开始，顺序与名单一致。进程时钟维持原来的标签，逐请求解读时以 `--request-id` 过滤。使用原版单目标变量时文件名维持原样。保留两端采集器脚本自身与 scheduler 源码的 SHA-256。

向技能自带的 `pd_workload.py` 传同一份 `--trace-targets` 名单。上例的其余参数为 `--room-base 7100 --concurrency 2 --warmup-waves 1 --waves 3 --server-mode instrumented`。若第一间房为 B，另有 H 个串行预热，随后 W 波同并发 C 的预热，第 j 个正式波（从 0 开始）的首个 room 为 `B + H + C × (W + j)`。默认重放请求 JSON 的同一输入。若用 `--input-tokens` 生成固定种子样本，先核实其 token ID 范围和缓存条件。

关闭采集的对照启动两边原始包与源码，核对实际导入路径和 SHA-256。用相同参数重放，在新房间段使用 `--server-mode original`，省略目标名单。已插桩服务中未命中目标的样本只能作旁路对照。通过两个角色的运行清单证实服务身份，客户端的 `server_mode_declared` 是执行者声明。设备 profiler 使用[独立诊断轮](device-export.md#ascend-单个目标-forward)。

按正式波、slot 和输入摘要配对，检查完成长度、输出摘要和缓存条件。客户端的 `matches_configured_trace_room` 只表示路由与登记匹配；计入主动采集开销前还须找到该 room 和 RID 的全部预期角色和 rank，核对终态、step/回收数、丢弃数。每波只跟踪一条时，可分别报告该条的延迟差与整个波次的吞吐差，并注明每档完整重复数。设备 profiler 的额外开销另行测量。

## 对照证据

- `queue.initial` / `queue.reentry` 从实际普通队列入队边界到调度函数返回选中批次。`unselected_cycles` 是采集期间未选中目标的调度函数次数，原因须沿源码分支另查。`scheduler.between_steps` 从最近已回收目标结果的结束到本次选中，overlap 下由 `prior_result_step` 识别参与的两个 step。两段时间可覆盖其他工作。
- `step` 是当前进程的目标批次顺序，`scheduler_step` 是可取得的框架 forward 计数。`scheduled_tokens` 的范围由事件 `scope` 给出。混合批中属于 `decoding_reqs` 的成员计入批次总量，目标 prefill 工作量仅统计已确认的 extend 输入。`graph_flag` 是结果对象的 `can_run_cuda_graph` 字段，设备路径以对应后端的实现或 trace 确认。
- `scheduler.run_batch`、`worker.forward_call`、`scheduler.process_batch_result` 均为宿主机进程墙钟，共享批次携带 `batch_size`。嵌套或重叠区间分别展示。`scheduler.result_wait` 是 `run_batch` 返回到进入结果回收的区间，设备可能还在异步执行。设备侧耗时需 [profiler 证据](device-export.md)。
- `scheduler.output_progress` 采 `process_batch_result` 返回后 `Req.output_ids` 的变化。可用于目标 token 计数、首个已观测增量及最后进度，token 发送或设备写入时刻需另采。原生 HTTP 探针另列首次有非空 text 变化与首次报告 `completion_tokens` 增长；每个 SSE 块可能带多个 token。
- 以同模型、并行、负载、输出和缓存条件的未插桩运行估计额外耗时。当前采集脚本只保存时间、标记与计数，不保存请求和响应内容。跨框架比较前按 [共同事件边界](events.md) 核对两侧测量定义。
