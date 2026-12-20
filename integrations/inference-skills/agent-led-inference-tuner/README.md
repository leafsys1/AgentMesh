# Agent 主导的推理自动调优

这是一个由 Agent 主导的模型推理调优 Skill，适用于已有模型和运行环境的功能联调、性能优化，也可以接手做到一半的调优任务。主 Agent 根据你的目标负载、验收基线和固定条件选择下一项实验。项目已有的部署脚本、压测工具和评分器可以继续使用，仓库也提供 SGLang 和 vLLM-Ascend 执行器。

例如，长输入的首 token 延迟升高时，Agent 会对照请求日志、缓存命中量和设备耗时，判断时间花在排队、前缀恢复还是计算，再决定调整参数、修改框架代码或优化算子。复测时按原负载逐点检查吞吐、延迟和输出正确性，保留实际生效的代码、配置与测量记录，便于复验和交接。[调优规则](SKILL.md) · [GLM 双机案例](docs/tuning-runs/20261124-glm53-code-kernel/README.md)

<details>
<summary>七项职责如何配合</summary>

主 Agent 负责整项任务，按当前问题选用其余六项职责。脚本执行已选定的操作，记录结果并核对资源释放。

| 职责 | 负责的问题 |
| --- | --- |
| [主 Agent](SKILL.md) | 确认目标和基线，选择下一步，决定何时复验和交付。 |
| [环境采集](roles/environment/SKILL.md) | 核对实际模型、框架版本、机器、设备和可用的部署与压测入口。 |
| [理论分析](roles/theory/SKILL.md) | 根据负载估算计算、访存和通信代价，提出值得验证的候选。 |
| [实验执行](roles/execution/SKILL.md) | 运行选定的对照实验，确认配置生效，处理停止、恢复和收尾。 |
| [实验评审](roles/review/SKILL.md) | 核对输出、指标口径和样本覆盖，逐点判断是否达标。 |
| [深度诊断](roles/diagnosis/SKILL.md) | 在结果偏离预期时，沿请求、日志和实际源码定位原因。 |
| [独立审查](roles/challenge/SKILL.md) | 在关键判断影响下一步时，检查是否还有其他解释，提出能区分它们的实验。 |

</details>

## 安装 Skill

