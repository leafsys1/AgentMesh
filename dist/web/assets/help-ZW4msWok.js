import{a as e,i as t,n,o as r,r as i,t as a}from"./index-DszQ3zcb.js";var o=r(e(),1),s=`1.3.165`,c=`# AgentMesh 使用手册

本手册适用于使用网页工作台或通过 MCP 与 AgentMesh 协作的员工，也供审核者和项目维护者查阅。员工先用本人组织账号接入，再明确工作属于哪个团队任务。工作台显示已保存的任务、产物和操作结果，后台继续处理知识索引、归档和定时整理。

示例以一次推理性能复测贯穿任务流程。把提示词里的示例任务号、项目、账号、文件名和日期换成自己的。发给已接入的工作 Agent 后，用任务号、产物版本、知识 ID 或操作回执在工作台核对结果。

**目录**　[接入与自检](#1-接入与自检) · [建立和接续任务](#2-建立和接续任务) · [执行与交接](#3-执行与交接) · [交付与审核](#4-交付与审核) · [知识与工作记忆](#5-知识与工作记忆) · [成果与日报](#6-成果与日报) · [日志与排障](#7-日志与排障) · [知识 Skill 开发](#附录-a-知识-skill-开发) · [MCP 工具索引](#附录-b-mcp-工具索引)

## 1. 接入与自检

### 选择工作入口

在[我的智能体](/agents)可创建托管智能体。等卡片显示可用后打开 CodexWeb，在实例内为 Codex、DSH 或 AGY 配置本人模型凭证。已有自建实例时，选择「添加外部 CodexWeb」，填写站点地址和该站点签发的访问密钥。网页工作台也可独立用于查看、认领和审核任务。

使用原生客户端时，在[MCP 接入](/access)为本人签发组织令牌。需要任务记忆召回时，可同时签发工作记忆令牌。下载凭据并复制安装提示词，交给日常使用的 Agent，在当前客户端或 Profile 合并配置后重新加载。保管好个人完整连接地址和令牌。

| 客户端 | 接入后检查 |
| --- | --- |
| Codex | 核对团队提示词、项目 Skill 和 SessionStart、UserPromptSubmit、PostToolUse、Stop 钩子。自建原生入口可用 \`/hooks\` 核对启用及信任状态。 |
| DSH | 核对实际运行的 Web 或本地 Profile 是否加载成员 MCP、团队提示词和续传插件。 |
| AGY | 核对成员 MCP、团队规则、Skill 和 SessionStart 钩子。 |
| ZCode | 按安装提示配置 Streamable HTTP MCP 和对应事件钩子。 |

### 核对账号和工具

从平时使用的团队入口新开会话。让 Agent 检查已加载的工具并通过 \`org_context\` 确认成员账号。在[接入日志](/logs/mcp)核对请求和客户端。需要使用任务记忆时，另查工作记忆令牌身份和后端状态。尚未关联任务时，任务记忆可能返回零命中。

在 CodexWeb 的项目设置可维护 \`AGENTS.md\`、项目 Skills 和配套脚本，子项目可查看上级预设。修改后用新的项目会话复验生效范围。托管实例打不开时，按[日志与排障](#7-日志与排障)核对入口和模型登录。

## 2. 建立和接续任务

在[团队任务](/tasks)按编号、标题或状态查找工作。看板按待领取、推进中、有阻塞、待审核和已验收组织任务。成员能执行哪些操作，由项目角色、任务可见范围、当前执行责任和会话绑定共同决定。私人工作可留在客户端。

### 从目标和验收要求建任务

创建前明确项目、工作目标、边界、验收项和可见范围，需要时指定负责人。项目工具返回可写项目，建任务后核对真实任务号。创建和领取是两个操作，刚发布的任务可留在「待领取」。

\`\`\`prompt
请在「推理平台」项目创建一个团队任务，标题叫「32K 推理性能复测」。在同一模型、输入集和并发下对比 SGLang 与 vLLM，验收时交付冷、热两种场景的 TTFT、TPOT 和吞吐对照表，附测试配置和原始结果。项目成员可见。先建立待领取任务，发我任务号。
\`\`\`

在任务详情确认受众和验收项。待领取任务可由创建者或项目维护者重新指派。维护者需要授权时，在「团队任务」选定项目后打开「项目授权」，为成员或群组设置角色，受限任务还需检查任务自己的可见范围。

### 查待办并认领

先查分给自己和可领取的任务，按任务号区分同名事项。选定后再让 Agent 认领。认领成功后核对当前会话是否获得上报权。

\`\`\`prompt
查一下分给我的任务，以及我能认领的任务。按任务号列出目标、验收项和当前状态，等我选定后再认领。
\`\`\`

\`\`\`prompt
我选 TASK-42「32K 推理性能复测」。请用 AgentMesh 认领并关联当前会话。告诉我是否取得上报权，以及第一步要核对哪些测试条件。如果任务已被别人领取，请把当前状态告诉我。
\`\`\`

### 从网页或上一会话接续

在网页已认领时，打开任务详情并复制「Agent 接续指令」，也可以直接发下面的指令。Agent 先读 \`task_get\`，通过 \`run_join\` 以当前稳定会话标识接续原执行，并使用回执给出的绑定。任务详情的「执行」应显示同一个运行和执行代次。

\`\`\`prompt
TASK-42 我已经在网页认领了。请读任务详情、最近检查点和已有证据，关联当前会话并接续原执行。先告诉我当前执行代次、上次做到哪里和下一步。如果旧会话还有作业在跑，先核对它的状态，确认后再继续。
\`\`\`

原会话恢复时先用 \`session_status\` 核对绑定、运行和上报权。接续到新会话或切换上报者时，先核对旧会话及正在运行的作业，再接管当前执行。发生阻塞或断网时按下一章复核实际现场。

## 3. 执行与交接

### 查询资源并预约

在[计算资源](/resources)查看已登记节点、卡号、租赁期限和预约。多个成员或任务可以同时预约同一节点的相同卡号。每条预约关联自己的任务、资源、卡号及含时区的开始和结束时间。预约到期自动结束，从「节点与卡」移入「预约记录」，无需手动释放。需要提前结束时，预约人可在「预约记录」中选择「提前结束」并填写依据。预约结束不会停止机器上的作业，实际用卡情况以采集结果为准。管理员维护资源台账，受控密码的查看计入审计。

\`\`\`prompt
TASK-42 需要在北京时间 2026-12-02 14:00–16:00 用「复测节点 A」的 0、1 号卡。请查台账并为我的任务登记这两张卡的共享使用时段。登记后告诉我预约编号、卡号和有效期。
\`\`\`

在「预约记录」核对预约人、卡号和有效期。

### 记录进展和代码版本

获得实质进展、发现阻塞或准备结束一轮时，提交检查点。写清本轮目标、已验证结果、证据、当前状态、下一步和协作需求。记录测试口径与实际环境，包含目标节点、容器、工作目录、证据目录及宿主卡号时，会形成资源观察记录。要同步 GitHub 版本时，先核实已推送的仓库、完整 SHA 和 Git 提交时间，并记录已知分支。

\`\`\`prompt
TASK-42 的 32K 冷测已经结束，热测还在排队。请从工作区的 results/32k-cold.csv 读取实际完成数、TTFT、TPOT 和吞吐，写一条中文检查点，注明并发、输出长度、证据路径和下一步。代码已推送，请核实当前提交确实在 GitHub 上，把仓库、完整 SHA、Git 提交时间和分支一起登记。缺少的数值标为待核实，提交后给我回执。
\`\`\`

在[任务检查点](/task-logs)核对状态、来源和证据，在[仓库看板](/repositories)核对提交与任务的对应关系。仓库详情提供有权查看的镜像、README、分支、提交及登记记录。管理者可为登记仓库设置展示分支和访问范围。需要同事答复时，在任务的「协作」留言或提问，回复与原问题关联。

### 断线、超时或继续 Goal

适用客户端的续传适配器会处理轮末材料和本机待传记录。Goal 产生可核对的阶段进展时，可以直接上报。写入超时先以操作回执或原请求键查询，确有待传记录时沿用原键补传。任务授权、绑定或代次变化后，重读任务和绑定，并核对旧作业状态再恢复。

\`\`\`prompt
刚才 TASK-42 上报时断网了。请先查原请求的回执和任务最新检查点。若已保存，给我原回执；若还在待传队列，用原请求键补传同一条。恢复执行前先确认远端复测是否仍在跑，避免重复启动。
\`\`\`

### 暂停并交接

确认暂停后，先清点现有作业和执行位置，在检查点记录暂停。保留关联供交接使用，整理已完成项、证据、剩余验收项和接手后的第一步。接收人从通知或待接手列表查看交接包，再确认接手。在任务详情核对最新执行责任。

\`\`\`prompt
我确认暂停 TASK-42，把后续热测交接给账号「接手人账号」。请先确认现有作业是否已停止或已由接手人明确接管，再记录暂停。交接里写清已完成的冷测、证据位置、尚缺的验收项和接手后第一步。发起后把交接状态告诉我，由对方确认接手。
\`\`\`

仅需停止本会话同步时，使用 \`stop_sync\`，已有记录可继续按权限访问。明确撤回共享时使用 \`revoke_sharing\`，关联材料的后续读取和派生会受限制。这两种操作都应由成员明确提出。

## 4. 交付与审核

### 提交证据文件

先明确要交付的文件及对应验收项。Markdown、文本、JSON 或 CSV 正文可直接保存，文本接口上限为 UTF-8 64 KiB。Excel 等二进制文件按申请票据、上传文件字节、提交版本三步完成。登记路径或外链时，平台保存的是引用。需要同事能下载原件时，选择上传文件。

\`\`\`prompt
请把工作区的 reports/32k对照复测.xlsx 原文件上传到 TASK-42，保存产物版本。上传后逐项对照任务验收要求，标出每项的证据；验收项都有证据时，引用已提交的版本送审。如果待审核状态挡住了补交，请告诉我到任务详情回退到推进中，等我回退后继续。
\`\`\`

在任务详情的「产物」核对文件名、版本和预览。在[任务检查点 → 产物](/task-logs?view=artifacts)可按日期、任务名或文件名查找历史版本。

### 送审、补件与验收

满足验收条件后，送审时逐项引用已提交的产物版本，保存审核快照。任务归属人可审核本人或 Agent 的提交，其他有权限的审核者可审核他人的提交。审核通过后看板显示「已验收」。

待审核时需要补件，可从任务详情回退到「推进中」，沿原执行补充文件后重新送审。审核退回后任务回到「待领取」，原提交记录仍可复查。

## 5. 知识与工作记忆

### 选择保存范围

| 材料 | 保存位置 | 如何核对 |
| --- | --- | --- |
| 执行过程和阶段依据 | 通过检查点派生到任务记忆，按任务归库 | 在[任务检查点 → 项目记忆](/task-logs?view=memory)按任务查看世界事实、经历和观察 |
| 来自任务的 Wiki 或复盘 | 在知识目录保存草稿，确认内容获准向部门全员公开后再发布 | 在「待发布草稿」看草稿，在组织知识目录核对已发布正文 |
| 可独立使用的共享案例 | 可在已关联或未关联任务的会话中发布到组织知识 | 按知识 ID 核对正文和索引状态 |

任务及证据的访问权限按原任务生效。发布前检查正文和引用的共享许可。通过[知识](/knowledge)可浏览组织目录、整理草稿、上传 Markdown、HTML、PDF、Word 或 PowerPoint 文件，也可核对定向共享记录。上传的材料先查看原目录里的「我的待发布草稿」，确认内容后再决定是否发布。

### 检索并核对适用性

先在组织知识目录按主题或关键词检索，必要时用语义召回补充候选。用知识 ID 打开已发布原文，核对所用框架、版本、测试条件和证据。用于接续任务时，应查该任务自己的最新检查点和授权记忆。

\`\`\`prompt
帮我在组织的「推理框架知识库」查“缓存命中但首字仍慢”的案例。关键词和相近问法都查一下，选两条最相关的并打开原文。给我知识 ID、各自适用的框架和负载，以及对当前环境最值得先验证的一项。
\`\`\`

### 发布经过验证的案例

先查重，预览拟分享的 Markdown。正文应写清验证条件、证据、适用范围与反例。获得部门全员共享授权后再发布。Agent 返回知识 ID 后，可从目录读回原文。在「日志查看 → 组织知识与记忆」核对索引。索引排队期间，正文仍可通过目录或关键词查询。

\`\`\`prompt
请把这次确认的「热缓存命中后仍有调度等待」整理成一篇独立案例。写清框架版本、测试口径、证据和适用条件，先查组织知识里有没有重复案例，再给我预览可共享正文。等我确认部门全员可见后，发布到「推理框架知识库」，给我知识 ID 和索引状态。
\`\`\`

开发自动检索与写回的项目 Skill 时，参照[知识 Skill 开发](#附录-a-知识-skill-开发)。

## 6. 成果与日报

### 发布可复查的成果卡

从[总览](/)的「验收成果」点击「全部成果」，即可进入[任务检查点 → 验收成果](/task-logs?view=results)，按项目名称或测试人搜索。点击「新建成果」，填写项目名称、测试人和资料来源。可选择授权任务、上传原件或填写 GitHub 链接。每张成果卡可上传 8 个文件，单文件不超过 16 MiB，合计不超过 48 MiB。

整理完成后核对摘要、对照表、环境与原始依据。缺少硬件、拓扑、运行参数或测试口径时，由创建者补充。需要共享时，在详情设置「组织可见」。创建者可下载原件，成员按权限阅读已共享成果。

### 整理和发布日报

在[日报](/reports)选择北京时间日期，通过授权检查点和工作记忆生成个人草稿。草稿里优先说明已验证结果、离目标的差距、阻塞和下一步。使用可比数据时注明口径，缺项须注明。确认草稿版本和发布群组后再发布。项目日报的生成及发布还需相应项目角色。

\`\`\`prompt
请根据北京时间 2026-12-01 我有权限的检查点和工作记忆生成个人日报草稿。查到草稿后给我预览，重点列出已验证结果、当前差距和明天计划。没有可比实测的地方写清缺哪一侧的数据。我确认内容和发布群组后再发布。
\`\`\`

平台每天北京时间 18:00 起将个人日报加入队列，由后台依次整理。需要整理知识时，可从知识页手动发起。缺少授权来源或生成失败时，查看站内通知和对应日志。后台也会根据已有授权来源核对缺失的归档、仓库版本及资源观察，新增记录标为「后台回补」。

## 7. 日志与排障

[站内通知](/notifications)显示指派、交接、阻塞、答复、审核及生成结果。打开通知指向的任务或文档确认。邮件投递按组织部署配置执行。

| 现象 | 核查与恢复 |
| --- | --- |
| Agent 能连接，工具未出现 | 检查实际客户端或 Profile，从[接入日志](/logs/mcp)核对账号和工具请求。重新连接后检查 \`tools/list\`。 |
| 上报提示绑定失效 | 对照任务的当前执行和 \`session_status\`，按[接续流程](#2-建立和接续任务)取得本会话回执，核对代次后重试。 |
| 有关键词结果，语义召回为空 | 按知识 ID 读原文，在[组织日志](/logs/mcp?view=organization)确认索引状态。索引完成后用另一种问法复查；失败时凭知识 ID 和错误码定位。 |
| 项目记忆查询返回 HTTP 500 | 在[工作记忆日志](/logs/mcp?view=memory)查来源和请求 ID，维护者据此检查后端。恢复后从原任务核对来源、命中和读取权限。 |
| 上传知识后目录找不到文件 | 查看原目录的「我的待发布草稿」或切换到「待发布草稿」。检查附件和共享范围后再发布。 |
| 托管智能体无法打开 | 从智能体卡片核对 HTTPS 入口。维护者检查网关探针。若页面可打开但模型登录失败，再检查实例出网和模型账号授权。 |
| 成果或日报无法发布 | 核对创建者、整理状态、来源可见范围和版本。个人日报另核对发布群组。 |
| 返回 401 或 403 | 检查账号、令牌用途、有效期和角色。报障时提供请求 ID、工具名及错误码，保管好完整连接地址。 |

员工可查本人操作日志。管理员在「成员与设置」管理账号、角色、群组、令牌和后台作业，并在「操作审计」核对关键变更。普通接入、工作记忆和组织知识日志分别按请求 ID、任务来源或知识 ID 定位。

## 附录 A. 知识 Skill 开发

### 定义触发条件与取证路径

在项目的 \`.agents/skills/\` 下创建与 Skill 名称一致的目录并保存 \`SKILL.md\`。用 YAML 的 \`name\` 和 \`description\` 声明适用问题。正文依次说明如何定位组织目录、查原文、核对证据与获得发布授权。使用 CodexWeb 时，可在「项目 Skills」上传完整目录，再从新项目会话验证。

### 默认搜索范围

\`inference-kb\` 默认搜索组织知识的顶层「推理框架知识库」及其**所有层级的子目录**。项目已提供 \`search_shared_cases\` 时，可用它发起默认检索。直接通过成员 MCP 查询时，按以下步骤操作。

1. 调用 \`knowledge_browse({})\` 获取完整目录树，找到「推理框架知识库」。沿 \`parent_id\` 收集该目录和所有后代目录的 ID。用户指定具体目录时，按指定范围查找。
2. 对范围内每个目录分别传 \`folder_id\` 调用 \`org_knowledge_search\`。需要语义候选时，同样逐目录调用 \`org_memory_recall\`。这两个工具的目录参数只匹配该目录下的文件，子目录需另传自己的 ID。语义索引不可用时，继续用可用的关键词查询和目录浏览，并说明实际查了哪些资料。
3. 按知识 ID 合并候选。把命中项的 \`id\` 作为 \`knowledge_id\` 传给 \`knowledge_browse\`，读回最相关的一到三条原文，核对目录仍在本次范围内，并确认 \`standalone=true\`、\`state=published\` 和部门全员可见。答复中附知识 ID、适用条件和证据引用。

接续当前任务时，从任务检查点核对进展。查本地案例、精确报错、配置键和源码符号时，使用项目里的本地 MCP、\`kb.py\` 或 \`rg\`。引用跨模型或跨负载的结论时，写清条件差异。需要追踪请求时保留 \`request_id\` 或客户端返回的 \`query_id\`。

### 写回与验收

混合报告中有独立对照和原始证据的改动，可各自整理为案例。同一改动的多个指标放在一起。只有组合 A/B 时保留组合结论，列清各改动和已观察到的路径，单点收益标为待验证。

用机制、场景和实验引用查重。旧汇总的证据和结论已被新条目完整承接时，可按项目规则用 \`supersedes\` 标识替代。仍有独立组合证据的旧条目保留，并关联新条目。起草时在 \`terms\` 中记录员工常用的自然短词和改动名。发布后用这些短词重查，并逐条读回登记的原件，确认有独立证据时能找到对应细项。

获得组织共享授权后，用 \`org_knowledge_write\` 发布已选定的 Markdown。正文最多 100,000 个 Unicode 字符，使用已有 \`folder_id\` 或顶层 \`folder_name\`。每次新发布由客户端生成请求键，超时重试沿用原键。独立组织案例不需要任务或绑定，任务检查点仍用对应的执行关联。

作者收到明确撤回要求后，按发布回执逐篇核对 ID，再用 \`org_knowledge_withdraw\` 提交 \`knowledge_id\`、\`confirm=true\` 和每篇独立的请求键。网络重试沿用原键。撤回后，组织目录及检索立即隐藏条目，后台按 ID 清理对应的 Hindsight 文档，审计记录保留。

| 回执或状态 | 验证 |
| --- | --- |
| \`knowledge_id\`、\`state=published\` | 按 ID 读回原文，核对目录和受众。独立案例应有 \`standalone=true\`。 |
| \`index_state=pending\` | 原文已发布，索引正在排队。在组织日志按知识 ID 查询。 |
| \`index_state=indexed\` | 改用另一种问法召回，结果应指向原知识 ID。 |
| 索引失败 | 核对错误码后，对符合条件的独立案例调用 \`org_memory_retain\` 补索引。 |

先用位于多级子目录的获准合成案例验收默认搜索。只给现象和测试条件，确认能从默认范围找到该案例，再用知识 ID 读回原文核对目录。另一位成员应能用关键词和口语问法查到同一原文。重复同一发布请求应返回原知识 ID。验证任务和组织范围时，分别核对任务关联和已发布的组织知识。撤回测试案例后，检查组织查询不可见并核对后台清理状态。

### 通用 Skill 模板

\`\`\`\`skill
---
name: agentmesh-org-knowledge
description: 使用成员自己的 AgentMesh MCP 查阅组织知识、语义召回全员共享案例，或将获准共享的经验写入组织知识库及其 Hindsight 索引。适用于有任务关联和未关联的 Agent 会话。
---

# AgentMesh 组织知识

使用当前员工已连接的 AgentMesh MCP。共享经验保留适用条件、验证结果、可公开的证据引用及反例。使用者或项目预设已授权共享本类经验时，沿用该范围。

## 检索

用 \`knowledge_browse({})\` 查目录，用 \`org_knowledge_search\` 按关键词查已发布知识。需要语义匹配时调用 \`org_memory_recall\`。检索参数为 \`query\`，可附 \`folder_id\` 与 \`limit\`。用 \`knowledge_browse(knowledge_id=...)\` 读回候选原文后引用。语义服务暂不可用时可继续关键词检索。

## 发布

用 \`org_knowledge_write\` 提交 \`client_request_id\`、\`audience="organization"\`、\`title\` 和 \`body\`。选择现有目录时传 \`folder_id\`，按顶层目录名称归档时传 \`folder_name\`。正文最多 100,000 个 Unicode 字符。请求超时使用同一请求键核对回执或重试。

\`state=published\` 表示原文已向组织发布。以返回的 \`knowledge_id\` 读回内容和 \`index_state\`，\`indexed\` 表示 Hindsight 文档已核实。给已发布的独立 Markdown 补索引或重试失败索引时，调用 \`org_memory_retain\` 并传 \`knowledge_id\`、\`audience="organization"\` 和本次操作的 \`client_request_id\`。

## 已关联任务的会话

团队任务的检查点仍由 \`run_report\` 按现有任务绑定上报。组织工具只传当前选定的可共享经验。会话启用 Skill 或执行只读检索时，私人对话和原任务材料保留各自的可见范围。
\`\`\`\`

### 推理框架案例 Skill

这个原件依赖其项目里的 \`kb.py\`、\`save_case_draft\`、本地案例库和 \`references/\` 资料。其他项目可以使用上面的通用模板。

\`\`\`\`skill
---
name: inference-kb
description: 检索和维护 SGLang、vLLM-Ascend 等推理框架的部署、排障与调优经验。用现象、错误、源码符号或部署环境找历史案例，回查实验原件，判断性能和正确性结论的适用范围，记录检索反馈或沉淀复验和反例。
---

# 推理框架经验知识库

从推理框架优化主项目根目录使用 [inference-kb](../../../inference-kb/README.md)。接续任务先读子项目当前进度和运行 ID。需要实际部署、压测或设备 trace 时，按主项目 [AGENTS.md](../../../AGENTS.md) 的入口和授权执行。

## 从问题找到原件

1. 保留用户的现象、错误原文、条目 ID 或精确符号。提取现场已确认的框架及版本、模型、卡型、部署布局和负载。按可能经过的执行阶段补充一组机制检索词，保留未知项。例如「命中却出首字慢」同时查 TTFT、调度等待和 KV 回迁，缓存层级留待核实。
2. 团队共享经验从 AgentMesh 部门知识库的「推理框架知识库」及其所有层级的子目录查。可用 \`search_shared_cases\` 完成默认检索。直接使用成员 MCP 时，先通过 \`knowledge_browse({})\` 取得目录树，再按 [团队共享知识接入](references/agentmesh-memory.md) 对每个目录分别执行关键词检索和所需的 Hindsight 语义召回。按知识 ID 合并候选，读回已发布的原文。任务进度和检查点只用于核对当前任务。本地案例、精确 ID、报错、配置键和源码符号用本地 MCP、\`kb.py\` 或 \`rg\` 查询。
3. 用症状词和已知环境互补检索，打开最相关的一到三条，保留反例和更正关系。需要返回结构化查询回执时，按调用顺序保留原始 \`query_id\` 或 AgentMesh \`request_id\`，注明实际搜索入口。
4. 从条目或任务记录沿运行 ID 打开实验原件。读数字时核对实际配置、负载、计时边界、统计口径和输出验收。引用受控 A/B 时，写明是否为同一实例及两臂保持一致的关键条件。查当前实现时绑定生效版本，核对开关、定义、调用链及实际派发，使用当前配置、日志或 trace 确认目标分支。仅有源码时可以说明实现允许的路径，把请求是否走过该路径列为待核对。
5. 对照当前场景的关键差异。搜索的环境匹配仅覆盖已输入且索引支持的字段，再核对量化、并行布局、缓存或传输后端、输入和输出长度、并发及流量形态等与问题有关的条件。跨框架、跨后端或跨负载时说明可复用的机制和检查方法，将历史数字绑定到原实验。涉及延迟分段、执行路径或正式采用判断时，使用 [推理证据核对](references/inference-evidence.md)。

回答给出可回查的条目和运行、当前适用条件，以及一项能区分首要解释的检查。按原件区分目标路径是否生效、输出是否合格、性能有无改善和候选是否可采用。证据不足时说明缺失的原件或事件。

用户询问上线或推广时，把目标负载的第一项检查写成可执行的基线对照。先用实际运行证据确认候选分支生效，再用同一批请求和原版配对核验输出，并按目标负载的端到端指标判断能否采用。只需简短建议时，将路径确认和输出判据放在同一项检查中。路径生效说明候选确实被测到，配对结果才能支持质量和性能判断。

## 记录反馈与写回

- 用户指出搜对、漏搜、场景套错或发现原件失联时，在获准维护的范围内保存真实查询条件、索引版本、候选和已核对的预期条目。确认漏搜后补别名、标签或入口，按原问法重查。场景套错补适用边界，原件失联修引用。 [检索反馈格式](references/records.md#检索反馈记录)
- 混合报告入库前，逐点核对实际变化、比较臂、可归因指标和原件。能独立复用且有独立对照的主张分别起草，各自绑定运行、触发条件和边界。同一改动的多个指标一起保存。只有组合 A/B 时，保留一条组合主张，列全成员和各自已观察到的路径，把单点收益列为待验证。 [经验条目格式](references/records.md#经验条目格式)
- 用机制、场景和实验引用查重。同一主张的新证据补入原条目，新负载改变适用范围时更新或关联条目。拆旧汇总时，先核对新细项是否完整承接其证据和结论。仅作汇编且已被完整承接的旧条目可用 \`supersedes\` 退出普通检索。仍有独立组合证据的条目保留，并用链接关联细项。环境或采集失败、路径未命中、有效 A/B 退化分别记录实际原因。
- 起草时将原报告、用户问法和旧条目中能指向该改动的短词写入 \`terms\`。组合条目也保留各成员的名字，方便从任一成员找到组合证据。发布后逐点用这些自然短词重查，确认有独立证据时优先找到对应细项。仅用新 ID、运行号或新标题查回会漏掉用户实际问法的排序问题。若旧汇总仍挡在前面，复核术语和替代关系后再确认索引。
- 调用 \`save_case_draft\` 后使用回执中的实际条目 ID。回执为 \`already_published\` 时读取已有条目并核对索引。需更新时使用当前版本 SHA，在授权范围内发布，再回读每条已登记的原件。任务进度保留经验 ID 和当前决定。 [调用与反馈流程](../../../推理知识库调用与反馈流程.md)
- 获准对部门全员共享的经验整理成独立 Markdown，发布到 AgentMesh「推理框架知识库」。用成员 MCP 的 \`org_knowledge_write\` 同时发布并排队索引。用 \`knowledge_browse\` 核对原文和索引状态。独立会话和已关联任务的会话调用相同入口，使用本次获准共享的正文。个人任务材料需单独核对公开范围，团队查询只接收本次从部门目录确认可见的结果。 [共享知识发布和索引](references/agentmesh-memory.md#发布与同步)
\`\`\`\`

## 附录 B. MCP 工具索引

下面列出工具用途、必填参数和输入结构。条件必填项按具体动作核对。员工日常从对应章节的提示词开始，集成或排查时再查参数。写入超时保留原请求键和操作名，到「日志查看」或通过 \`operation_get\` 核对。

### org_context

**类型**　只读查询

只读入口。新会话首条明确交办团队工作或首次启动团队工作 Goal，且已查明未关联时，可用 org_context 获取可领取任务。优先用一次原生提问提供已有任务、新建并关联、保持私人，等员工确认再写入。普通问答和私人话题不触发。员工问「看看有没有待接的新任务」「有什么任务可领」时直接调用 org_context({})，用 claimable_tasks 回答，逐项给出 TASK 编号、标题和项目。claimable_tasks 由服务端按当前账号和领取规则筛选，含指派给本人及未指派的可领任务。已有项目 ID 时才用项目过滤。查看清单不会关联或领取。

**必填参数**　按操作说明选择字段

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "project_id": {
      "description": "可选过滤，通常省略或传 null。使用项目工具返回的 ID。",
      "anyOf": [
        {
          "type": "string",
          "minLength": 0,
          "maxLength": 160
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "additionalProperties": false
}
\`\`\`

### project_list

**类型**　只读查询

列出当前员工有权访问的项目、可否创建任务及唯一可写的团队项目。新建团队任务时先用 {} 获取项目和结构化 task_form。把缺失字段分别作为同一次客户端提问的 questions 数组项，每个字段一个独立填空或选项。也可按项目名搜索。

**必填参数**　按操作说明选择字段

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "query": {
      "type": "string",
      "minLength": 1,
      "maxLength": 160,
      "description": "可选项目名称关键词。未指定项目时省略。"
    }
  },
  "additionalProperties": false
}
\`\`\`

### task_search

**类型**　只读查询

按标题关键词或 TASK-编号查找授权任务。列出可领取任务传 filters:{claimable:true}，省略 query 和 mine，除非员工明确给出标题、编号或只看本人相关范围。自然问句、状态词和项目名不填入 query。查询不会建立会话关联。

**必填参数**　按操作说明选择字段

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "query": {
      "type": "string",
      "minLength": 0,
      "maxLength": 120
    },
    "filters": {
      "type": "object",
      "properties": {
        "project_id": {
          "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
          "anyOf": [
            {
              "type": "string",
              "format": "uuid",
              "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
            },
            {
              "type": "null"
            }
          ]
        },
        "status": {
          "anyOf": [
            {
              "type": "string",
              "enum": [
                "draft",
                "ready",
                "in_progress",
                "blocked",
                "in_review",
                "done",
                "cancelled"
              ]
            },
            {
              "type": "null"
            }
          ]
        },
        "mine": {
          "type": "boolean"
        },
        "claimable": {
          "description": "只返回当前账号有权限领取的待领任务，包括未指派的任务。",
          "type": "boolean"
        }
      },
      "additionalProperties": false
    },
    "cursor": {
      "anyOf": [
        {
          "type": "string",
          "pattern": "^\\\\d{1,16}$"
        },
        {
          "type": "null"
        }
      ]
    },
    "limit": {
      "default": 20,
      "type": "integer",
      "minimum": 1,
      "maximum": 50
    }
  },
  "additionalProperties": false
}
\`\`\`

### task_get

**类型**　只读查询

读取任务目标、验收项、检查点、产物清单、交接及材料包。要读列表中某个文本成果的正文，使用 document_read。

**必填参数**　\`task_id\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "task_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "sections": {
      "maxItems": 10,
      "type": "array",
      "items": {
        "type": "string",
        "enum": [
          "overview",
          "progress",
          "runs",
          "artifacts",
          "collaboration",
          "knowledge",
          "sharing",
          "submissions",
          "repositories",
          "capsule"
        ]
      }
    }
  },
  "required": [
    "task_id"
  ],
  "additionalProperties": false
}
\`\`\`

### task_create

**类型**　写入操作

发布团队待领取任务并自动为创建者建立工作关联。可见范围为项目成员或指定成员。私人工作留在客户端。先调用 project_list，员工可按名称选项目。仅一个可写团队项目时经用户确认可省略项目字段。按 task_form 一次补齐缺项并确认发布。已知当前会话稳定标识时传 native_session_ref。回执返回任务和 binding，需要开始执行时按用户要求调用 task_claim。

**必填参数**　\`client_request_id\`、\`title\`、\`goal\`、\`acceptance\`、\`visibility\`、\`sharing_intent\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$",
      "description": "Agent 为本次发布生成的请求键。重试使用同一个值，无需用户提供。"
    },
    "project_id": {
      "description": "可选，使用项目工具返回的 ID。按 project_name 指定时可省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "project_name": {
      "type": "string",
      "minLength": 1,
      "maxLength": 160,
      "description": "可选，项目工具返回的完整项目名。任务标题填 title。"
    },
    "title": {
      "type": "string",
      "minLength": 1,
      "maxLength": 160
    },
    "goal": {
      "type": "string",
      "minLength": 1,
      "maxLength": 8000
    },
    "constraints": {
      "default": [],
      "maxItems": 20,
      "type": "array",
      "items": {
        "type": "string",
        "minLength": 1,
        "maxLength": 600
      }
    },
    "acceptance": {
      "minItems": 1,
      "maxItems": 20,
      "type": "array",
      "items": {
        "type": "string",
        "minLength": 1,
        "maxLength": 600
      }
    },
    "visibility": {
      "type": "string",
      "enum": [
        "project",
        "restricted"
      ]
    },
    "sharing_intent": {
      "type": "string",
      "const": "user_confirmed"
    },
    "allowed_members": {
      "default": [],
      "maxItems": 40,
      "type": "array",
      "items": {
        "type": "string",
        "pattern": "^[a-z][a-z0-9-]{0,31}$"
      }
    },
    "assignee_id": {
      "type": "string",
      "pattern": "^[a-z][a-z0-9-]{0,31}$"
    },
    "reviewer_id": {
      "type": "string",
      "pattern": "^[a-z][a-z0-9-]{0,31}$"
    },
    "template": {
      "default": "general",
      "type": "string",
      "enum": [
        "general",
        "deployment",
        "benchmark",
        "accuracy",
        "incident",
        "handoff"
      ]
    },
    "native_session_ref": {
      "description": "客户端提供的本会话稳定标识，已知时填写。",
      "type": "string",
      "minLength": 1,
      "maxLength": 120
    }
  },
  "required": [
    "client_request_id",
    "title",
    "goal",
    "acceptance",
    "visibility",
    "sharing_intent"
  ],
  "additionalProperties": false
}
\`\`\`

### task_assign

**类型**　写入操作

按任务创建者或项目维护者要求指派待领取任务。先用 task_search 和 task_get 取任务和版本。没有填写清楚接收人时确认其账号。已有执行责任的任务通过 task_handoff 交接。

**必填参数**　\`client_request_id\`、\`task_id\`、\`expected_version\`、\`assignee_id\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "task_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "expected_version": {
      "type": "integer",
      "exclusiveMinimum": 0,
      "maximum": 9007199254740991
    },
    "assignee_id": {
      "anyOf": [
        {
          "type": "string",
          "pattern": "^[a-z][a-z0-9-]{0,31}$"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "client_request_id",
    "task_id",
    "expected_version",
    "assignee_id"
  ],
  "additionalProperties": false
}
\`\`\`

### task_discuss

**类型**　写入操作

向已授权关联的团队任务发留言、提问或答复。只发送用户明确同意共享的当前任务内容。

**必填参数**　\`client_request_id\`、\`task_id\`、\`binding_id\`、\`kind\`、\`body\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "task_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "binding_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "kind": {
      "type": "string",
      "enum": [
        "comment",
        "question",
        "answer"
      ]
    },
    "body": {
      "type": "string",
      "minLength": 1,
      "maxLength": 5000
    },
    "target_id": {
      "anyOf": [
        {
          "type": "string",
          "pattern": "^[a-z][a-z0-9-]{0,31}$"
        },
        {
          "type": "null"
        }
      ]
    },
    "question_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "client_request_id",
    "task_id",
    "binding_id",
    "kind",
    "body"
  ],
  "additionalProperties": false
}
\`\`\`

### session_attach

**类型**　写入操作

用于用户明确要求把工作会话加入已有任务。统一启用选定产物、阶段和交接归档、日报、Wiki 草稿、工作记忆。已知时填写当前会话稳定标识 native_session_ref。新建任务和认领待办时会自动建立关联。

**必填参数**　\`client_request_id\`、\`task_id\`、\`user_confirmation\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "task_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "share_policy": {
      "description": "兼容旧客户端，当前关联采用统一任务提交用途。",
      "type": "object",
      "properties": {
        "level": {
          "default": "task_summary",
          "type": "string",
          "const": "task_summary"
        },
        "allow_selected_artifacts": {
          "default": true,
          "type": "boolean"
        },
        "auto_archive_progress": {
          "description": "经用户同意后，将后续阶段进展、交接检查点自动归档为 Markdown 产物。需要同时允许提交产物。",
          "type": "boolean"
        },
        "allow_report_derivation": {
          "default": true,
          "type": "boolean"
        },
        "allow_wiki_derivation": {
          "default": false,
          "type": "boolean"
        },
        "allow_memory_derivation": {
          "default": false,
          "type": "boolean"
        }
      },
      "additionalProperties": false
    },
    "user_confirmation": {
      "type": "object",
      "properties": {
        "confirmed": {
          "type": "boolean",
          "const": true
        },
        "method": {
          "type": "string",
          "const": "native_conversation"
        },
        "policy_version": {
          "type": "string",
          "const": "1.1"
        }
      },
      "required": [
        "confirmed",
        "method",
        "policy_version"
      ],
      "additionalProperties": false
    },
    "native_session_ref": {
      "type": "string",
      "minLength": 1,
      "maxLength": 120
    },
    "existing_binding_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "expected_generation": {
      "type": "integer",
      "exclusiveMinimum": 0,
      "maximum": 9007199254740991
    }
  },
  "required": [
    "client_request_id",
    "task_id",
    "user_confirmation"
  ],
  "additionalProperties": false
}
\`\`\`

### session_status

**类型**　只读查询

按本人绑定、指定任务或当前会话的稳定标识查已有协作状态，查询不会附着新会话。新会话首条明确交办团队工作或首次启动团队工作 Goal 时，可先只读核对当前会话是否已关联。已关联、已提醒或已选择私人的会话跳过归属提醒。按会话查询会返回最近检查点及 can_report。提供 binding_id 时读取该绑定，若同时提供会话标识则核对其是否一致。原会话恢复时沿用有效的 binding_id、run_id、epoch 和 generation。

**必填参数**　按操作说明选择字段

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "binding_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "task_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "native_session_ref": {
      "type": "string",
      "minLength": 1,
      "maxLength": 120
    }
  },
  "additionalProperties": false
}
\`\`\`

### task_claim

**类型**　写入操作

按用户明确要求认领任务。先用 org_context 的 claimable_tasks 找待办。传真实任务 ID、最新版本和固定请求键。新会话有 native_session_ref 就填写，此时 binding_id 省略或传 null，服务端自动关联。多个匹配时按编号请用户选定。仅查看时用只读工具。

**必填参数**　\`client_request_id\`、\`task_id\`、\`expected_version\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "task_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "binding_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "native_session_ref": {
      "type": "string",
      "minLength": 1,
      "maxLength": 120
    },
    "expected_version": {
      "type": "integer",
      "exclusiveMinimum": 0,
      "maximum": 9007199254740991
    }
  },
  "required": [
    "client_request_id",
    "task_id",
    "expected_version"
  ],
  "additionalProperties": false
}
\`\`\`

### run_join

**类型**　写入操作

员工要求继续自己在网页认领的任务时，用 task_search 和 task_get 找当前执行，调用本工具，requested_role=reporter，省略网页 binding_id。已知时传当前 native_session_ref。会自动关联员工的 Agent 并保留同一 run_id 和 epoch。读取回执中的 binding.id 和 generation，用 run_report 提交。已有其他 Agent 上报时，先核对旧会话及远端作业，再用 replace_binding_id 与 reconciled 转移。旁观使用本人已有 binding_id。

**必填参数**　\`client_request_id\`、\`run_id\`、\`requested_role\`、\`expected_epoch\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "run_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "requested_role": {
      "type": "string",
      "enum": [
        "observer",
        "reporter"
      ]
    },
    "expected_epoch": {
      "type": "integer",
      "exclusiveMinimum": 0,
      "maximum": 9007199254740991
    },
    "binding_id": {
      "description": "当前 Agent 已关联时传真实 binding_id。接续网页认领时省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "native_session_ref": {
      "description": "当前 Agent 会话的稳定标识。若同时传 binding_id，两者必须一致。",
      "anyOf": [
        {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        {
          "type": "null"
        }
      ]
    },
    "replace_binding_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "reconciled": {
      "anyOf": [
        {
          "type": "boolean",
          "const": true
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "client_request_id",
    "run_id",
    "requested_role",
    "expected_epoch"
  ],
  "additionalProperties": false
}
\`\`\`

### run_report

**类型**　写入操作

有实质进展、阻塞或准备结束本轮时保存已授权的检查点。中文任务的检查点使用简体中文撰写阶段标题、摘要、决策、阻塞和下一步。保留技术名词、指标、阶段编号、提交号和证据路径原文。会话回复和检查点分别撰写，上报时也须核对语言。按统一总结格式记录任务 / 轮次 / 时间、本轮已验证、证据与成果、执行环境与位置、当前状态、下一步、需要谁协作。详细模板 hub://templates/task-summary/1。执行位置填 checkpoint.execution_context，已知宿主计算卡时填写 card_ids，访问入口只填引用。自己继续时 checkpoint.collaboration 填「暂无，由当前执行者继续」。已知轮次写入 checkpoint.turn。可附选定小文本。若有新需求，将员工已授权共享的业务要点写入 checkpoint.user_context。用户允许同步代码版本时，将与任务有关、已推送到 GitHub 的提交填入 git_commits，使用真实仓库名、完整 SHA 和 Git 提交时间。员工可在仓库看板打开该提交。超时用原请求键查回执。

**必填参数**　\`client_request_id\`、\`binding_id\`、\`run_id\`、\`epoch\`、\`checkpoint\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "binding_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "run_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "epoch": {
      "type": "integer",
      "exclusiveMinimum": 0,
      "maximum": 9007199254740991
    },
    "expected_generation": {
      "type": "integer",
      "exclusiveMinimum": 0,
      "maximum": 9007199254740991
    },
    "preserve_state": {
      "description": "续传补交旧轮末摘要时才设 true。记录当前状态（尤其暂停交接）时省略或设 false。",
      "type": [
        "boolean",
        "null"
      ]
    },
    "checkpoint": {
      "type": "object",
      "properties": {
        "collaboration": {
          "type": "string",
          "minLength": 1,
          "maxLength": 500
        },
        "execution_context": {
          "type": "object",
          "properties": {
            "target": {
              "type": "string",
              "minLength": 1,
              "maxLength": 160
            },
            "access_ref": {
              "type": "string",
              "minLength": 1,
              "maxLength": 240
            },
            "container": {
              "type": "string",
              "minLength": 1,
              "maxLength": 200
            },
            "workdir": {
              "type": "string",
              "minLength": 1,
              "maxLength": 400
            },
            "evidence_dir": {
              "type": "string",
              "minLength": 1,
              "maxLength": 400
            },
            "devices": {
              "type": "string",
              "minLength": 1,
              "maxLength": 240
            },
            "card_ids": {
              "description": "已知宿主卡号时按独立项填写，供计算资源页面核对；设备映射继续填 devices。",
              "minItems": 1,
              "maxItems": 64,
              "type": "array",
              "items": {
                "type": "string",
                "pattern": "^[a-zA-Z\\\\d][a-zA-Z\\\\d_.-]{0,23}$"
              }
            },
            "reservation": {
              "type": "string",
              "minLength": 1,
              "maxLength": 160
            }
          },
          "additionalProperties": false
        },
        "kind": {
          "type": "string",
          "enum": [
            "progress",
            "blocked",
            "turn_end",
            "handoff",
            "correction"
          ]
        },
        "stage": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        "summary": {
          "type": "string",
          "minLength": 1,
          "maxLength": 8000
        },
        "user_context": {
          "description": "仅填写本任务经员工授权可共享的需求摘要，省略凭据、聊天原文和私人内容。",
          "type": "string",
          "minLength": 1,
          "maxLength": 600
        },
        "decisions": {
          "default": [],
          "maxItems": 20,
          "type": "array",
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 600
          }
        },
        "blockers": {
          "default": [],
          "maxItems": 20,
          "type": "array",
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 600
          }
        },
        "next_actions": {
          "default": [],
          "maxItems": 20,
          "type": "array",
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 600
          }
        },
        "evidence_refs": {
          "default": [],
          "maxItems": 25,
          "type": "array",
          "items": {
            "type": "string",
            "format": "uuid",
            "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
          }
        },
        "corrects_checkpoint_id": {
          "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
          "anyOf": [
            {
              "type": "string",
              "format": "uuid",
              "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
            },
            {
              "type": "null"
            }
          ]
        },
        "reported_state": {
          "default": "working",
          "type": "string",
          "enum": [
            "working",
            "waiting_input",
            "waiting_resource",
            "waiting_external",
            "paused",
            "completed",
            "failed",
            "cancelled"
          ]
        },
        "update_due_at": {
          "type": "string",
          "format": "date-time",
          "pattern": "^(?:(?:\\\\d\\\\d[2468][048]|\\\\d\\\\d[13579][26]|\\\\d\\\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\\\d|30)|(?:02)-(?:0[1-9]|1\\\\d|2[0-8])))T(?:(?:[01]\\\\d|2[0-3]):[0-5]\\\\d:[0-5]\\\\d(?:\\\\.\\\\d+)?(?:Z|([+-](?:[01]\\\\d|2[0-3]):[0-5]\\\\d)))$"
        },
        "turn": {
          "type": "object",
          "properties": {
            "mode": {
              "type": "string",
              "enum": [
                "conversation",
                "goal"
              ]
            },
            "number": {
              "type": "integer",
              "exclusiveMinimum": 0,
              "maximum": 9007199254740991
            },
            "occurred_at": {
              "type": "string",
              "format": "date-time",
              "pattern": "^(?:(?:\\\\d\\\\d[2468][048]|\\\\d\\\\d[13579][26]|\\\\d\\\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\\\d|30)|(?:02)-(?:0[1-9]|1\\\\d|2[0-8])))T(?:(?:[01]\\\\d|2[0-3]):[0-5]\\\\d:[0-5]\\\\d(?:\\\\.\\\\d+)?(?:Z|([+-](?:[01]\\\\d|2[0-3]):[0-5]\\\\d)))$"
            },
            "task_point": {
              "type": "string",
              "minLength": 1,
              "maxLength": 240
            },
            "goal_ref": {
              "type": "string",
              "minLength": 1,
              "maxLength": 120
            }
          },
          "required": [
            "mode",
            "number",
            "occurred_at",
            "task_point"
          ],
          "additionalProperties": false
        }
      },
      "required": [
        "kind",
        "stage",
        "summary"
      ],
      "additionalProperties": false
    },
    "selected_documents": {
      "maxItems": 5,
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "title": {
            "type": "string",
            "minLength": 1,
            "maxLength": 160
          },
          "format": {
            "type": "string",
            "enum": [
              "markdown",
              "text",
              "json",
              "csv"
            ]
          },
          "content": {
            "type": "string",
            "minLength": 1,
            "maxLength": 65536
          },
          "source_refs": {
            "default": [],
            "maxItems": 25,
            "type": "array",
            "items": {
              "type": "string",
              "format": "uuid",
              "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
            }
          },
          "document_id": {
            "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
            "anyOf": [
              {
                "type": "string",
                "format": "uuid",
                "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
              },
              {
                "type": "null"
              }
            ]
          },
          "expected_version": {
            "type": "integer",
            "exclusiveMinimum": 0,
            "maximum": 9007199254740991
          }
        },
        "required": [
          "title",
          "format",
          "content"
        ],
        "additionalProperties": false
      }
    },
    "git_commits": {
      "maxItems": 10,
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "repository": {
            "description": "GitHub 仓库的 owner/repo 或 HTTPS 仓库地址。",
            "type": "string",
            "maxLength": 256
          },
          "sha": {
            "type": "string",
            "pattern": "^[a-f0-9]{40}$",
            "description": "已推送的完整 40 位 commit SHA。"
          },
          "branch": {
            "type": "string",
            "minLength": 1,
            "maxLength": 160
          },
          "committed_at": {
            "type": "string",
            "format": "date-time",
            "pattern": "^(?:(?:\\\\d\\\\d[2468][048]|\\\\d\\\\d[13579][26]|\\\\d\\\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\\\d|30)|(?:02)-(?:0[1-9]|1\\\\d|2[0-8])))T(?:(?:[01]\\\\d|2[0-3]):[0-5]\\\\d:[0-5]\\\\d(?:\\\\.\\\\d+)?(?:Z|([+-](?:[01]\\\\d|2[0-3]):[0-5]\\\\d)))$",
            "description": "Git 提交时间（含时区，可用 git log -1 --format=%cI）。"
          },
          "note": {
            "type": "string",
            "maxLength": 500
          }
        },
        "required": [
          "repository",
          "sha",
          "committed_at"
        ],
        "additionalProperties": false
      }
    }
  },
  "required": [
    "client_request_id",
    "binding_id",
    "run_id",
    "epoch",
    "checkpoint"
  ],
  "additionalProperties": false
}
\`\`\`

### document_save

**类型**　写入操作

直接保存明确选定的 Markdown、文本、JSON 或 CSV 正文，UTF-8 最大 64 KiB。修订新建版本，路径不视为内容。

**必填参数**　\`client_request_id\`、\`task_id\`、\`binding_id\`、\`title\`、\`format\`、\`content\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "task_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "binding_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "run_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "title": {
      "type": "string",
      "minLength": 1,
      "maxLength": 160
    },
    "format": {
      "type": "string",
      "enum": [
        "markdown",
        "text",
        "json",
        "csv"
      ]
    },
    "content": {
      "type": "string",
      "minLength": 1,
      "maxLength": 65536
    },
    "source_refs": {
      "default": [],
      "maxItems": 25,
      "type": "array",
      "items": {
        "type": "string",
        "format": "uuid",
        "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
      }
    },
    "document_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "expected_version": {
      "type": "integer",
      "exclusiveMinimum": 0,
      "maximum": 9007199254740991
    }
  },
  "required": [
    "client_request_id",
    "task_id",
    "binding_id",
    "title",
    "format",
    "content"
  ],
  "additionalProperties": false
}
\`\`\`

### document_read

**类型**　只读查询

读取有权查看的 Markdown、文本、JSON 或 CSV 成果正文。artifact_version_id 使用 task_get 的 artifacts 列表中该版本的 id。

**必填参数**　\`artifact_version_id\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "artifact_version_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    }
  },
  "required": [
    "artifact_version_id"
  ],
  "additionalProperties": false
}
\`\`\`

### artifact_manage

**类型**　写入操作

prepare 使用任务、绑定、文件名、类型、字节数取得短期上传票据。上传正确字节后使用 commit 和 upload_id 提交。register_link 传任务、绑定、标题、引用类型和地址，外部链接或本地路径表示引用。与当前操作无关的可选字段省略或传 null。

**必填参数**　\`client_request_id\`、\`action\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "action": {
      "type": "string",
      "enum": [
        "prepare",
        "commit",
        "register_link"
      ]
    },
    "task_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "binding_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "run_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "upload_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "filename": {
      "anyOf": [
        {
          "type": "string",
          "minLength": 1,
          "maxLength": 180
        },
        {
          "type": "null"
        }
      ]
    },
    "mime": {
      "anyOf": [
        {
          "default": "application/octet-stream",
          "type": "string",
          "maxLength": 120,
          "pattern": "^[\\\\w.+-]+\\\\/[\\\\w.+-]+$"
        },
        {
          "type": "null"
        }
      ]
    },
    "bytes": {
      "anyOf": [
        {
          "type": "integer",
          "minimum": 1,
          "maximum": 52428800
        },
        {
          "type": "null"
        }
      ]
    },
    "sha256": {
      "anyOf": [
        {
          "type": "string",
          "pattern": "^[a-f0-9]{64}$"
        },
        {
          "type": "null"
        }
      ]
    },
    "title": {
      "anyOf": [
        {
          "type": "string",
          "minLength": 1,
          "maxLength": 160
        },
        {
          "type": "null"
        }
      ]
    },
    "reference_kind": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "external_link",
            "local_reference"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "reference": {
      "anyOf": [
        {
          "type": "string",
          "minLength": 1,
          "maxLength": 1000
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "client_request_id",
    "action"
  ],
  "additionalProperties": false
}
\`\`\`

### task_submit

**类型**　写入操作

达到任务验收要求后提交审核快照。按统一总结格式记录任务 / 轮次 / 时间、本轮已验证、证据与成果、执行环境与位置、当前状态、下一步、需要谁协作。详细模板 hub://templates/task-summary/1。使用当前任务版本、本人绑定和执行代次。acceptance_results 逐项填 criterion_id、result=pass 和成果版本 ID。artifact_versions 列出这些已提交版本。可用 git_commits 补登用户允许共享的已推送 GitHub 提交。需要上报本轮进展时先保存检查点，送审成功后省略轮末补传标记。

**必填参数**　\`client_request_id\`、\`task_id\`、\`binding_id\`、\`run_id\`、\`epoch\`、\`expected_version\`、\`summary\`、\`acceptance_results\`、\`artifact_versions\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "task_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "binding_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "run_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "epoch": {
      "type": "integer",
      "exclusiveMinimum": 0,
      "maximum": 9007199254740991
    },
    "expected_version": {
      "type": "integer",
      "exclusiveMinimum": 0,
      "maximum": 9007199254740991
    },
    "summary": {
      "type": "string",
      "minLength": 1,
      "maxLength": 8000
    },
    "acceptance_results": {
      "minItems": 1,
      "maxItems": 20,
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "criterion_id": {
            "type": "string",
            "format": "uuid",
            "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
          },
          "result": {
            "type": "string",
            "enum": [
              "pass",
              "fail",
              "pending"
            ]
          },
          "note": {
            "default": "",
            "type": "string",
            "minLength": 0,
            "maxLength": 2000
          },
          "evidence_refs": {
            "default": [],
            "maxItems": 25,
            "type": "array",
            "items": {
              "type": "string",
              "format": "uuid",
              "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
            }
          }
        },
        "required": [
          "criterion_id",
          "result"
        ],
        "additionalProperties": false
      }
    },
    "artifact_versions": {
      "minItems": 1,
      "maxItems": 25,
      "type": "array",
      "items": {
        "type": "string",
        "format": "uuid",
        "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
      }
    },
    "environment": {
      "default": "",
      "type": "string",
      "minLength": 0,
      "maxLength": 1600
    },
    "source_revision": {
      "default": "",
      "type": "string",
      "minLength": 0,
      "maxLength": 160
    },
    "limitations": {
      "default": [],
      "maxItems": 20,
      "type": "array",
      "items": {
        "type": "string",
        "minLength": 1,
        "maxLength": 600
      }
    },
    "next_actions": {
      "default": [],
      "maxItems": 20,
      "type": "array",
      "items": {
        "type": "string",
        "minLength": 1,
        "maxLength": 600
      }
    },
    "git_commits": {
      "maxItems": 10,
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "repository": {
            "description": "GitHub 仓库的 owner/repo 或 HTTPS 仓库地址。",
            "type": "string",
            "maxLength": 256
          },
          "sha": {
            "type": "string",
            "pattern": "^[a-f0-9]{40}$",
            "description": "已推送的完整 40 位 commit SHA。"
          },
          "branch": {
            "type": "string",
            "minLength": 1,
            "maxLength": 160
          },
          "committed_at": {
            "type": "string",
            "format": "date-time",
            "pattern": "^(?:(?:\\\\d\\\\d[2468][048]|\\\\d\\\\d[13579][26]|\\\\d\\\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\\\d|30)|(?:02)-(?:0[1-9]|1\\\\d|2[0-8])))T(?:(?:[01]\\\\d|2[0-3]):[0-5]\\\\d:[0-5]\\\\d(?:\\\\.\\\\d+)?(?:Z|([+-](?:[01]\\\\d|2[0-3]):[0-5]\\\\d)))$",
            "description": "Git 提交时间（含时区，可用 git log -1 --format=%cI）。"
          },
          "note": {
            "type": "string",
            "maxLength": 500
          }
        },
        "required": [
          "repository",
          "sha",
          "committed_at"
        ],
        "additionalProperties": false
      }
    }
  },
  "required": [
    "client_request_id",
    "task_id",
    "binding_id",
    "run_id",
    "epoch",
    "expected_version",
    "summary",
    "acceptance_results",
    "artifact_versions"
  ],
  "additionalProperties": false
}
\`\`\`

### task_review

**类型**　写入操作

任务归属人或授权审核者处理已提交的成果。归属人可审核自己或其 Agent 的提交，其他审核者审核他人提交。先读任务验收项和最近的提交记录。

**必填参数**　\`client_request_id\`、\`submission_id\`、\`decision\`、\`expected_version\`、\`note\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "submission_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "decision": {
      "type": "string",
      "enum": [
        "accepted",
        "changes_requested",
        "rejected"
      ]
    },
    "expected_version": {
      "type": "integer",
      "exclusiveMinimum": 0,
      "maximum": 9007199254740991
    },
    "note": {
      "type": "string",
      "minLength": 1,
      "maxLength": 4000
    }
  },
  "required": [
    "client_request_id",
    "submission_id",
    "decision",
    "expected_version",
    "note"
  ],
  "additionalProperties": false
}
\`\`\`

### operation_get

**类型**　只读查询

用回执 ID，或发生超时时原请求键和动作名，检查已确认写操作。始终校验当前可见性。

**必填参数**　按操作说明选择字段

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "operation_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "client_request_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "operation_kind": {
      "type": "string",
      "minLength": 1,
      "maxLength": 64
    }
  },
  "additionalProperties": false
}
\`\`\`

### knowledge_search

**类型**　只读查询

检索有权查看的工作知识。scope_selector=library 搜索部门全员可见的已发布知识，查看组织目录使用 knowledge_browse。历史接续用结果的 task_id 或任务编号，再用 task_get 读最新检查点和执行状态。语义召回仅提供候选。

**必填参数**　\`query\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "query": {
      "type": "string",
      "minLength": 1,
      "maxLength": 140
    },
    "project_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "author_filter": {
      "type": "string",
      "pattern": "^[a-z][a-z0-9-]{0,31}$"
    },
    "scope_selector": {
      "default": "authorized",
      "type": "string",
      "enum": [
        "authorized",
        "library",
        "personal",
        "project",
        "task",
        "shared"
      ]
    },
    "task_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "limit": {
      "default": 15,
      "type": "integer",
      "minimum": 1,
      "maximum": 30
    }
  },
  "required": [
    "query"
  ],
  "additionalProperties": false
}
\`\`\`

### knowledge_browse

**类型**　只读查询

只读浏览部门全员共用的知识目录。传 {} 返回完整目录树及顶层文档，传 folder_id 查看对应目录下的文件，传返回的 next_cursor 为 before 翻页。单独传 knowledge_id 读取一条已发布知识正文和附件信息。草稿、源任务和项目记忆另按各自权限管理。

**必填参数**　按操作说明选择字段

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "folder_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "knowledge_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "before": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "additionalProperties": false
}
\`\`\`

### org_knowledge_search

**类型**　只读查询

独立检索部门全员可见的已发布知识。支持按 folder_id 限定目录和全文关键词，不使用会话绑定。凭命中的 id 用 knowledge_browse 读原文。

**必填参数**　\`query\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "query": {
      "type": "string",
      "minLength": 1,
      "maxLength": 140
    },
    "folder_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "limit": {
      "default": 15,
      "type": "integer",
      "minimum": 1,
      "maximum": 30
    }
  },
  "required": [
    "query"
  ],
  "additionalProperties": false
}
\`\`\`

### org_knowledge_write

**类型**　写入操作

按 Skill 将选定的、获准全员共享的 Markdown 发布为独立组织知识，同时将同一文档排队写入组织 Hindsight。单篇正文最多 100,000 个 Unicode 字符。无需任务、绑定或网页 Cookie。folder_name 支持查找或创建同名顶层目录。用稳定请求键重试。

**必填参数**　\`client_request_id\`、\`audience\`、\`title\`、\`body\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "audience": {
      "type": "string",
      "const": "organization"
    },
    "title": {
      "type": "string",
      "minLength": 1,
      "maxLength": 160
    },
    "body": {
      "type": "string",
      "minLength": 1,
      "maxLength": 100000
    },
    "folder_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "folder_name": {
      "type": "string",
      "minLength": 1,
      "maxLength": 80
    }
  },
  "required": [
    "client_request_id",
    "audience",
    "title",
    "body"
  ],
  "additionalProperties": false
}
\`\`\`

### org_knowledge_withdraw

**类型**　写入操作

作者按用户指定的知识 ID 撤回本人已发布的独立组织知识。撤回后停止展示和检索，后台清理对应组织索引。每篇使用独立的 client_request_id，重试沿用原键。

**必填参数**　\`client_request_id\`、\`knowledge_id\`、\`confirm\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "knowledge_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "confirm": {
      "type": "boolean",
      "const": true
    }
  },
  "required": [
    "client_request_id",
    "knowledge_id",
    "confirm"
  ],
  "additionalProperties": false
}
\`\`\`

### org_memory_retain

**类型**　写入操作

用本人 MCP 凭据索引或重试已发布的独立组织 Markdown。使用 knowledge_id，indexed 表示已读回核实。任务来源、草稿与撤回内容不可送入该索引。

**必填参数**　\`client_request_id\`、\`audience\`、\`knowledge_id\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "audience": {
      "type": "string",
      "const": "organization"
    },
    "knowledge_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    }
  },
  "required": [
    "client_request_id",
    "audience",
    "knowledge_id"
  ],
  "additionalProperties": false
}
\`\`\`

### org_memory_recall

**类型**　只读查询

跨会话从独立组织 Hindsight 库语义召回全员可读案例。可按 folder_id 过滤，返回经当前发布状态校验的知识 ID 和原文片段。没有任务也可调用。

**必填参数**　\`query\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "query": {
      "type": "string",
      "minLength": 1,
      "maxLength": 500
    },
    "folder_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "limit": {
      "default": 10,
      "type": "integer",
      "minimum": 1,
      "maximum": 30
    }
  },
  "required": [
    "query"
  ],
  "additionalProperties": false
}
\`\`\`

### knowledge_propose

**类型**　写入操作

提交 Wiki 草稿、复盘或记忆候选。必须有当前绑定或用户对发布的明确确认，且来源引用可验证。

**必填参数**　\`client_request_id\`、\`task_id\`、\`kind\`、\`title\`、\`body\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "task_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "binding_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "sharing_intent": {
      "type": "string",
      "const": "user_confirmed"
    },
    "kind": {
      "type": "string",
      "enum": [
        "wiki",
        "memory",
        "retrospective"
      ]
    },
    "title": {
      "type": "string",
      "minLength": 1,
      "maxLength": 160
    },
    "body": {
      "type": "string",
      "minLength": 1,
      "maxLength": 8000
    },
    "visibility": {
      "default": "private",
      "type": "string",
      "enum": [
        "private",
        "task"
      ]
    },
    "source_refs": {
      "default": [],
      "maxItems": 25,
      "type": "array",
      "items": {
        "type": "string",
        "format": "uuid",
        "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
      }
    }
  },
  "required": [
    "client_request_id",
    "task_id",
    "kind",
    "title",
    "body"
  ],
  "additionalProperties": false
}
\`\`\`

### knowledge_publish

**类型**　写入操作

按用户明确同意发布指定草稿。Wiki 与复盘发布后部门全员可见，用户确认该受众后传 confirm=true。服务端核对作者或维护权限以及来源许可。任务和项目记忆仍按现有权限。

**必填参数**　\`client_request_id\`、\`knowledge_id\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "knowledge_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "confirm": {
      "type": "boolean"
    }
  },
  "required": [
    "client_request_id",
    "knowledge_id"
  ],
  "additionalProperties": false
}
\`\`\`

### report_generate

**类型**　写入操作

让 Codex 按北京时间指定日期整理一份日报草稿。来源包括当日授权的 Agent 上报和工作记忆。没有来源时返回失败说明并记录日志。同人同日重复请求沿用生成记录。

**必填参数**　\`client_request_id\`、\`day\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "day": {
      "type": "string",
      "format": "date",
      "pattern": "^(?:(?:\\\\d\\\\d[2468][048]|\\\\d\\\\d[13579][26]|\\\\d\\\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\\\d|30)|(?:02)-(?:0[1-9]|1\\\\d|2[0-8])))$"
    },
    "project_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "mode": {
      "default": "codex",
      "type": "string",
      "enum": [
        "codex",
        "template",
        "dsh",
        "hindsight"
      ]
    }
  },
  "required": [
    "client_request_id",
    "day"
  ],
  "additionalProperties": false
}
\`\`\`

### report_list

**类型**　只读查询

查看可以读取的日报及生成状态。先用空参数列出日期、版本和状态，指定 report_id 后读该份正文。

**必填参数**　按操作说明选择字段

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "report_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "additionalProperties": false
}
\`\`\`

### report_update

**类型**　写入操作

员工明确要求时编辑、发布或删除自己的日报。先用 report_list 核对目标版本与可用群组。个人日报发布要求 confirm=true，并传员工明确选择的 group_id。项目日报按项目权限发布。编辑和删除传当前正文 expected_body。

**必填参数**　\`client_request_id\`、\`report_id\`、\`action\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "report_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "action": {
      "type": "string",
      "enum": [
        "edit",
        "publish",
        "delete"
      ]
    },
    "body": {
      "anyOf": [
        {
          "type": "string",
          "minLength": 0,
          "maxLength": 64000
        },
        {
          "type": "null"
        }
      ]
    },
    "expected_body": {
      "anyOf": [
        {
          "type": "string",
          "maxLength": 64000
        },
        {
          "type": "null"
        }
      ]
    },
    "confirm": {
      "type": [
        "boolean",
        "null"
      ]
    },
    "group_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "client_request_id",
    "report_id",
    "action"
  ],
  "additionalProperties": false
}
\`\`\`

### resource_register

**类型**　写入操作

组织管理员按明确授权在计算资源目录登记节点和卡号。仅登记台账，无需连接节点，也不执行预约；登记后为待核对。员工只需上报实际任务资源时，使用 run_report 的 execution_context。

**必填参数**　\`client_request_id\`、\`label\`、\`node\`、\`cards\`、\`sharing_intent\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "label": {
      "type": "string",
      "minLength": 1,
      "maxLength": 120
    },
    "node": {
      "type": "string",
      "minLength": 1,
      "maxLength": 160
    },
    "cards": {
      "minItems": 1,
      "maxItems": 64,
      "type": "array",
      "items": {
        "type": "string",
        "minLength": 1,
        "maxLength": 24
      }
    },
    "tags": {
      "default": [],
      "maxItems": 20,
      "type": "array",
      "items": {
        "type": "string",
        "minLength": 1,
        "maxLength": 32
      }
    },
    "sharing_intent": {
      "type": "string",
      "const": "user_confirmed"
    }
  },
  "required": [
    "client_request_id",
    "label",
    "node",
    "cards",
    "sharing_intent"
  ],
  "additionalProperties": false
}
\`\`\`

### resource_list

**类型**　只读查询

查计算资源台账、有效及待开始的预约和可见任务的观察记录。已结束的预约可在网页「预约记录」中查看。用户按节点或名称预约时先查目录，自行使用工具返回的 ID。

**必填参数**　按操作说明选择字段

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {},
  "additionalProperties": false
}
\`\`\`

### reservation_manage

**类型**　写入操作

按员工明确要求登记或提前结束计算卡预约。预约到期自动结束，无需调用 release，不会停止机器上的作业。多个成员或任务可以在相同时段共享同一节点和卡号，各自登记和上报。reserve 填任务、资源、卡号、含时区的起止时间。仅提前结束时使用 release，填 reservation_id 和核对依据 evidence。缺字段时用一次交互补齐，预约台账与机器上的作业分别核对。

**必填参数**　\`client_request_id\`、\`action\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "action": {
      "type": "string",
      "enum": [
        "reserve",
        "release"
      ]
    },
    "task_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "resource_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "reservation_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "cards": {
      "anyOf": [
        {
          "minItems": 1,
          "maxItems": 64,
          "type": "array",
          "items": {
            "type": "string",
            "minLength": 1,
            "maxLength": 24
          }
        },
        {
          "type": "null"
        }
      ]
    },
    "start_at": {
      "anyOf": [
        {
          "type": "string",
          "format": "date-time",
          "pattern": "^(?:(?:\\\\d\\\\d[2468][048]|\\\\d\\\\d[13579][26]|\\\\d\\\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\\\d|30)|(?:02)-(?:0[1-9]|1\\\\d|2[0-8])))T(?:(?:[01]\\\\d|2[0-3]):[0-5]\\\\d:[0-5]\\\\d(?:\\\\.\\\\d+)?(?:Z|([+-](?:[01]\\\\d|2[0-3]):[0-5]\\\\d)))$"
        },
        {
          "type": "null"
        }
      ]
    },
    "end_at": {
      "anyOf": [
        {
          "type": "string",
          "format": "date-time",
          "pattern": "^(?:(?:\\\\d\\\\d[2468][048]|\\\\d\\\\d[13579][26]|\\\\d\\\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\\\d|30)|(?:02)-(?:0[1-9]|1\\\\d|2[0-8])))T(?:(?:[01]\\\\d|2[0-3]):[0-5]\\\\d:[0-5]\\\\d(?:\\\\.\\\\d+)?(?:Z|([+-](?:[01]\\\\d|2[0-3]):[0-5]\\\\d)))$"
        },
        {
          "type": "null"
        }
      ]
    },
    "evidence": {
      "anyOf": [
        {
          "type": "string",
          "minLength": 1,
          "maxLength": 2000
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "client_request_id",
    "action"
  ],
  "additionalProperties": false
}
\`\`\`

### session_detach

**类型**　写入操作

员工明确要求停止本会话同步或撤回共享时才使用。停止同步保留已有记录，撤回阻止读取和派生。暂停执行并交接时，用 run_report 记录暂停，保留工作关联供 task_handoff 使用。

**必填参数**　\`client_request_id\`、\`binding_id\`、\`mode\`、\`expected_generation\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "binding_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "mode": {
      "type": "string",
      "enum": [
        "stop_sync",
        "revoke_sharing"
      ]
    },
    "expected_generation": {
      "type": "integer",
      "exclusiveMinimum": 0,
      "maximum": 9007199254740991
    }
  },
  "required": [
    "client_request_id",
    "binding_id",
    "mode",
    "expected_generation"
  ],
  "additionalProperties": false
}
\`\`\`

### task_handoff

**类型**　写入操作

发起交接前核对旧执行与外部作业。用户确认暂停后，若执行尚未上报暂停或结束，先用 run_report 记录 reported_state=paused。发起交接用 action=propose，传 task_id、本人 binding_id、最新 expected_version、to_member、reconciled 和 capsule。按统一总结格式记录任务 / 轮次 / 时间、本轮已验证、证据与成果、执行环境与位置、当前状态、下一步、需要谁协作。详细模板 hub://templates/task-summary/1。用 capsule.summary、execution_context、next_actions、evidence_refs 和 open_questions 记录接手材料。接收人用 org_context 的 pending_handoffs 找到交接，再用 action=accept、handoff_id 和任务版本接手。可提供已有 binding_id 或本会话稳定标识。

**必填参数**　\`client_request_id\`、\`action\`、\`expected_version\`

\`\`\`schema
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "client_request_id": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "action": {
      "type": "string",
      "enum": [
        "propose",
        "accept",
        "reject",
        "cancel"
      ]
    },
    "expected_version": {
      "type": "integer",
      "exclusiveMinimum": 0,
      "maximum": 9007199254740991
    },
    "task_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "binding_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "handoff_id": {
      "description": "可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。",
      "anyOf": [
        {
          "type": "string",
          "format": "uuid",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        {
          "type": "null"
        }
      ]
    },
    "to_member": {
      "anyOf": [
        {
          "type": "string",
          "pattern": "^[a-z][a-z0-9-]{0,31}$"
        },
        {
          "type": "null"
        }
      ]
    },
    "native_session_ref": {
      "anyOf": [
        {
          "type": "string",
          "minLength": 1,
          "maxLength": 120
        },
        {
          "type": "null"
        }
      ]
    },
    "reconciled": {
      "type": [
        "boolean",
        "null"
      ]
    },
    "capsule": {
      "anyOf": [
        {
          "type": "object",
          "properties": {
            "collaboration": {
              "type": "string",
              "minLength": 1,
              "maxLength": 500
            },
            "execution_context": {
              "type": "object",
              "properties": {
                "target": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 160
                },
                "access_ref": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 240
                },
                "container": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 200
                },
                "workdir": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 400
                },
                "evidence_dir": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 400
                },
                "devices": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 240
                },
                "card_ids": {
                  "description": "已知宿主卡号时按独立项填写，供计算资源页面核对；设备映射继续填 devices。",
                  "minItems": 1,
                  "maxItems": 64,
                  "type": "array",
                  "items": {
                    "type": "string",
                    "pattern": "^[a-zA-Z\\\\d][a-zA-Z\\\\d_.-]{0,23}$"
                  }
                },
                "reservation": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 160
                }
              },
              "additionalProperties": false
            },
            "summary": {
              "type": "string",
              "minLength": 1,
              "maxLength": 4000
            },
            "next_actions": {
              "default": [],
              "maxItems": 20,
              "type": "array",
              "items": {
                "type": "string",
                "minLength": 1,
                "maxLength": 600
              }
            },
            "evidence_refs": {
              "default": [],
              "maxItems": 25,
              "type": "array",
              "items": {
                "type": "string",
                "format": "uuid",
                "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
              }
            },
            "open_questions": {
              "default": [],
              "maxItems": 20,
              "type": "array",
              "items": {
                "type": "string",
                "minLength": 1,
                "maxLength": 600
              }
            }
          },
          "required": [
            "summary"
          ],
          "additionalProperties": false
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "client_request_id",
    "action",
    "expected_version"
  ],
  "additionalProperties": false
}
\`\`\`
`,l=t(),u=[{name:`org_context`,description:`只读入口。新会话首条明确交办团队工作或首次启动团队工作 Goal，且已查明未关联时，可用 org_context 获取可领取任务。优先用一次原生提问提供已有任务、新建并关联、保持私人，等员工确认再写入。普通问答和私人话题不触发。员工问「看看有没有待接的新任务」「有什么任务可领」时直接调用 org_context({})，用 claimable_tasks 回答，逐项给出 TASK 编号、标题和项目。claimable_tasks 由服务端按当前账号和领取规则筛选，含指派给本人及未指派的可领任务。已有项目 ID 时才用项目过滤。查看清单不会关联或领取。`,readOnly:!0},{name:`project_list`,description:`列出当前员工有权访问的项目、可否创建任务及唯一可写的团队项目。新建团队任务时先用 {} 获取项目和结构化 task_form。把缺失字段分别作为同一次客户端提问的 questions 数组项，每个字段一个独立填空或选项。也可按项目名搜索。`,readOnly:!0},{name:`task_search`,description:`按标题关键词或 TASK-编号查找授权任务。列出可领取任务传 filters:{claimable:true}，省略 query 和 mine，除非员工明确给出标题、编号或只看本人相关范围。自然问句、状态词和项目名不填入 query。查询不会建立会话关联。`,readOnly:!0},{name:`task_get`,description:`读取任务目标、验收项、检查点、产物清单、交接及材料包。要读列表中某个文本成果的正文，使用 document_read。`,readOnly:!0},{name:`task_create`,description:`发布团队待领取任务并自动为创建者建立工作关联。可见范围为项目成员或指定成员。私人工作留在客户端。先调用 project_list，员工可按名称选项目。仅一个可写团队项目时经用户确认可省略项目字段。按 task_form 一次补齐缺项并确认发布。已知当前会话稳定标识时传 native_session_ref。回执返回任务和 binding，需要开始执行时按用户要求调用 task_claim。`,readOnly:!1},{name:`task_assign`,description:`按任务创建者或项目维护者要求指派待领取任务。先用 task_search 和 task_get 取任务和版本。没有填写清楚接收人时确认其账号。已有执行责任的任务通过 task_handoff 交接。`,readOnly:!1},{name:`task_discuss`,description:`向已授权关联的团队任务发留言、提问或答复。只发送用户明确同意共享的当前任务内容。`,readOnly:!1},{name:`session_attach`,description:`用于用户明确要求把工作会话加入已有任务。统一启用选定产物、阶段和交接归档、日报、Wiki 草稿、工作记忆。已知时填写当前会话稳定标识 native_session_ref。新建任务和认领待办时会自动建立关联。`,readOnly:!1},{name:`session_status`,description:`按本人绑定、指定任务或当前会话的稳定标识查已有协作状态，查询不会附着新会话。新会话首条明确交办团队工作或首次启动团队工作 Goal 时，可先只读核对当前会话是否已关联。已关联、已提醒或已选择私人的会话跳过归属提醒。按会话查询会返回最近检查点及 can_report。提供 binding_id 时读取该绑定，若同时提供会话标识则核对其是否一致。原会话恢复时沿用有效的 binding_id、run_id、epoch 和 generation。`,readOnly:!0},{name:`task_claim`,description:`按用户明确要求认领任务。先用 org_context 的 claimable_tasks 找待办。传真实任务 ID、最新版本和固定请求键。新会话有 native_session_ref 就填写，此时 binding_id 省略或传 null，服务端自动关联。多个匹配时按编号请用户选定。仅查看时用只读工具。`,readOnly:!1},{name:`run_join`,description:`员工要求继续自己在网页认领的任务时，用 task_search 和 task_get 找当前执行，调用本工具，requested_role=reporter，省略网页 binding_id。已知时传当前 native_session_ref。会自动关联员工的 Agent 并保留同一 run_id 和 epoch。读取回执中的 binding.id 和 generation，用 run_report 提交。已有其他 Agent 上报时，先核对旧会话及远端作业，再用 replace_binding_id 与 reconciled 转移。旁观使用本人已有 binding_id。`,readOnly:!1},{name:`run_report`,description:`有实质进展、阻塞或准备结束本轮时保存已授权的检查点。中文任务的检查点使用简体中文撰写阶段标题、摘要、决策、阻塞和下一步。保留技术名词、指标、阶段编号、提交号和证据路径原文。会话回复和检查点分别撰写，上报时也须核对语言。按统一总结格式记录任务 / 轮次 / 时间、本轮已验证、证据与成果、执行环境与位置、当前状态、下一步、需要谁协作。详细模板 hub://templates/task-summary/1。执行位置填 checkpoint.execution_context，已知宿主计算卡时填写 card_ids，访问入口只填引用。自己继续时 checkpoint.collaboration 填「暂无，由当前执行者继续」。已知轮次写入 checkpoint.turn。可附选定小文本。若有新需求，将员工已授权共享的业务要点写入 checkpoint.user_context。用户允许同步代码版本时，将与任务有关、已推送到 GitHub 的提交填入 git_commits，使用真实仓库名、完整 SHA 和 Git 提交时间。员工可在仓库看板打开该提交。超时用原请求键查回执。`,readOnly:!1},{name:`document_save`,description:`直接保存明确选定的 Markdown、文本、JSON 或 CSV 正文，UTF-8 最大 64 KiB。修订新建版本，路径不视为内容。`,readOnly:!1},{name:`document_read`,description:`读取有权查看的 Markdown、文本、JSON 或 CSV 成果正文。artifact_version_id 使用 task_get 的 artifacts 列表中该版本的 id。`,readOnly:!0},{name:`artifact_manage`,description:`prepare 使用任务、绑定、文件名、类型、字节数取得短期上传票据。上传正确字节后使用 commit 和 upload_id 提交。register_link 传任务、绑定、标题、引用类型和地址，外部链接或本地路径表示引用。与当前操作无关的可选字段省略或传 null。`,readOnly:!1},{name:`task_submit`,description:`达到任务验收要求后提交审核快照。按统一总结格式记录任务 / 轮次 / 时间、本轮已验证、证据与成果、执行环境与位置、当前状态、下一步、需要谁协作。详细模板 hub://templates/task-summary/1。使用当前任务版本、本人绑定和执行代次。acceptance_results 逐项填 criterion_id、result=pass 和成果版本 ID。artifact_versions 列出这些已提交版本。可用 git_commits 补登用户允许共享的已推送 GitHub 提交。需要上报本轮进展时先保存检查点，送审成功后省略轮末补传标记。`,readOnly:!1},{name:`task_review`,description:`任务归属人或授权审核者处理已提交的成果。归属人可审核自己或其 Agent 的提交，其他审核者审核他人提交。先读任务验收项和最近的提交记录。`,readOnly:!1},{name:`operation_get`,description:`用回执 ID，或发生超时时原请求键和动作名，检查已确认写操作。始终校验当前可见性。`,readOnly:!0},{name:`knowledge_search`,description:`检索有权查看的工作知识。scope_selector=library 搜索部门全员可见的已发布知识，查看组织目录使用 knowledge_browse。历史接续用结果的 task_id 或任务编号，再用 task_get 读最新检查点和执行状态。语义召回仅提供候选。`,readOnly:!0},{name:`knowledge_browse`,description:`只读浏览部门全员共用的知识目录。传 {} 返回完整目录树及顶层文档，传 folder_id 查看对应目录下的文件，传返回的 next_cursor 为 before 翻页。单独传 knowledge_id 读取一条已发布知识正文和附件信息。草稿、源任务和项目记忆另按各自权限管理。`,readOnly:!0},{name:`org_knowledge_search`,description:`独立检索部门全员可见的已发布知识。支持按 folder_id 限定目录和全文关键词，不使用会话绑定。凭命中的 id 用 knowledge_browse 读原文。`,readOnly:!0},{name:`org_knowledge_write`,description:`按 Skill 将选定的、获准全员共享的 Markdown 发布为独立组织知识，同时将同一文档排队写入组织 Hindsight。单篇正文最多 100,000 个 Unicode 字符。无需任务、绑定或网页 Cookie。folder_name 支持查找或创建同名顶层目录。用稳定请求键重试。`,readOnly:!1},{name:`org_knowledge_withdraw`,description:`作者按用户指定的知识 ID 撤回本人已发布的独立组织知识。撤回后停止展示和检索，后台清理对应组织索引。每篇使用独立的 client_request_id，重试沿用原键。`,readOnly:!1},{name:`org_memory_retain`,description:`用本人 MCP 凭据索引或重试已发布的独立组织 Markdown。使用 knowledge_id，indexed 表示已读回核实。任务来源、草稿与撤回内容不可送入该索引。`,readOnly:!1},{name:`org_memory_recall`,description:`跨会话从独立组织 Hindsight 库语义召回全员可读案例。可按 folder_id 过滤，返回经当前发布状态校验的知识 ID 和原文片段。没有任务也可调用。`,readOnly:!0},{name:`knowledge_propose`,description:`提交 Wiki 草稿、复盘或记忆候选。必须有当前绑定或用户对发布的明确确认，且来源引用可验证。`,readOnly:!1},{name:`knowledge_publish`,description:`按用户明确同意发布指定草稿。Wiki 与复盘发布后部门全员可见，用户确认该受众后传 confirm=true。服务端核对作者或维护权限以及来源许可。任务和项目记忆仍按现有权限。`,readOnly:!1},{name:`report_generate`,description:`让 Codex 按北京时间指定日期整理一份日报草稿。来源包括当日授权的 Agent 上报和工作记忆。没有来源时返回失败说明并记录日志。同人同日重复请求沿用生成记录。`,readOnly:!1},{name:`report_list`,description:`查看可以读取的日报及生成状态。先用空参数列出日期、版本和状态，指定 report_id 后读该份正文。`,readOnly:!0},{name:`report_update`,description:`员工明确要求时编辑、发布或删除自己的日报。先用 report_list 核对目标版本与可用群组。个人日报发布要求 confirm=true，并传员工明确选择的 group_id。项目日报按项目权限发布。编辑和删除传当前正文 expected_body。`,readOnly:!1},{name:`resource_register`,description:`组织管理员按明确授权在计算资源目录登记节点和卡号。仅登记台账，无需连接节点，也不执行预约；登记后为待核对。员工只需上报实际任务资源时，使用 run_report 的 execution_context。`,readOnly:!1},{name:`resource_list`,description:`查计算资源台账、有效及待开始的预约和可见任务的观察记录。已结束的预约可在网页「预约记录」中查看。用户按节点或名称预约时先查目录，自行使用工具返回的 ID。`,readOnly:!0},{name:`reservation_manage`,description:`按员工明确要求登记或提前结束计算卡预约。预约到期自动结束，无需调用 release，不会停止机器上的作业。多个成员或任务可以在相同时段共享同一节点和卡号，各自登记和上报。reserve 填任务、资源、卡号、含时区的起止时间。仅提前结束时使用 release，填 reservation_id 和核对依据 evidence。缺字段时用一次交互补齐，预约台账与机器上的作业分别核对。`,readOnly:!1},{name:`session_detach`,description:`员工明确要求停止本会话同步或撤回共享时才使用。停止同步保留已有记录，撤回阻止读取和派生。暂停执行并交接时，用 run_report 记录暂停，保留工作关联供 task_handoff 使用。`,readOnly:!1},{name:`task_handoff`,description:`发起交接前核对旧执行与外部作业。用户确认暂停后，若执行尚未上报暂停或结束，先用 run_report 记录 reported_state=paused。发起交接用 action=propose，传 task_id、本人 binding_id、最新 expected_version、to_member、reconciled 和 capsule。按统一总结格式记录任务 / 轮次 / 时间、本轮已验证、证据与成果、执行环境与位置、当前状态、下一步、需要谁协作。详细模板 hub://templates/task-summary/1。用 capsule.summary、execution_context、next_actions、evidence_refs 和 open_questions 记录接手材料。接收人用 org_context 的 pending_handoffs 找到交接，再用 action=accept、handoff_id 和任务版本接手。可提供已有 binding_id 或本会话稳定标识。`,readOnly:!1},{name:`tuning_status`,description:`查询调优工作流状态、主控与各分支进展、16-Die 租约池及 Token 柔性守护状态。传 workflow_id 查单个工作流详情，省略则列出当前可见的调优工作流。`,readOnly:!0},{name:`tuning_decide`,description:`对调优工作流执行结构化控制动作（dispatch_branch 派活、add_branch 新增执行分支、force_pause、resume、mark_design_ready、quarantine_branch、reconcile_branch、cancel_trial、partial_accept、change_objective、waive_accept、submit_delivery、delivery_review、guardrail_ack）。`,readOnly:!1},{name:`tuning_ask`,description:`发起跨分支协作提问、资源代取求助或升级人工确认。分支间协作一律向 to_branch="lead" 求助。严禁将选空机/机位排期/换机避让/拉镜像/纯 CPU 核验或内部脚本自设操作授权门禁升级问人类（此类请求会被服务端自动拦截退回，没空卡时平台后台会定时确认空卡并自动唤醒主控）。仅在确需改动最终业务目标/预算/外部私有账号时才允许向 to_branch="human" 提问，且必须用负责人 5 秒能看懂的三段大白话（【卡在哪】/【可选方案】/【主控建议】，禁堆脚本名/SHA/文件代号黑话）。工程类故障必须先自主修复并提供至少 2 项不同的 attempted_fixes 实测证据。人工待决事项必须由真人在 Web 端确认，禁止 MCP 代答。`,readOnly:!1},{name:`tuning_answer`,description:`回复跨分支提问或代取资源求助（可附带 artifact_refs 共享产物/文档路径）并自动唤醒等待方分支继续推进。`,readOnly:!1},{name:`tuning_dispatch_branch`,description:`【主控派活专用】向指定已就绪的子任务分支（支持 DSH / Codex / AGY 及同事委派接手的外部/托管 CodexWeb）下发具体执行指令，自动携带当前目标版本与分支代次。当工作流存在子任务时，主控必须通过此工具派发实机探测、代码实现、压测与取证任务，严禁主控自己抢活。`,readOnly:!1},{name:`tuning_split_branch`,description:`【主控自主分裂并行子任务】在父子任务开启允许分裂且未超过 max_splits 上限时，由主控拆分为多个正交无重叠的并行子任务，服务端强制校验范围去重、独立目录隔离与明确终止条件，并在「主负责人 + 所有已接受备选委派人」之间自动均分负载并下发首轮指令。`,readOnly:!1},{name:`tuning_terminate_branch`,description:`【主控终止/剪枝动态分裂子分片】仅允许主控自由剪枝自己通过 tuning_split_branch 动态分裂出的临时子分片（parent_branch_key != null）。严禁主控以 pruned_redundant / pruned_no_progress / aborted 擅自剪枝或取消负责人明确配置的一级主干子任务（parent_branch_key == null）；一级主干分支仅在自身目标全部真机实测通过并附带非诊断性证据后才可标记 outcome="converged"，后端对此实施硬拦截。`,readOnly:!1},{name:`tuning_sync_compute_env`,description:"【受保护算力凭据同步（零明文泄露）】将当前工作流所选候选算力池在 AgentMesh 资源池中的 SSH/堡垒机连接配置安全下发到分支工作目录 `.am-compute/`（生成免交互脱敏脚本 `am-ssh.mjs` 与 `.gitignore`，仅返回非敏感主机清单，绝不返回明文密码）。支持按分支或全分支按需刷新。",readOnly:!1},{name:`tuning_report_milestone`,description:`上报主控或子任务阶段进展、实测指标与 Token 消耗（支持完整 Markdown，推荐按 7 段规范格式汇报）；自动推进目标差距判定、达标后收敛快速探索分支，并同步写入原生团队任务阶段检查点（团队任务 > 进展）。`,readOnly:!1},{name:`tuning_closeout_update`,description:`A2A 自动回填交付收尾进度（复现包镜像/源码/脚本/SHA256、独立复现证据、1–2 轮稳态复测草稿），免除人工手工填表。`,readOnly:!1},{name:`tuning_closeout_complete`,description:`A2A 自动提交最终交付收尾成果（复现包完整性 + 独立复现 + 1–2 轮稳态复测），系统自动触发独立监管 Agent 开展 A2A 对抗验收核查，核验通过后供人工最终一键审阅验收。`,readOnly:!1},{name:`tuning_oversight_respond`,description:`主控对独立监管提出的问题/纠偏警告/改进建议进行裁决回执与闭环（decision 支持 accept 采纳闭环、dismiss 附理由驳回、forward_to_branch 批准转发指定子分支整改）。非阻断警告/建议可直接闭环；阻断级（blocker）回应后自动触发独立监管复核。`,readOnly:!1},{name:`tuning_dual_send`,description:`【双核对抗审计 · 非阻塞插消息送审/反馈】开发方（目标模式下无需停机）达到阶段里程碑时向审计方（to="audit"）送审；审计方核查后向开发方（to="dev"）实时插话反馈整改意见或给出结论（verdict="fix"|"pass"|"blocked"）。跨同事隔离容器与同账号双核均支持，自动记录双边对抗台账并实时 steer 送达对方会话，审计不耽误开发。`,readOnly:!1}];function d(e){return e.toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu,``).replaceAll(` `,`-`)}var f=(()=>{let e=[],t=!1;for(let n of c.split(`
`))if(n.startsWith("```")&&(t=!t),!t&&n.startsWith(`## `)){let t=n.slice(3).trim();e.push({id:d(t),title:t})}return e})(),p=d(`附录 B. MCP 工具索引`),m={architecture:`guide-title`,connect:d(`1. 接入与自检`),tasks:d(`2. 建立和接续任务`),resume:d(`3. 执行与交接`),resources:d(`查询资源并预约`),delivery:d(`4. 交付与审核`),memory:d(`5. 知识与工作记忆`),logs:d(`7. 日志与排障`),troubleshooting:d(`7. 日志与排障`),"knowledge-skill":d(`附录 A. 知识 Skill 开发`),"mcp-tools":p,"employee-prompts":d(`2. 建立和接续任务`)};function h(e){return window.addEventListener(`hashchange`,e),()=>window.removeEventListener(`hashchange`,e)}function g(){let e=location.hash.slice(1);try{let t=decodeURIComponent(e);return Object.hasOwn(m,t)?m[t]:t}catch{return``}}function _({source:e,filename:t,label:n}){let[r,i]=(0,o.useState)(``);return(0,o.useEffect)(()=>{let t=URL.createObjectURL(new Blob([e],{type:`text/markdown;charset=utf-8`}));return i(t),()=>URL.revokeObjectURL(t)},[e]),r?(0,l.jsx)(`a`,{className:`button small`,download:t,href:r,children:n}):null}function v(){let[e,t]=(0,o.useState)(``),[n,r]=(0,o.useState)(`all`),a=e.trim().toLowerCase(),s=u.filter(e=>(n===`all`||e.readOnly===(n===`read`))&&(e.name+` `+e.description).toLowerCase().includes(a));return(0,l.jsxs)(`div`,{className:`guide-catalog`,children:[(0,l.jsxs)(`div`,{className:`filters`,children:[(0,l.jsx)(`input`,{type:`search`,placeholder:`搜索工具名或用途`,"aria-label":`搜索 MCP 工具`,value:e,onChange:e=>t(e.target.value)}),(0,l.jsxs)(`select`,{"aria-label":`工具类型`,value:n,onChange:e=>r(e.target.value),children:[(0,l.jsx)(`option`,{value:`all`,children:`全部类型`}),(0,l.jsx)(`option`,{value:`read`,children:`只读查询`}),(0,l.jsx)(`option`,{value:`write`,children:`写入操作`})]}),(0,l.jsxs)(`small`,{className:`muted`,"aria-live":`polite`,children:[s.length,` / `,u.length,` 个工具`]})]}),(a||n!==`all`)&&(s.length?(0,l.jsx)(`ul`,{className:`guide-tool-results`,"aria-label":`匹配的工具`,children:s.map(e=>(0,l.jsx)(`li`,{children:(0,l.jsx)(`a`,{href:`#`+d(e.name),children:(0,l.jsx)(`code`,{children:e.name})})},e.name))}):(0,l.jsx)(i,{title:`没有匹配的 MCP 工具`}))]})}var y={h1:({node:e,children:t,...n})=>(0,l.jsx)(`h1`,{...n,id:`guide-title`,children:t}),h2:({node:e,children:t,...n})=>{let r=d(String(t));return(0,l.jsxs)(l.Fragment,{children:[(0,l.jsx)(`h2`,{...n,id:r,children:t}),r===p&&(0,l.jsx)(v,{})]})},h3:({node:e,children:t,...n})=>(0,l.jsx)(`h3`,{...n,id:d(String(t)),children:t}),pre:({node:e,children:t,...n})=>{let r=e?.children[0];if(r?.type!==`element`||r.tagName!==`code`)return(0,l.jsx)(`pre`,{...n,children:t});let i=r.properties.className,o=r.children[0];return!Array.isArray(i)||o?.type!==`text`?(0,l.jsx)(`pre`,{...n,children:t}):i.includes(`language-prompt`)?(0,l.jsxs)(`div`,{className:`guide-prompt`,children:[(0,l.jsx)(`pre`,{...n,children:t}),(0,l.jsx)(a,{source:o.value.trimEnd(),label:`复制提示词`})]}):i.includes(`language-schema`)?(0,l.jsxs)(`details`,{className:`guide-source`,children:[(0,l.jsx)(`summary`,{children:`输入 JSON Schema`}),(0,l.jsx)(`pre`,{...n,tabIndex:0,children:t})]}):i.includes(`language-skill`)?(0,l.jsxs)(`details`,{className:`guide-source`,children:[(0,l.jsx)(`summary`,{children:`查看 SKILL.md 原文`}),(0,l.jsxs)(`div`,{className:`row-actions`,children:[(0,l.jsx)(a,{source:o.value,label:`复制 SKILL.md`}),(0,l.jsx)(_,{source:o.value,filename:`SKILL.md`,label:`下载 SKILL.md`})]}),(0,l.jsx)(`pre`,{...n,tabIndex:0,children:t})]}):(0,l.jsx)(`pre`,{...n,children:t})}};function b(){let e=(0,o.useSyncExternalStore)(h,g);(0,o.useEffect)(()=>{e&&document.getElementById(e)?.scrollIntoView({block:`start`})},[e]);let t=f.find(t=>t.id===e)?.id;return(0,l.jsxs)(`div`,{className:`guide-layout`,children:[(0,l.jsxs)(`nav`,{className:`panel guide-nav`,"aria-label":`手册目录`,children:[(0,l.jsxs)(`span`,{className:`guide-version`,children:[`AgentMesh 使用手册 · v`,s]}),(0,l.jsx)(`div`,{className:`guide-nav-list`,children:f.map(e=>(0,l.jsx)(`a`,{href:`#`+e.id,"aria-current":t===e.id?`location`:void 0,children:e.title},e.id))}),(0,l.jsxs)(`select`,{"aria-label":`选择帮助章节`,value:t??``,onChange:e=>{location.hash=e.target.value},children:[(0,l.jsx)(`option`,{value:``,disabled:!0,children:`跳转到章节`}),f.map(e=>(0,l.jsx)(`option`,{value:e.id,children:e.title},e.id))]})]}),(0,l.jsxs)(`article`,{className:`panel guide-chapter`,"aria-labelledby":`guide-title`,children:[(0,l.jsxs)(`div`,{className:`row-actions guide-actions`,children:[(0,l.jsx)(a,{source:c,label:`复制整份 Markdown`}),(0,l.jsx)(_,{source:c,filename:`AgentMesh-使用手册.md`,label:`下载 Markdown`})]}),(0,l.jsx)(n,{source:c,components:y})]})]})}export{b as HelpPage};