# 推理框架经验知识库

按现象、报错、代码符号、环境或知识 ID 查找 SGLang、vLLM-Ascend 等框架的部署和调优经验。读取候选正文和有权访问的实验原件，再给出采用判断与验收条件。团队案例需要已配置的 AgentMesh 成员 MCP。 [Skill 入口](SKILL.md)

## 安装

本地 Python 运行时使用 POSIX 文件锁。在 Linux 或 WSL Linux 环境中安装，Windows 客户端的 stdio MCP 可将命令设为 `wsl.exe`，参数依次为 `--exec`、WSL 内解释器绝对路径、WSL 内 `scripts/kb_mcp_server.py` 绝对路径。AgentMesh 成员配置也需在该运行环境中可读。

使用有本私有仓库读取权限的账号检出包含此条目的提交。从仓库根目录运行 `git rev-parse HEAD` 记录版本，再执行以下命令。安装示例使用 `uv` 和 Python 3.11 及以上，运行时使用 SQLite FTS5 和 JSON 函数。源码文本搜索另需 `rg`。

```bash
(
  set -eu
  skills_dir="${CODEX_HOME:-$HOME/.codex}/skills"
  destination="$skills_dir/inference-kb"
  if [ -e "$destination" ] || [ -L "$destination" ]; then
    printf '已有安装，请核对当前版本与本地数据 %s\n' "$destination" >&2
    exit 1
  fi
  mkdir -p "$skills_dir"
  cp -R skills/knowledge/inference-kb "$destination"
  cd "$destination"
  uv venv --python python3 .venv
  uv pip install --python .venv/bin/python -r requirements.txt
)
```

新开 Codex 会话可输入 `使用 $inference-kb，查找缓存命中后首字仍慢的可复用案例。` 先明确希望查本地、团队，还是两边都查。

## 迁移检出目录中的知识库

仅当本地库直接运行在旧检出的 `skills/inference-kb/` 下时需要迁移。独立安装或项目自有库的位置未变时，沿用原数据和环境。已经切换版本的用户请保留旧目录，可另行检出原提交核对，勿用 `git clean -fdx` 清理残留。

1. **切换前备份。** 暂停 MCP 和其他写入，记录原提交、解释器和 MCP 配置。将 `cases/`、`artifacts/`、`drafts/`、`feedback/`、整个 `.cache/` 及清单引用的原件备份到仓库外。保留 `.cache/kb_index.db` 中的历史发布回执和可能存在的恢复日志。选一个有定量原件的旧案例，按下方命令记录字段值与摘要。
2. **复制数据并核对原件。** 将备份中的五个数据目录复制到新库 `skills/knowledge/inference-kb/`，遇到已有数据先核对，避免覆盖。逐项检查正式和草稿清单中的 `path`，其基准是知识库根目录的**上一级**。例如 `evidence/timing.json` 原指向 `skills/evidence/timing.json`，新位置是 `skills/knowledge/evidence/timing.json`。保留相同的相对布局，勿用 `../` 越过新基准。若原件不宜放入仓库，可在仓库外用同样布局独立安装并迁入数据。
3. **恢复运行环境。** 在新库按安装步骤重建 `.venv` 并安装依赖。用新解释器运行 `.venv/bin/python scripts/build_index.py`，按原查询检索，再回读同一案例。确认摘要和字段一致后，更新 MCP 的解释器和脚本绝对路径，重启并复查。若验证失败，保留备份，回到旧版本和原配置排查。

迁移前后分别在对应的知识库根目录运行，按旧清单替换案例 ID、原件名和字段名。

```bash
.venv/bin/python scripts/kb.py evidence CASE-DEMO-KV-QUEUE timing --field ttft_ms
```

即使搜索命中，原件仍可能失联。核对两次的 `values` 和 `observed_sha256`。已登记 `sha256` 的原件还应返回 `evidence_version=verified`。未登记摘要时须对照可信原件复核。

**提交前检查。** 根目录规则保留了旧库六类本地目录的忽略范围，库外的 `evidence/` 等自定义位置需另行检查。在仓库根目录用 `git add --dry-run -A` 和 `git diff --cached --name-only` 确认没有本地数据。可在 `.git/info/exclude` 中精确排除未跟踪的本地原件，忽略规则对已跟踪文件无效。

## 离线最小验证

在已安装的 Skill 目录内执行。用临时知识库检查建索引、查询和回读三个步骤，合成数据仅验证工具行为。

