# 从设备 profiler 导入一个已归属的活动

`scripts/import_device.py` 接受 Chrome JSON 的 `traceEvents` 数组或顶层事件数组，支持 `.json` 和 `.json.gz`。每一条输入映射指向一个已核实的设备端 `ph="X"` 区间。输出保留原活动名及起止时间，标为 `scope=batch`。先确认活动所在轨道为 device kernel、memcpy 或 collective；host 侧调用、图范围与子 kernel 可能同时存在。 [Chrome JSON 格式及 flow](https://perfetto.dev/docs/getting-started/other-formats)

1. 用调度器的成员记录确定 `request_ids → step/batch → rank`。沿 worker 中携带 step 的标注找到对应发射操作。使用该后端、该版本导出的 launch/task correlation 或 flow 连接到设备区间，复核设备及 stream。保留一条可复查的证据路径，例如成员日志行号、worker 的 step、launch 行号、同进程或设备范围内的 correlation 值。图 replay 若只能证实整图，就报告整图的已测活动；没有证据的子算子保留在原始 trace。Kineto 的 `External id` 和 runtime correlation 含义取决于活动类型，单字段可能被多个活动复用。 [Kineto 导出实现](https://github.com/pytorch/kineto/blob/main/libkineto/src/output_json.cpp)
2. 对**输入文件的原始字节**取 SHA‑256，包括 gzip 包装字节。Linux 用 `sha256sum rank0.json.gz`，PowerShell 用 `(Get-FileHash rank0.json.gz -Algorithm SHA256).Hash.ToLowerInvariant()`。每行写同一文件的完整小写摘要，一个 map 只绑定一个文件。对于合并多 rank 的文件，按各行的 `rank` 区分。
3. 每个已经定位的设备活动写一行 JSON。以下为格式示意，替换摘要与源记录。 `event_index` 从 **0** 起，以原始数组计数，包括元数据和 flow 事件；它与 SQL 分析器重新分配的 slice ID 含义不同。`source` 写可复查的证据引用，避免包含 prompt、响应正文或令牌。

```json
{"trace_sha256":"<64位小写摘要>","event_index":812,"clock":"worker-profiler","rank":0,"step":23,"batch":"b23","request_ids":["r7","r8"],"batch_size":2,"source":"members.jsonl#91 -> worker.step[23] -> launch #777 -> flow 404 -> device #812"}
```

   也可以用已经核实的字段等值组合取代 `event_index`，例如 `"match":{"cat":"kernel","pid":0,"tid":7,"args.correlation":404}`。字段名、大小写及数值/字符串类型须与当前导出一致。脚本只接受唯一命中的完整区间，重复匹配时需要补充真实标识或核实索引。索引、摘要与匹配数可以由脚本校验，活动的语义、因果连线及成员证据由采集适配层核实。一个设备活动只写一行，可列出多个已证实成员，也可只列目标并记录实际 `batch_size`。

4. 导入并随请求打印。Chrome JSON 通常以微秒存储 `ts` 和 `dur`。`displayTimeUnit` 指定界面展示单位。若导出器明确将二者存为其他单位，传 `--unit ns` 或 `--unit ms`。脚本按十进制时间换算，将两个端点各自舍入到纳秒。每个文件、时钟标签和 rank 都有独立的时间轴。大型采集按已有的 rank 或采集窗口逐文件处理，单个 JSON 解压后须能容纳于内存。

```shell
python scripts/import_device.py rank0.json.gz --map rank0-map.jsonl --unit us -o device0.jsonl
python scripts/timeline.py show request.jsonl device0.jsonl --request-id r7
```

输出的 `source` 附带完整摘要、原始数组下标及采用的单位。未列入 map 的活动会被跳过。重复 kernel 名、时间相邻和汇总耗时均不能补全请求到 kernel 的关联。

## Ascend 单个目标 forward

以下配方适用于支持 `analyse_flag` 的 `torch_npu`，以及设备端 `async_npu` flow 和 `kernel_details.csv` 导出的 SGLang P/D。先完成常规 host 时间线。设备诊断使用独立服务启动和新 room，选能进入目标 worker 分支的短单条样本。只在需要采样的角色加载私有 profiler。例如验证 D 端时，P 保持常规 host 采集，D 端请求生成至少两个 token，以在接收 P 的输出后进入实际 decode。每个采样角色仅 TP0 的首个已命中真实 worker forward 启动 CPU/NPU profiler。同一进程只开这一种 profiler，`PREBUILT` 留在 host 时间线。性能对照使用关闭 profiler 的运行。

```sh
mkdir -p "$trace_root/collector"
python "$adapter/profile_member.py" "$adapter/sglang_scheduler_trace.py" \
  "$trace_root/collector/sglang_scheduler_trace.py"
export PYTHONPATH="$trace_root/collector:$trace_root/python:$adapter${PYTHONPATH:+:$PYTHONPATH}"
# 其余启动、RID/room 与采集目录设置见 SGLang Scheduler 参考。
```

检查容器实际加载了私有 collector，并保存命令输出的两个 SHA-256。采样用 `tensorboard_trace_handler(..., analyse_flag=False)`。目标 forward 后的 `prof.stop()` 仍在调度进程中停止采样、落原始数据，记录在 `profiler.raw_stop`。CANN 解析在请求结束后用匹配版本的环境和分析副本运行。使用已经加载 CANN 环境的登录 shell，或先加载该 Toolkit 的 `set_env.sh`，核实 `msprof` 及动态库能够解析。保留超时、写盘或解析失败的原始证据。 [Ascend PyTorch profiler 接口](https://www.hiascend.com/document/detail/en/Pytorch/2610/apiref/customapi/docs/en/custom_APIs/torch_npu-profiler/torch_npu-profiler-tensorboard_trace_handler.md) · [离线解析](https://github.com/Ascend/pytorch/blob/master/docs/en/developer_notes/ascend_pytorch_profiler_user_guide.md#offline-parsing)

```sh
python "$adapter/analyse_ascend_profile.py" "$STOPPED_RAW_ASCEND_PT" --work "$NEW_ANALYSIS_DIR"
```

`STOPPED_RAW_ASCEND_PT` 取 `SGLANG_REQUEST_TRACE_DIR/device-<role>-TP0` 下已经结束的 `*_ascend_pt` 目录。输入目录须由普通文件和目录组成。分析器在新的私有工作目录复制后运行，输出同一分析副本中的 `trace_view.json` 和 `kernel_details.csv` 路径。使用同次诊断的原始 TP0 `scheduler-*.jsonl`，通过设备可见性和导出清单核实 `Device_id`。

若离线调用只生成 CPU 轨或报告 `Failed to export CANN TEXT`，保留原始目录、失败的分析副本和错误日志。核查原始 `FRAMEWORK`、`profiler_info*` 和 `PROF_*` 的 `host`、设备数据，及同版本 Toolkit 中 `msprof` 的实际路径、动态库和目录权限。CANN 9.1 / torch_npu 2.10.0.post6 的无设备容器中，原生 `msprof --export` 曾在驱动初始化时退出。可用新的分析目录加 `--cann-root` 走已实测的 CANN 纯 Python TEXT 导出，再由原版 TorchNPU 合并框架与设备事件。该路径对应本版 TorchNPU 的两参数 `msprof --export=on --output=...` 与 `--analyze=on --output=...`。工具在私有目录内选择 Python 导出，只接收本次分析副本的 `PROF_*`。 [CANN 9.1 导出](https://www.hiascend.com/document/detail/zh/CANNCommunityEdition/910/devaids/Profiling/atlasprofiling_16_0026.html)

```sh
python "$adapter/analyse_ascend_profile.py" "$STOPPED_RAW_ASCEND_PT" \
  --work "$NEW_ANALYSIS_DIR" --cann-root "$CANN_TOOLKIT_ROOT"
```

```sh
python "$adapter/map_member_profile.py" --scheduler "$TP0_SCHEDULER_JSONL" \
  --trace "$TRACE_VIEW" --device-id "$EXPORT_DEVICE_ID" --map role-map.jsonl
python "$adapter/import_device.py" "$TRACE_VIEW" --map role-map.jsonl --unit us -o role-device.jsonl
python "$adapter/timeline.py" show role-device.jsonl --request-id "$RID"
```

如 CSV 分开保存，使用 `--kernels <路径>`。映射器核对角色、room、目标 RID、TP0、step、原生 forward 序号和 PID，并用同一 host 时钟检查 marker 区间完整包含于 worker，worker 完整包含于 `run_batch`。

设备归属使用该版 TorchNPU 导出的 `async_npu` 直连 `torch_to_npu`。起点须与同 PID、同线程内唯一的 CPU launch 对齐，且整个 launch 落在目标 marker 内。与其他请求 marker 重叠的 launch、复用 flow ID、多条 flow 指向同一设备事件及不明确的端点都跳过。终点须与设备进程、线程和开始时刻唯一匹配。硬件活动还需核对物理 stream、task 和 model ID。合并型 `Communication` 活动核对 model ID，要求导出事件含 connection ID，且 CSV 的 stream 和 task 均为 `N/A`。两种活动均核对 CSV 的设备号、活动名、开始时刻和时长。

默认最多输出五条已通过验证的设备活动。map 保留 host marker、launch、flow、device X 的原始索引及 CSV 行号和摘要。完整轨迹和匹配数需随结果保留。若没有通过证据链的样本，设备耗时保持缺测。仅 TP0 和选中的 forward 有设备覆盖，P/D 的设备时钟各自展示。
