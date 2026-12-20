# 从原始证据生成时间线

每个实验独立保存 UTF-8 JSONL，每行一条观测，时间统一换算为整数纳秒。脚本接收同一实验的多个文件，共享请求标记。原始 trace 与脱敏后的索引分开保存。请求标记、文件名、span 名或 source 使用安全别名；请求正文、响应内容、鉴权信息都不需要进入报告。

| 字段 | 含义 |
| --- | --- |
| `clock` | 时钟域。如 `api0.monotonic` 或 `rank0.npu0`。不同节点、无校准的 host/device 各用独立名字。 |
| `phase`、`name` | 程序使用的阶段键和人能读懂的事件名。命名时保留原始阶段意义。 |
| `start_ns`、`end_ns` | 同时钟中有证据的两端。二者相同表示里程碑。 |
| `duration_ns` | 只有时长的指标，用它替代起止字段。例如 vLLM 请求 span 的排队属性。 |
| `scope`、请求关联 | `request` 与 `request_id` 表示已确认的请求观测，包括它经历的等待。`trace` 与 `request_id` 表示同一已选 trace 内的观测，具体归属待证。`batch` 使用已核实的 `request_ids` 列表，以及 `step` 或 `batch`。可只列目标标记，`batch_size` 单独填实际批大小。 |
| `source` | 原始日志行、span ID 或设备事件索引。应能结合该次实验的文件清单回查。 |
| 可选字段 | `rank`、`dp_rank`、`pp_rank`、`role`、`bootstrap_room`、`lane`（如 compute、comm）、`step`、`batch`、`mode`（prefill、decode 或 mixed）、`scheduled_tokens`、`accepted_tokens`、`reason`、`boundary`。token 数按该行的请求或批次范围统计。只记录有证据的字段。 |

以下是同一条模拟请求的三条输入记录。第二条的时间区间覆盖整个 batch 的调度函数。

```jsonl
{"request_id":"R1","clock":"scheduler.host","phase":"queue.initial","name":"入队到首次选中","start_ns":1000000,"end_ns":9000000,"scope":"request","source":"queue.log#12-19"}
{"request_ids":["R1"],"clock":"scheduler.host","phase":"scheduler.select","name":"决定本轮 prefill 批次","step":7,"batch_size":4,"mode":"prefill","start_ns":8600000,"end_ns":9200000,"scope":"batch","source":"steps.log#7"}
{"request_id":"R1","clock":"engine.host","phase":"engine.prefill","name":"选中到首个 token（引擎报告）","duration_ns":18000000,"scope":"request","source":"engine-span#32"}
```

仅 trace 相关的行和原始 `native.span` 可以展示。跨框架配对时，若已确认原生 root/子 span 的归属和代码边界，输出一份派生的对照输入，保留原始来源并记录归属依据。一个大的融合算子覆盖另一侧多个算子时，选两端语义相同的外层区间。

对照按 `phase`、边界、scope、rank、DP rank、PP rank、role、lane、mode 分组。每组列出该请求内各次时长的中位数和次数。批次区间再按实测 `batch_size` 和整批 `scheduled_tokens` 分组。批大小或调度模式缺测时只列各侧观测。一个 token 的批次也可能来自短 prefill 或 decode。两侧都没有 token 数时，仅 decode 给出同批大小下的阶段差值，并注明工作量仍需核对。Prefill、mixed 及其他模式要取得批大小和 token 数才计算差值。同样的调度 token 数仍需结合输入、chunk、缓存和实际调度记录解释。一侧缺少另一侧已知的维度或两侧边界不同，各列各自的组。一个组在同侧混入多个时钟时，该侧留空并标注时钟数量。不同实验的时钟名称可以不同，差值使用各自时长。SSE 帧到达点的时长为零，留在时间线中逐帧查看。

SGLang P/D 的 Decode POST 派发、两路最早派发、普通客户端向代理发起单个 POST 是三个可区分的起点。旧版 P/D 客户端事件通过 `bootstrap_room` 和 `source` 结尾的 ` decode` 识别 Decode 流；新版事件可写明 `role` 和测量边界。其他采集器应从原始入口确认口径后填写角色与边界。过往导出若缺少这些线索，通用阶段名本身无法辨认起点。

