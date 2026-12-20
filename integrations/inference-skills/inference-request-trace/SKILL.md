---
name: inference-request-trace
description: 分析一轮请求的发出、在途与排空，追踪单条推理请求的排队、逐轮组批、执行和输出耗时，按相同测量边界对照框架。支持 SGLang 和 vLLM-Ascend 的逐轮采集、SSE 客户端计时，以及已有 span 和设备事件的导入。
---

# 推理请求时间线

沿用户指定的入口和原负载追踪一条请求，交付可按 RID、调度轮次和原始证据回查的中文时间线。用户给出参考框架时再做同负载对照。

## 有记录就直接分析

在技能目录传入同次实验中已有的规范化 JSONL，每个文件只传一次。`brief` 给出摘要，换成 `show` 查看逐轮事件和文件行号。

```sh
python scripts/timeline.py brief client.jsonl scheduler.jsonl --request-id R1
```

要解释整轮耗时，先用同一客户端时钟、同一负载的完整请求运行 `python scripts/timeline.py window client.jsonl`。按需加 `--expected` 检查分母、`--at-ns` 查看指定偏移的在途请求，再按最后完成的 RID 回查。比较上游加速后的下游压力时，区分总在途和首事件后的平均并发。首事件边界和适用条件见[整轮窗口](references/events.md#整轮窗口)。

导入 Jaeger 或 OTLP JSON 用 `scripts/import_spans.py`，共享 trace 时选目标根。其他输入按[事件约定](references/events.md)转换。需要解释设备耗时时，按[设备采样与导入](references/device-export.md)建立成员、worker/rank、host launch 到 device flow 的关联。

## 缺什么就补采什么

先确认服务实际加载的框架版本和执行入口，在原负载中标记目标 RID。标准 OpenAI SSE 可用探针，`REQUEST_URL` 为完整推理 URL，`request.json` 包含 `"stream": true`。非流式、离线和已有压测器沿原入口测量。

```sh
python scripts/probe.py --url "$REQUEST_URL" --request request.json --request-id R1 --out client.jsonl
```

- **SGLang** 用[目标 RID 采集器](references/sglang-scheduler.md)记录逐轮选中、派发、worker 主机调用和回收。武清 910B1、`fa21c172` 双机 P/D 各 TP8 已验证。
- **vLLM-Ascend** 按[采集步骤](references/vllm-sglang.md#vllm-ascend)从已有服务采 SSE、从独占窗口的 `/metrics` 取角色计时，或用隔离服务采逐轮事件。武清 910B1、Ascend `0.30.0rc2` 单机 TP8 已验证并发组批及 8 个 rank 的 worker 主机调用，双机 P/D 已验证角色计时与 KV 交接。
- **xLLM / DeepInfer** 按[源码定位指南](references/xllm-deepinfer.md)找到实际入口和待测边界，逐轮采集需在目标版本补点。

已支持原生追踪的版本可按[原生 trace 入口](references/vllm-sglang.md)取证。更换版本或调度模式时确认埋点命中。测量采集开销时用同负载关闭诊断作对照。

需要解释已定位的慢段时，可将症状、框架版本、负载和计时边界交给已接入的 `inference-kb` 检索历史线索。把历史解释与本次 RID、step 和原始事件逐项对照，将仍需验证的机制和证据交回 `agent-led-inference-tuner` 选择实验。

## 解读和对照

- 从用户关心的延迟写起，给出起止、来源和适用的负载与缓存条件。沿目标成员记录解释排队、每轮实际 token 工作量和结果回收。报告预期和实采的角色与 rank、未测到的阶段以及只有总时长的指标。没有调度分支证据时，只给等待区间和已知轮数。
- 区分请求等待、调度函数的 host 时间和 batch 设备区间。共享活动在同一步只记一次，重叠或嵌套的区间分别读。异步 launch 的返回只代表主机边界。无对齐依据的时钟各自计时，用 RID、step 或 room 串起因果。缺测留空。
- 对照压测器的 TTFT 时，核对请求计时起点和结束帧条件。探针从客户端发起 HTTP 请求计时；首个可归属数据帧、OpenAI 首个非空 `choices` 数组、首段正文或推理及原生生成计数均有各自的[事件边界](references/events.md)。按压测器实际口径选用；旧记录缺少终点事件时，只有原始帧及到达时刻足以定位该终点才可还原。SSE 块可能含多个 token，逐 token ITL 需要逐 token 时刻。TPOT 沿用指定评分器的起止事件与分母。比较首末计数增长帧与请求完成口径时，分开核对首帧是否已含多个 token、末帧之后是否计入流收尾。

对照前核对同一模型、输入 token ID、输出长度与质量、精度、硬件和并行、缓存、预热及并发。对齐阶段的测量边界、归属和 prefill/decode 模式，先比较等待轮数与实际工作量，再比较相同工作量的时长。等质量仍待验证时，差值只代表本次观测。

```sh
python scripts/timeline.py compare --left A.jsonl --left-id R1 --right B.jsonl --right-id R2
```

对照结果可指向待验证的源码机制。需要改造时，在用户指定框架做同负载 A/B，检查输出正确性和关闭诊断后的 TTFT、TPOT 与吞吐。移植具体代码前核对来源提交与许可证。
