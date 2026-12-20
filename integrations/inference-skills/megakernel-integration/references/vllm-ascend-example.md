# 实例 · vLLM-Ascend 从现场调用到 A 稿

复核目录是“推理框架优化/deepseek megekernel 集成”。以下路径相对该项目根目录；命令仅读本地原件。`task` 代表 `tasks/01-vllm-megakernel`，`scope` 代表该目录的 `scopes/deepseek-flash`。本次模型为 DeepSeek-V4.1-Flash-1017 W8A8，设备为 Ascend 910C；服务镜像中的 vLLM 和插件分别为 ced6857a、8fde6d4e。

| 决策 | 这次怎样做 | 可定位的原件 |
| --- | --- | --- |
| 分段采集正式负载 | 170 上 A-shapes-04 将暖机与两轮正式回放分开，后两轮共 16 条请求。33000 条 **rank 调度步**用于逐芯分布；每个数据并行组取一个代表 rank 才统计调度步。启动捕获 T8、16、24、32，但 32848 次已关联的正式 rank 图回放全是 T8。这份记录校准 32K 热负载，迁到 168 的不同用例时重新核条件。 | `tasks/r170-segment-shapes/result.md`、`summarize.py`；运行原件 `runs/A-shapes-04/step-rank-*.jsonl` 和 `capture-rank-*.jsonl` |
| 划出调用边界 | 从 scheduler 到目标层、采样提交、草稿提案和下轮验证，按数据生产、写回与首读定位六个入口。普通模式走 01–05，DSpark 增加 06。 | `task/TASK.md`、`scope/source-map.md`、`scope/requirements/01-input.md` 至 `06-draft.md` |
| 从请求追到本步 | 热波用 32768→1024、65536→1024、81920→600；每档 8 路。旧冷诊断每档 1 路、输出 12。先冻结输入 ID 和实际命中，再核调度步。 | `scope/requirements.md`、`scope/replay/replay_cases.py`、`scope/repair/evidence/prefill-slices.json` |
| 用少量现场值校准 | 64K 热请求实命中 58880，剩 6656 行；实际每请求 1920 上限产生 1920、1920、1920、896。输入准备的另一个 smoke 为 T=257、P=264、每 rank 33 行。两个观测回答不同端口的问题。 | `task/SHAPE-EVIDENCE.csv`、`task/SHAPE-RULES.csv`、`scope/requirements/01-input.md` |
| 采原生基线，再委托一次 | 比较相同请求与运行模式的 worker 实装、完成计数、张量与状态首读。普通生成首请求曾分叉；输入及图缓冲保持原口径、元数据在计算流有序发布后，两次独立部署分别 52/52 逐 token 对齐。只能归因到被验证组合。 | `task/research.md`、`scope/repair/inline_metadata.py`、`scope/repair/evidence/final-audit.json` |
| 遇分叉时保留两把尺 | 旧 DSpark 委托最初 71/74。冻结批次不变性、有效 KV 容量和每请求切分后，新原生对重复原生 74/74，两次委托对同配置原生均 74/74。对旧 Golden 仍为 72/74，两条 edge 差异保留。不能由此推导未来融合核的精度或加速比。 | `task/result.md` 的 DSpark 段，`scope/repair/README.md` 及同一 `final-audit.json` |
| 只为边界内真实通信排卡 | Attention 从就绪 Q/K 到本地写页与 SparseMLA 首读需 1 枚逻辑 NPU；包含真实换头/输出归并时，已核 vLLM 主路径需要 8 个参与者。MoE 子段可单卡，完整专家派发与回源是 EP16。区分局部验收、通信段和完整服务。 | `scope/requirements/03-attention.md`、`04-moe.md`、`A/validation/通信与用卡核对.md` |
| 制作与核验任务书 | 跨配方推导底表服务选点。每页 30 个 ID；同一 runner 为四档按顺序导出正文其余六列，和 Markdown 逐格比较。vLLM 六页共 180 条框架内用例、720 项可枚举资源组合。设备实测留待候选接入。 | `taskbooks/shape-derivation/paired/`、`A/vllm-ascend/`、`A/runners/`、`A/validation/results.json`、`A/validation/vllm-ascend/` |

**换一个模型怎样套用。** 替换模型与运行版本、业务负载与调度器、实际分派与保存的原件。沿用“源码预测 → 现场校准 → 同输入委托 → 选开发用例”的顺序。没有 DSpark 的模型跳过草稿链；没有旧 trace 时先完成源码推导和最小补采设计。对有新证据的阶段局部复算，不需要因换一个任务书目录重跑模型。

```bash
python3 "$SKILL_DIR/scripts/audit_vllm_example.py" --project "$PROJECT_ROOT"
```