每个输入文件在同一侧只传一次。同一 RID 的已归属行若出现多个已知 room，先按运行与 room 拆分；来自不同文件的重复导出仍需核对原始来源。摘要的 SGLang 主机完整性统计以收到的时钟与 rank 为分母，将唯一终态的计数逐步核对选中、派发、worker 和结果回收。P/D 还核对本地角色标记；实际期望 rank 数须从部署清单另行确认。

下列内置 phase 预设共同边界。其他阶段要进入对照，两个适配输入都需填写同一个 `phase` 与经核实一致的 `boundary` 文本。若 A 和 B 的 `prefill` 分别表示引擎选中到首 token 与设备 forward，用原名独立展示。

| 阶段键 | 测量边界 |
| --- | --- |
| `queue.initial` | 初次进入调度等待队列 → 第一次被选中。重新入队的等待另列。 |
| `scheduler.select` | 一次调度函数进入 → 返回批次决策的 host 墙钟。 |
| `device.forward` | 该步设备端 forward 开始 → 最后一个依赖完成；需要实际设备侧证据。 |
| `client.total`、`client.headers`、`client.first_content`、`client.first_reasoning`、`client.first_tool_call` | 客户端发起 HTTP → 分别读到 SSE 完成标记、响应头、首个含正文、推理或工具调用的块。 |
| `client.first_response_frame` | 客户端发起 HTTP → 首个被探针接受并可归属的完整 SSE 数据帧。OpenAI 协议可从 choice（包括仅声明角色）、可识别响应 ID 或有效 usage/metrics 起计；SGLang 原生协议要求匹配请求 RID 的元数据。SSE 注释和 `[DONE]` 均不计入。 |
| `client.first_nonempty_choices` | 客户端发起 HTTP → 首个通过校验且 `choices` 数组非空的 OpenAI SSE 数据帧。仅声明角色或结束原因的 choice 也符合条件；仅含 usage 且 `choices=[]` 的帧可能更早。成功探针摘要以 `first_nonempty_choices_ms` 给出该时长。 |
| `client.first_native_text`、`client.first_generated` | 客户端发起 HTTP → 分别读到首个非空原生 `text` 变化或首次报告生成 token 的计数。 |
| `client.stream` | 客户端首个至最后一个含输出块。单块流该区间为 0。 |
| `client.last_count_to_done` | 原生 P/D 的末次累计生成计数增长帧 → Decode SSE `[DONE]`。只用于有完整证据的单请求导出。 |
| `client.chunk` | 每个被探针接受并可归属的 SSE 数据帧的到达时刻，包括无新增输出的帧。对于有计数证据的帧，`output_tokens` 是该序列截至此帧的累计输出 token 数。`output_tokens_delta` 可省略，填写时须等于相邻累计计数的差，首帧从 0 计。摘要的 `output_bearing_chunks` 只统计含输出的帧。 |

`probe.py` 已收到可归属的完整帧后遇到断流，会以非零状态退出，在原 `--out` 文件中保留帧的到达时刻，并用 `client.incomplete` 标记客户端发现中断的时刻。用 `show` 查看最后收到哪一帧，用 `brief` 查看中断前已观测到的输出。`compare` 会跳过该客户端流的耗时。

摘要在同一客户端时钟、角色和 `lane` 中计算收包间隔。已知有多个 choice 时，用从 0 开始的 `choice_index` 标明各计数帧所属序列，`choice_count` 可记录该流的总 choice 数。只有首末增长帧之间各次帧计数恰好加一且到达时刻递增，才列单 token 收包间隔。计数跳增或中间有无计数、计数未增的帧时，可按首末增长帧跨度与累计数之差折算。两种数值都来自客户端收包时钟。

成功完成的 `probe.py` 流在 `client.total.attributable_frame_count` 记录本次请求全部可归属的 SSE 数据帧数，包括零增量帧。摘要先与同一请求、时钟、角色和 lane 的 `client.chunk` 条数核对，再按上述增长条件判断逐 token 间隔。旧成功流缺少此字段，或条数不一致时，只按首末增长帧折算。要确认旧记录中的帧是否相邻，需回查原始 SSE。