```bash
(
  set -eu
  python="$PWD/.venv/bin/python"
  rehearsal=$(mktemp -d)
  demo="$rehearsal/inference-kb"
  mkdir -p "$demo/cases" "$demo/artifacts/CASE-DEMO-KV-QUEUE"
  cp -R scripts taxonomy.yaml examples "$demo/"
  cp examples/synthetic/CASE-DEMO-KV-QUEUE.md "$demo/cases/"
  cp examples/synthetic/manifest.json "$demo/artifacts/CASE-DEMO-KV-QUEUE/"
  "$python" -B "$demo/scripts/build_index.py"
  "$python" -B "$demo/scripts/kb.py" search --term '首字慢' --framework SGLang
  "$python" -B "$demo/scripts/kb.py" evidence CASE-DEMO-KV-QUEUE timing --field ttft_ms
)
```

预期索引含 1 条案例，查询首项为 `CASE-DEMO-KV-QUEUE`，证据字段 `ttft_ms` 为 12。验证过程无需 NPU 和团队库访问权限。

## MCP 与项目数据

已有项目本地库时，继续用项目的解释器、运行脚本和数据目录。首次建立独立本地库时，在安装目录运行 `.venv/bin/python scripts/build_index.py`。正式案例放在 `cases/`，配套证据清单放在 `artifacts/`。原件路径以知识库根目录的上一级为基准。 [条目与证据格式](references/records.md)

需要在 Codex 配置本地 MCP 时，在 `config.toml` 的 `mcp_servers.inference_kb` 下将 `command` 写为上述目录的 `.venv/bin/python` 绝对路径，`args` 写为包含 `scripts/kb_mcp_server.py` 绝对路径的单元素数组。客户端通过标准输入输出调用。`INFERENCE_KB_SOURCE_ROOT` 可选，用于查有权读取的框架源码检出，查询时还须提供固定 revision。

组织库可直接用已接入的 AgentMesh 成员 MCP。配套 `search_shared_cases` 和 `read_shared_case` 也可读取同一组织目录，使用当前 Codex 配置中名为 `agentmesh` 的连接。若服务异常，可先查组织目录和关键词，说明未核实的范围。 [共享知识入口](references/agentmesh-memory.md)

## 本地写回与反馈

检索漏项、场景不合或原件失联时，将原查询条件、候选和预期条目交给 `record_feedback` 或 `kb.py feedback`。新增经验先用 `save_case_draft` 或 `kb.py draft` 保存 Markdown 和证据清单，再按授权使用 `publish_case` 或 `kb.py publish`。发布必传已审草稿回执的 `draft_sha256`（CLI 为 `--draft-sha256`），更新时另传读回的正式 `version_sha256`（CLI 为 `--expected-sha`）。草稿版本冲突时，按错误回执中的正文、证据清单位置核对改动；确认仍可发布后，使用重新审阅的草稿 SHA。跨 ID 去重若返回 `update_required`，按原 ID 核对证据字段和检索元数据的差异，再决定是否更新原条目或重新启用已弃用的条目。发布后以原问法重查并回读证据。索引、草稿和反馈保存在实际使用的本地库。 [验证与维护](TOOL-20261203-wio1997-inference-kb.md#验证与维护)

正式读回在共享锁内取得同一版正文、清单和替代关系。进程在文件替换中途退出后，案例读取按发布日志和索引中的成功回执返回已提交版本；下次写入或重建会先恢复工作文件。保留恢复日志及索引直至恢复完成。定量原件晚到且草稿尚无预期指纹时，首次发布返回 `review_required`，只把实得指纹写入草稿。打开回执的原件与草稿清单复核数值，再用新的 `draft_sha256` 发布；已登记预期指纹的原件在字节匹配时可直接发布。

每次主动发布生成新的 `request_id`（CLI 为 `--request-id`，可用 UUID）。回执丢失时，用相同请求 ID、案例 ID、已审草稿 SHA 和预期正式 SHA 重试。成功回执中的 `version_sha256` 指向那次提交；即使随后回滚，重放也只确认历史版本。回滚后主动发布相同内容时使用新的请求 ID。兼容旧调用时，省略请求 ID 仍按相同参数视为同一操作。历史回执保存在本地索引中并随常规重建保留；备份或迁移时需保留 `.cache/kb_index.db` 才能继续核对历史请求。

新调优记录、测试用例和测试结果先按读者任务整理文档，再按证据和准入要求复核，最后提炼可复用知识。编写和审查技能从同一上游提交成套安装。 [文档输入与入库](references/document-intake.md)
