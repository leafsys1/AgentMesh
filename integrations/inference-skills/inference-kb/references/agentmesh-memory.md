# 组织共享案例的 MCP 入口

员工使用自己已连接的 AgentMesh MCP。在未绑定任务的会话或任务执行期间，都可以使用同一套组织工具。文档、收录及语义候选通过 AgentMesh 的知识 ID 对应。

## 查询

1. 用 `knowledge_browse({})` 找顶层「推理框架知识库」。沿目录树的 `parent_id` 收集根目录及所有后代目录的 ID，以当前返回的层级为准。尚无该目录时，首次发布可按名称创建。
2. 对范围内的每个目录，用其 `folder_id` 调用 `org_knowledge_search`。需要语义召回时，同样逐目录调用 `org_memory_recall`。这两个接口的 `folder_id` 只匹配指定目录本身，因此父目录和子目录分别传入。按知识 ID 去重。网络或索引不可用时，按关键词与目录读取，说明实际检索入口。
3. 用 `knowledge_browse(knowledge_id=...)` 核对正文仍在本次检索范围内，且为 `standalone=true`、`state=published` 和部门全员可见。返回知识 ID、适用条件和证据引用。

候选在搜索和正文读回之间撤回或失去可见性时，仅返回成功核实的条目，并以 `partial_readback` 和 `skipped_unavailable_count` 标明缺口。其他正文读回错误保留为错误，以便排查。

## 发布与索引

员工指令或已获授权的项目预设明确允许把这类案例写入部门全员知识库时，按该范围提交选定正文。检索只读取资料。正文写明适用条件、已验证事实及已知反例。使用 `org_knowledge_write`，填写 `client_request_id`、`audience="organization"`、`folder_name="推理框架知识库"`、`title` 和 `body`。调用超时时复用原请求键。

回执中的 `knowledge_id` 是独立组织文档，`published` 表示已向组织发布，`pending` 表示已排队写入 Hindsight。读回原文的 `index_state=indexed` 表示索引已核实。索引失败或需收录已发布的独立 Markdown 时，调用 `org_memory_retain`，传该知识 ID、组织受众及新操作请求键。撤回后组织检索即时排除该文档，后台清理对应的记忆文档。

目录移动更新知识的检索归属。Hindsight 按知识 ID 索引，移动后读回仍为 `indexed` 时可继续使用原索引。

## 与任务同时使用

关联任务时，阶段进展照常用该任务的 `run_report` 及 run、binding 回执。任务记忆按原授权范围召回。组织工具只接收组织知识字段，不带任务号、binding、run 或会话标识。对于仅限任务的材料，先取得本次全员共享授权，再撰写独立的可共享案例。

已有本地脚本的客户端也可使用 `scripts/agentmesh_shared.py` 的 `publish`、`read`、`sync` 和 `search --semantic`。脚本通过当前 Codex 的成员 MCP 接入。其他 Agent 可直接使用上述原生工具。

任务或项目记忆可通过成员检索入口读取。服务出错时保留原查询错误码和请求 ID。已知组织知识 UUID 时，先取目标目录树，再直接回读并核验条目归属。 [成员查询脚本](../scripts/agentmesh_recall.py)
