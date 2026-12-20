# TOOL-20261124-yanceng305-collab-agent-led-inference-tuner｜Agent 主导的推理自动调优

- 类型：Skill
- 状态：待复核
- 提交人及维护人：yanceng305-collab，2026-11-24。Codex 协助整理与运行检查。
- 用途：在用户指定的目标、基线和资源范围内，根据实际请求选择布局、参数、框架或算子实验，逐负载复验并交接可复现版本。

## 获取与环境

本工具库提供[可直接安装的 Skill](README.md)，包含主入口、六项按需职责、执行代码、配置示例和 GLM 案例。运行代码固定自上游私有仓库 `4fa992229db9db429a91e47222d0380e82ee0579`。获取本库版本需要本库读取权限，查阅上游完整历史需要上游读取权限。上游未声明开源许可证，本条目用于私有工具库内部协作。[固定源码](https://github.com/yanceng305-collab/agent-led-inference-tuner/blob/4fa992229db9db429a91e47222d0380e82ee0579/src/agent_tuner) · [原始复用说明](https://github.com/yanceng305-collab/agent-led-inference-tuner/blob/4fa992229db9db429a91e47222d0380e82ee0579/docs/reuse-map.md)

Codex 客户端可在 Windows 或 Linux 安装指令。内置执行器使用 Linux、Python 3.10+，真实推理与测量依赖相应版本的框架、设备和客户端。已验证的硬件路径为 Ascend 上的 vLLM-Ascend，SGLang 与多节点的具体覆盖见验证记录。

## 安装与最小使用

从本工具库根目录将整个 `skills/inference-tuning/agent-led-inference-tuner/` 复制到 Codex 的技能目录。在新会话中输入 `使用 $agent-led-inference-tuner。只说明启动调优前需要确认的信息。`，预期得到目标、基线和发压环境的核对说明。Linux 可用 `python3 -m agent_tuner.cli --help` 核对执行模块，环境变量与完整命令见[安装步骤](docs/client-installation.md)。

调优按用户目标、项目口径和可用授权选择基线与压测入口。正式比较缺少关键条件时只暂停依赖该条件的操作。安装工具沿用用户授权。[现有 AISBench 工具](https://github.com/wio1997/Inference-Toolbox/blob/1f0381677efb4ad22687baa7047267c3df3040fb/tools/aisbench/README.md) · [部署、负载与评分口径](references/backend-workloads.md)

## 验证与维护

- **2026-12-15 子会话交接（待复核）**。yanceng305-collab 提交，Codex 协助核对[GLM-5.3 C005 的委派与诊断记录](docs/tuning-runs/20261215-c005-handoff/README.md)。按[子会话的复用与交接](SKILL.md#子会话的复用与交接)区分持续排查、独立验收和运行接管。复核仅使用历史记录，未启动新实验。

- **2026-12-15 历史最佳配置复核（待复核）**。用 `f048b30` 生成两组各三轮的合成比较和最佳配置。升级后先读取索引或先复评，均撤销计时边界误判导致的晋级，且无法用旧比较重新写入。同为 `wire` 或同为 `client_complete` 时原结论保留。[历史索引回归](tests/test_timing_history.py) · [复核规则](references/tools.md#原件与评分)
- **2026-12-15 计时边界复核（待复核）**。根据 fengwang324 和 leafsys1 的评审意见，补充旧报告计时冲突检查，分开记录流结束与 HTTP 响应清理。WSL Ubuntu Python 3.12.3 上 18 项[离线回归](tests/test_comparison.py)通过。模拟 `[DONE]` 和 EOF 两种结束方式，增加 15 ms 清理后收尾诊断仍为 20 ms，正式评分保留原边界。未做真机推理验证。
- **2026-12-14 指标边界与历史复算（待复核）**。yanceng305-collab 提交，Codex 协助实现。在 WSL Ubuntu Python 3.12.3 上通过 15 项[调优工具回归](tests/test_comparison.py)。用同刻交接、零时长、真实重叠和历史报告核对峰值，使用模拟流分离首数据、首内容与流收尾。新版写 `metric_schema=3`，旧报告按原峰值规则复算。[计时定义](references/backend-workloads.md#内置客户端与评分口径) · [跨版本比较](references/tools.md#原件与评分) · [运行方式](README.md#离线核对)

- **2026-12-14 候选选择和执行证据（待复核）**。yanceng305-collab 提交，Codex 协助实现。[筛选与整版复核](docs/tuning-runs/20261214-screening-and-windows/README.md)区分命中、配对、整版延迟和在途口径。WSL Ubuntu（Python 3.12.3）和两个 aarch64 Linux 容器（Python 3.12.16）各通过 11 项[离线回归](tests/test_comparison.py)，覆盖检验分辨率、延迟分母、原件归属与晋级复核。同一份 trace 经正常取回或 `collect` 补取均绑定 6/6 份原件。若补取批次后续校验失败，则不再采信该批的文件。四份 request 示例用临时任务目录验证到 prepare。比较测试使用合成原件和模拟测量结果。[复现命令](README.md#离线核对) · [原件绑定](references/tools.md#内置比较与晋级字段)

- **2026-12-11 逐点缺口与候选筛选（待复核）**。yanceng305-collab 提交，Codex 协助整理。根据 GLM 双机 C29 e4–C89 的归档回执，修订候选筛选、设备采集和项目控制器验证指引。案例附八点吞吐摘录及配对证据，本次使用既有数据离线复算。[案例与复算入口](docs/tuning-runs/20261211-glm53-goal-gap-screening/README.md)

- **2026-12-04 候选取舍与状态复现（待复核）**。yanceng305-collab 提交，Codex 协助整理。依据 GLM-5.3-Flash-W8A8 双机归档，修订候选排序、服务交回和多秩测时指引。案例附 C18/C19 正式八点和 C21/C22 配对摘录，本次更新采用离线复算。[案例与证据](docs/tuning-runs/20261204-glm53-stateful-screening/README.md)

- **2026-12-02 开放寻优与热缓存对照（待复核）**。本次修订结合既有 GLM、DeepSeek、MiniMax 归档走查，补充固定负载下的吞吐选优、多目标取舍和按副本核验缓存。[MiniMax 配对实测与失败样本](docs/tuning-runs/20261202-minimax-fixed-load/README.md)

- **本次收录（2026-11-24）**：用独立安装目录检查 Windows 与 Linux 复制步骤，在 Linux 从安装副本运行 CLI 帮助；检查包内 Python 语法、相对链接和运行代码与上游 Git 对象的一致性。无模型请求或设备占用。
- **上游实测**：Linux aarch64，vLLM 0.30.0+empty、vLLM-Ascend 0.30.0rc2、AISBench 3.1.20261013。单设备完成预热、正式请求及计时外重放，双设备 P/D 单请求在 D 端记录 91 个外部 KV token。使用 Qwen3-0.6B 配置与 dummy 权重，验证范围为部署、请求及传输。上游 CPU 通用回归 780 项通过，8 个失败项与改前一致，真实 AISBench 环境另有 2 项通过。三机、四机目标拓扑的真实通信和性能须在相应机组复验。[验证记录](docs/validation-20261124-linux-ascend.md) · [上游记录](https://github.com/yanceng305-collab/agent-led-inference-tuner/blob/4fa992229db9db429a91e47222d0380e82ee0579/docs/validation-20261124-linux-ascend.md)
- **排错与升级**：Skill 未被发现时核对 `CODEX_HOME` 和实际安装目录；原协议需要内置客户端无法提供的指标时，选用能提供原始观测的项目评分器。回退或更新时固定原工具库提交并保留在跑实验的源码快照。维护人更新上游 SHA 后重做安装、CLI 和受影响路径的验证。
- **关联案例**：[GLM 双机框架与算子调优](docs/tuning-runs/20261124-glm53-code-kernel/README.md)。案例中的负载点、硬件和阈值只适用于其原项目。
- **2026-11-26 指令修订（待复核）**。fengwang324 提交，Codex 协助。依据双机 NVIDIA RTX 6000D、GLM-5.3 FP8、SGLang v0.5.23-cu130 的实测，补充拓扑兼容性预检和生效配置对比。README 提供不同目标的填写示例，Decode 排查记录在对应案例。在 Windows 上核对 Skill 结构、链接和归档复盘的数据。[执行说明](roles/execution/SKILL.md) · [目标示例](README.md#怎样写清延迟目标和可接受的性能回退) · [案例复盘](docs/tuning-runs/20261125-glm53-rtx6000d-parameter-tuning/README.md) · [性能成果原件](https://github.com/wio1997/Inference-Performance-Results/blob/9d3b5f70748116e894e4454576bface9fb37ed96/results/NVIDIA-RTX-6000D/GLM-5.3-FP8/20261125/PERF-20261125-fengwang324-80k-600-c16-prefix-tuning.md)