长期调优推荐配合 `long-context-orchestrator` 处理多轮实验和会话接续。可从[推荐组合](https://github.com/wio1997/Inference-Toolbox/blob/1f0381677efb4ad22687baa7047267c3df3040fb/skills/inference-tuning/README.md#推荐组合)选择追踪、知识检索等配套能力。

从 Inference-Toolbox 的检出目录，把整个 `skills/inference-tuning/agent-led-inference-tuner/` 复制到 Codex 的技能目录，新开会话调用 `$agent-led-inference-tuner`。[Windows 与 Linux 安装命令](docs/client-installation.md#安装与版本核对) · [版本、适用环境与验证记录](TOOL-20261124-yanceng305-collab-agent-led-inference-tuner.md)

## 哪些情况下会暂停

Agent 先核对已有材料及授权。以下问题仍需你决定时，只暂停受影响的操作。

| 遇到的情况 | Agent 会向你确认什么 |
| --- | --- |
| **目标或完成条件仍不清楚** | 验收看哪些负载和门槛？持续寻优按什么指标选优，何时结束？已有可执行要求时直接沿用。 |
| **无法确定验收基线** | 如果你给了基线参数，Agent 会按该配置实测。如果你给了成绩和测试口径，Agent 会核对后沿用。两者都没有时，Agent 会查找与模型、量化、硬件和框架版本匹配的官方方案并实测。若已委托 Agent 自选对照，可用可复现的现状开展探索。正式基线仍无法确定时再询问。 |
| **约定的压测入口不可用** | 先核实实际客户端及同口径替代方案。可以自主选择时复用已有工具。更换验收口径、安装工具等动作需要相应授权。[AISBench 安装说明（需仓库访问权限）](https://github.com/wio1997/Inference-Toolbox/blob/main/tools/aisbench/INSTALL.md) |

## 发起调优

告诉 Agent 要优化的模型、可用资源、固定配置和目标负载，以及怎样验收或选择更好的结果。已有启动命令、基线或压测脚本时，直接给出路径即可。例如：

> 使用 $agent-led-inference-tuner 优化这个项目的推理服务。可以使用已授权的四台 Ascend 服务器，保持当前量化方式。用我提供的启动命令作基线，沿用项目现有的输入、预热和压测脚本。每个正式负载点的 OutputTPS 至少提升 10%，各点的 P90 TTFT 不高于基线，输出通过项目原有的正确性检查。

接续已有任务时，查看项目轮次表的验收基线、最近采纳版本、当前候选的实际代码来源及原件位置。后台实验先核对原运行状态，再按用户约定监测或交回。[阶段条件与轮次表](SKILL.md#推进真实循环)

### 怎样写清延迟目标和可接受的性能回退

“三个正式轮的 P99 首 token 延迟均须 ≤ 5 秒”已经是可执行的延迟目标。如果还关心吞吐或生成速度，请注明要保住的指标、允许的差值和比较基线。

- 只考核首 token 延迟时，可以写“三个正式轮的 P99 首 token 延迟均须 ≤ 5 秒。按三轮里最高的 P99 比较候选，值越低越好。随结果报告输出吞吐和平均 TPOT”。
- 同时考核吞吐和生成速度时，可以写“三个正式轮的 P99 首 token 延迟均须 ≤ 5 秒。输出吞吐和平均 TPOT 各取三轮均值，与同负载基线三轮的对应均值比较。输出吞吐下限为基线的 95%，平均 TPOT 上限为基线的 105%”。

这里的 5% 是示例容差。请按业务指定正式轮数、统计量和可接受的回退。

也可以提出开放的寻优目标，例如“沿用 C16 基线、请求集和输出要求，尽量提高整轮输出 token/s。直到我叫停，或你找不到值得实测的方向”。这已足以开始比较。Agent 可以尝试历史案例之外的方案，最终报告该负载下实际测过的最佳配置及复验范围。

## 离线核对

在本 Skill 目录使用 Linux 和 Python 3.10 以上环境。以下命令使用合成数据或仅计算检验分辨率，无需模型、设备与任务根目录。

```bash
PYTHONPATH=src python3 -m unittest discover -s tests -v
PYTHONPATH=src python3 -m agent_tuner.cli permutation-resolution --baseline-count 2 --candidate-count 2 --alpha 0.05
```

第二条命令应显示 `alpha_reachable=false`。这组实验仍可用于筛选。代码比较可按成员回查本次运行的原件。[比较与原件绑定](references/tools.md#内置比较与晋级字段)

## 按需查阅

- 判断何时复用已有子会话、何时独立复核，以及交接后还要验证什么。[C005 从入口回放到整模复核](docs/tuning-runs/20261215-c005-handoff/README.md)
- 对照筛选与整版的不同判定，区分总在途与输出并发。[两项组合改动与正式计时复核](docs/tuning-runs/20261214-screening-and-windows/README.md)
- 了解 Agent 如何选实验、分配职责和决定是否继续。[调优规则](SKILL.md)
- 选择后端、压测工具和指标口径。[后端与测量说明](references/backend-workloads.md)
- 使用内置执行器手动准备、运行或恢复实验。[内置执行器操作示例](references/tools.md#正常循环与恢复)
- 对照短筛与正式轮的运行状态，区分可采纳的整版和仍需服务验证的算子。[GLM-5.3-Flash-W8A8 双机 C18–C23 实测](docs/tuning-runs/20261204-glm53-stateful-screening/README.md)
- 查看框架或算子如何从局部验证走到整网验收。[框架与算子实验](references/framework-and-kernel.md) · [GLM 双机调优案例](docs/tuning-runs/20261124-glm53-code-kernel/README.md)
- 按完整版本重排目标缺口，检查高低点配对、慢秩归因和发压前失败。[GLM C29 e4–C89 过程复盘](docs/tuning-runs/20261211-glm53-goal-gap-screening/README.md)
- 查看首 token 改善伴随解码吞吐回退时，这次实验怎样拆分请求和排查批次。[RTX 6000D 双机参数调优复盘](docs/tuning-runs/20261125-glm53-rtx6000d-parameter-tuning/README.md)
- 查看热前缀首词回退时，怎样用逐请求记录选择设备采集窗口。[256K 热前缀分级采集](docs/tuning-runs/20261202-r071-profiling-coverage/README.md)
- 查看两种分块如何改变流式停顿分布，以及单卡微测为何漏掉整模失败。[MiniMax 固定并发对照](docs/tuning-runs/20261202-minimax-fixed-load/README.md)
- 核对已验证的设备、框架版本和遗留问题。[Linux 与 Ascend 验证记录](docs/validation-20261124-linux-ascend.md)
