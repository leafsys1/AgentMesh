# 从调优和测试原件到知识库

编写时用 `professional-technical-docs` 选型和成稿，交付前用 `technical-docs-review` 回对原件。已成稿的材料可以直接送审。入库后用 `inference-kb` 检索、核对证据、排序并给出可验收的建议。

| 读者要做的事 | 对应 V2.0 模板 | 需要保留的信息 |
| --- | --- | --- |
| 按相同步骤重跑用例 | 05 测试规程 | 前置条件、输入与负载、执行步骤、预期门槛、失败处理 |
| 判断已经执行的测试是否达标 | 06 测试报告 | 实际环境、偏差、每例实际结果、基线与指标口径、未完成项 |
| 回答一个能独立检索的问题 | 10 知识条目 | 问题、结论、适用范围、证据指向和必要的复验判据 |
| 复盘多轮改动和取舍 | 11 算力调优案例 | 各轮配置、运行与结果、正确性、收益和退化、采用判断、恢复结果 |

05 规程核对计划负载、步骤、预期结果与门槛。06 报告对应实际环境、每例观测和缺测项。声称性能提升时才核对可比的基线与候选结果。复核时区分实测、静态核对和待验证。缺少关键证据的结论保留为待补，便于补测后复审。

获得写入授权后，团队库可发布已复核且适合独立检索的 Markdown。本地库用 [案例与证据清单](records.md) 登记独立主张及原件入口。需要引用完整报告时保留其固定版本。写入后用原问法核对召回和正文。[团队库发布与索引](agentmesh-memory.md)

### 从已审成稿到检索条目

以[合成记录](../examples/synthetic/reviewed-observation.md)为输入。[本地案例](../examples/synthetic/CASE-DEMO-KV-QUEUE.md)保留 64 输入、16 输出和同一条时间线中的 8 ms 排队及 4 ms 准入后等待。[清单](../examples/synthetic/manifest.json)把该主张绑定到同次合成记录。发布最终案例前复核负载、比较臂、数值和归因；若原报告只测过 A+B，案例仍按 A+B 引用收益。按原问法「首字慢」查回案例并核对 `ttft_ms=12`。组织入库可直接发布已审独立 Markdown，再读回知识 UUID、受众、目录和索引状态。

## 安装文档技能

工具库把写作与审查技能作为 Git 子模块引用，固定到同一上游版本 `2.0.3`。两个技能互相引用模板与复核规则，请放在同一技能根目录。 [固定上游版本及安装说明](https://github.com/leafsys1/technical-docs-skills/tree/18da87f4ee5fdf1e5e921bbdc4f9a68cac0e78f4)

从已检出这项变更的工具库根目录执行。按当前客户端选择技能目录，以下使用 Codex 的目录；采用共享 `.agents/skills` 的客户端可用相应目录。

```bash
(
  set -eu
  skills_dir="${CODEX_HOME:-$HOME/.codex}/skills"
  for name in professional-technical-docs technical-docs-review; do
    if [ -e "$skills_dir/$name" ] || [ -L "$skills_dir/$name" ]; then
      printf '已有安装，请先核对版本和本地改动 %s\n' "$skills_dir/$name" >&2
      exit 1
    fi
  done
  git submodule update --init -- skills/documentation/technical-docs-skills
  source_dir=skills/documentation/technical-docs-skills
  mkdir -p "$skills_dir"
  cp -R "$source_dir/professional-technical-docs" "$source_dir/technical-docs-review" "$skills_dir/"
)
```

打开新会话可明确指定 `professional-technical-docs` 或 `technical-docs-review`。编写独立成稿时以 `assets/templates/v2/` 下的固定模板为准。上游教学样例按汇编编排，用于参考内容写法，直接按独立成稿运行校验会报章表差异。校验 Markdown 需要 `markdown-it-py`，运行时传入成稿及对应类型编号。 [上游离线校验说明](https://github.com/leafsys1/technical-docs-skills/tree/18da87f4ee5fdf1e5e921bbdc4f9a68cac0e78f4#离线检查)

固定的 2.0.3 校验器可能漏读 Markdown 紧凑列表。审稿人还需逐项检查列表里的例外、适用边界、驱动与固件版本及其原件，复核正文和列表写法对应同一事实。