从长 trace 提取事件时，额外记预期和实际的调度轮数、捕获窗口、覆盖的 rank 及丢失情况。可从调度日志与生成结果交叉检查。真实执行的量在推测解码、分块 prefill、抢占重算或并行采样下可能与输出 token 数不同。

## 原生 P/D 的计数跨度与收尾

`pd_workload.py` 在成功且首次报告的累计生成数为 1、末次大于 1 时，才输出 `client_count_tpot_ms`。它用首末两次累计生成数增长的收包时差除以实际输出数减一。首次报告已含多个 token 时无法定位第一个 token 的收包时间，仍可单独记录收尾。

`client_last_count_to_done_ms` 从最后一次计数增长算到 Decode 的 `[DONE]`，可能包括计数不变的终态帧。单请求导出按原始帧与完成时刻复核，即使旧文件没有该汇总字段也能据实计算。`brief` 和 `show` 可查看。收尾时间不参与计数 TPOT，客户端收包间隔不能直接归因于模型执行。

## 整轮窗口

选择同一运行、一个正式负载的规范化事件，先分离预热、重试与计时后请求。每个 RID 需要唯一有起止时间的 `client.total`，使用同一时钟、角色、lane 和边界。多次独立 probe 的时钟标识不同，不能拼接。已转换的 P/D 事件中 `client.total` 以 Decode 派发为起点。

也可以直接给出一份 `pd_workload.py` 原件，按从 0 开始的正式波次读取。例如 `python scripts/timeline.py window capture.jsonl --pd-wave 0 --expected 8` 只取 `measured` 的首波，忽略两种预热。波内的 `client_concurrency` 应一致，`slot` 从 0 到并发数减一各出现一次。同波的 `room - slot` 必须相等，记录可以乱序。即使不传 `--expected` 也会检查完整性。逐条校验 P/D 的原始帧，窗口只保留计时端点。需要完整帧时，按 RID 使用 `pd_client_timeline.py`。

每次运行新版采集器时自动生成一个 `capture_id`，只写入本地记录和波次摘要。同一波次内标识不同或仅部分记录带标识时拒绝统计。旧记录全部缺少标识时仍检查槽位和起始 room，多请求波次会提示无法排除复用相同 room 范围的跨次拼接。请用原始文件和当次摘要复核。标识用于发现意外混拼，不能证明原件未被篡改。

与原压测一样从两路最早派发算到 Decode 完成，默认首事件为 `client.pd_fanout_first_generated`，也可选 `client.pd_fanout_first_text`。

```sh
python scripts/timeline.py window client.jsonl --expected 100 --at-ns 2000000000 --first-phase client.first_content
```

- 输出 JSON 中 `wall_ns` 从首发到末完成。`issue_span_ns` 从首发到末发，`drain_ns` 从末发到末完成。`last_issued`、`last_finished` 列出含并列的 RID。实发节奏 `issue_rate_rps` 用发出间隔数除以发出跨度，平均在途 `mean_inflight` 用各请求总时长之和除以窗口时长。分母为零时输出 null。
- `mean_after_first` 为每个请求从选定首事件到总区间结束的时长之和除以窗口时长。任一首事件缺测或窗口时长为零时返回 null。只有以首个和最后一个有效输出事件为边界时，这一项才表示客户端观测到的平均同时输出请求数。原生 `--pd-wave` 的终点是 Decode 的 `[DONE]`，会包含最后输出后的收尾时间。两种口径都不能直接推出设备批量。
- 可选 `--at-ns` 从首发起算。按左闭右开区间列出未发、在途与完成数。在途请求中，观测到首事件且其时间晚于快照的计入 `waiting_first`，没有相应证据的列入 `first_unknown`。默认选 `client.first_response_frame`，也可按原始口径指定 `client.first_*`，如 P/D 的 `client.first_generated`。首事件区间必须与总区间同起点。
- 通用 JSONL 缺少整条请求时，单靠已有行无法推断。可用 `--expected` 核对总数，另按请求清单查身份和成功状态。此窗口只描述所给事件，不替代正式计时、输出审计或性能归因。并发限制、计划到达和服务耗时都可能改变发出跨度。
