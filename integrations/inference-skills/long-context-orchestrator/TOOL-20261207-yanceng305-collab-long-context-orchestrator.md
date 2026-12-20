# TOOL-20261207-yanceng305-collab-long-context-orchestrator｜长上下文任务编排

| 项目 | 记录 |
| --- | --- |
| 类型与状态 | Skill，待复核 |
| 提交人及维护人 | yanceng305-collab |
| 日期与来源 | 2026-12-07，从提交人提供的本地安装版引入。Codex 协助整理工具卡、安装说明和验证记录。 |
| 版本 | 当前 [SKILL.md](SKILL.md) 在 Git 中的 SHA-256 为 `d69ddfd86033c76a94a897d7356764b102155da37ff6c224b3a60754becad8dd`（LF）。复现时取同一提交下的四份参考页。 |
| 环境 | 可加载 Markdown skills 的客户端。已在 Windows（PowerShell）和 Linux（WSL Ubuntu，sh）核验 Git 检出和安装文件。使用时无额外 Python 包或设备依赖。并行调查和持久化使用宿主已提供、且当前任务获准使用的能力。 |

## 安装与最小使用

按[安装与示例](README.md)从仓库复制入口及参考页。单人可依次读取原件、核对冲突、完成交付。任务需要交接时，优先复用项目已有的进度记录和证据位置。

## 验证与维护

- 2026-12-15，yanceng305-collab 与 Codex 根据 GLM-5.3 C005 的实际交接补充[子会话复用、独立复核与结束条件](references/delegation.md#continue-hand-off-or-finish)。入口与安装方式不变。复核时可用同一补丁的继续排查、独立验收和后台任务未交接三种情况，分别检查上下文选择和运行归属。未测量上下文成本收益。
- 初次导入（`7cdf32f`）时，五份运行文件与本地来源逐字节一致。后续按评审修订入口和参考页，重新试装并核对仓库与试装副本，检查入口的四个相对链接，运行 `quick_validate.py` 校验 frontmatter。
- 跨平台校验：Windows 启用 `core.autocrlf=true`，Linux 使用默认检出设置。按 README 安装后，两个环境的五份运行文件均与同一提交的 Git 原件逐字节一致，入口的 SHA-256 与上表相符。
- 对 README 中的合成 R0/R1 材料作只读走查。A 点的增幅为 `(120 - 100) / 100 = 20%`，B 点仅有基线 80，现有证据不足以认定全部达标。新增的独立复验示例用 R2 的 A=119、B=100 对照 R0，分别为 +19%、+25%，按逐点门槛判定未全部通过。这项核验覆盖合成证据的判读与复算；跨会话自动发现、实际中断恢复和多代理协同仍待宿主实测。
- 若恢复时结论冲突，按[恢复与交付](references/recovery-completion.md)先查对应版本原件，复用仍有效的结论。升级时从同一 Git 提交获取五份运行文件，复做安装及示例；回退时恢复先前保留的整套版本。
- 推理任务可结合[自动调优 skill](https://github.com/wio1997/Inference-Toolbox/blob/1f0381677efb4ad22687baa7047267c3df3040fb/skills/inference-tuning/agent-led-inference-tuner/README.md)使用。本条目的示例不提供模型性能实测结果。
