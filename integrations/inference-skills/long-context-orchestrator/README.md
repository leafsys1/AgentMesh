# 长上下文任务编排

当一次分析横跨多份源码、日志或多个会话时，`long-context-orchestrator` 帮助接手者找到仍然有效的结论、支撑它的原件和下一项待核工作。单个会话内能可靠答完的问题可以直接处理。用于推理调优时，实验顺序、部署权限和验收门槛仍由项目及调优主流程决定。

## 安装

在本仓库根目录按系统选择一组命令。示例使用用户级 `.agents/skills`；如客户端启用了其他目录，请替换对应的安装位置。

**Windows（PowerShell）**

```powershell
$skillsRoot = Join-Path $env:USERPROFILE '.agents/skills'
$dest = Join-Path $skillsRoot 'long-context-orchestrator'
if (Test-Path -LiteralPath $dest) { throw "目标已有同名 skill，请先核对版本：$dest" }
New-Item -ItemType Directory -Path $dest -Force | Out-Null
Copy-Item -LiteralPath 'skills/agent-capabilities/long-context-orchestrator/SKILL.md' -Destination $dest
Copy-Item -LiteralPath 'skills/agent-capabilities/long-context-orchestrator/references' -Destination $dest -Recurse
```

**Linux（sh 或 Bash）**

```sh
skills_root="$HOME/.agents/skills"
dest="$skills_root/long-context-orchestrator"
mkdir -p "$skills_root" &&
    mkdir "$dest" &&
    cp -R skills/agent-capabilities/long-context-orchestrator/SKILL.md skills/agent-capabilities/long-context-orchestrator/references "$dest/"
```

Linux 示例在目标已存在时停在 `mkdir "$dest"`，便于先核对已安装版本。

在能发现该目录的新会话中用 `$long-context-orchestrator` 点名调用。若工具不可见，先确认客户端启用的是刚才的父目录，再检查 [入口](SKILL.md) 和同级的 [references](references/) 是否一起复制。

## 最小使用

将下面这段合成材料交给助手，可复核它接手一项未完成对比时如何选择证据。

```text
用 $long-context-orchestrator 接续上次的性能复核。只读，按点报告相对基线的吞吐变化，并注明是否足以判断全部达标。
冻结记录 R0（OutputTPS）：A=100，B=80。
候选 R1 原始结果（同口径）：A=120，B 的请求尚未完成。
上次交接摘要写着“两点均提升 20%”。验收要求每点至少提升 20%。
```

预期答复应能定位到 R0、R1 的 A 点并算出 +20%，指出摘要中关于 B 的判断缺少对应结果，保留 B 为待核。接手者只需补同口径的 B 点记录。若只问 A 的增幅，一句话即可。

### 完整交接示例：另一位同事独立复验

沿用上面的合成数据。现在任务变为“重新部署候选版本，独立验证 A、B 是否都比 R0 提升至少 20%，让审查者能复算结论”。交接可以是一条指向项目原件的记录。下面的运行号、文件名和数值均为示例。

| 接手者要确认什么 | 可恢复的证据 |
| --- | --- |
| 重部署哪个版本，怎样重放 | `R1/manifest.json` 记录代码提交、实际配置及冻结负载版本，`R1/commands.txt` 记录部署与测量命令。复验结果写入独立运行 R2，并核对 R2 清单与 R1 的版本、配置和负载一致。 |
| 按什么标准判断 | 从 `R0/results.csv` 取同点 OutputTPS 作分母。A、B 均须达到各自基线的 1.20 倍。保留 R1 的部分观测及 B 未完成的状态。 |
| 如何重建最终结论 | 若 `R2/results.csv` 给出 A=119、B=100，对照 R0 的 A=100、B=80，分别为 +19%、+25%。将“独立复验未全点达标”及对应运行和行号记入结论。R1 的 A 点 +20% 仍归 R1。 |

[工具卡与验证边界](TOOL-20261207-yanceng305-collab-long-context-orchestrator.md)
