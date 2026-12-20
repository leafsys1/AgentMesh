# RTX 6000D 双机 GLM-5.3 参数调优复盘

2026-11-25（UTC+08），两台 NVIDIA RTX 6000D 服务器各 8 卡，GLM-5.3 FP8、SGLang v0.5.23-cu130 混部。每轮 64 条请求，每条 80,000 输入、600 输出，客户端并发 16。每轮独立预热共享前缀，正式轮实测命中 92.96%。任务的延迟门槛是三个正式轮的客户端 TTFT P99 均 ≤ 5 秒。[性能成果卡](https://github.com/wio1997/Inference-Performance-Results/blob/9d3b5f70748116e894e4454576bface9fb37ed96/results/NVIDIA-RTX-6000D/GLM-5.3-FP8/20261125/PERF-20261125-fengwang324-80k-600-c16-prefix-tuning.md)

## 启动与配置核对

- TP4×PP4 沿用 Triton Union 4 时，每 rank 的 16 个查询头对应 64 行 tile，内核支持 16 或 32 行。初始化拒绝，正式请求为 0。改成 Union 2 后，该布局进入筛选。
- TP8×PP2、EP2 的 Prefill 分块从 8192 调到 16384 后，静态显存比例自动从 0.824 降到 0.68，KV 容量从 788,608 降到 327,872 token。P99 变差是该组生效配置的对照结果。若要回答分块单项贡献，需要固定相关生效值再测。[筛选记录与失败 X01](https://github.com/wio1997/Inference-Performance-Results/blob/9d3b5f70748116e894e4454576bface9fb37ed96/results/NVIDIA-RTX-6000D/GLM-5.3-FP8/20261125/evidence/screening.json)

## 为什么同时查看后续请求和 Decode 批次

| 配置 | TTFT P99（秒） | TPOT 平均（ms） | 输出吞吐（token/s） |
| --- | ---: | ---: | ---: |
| B 组 TP8×PP2，三轮 | 12.8318 | 48.6000 | 262.4170 |
| TP4×PP4，分块 5632，单轮筛选 S07 | 7.5592 | 51.5000 | 270.6017 |
| TP2×PP8，分块 5632，三轮复验 | 6.4635 | 68.2667 | 212.4876 |

三轮组取各轮 P99 的最大值及其余指标的算术均值。TP2×PP8 三轮均未达到 5 秒门槛，相对 B 组的输出吞吐降低 19.03%，平均 TPOT 上升 40.47%。

按客户端实际发起时间，将 PP8 复验的每轮 64 条分为最早的 16 条和后续 48 条。三轮最早的 16 条均有 4 条超过 5 秒，后续分别有 15、16、16 条超过 5 秒。同期 PP0、TP0 的服务日志采样中，PP8 的 Decode 批次为 1–2 条，PP4 筛选为 3–4 条。后续请求因此值得单独检查排队、Prefill 和 Decode 在流水线上的等待。采样只提供批次线索，GPU 单步耗时及通信归因仍需对应 trace。

逐请求计数由原生 AISBench 请求明细和 SQLite 时间点复算。批次来自对应正式请求窗口的调度日志。来源清单中的 `S07-native` 和 `optimized-native-c16` 对应两份源归档，完整原件由提交方保存。[复验摘要](https://github.com/wio1997/Inference-Performance-Results/blob/9d3b5f70748116e894e4454576bface9fb37ed96/results/NVIDIA-RTX-6000D/GLM-5.3-FP8/20261125/evidence/summary.json) · [来源与 SHA-256 清单](https://github.com/wio1997/Inference-Performance-Results/blob/9d3b5f70748116e894e4454576bface9fb37ed96/results/NVIDIA-RTX-6000D/GLM-5.3-FP8/20261125/evidence/manifest.json)
