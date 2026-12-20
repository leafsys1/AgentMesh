# 推理框架知识记录格式

本地知识库以所用运行脚本的上一级目录为根。已有项目可继续使用原来的 `inference-kb/`。 [安装和最小用法](../README.md)

## 经验条目格式

一条经验使用一个 Markdown 文件。草稿在 `drafts/<ID>.md`，正式条目在 `cases/<ID>.md`。YAML 文件头保存 ID、标题、更新时间、状态、环境、负载、标签及证据入口。正文依次写现象、机制、结果、反例与边界、复用前检查。根因或有效解法尚未确认时，在对应段落写明已知观察与缺失证据。状态表示条目是否仍可复用，`assessment` 表示实测对主张是支持、反证还是未决。

每条正式经验的 `artifacts/<ID>/manifest.json` 登记原件名、运行号、证据类型、原件路径和需要核对的 JSON 字段。原件路径相对于知识库根目录的上一级。定量字段绑定已审原件的 SHA-256；无预期指纹的晚到原件先回存草稿供复核，读回会核对同一份字节。旧清单缺少摘要时标记为 unverified；复核后按当前案例版本更新清单。入库前核对字段和值，写明指标口径和可支持的主张。文件头的 `supersedes` 引用被更正的旧条目，保留其原件。

格式和证据绑定可以参考 [合成案例](../examples/synthetic/CASE-DEMO-KV-QUEUE.md) 及 [原件清单](../examples/synthetic/manifest.json)。

## 检索反馈记录

经终端或 MCP 工具记录到 `feedback/events.jsonl`。使用搜索实际返回的查询条件和索引版本，附已核对的预期条目。只保留排查有用、经过脱敏的短文本。

| 字段 | 内容 |
| --- | --- |
| `query_id` | 查询工具返回的编号。手工查找时使用本次反馈的查询编号。 |
| `terms`、`environment`、`tags` | 原查找词、已知场景、标签。 |
| `candidate_ids`、`expected_ids` | 原候选和已核对的预期条目。可分别为空。 |
| `index_version` | 查询使用的索引版本。 |
| `kind` | `useful`、`missed_case`、`wrong_scope`、`evidence_unavailable` 或 `no_case`。 |
| `note` | 判断依据、待补别名或证据缺口。 |

检索反馈用于重放问题和修正查找方式。用户补充了可核对的实测证据时，另走经验写回流程。
