---
name: agentmesh-org-knowledge
description: 使用成员自己的 AgentMesh MCP 查阅组织知识、语义召回全员共享案例，或将获准共享的经验写入组织知识库及其 Hindsight 索引。适用于有任务关联和未关联的 Agent 会话。
---

# AgentMesh 组织知识

使用当前员工已连接的 AgentMesh MCP。共享经验保留适用条件、验证结果、可公开的证据引用及反例。使用者或项目预设已授权共享本类经验时，沿用该范围。

## 检索

用 `knowledge_browse({})` 查目录，用 `org_knowledge_search` 按关键词查已发布知识。需要语义匹配时调用 `org_memory_recall`。检索参数为 `query`，可附 `folder_id` 与 `limit`。用 `knowledge_browse(knowledge_id=...)` 读回候选原文后引用。语义服务暂不可用时可继续关键词检索。

## 发布

用 `org_knowledge_write` 提交 `client_request_id`、`audience="organization"`、`title` 和 `body`。选择现有目录时传 `folder_id`，按顶层目录名称归档时传 `folder_name`。正文最多 100,000 个 Unicode 字符。请求超时使用同一请求键核对回执或重试。

`state=published` 表示原文已向组织发布。以返回的 `knowledge_id` 读回内容和 `index_state`，`indexed` 表示 Hindsight 文档已核实。给已发布的独立 Markdown 补索引或重试失败索引时，调用 `org_memory_retain` 并传 `knowledge_id`、`audience="organization"` 和本次操作的 `client_request_id`。

## 已关联任务的会话

团队任务的检查点仍由 `run_report` 按现有任务绑定上报。组织工具只传当前选定的可共享经验。会话启用 Skill 或执行只读检索时，私人对话和原任务材料保留各自的可见范围。

作者收到明确撤回要求后，按发布回执逐篇核对 ID，再用 `org_knowledge_withdraw` 提交 `knowledge_id`、`confirm=true` 和每篇独立的请求键。网络重试沿用原键。撤回后，组织目录及检索立即隐藏条目，后台按 ID 清理对应的 Hindsight 文档，审计记录保留。
