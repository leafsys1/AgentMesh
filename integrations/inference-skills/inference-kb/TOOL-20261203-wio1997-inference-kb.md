# TOOL-20261203-wio1997-inference-kb｜推理框架经验知识库

- **类型**　Skill
- **状态**　待复核
- **整理与提交**　wio1997，2026-12-03。Codex 协助整理和验证。长期维护人待仓库指定，由本 PR 跟踪。
- **用途**　查找与当前硬件、框架版本、负载和目标匹配的部署、排障及调优记录。为现场调优提供可复验线索，按授权把已整理并复核的资料发布到组织库。

## 获取与环境

- 从本私有仓库检出包含此条目的提交，安装时保留 `git rev-parse HEAD` 的结果。 [Skill 入口](SKILL.md)
- 来源为 2026-12-03 读取的推理框架优化项目正式版 `SKILL.md`，源文件 SHA-256 为 `9256fe412a0cb41f5131218c2550cbcd63943bb265065c86dbfeccca55d13582`。收录版补充跨项目安装入口、文档复核路径和调优过程中的按需检索。 [文档输入与入库](references/document-intake.md)
- 本地需要 Python 3.11 或以上、SQLite FTS5 和 JSON 支持。搜索源码需 `rg`。查询团队库须使用成员账号已获授权的 AgentMesh MCP。
- 同仓发布版本包含运行代码、规则和合成例。项目案例、生产实验原件、运行索引和本机认证配置由各自授权入口管理。复用外部原件时按来源权限和许可操作。

## 安装与最小使用

安装整个 `skills/knowledge/inference-kb/` 目录。用合成样例确认建索引、排名和证据字段读取，再查询实际获准访问的案例。 [安装和离线验证](README.md#安装)

## 验证与维护

- 2026-12-03 在 Linux、Python 3.11.16、SQLite 3.53.1 上由 Codex 复现文档中的全新安装。命令行和 MCP 均检索命中合成案例并回读 `ttft_ms=12`。随包回归覆盖组织目录分页和直接读回、模拟发布、任务检索权限、跨环境排序、CRLF 解析与定量原件指纹。组织接口单测使用模拟回执。验证范围为工具链和打包路径。
- 查不到本地案例时检查当前知识库路径、索引和原件相对路径。组织检索时核对目录、成员权限和 Hindsight 状态。仅能读到正文或摘要时，保留对应证据层级。 [本地排查](README.md#mcp-与项目数据) · [共享知识排查](references/agentmesh-memory.md)
- 升级时单独保留现有数据和配置，复跑离线入口与目标环境的只读查询。回退时使用此前记录的工具库提交。 [推理调优技能](https://github.com/wio1997/Inference-Toolbox/blob/1f0381677efb4ad22687baa7047267c3df3040fb/skills/inference-tuning/agent-led-inference-tuner/README.md) · [推理请求时间线](https://github.com/wio1997/Inference-Toolbox/blob/1f0381677efb4ad22687baa7047267c3df3040fb/skills/inference-tuning/inference-request-trace/README.md)
