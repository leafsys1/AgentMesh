# 安装与首次使用

## 安装与版本核对

使用有本工具库读取权限的 GitHub 账号获取工具库。在已有检出中，记录当前工具库版本，再从仓库根目录复制整个 `skills/inference-tuning/agent-led-inference-tuner/` 目录。该目录内的代码与说明需要保持相对位置。

```shell
git clone https://github.com/wio1997/Inference-Toolbox.git
cd Inference-Toolbox
git rev-parse HEAD
```

**Linux / macOS 客户端（Bash 或 Zsh）**

```bash
(
  set -e
  skills_root="${CODEX_HOME:-$HOME/.codex}/skills"
  destination="$skills_root/agent-led-inference-tuner"
  if [ -e "$destination" ] || [ -L "$destination" ]; then
    echo "已有安装，请先核对版本和实际目录：$destination" >&2
    exit 1
  fi
  mkdir -p "$skills_root"
  cp -R skills/inference-tuning/agent-led-inference-tuner "$destination"
  test -f "$destination/SKILL.md"
)
```

**Windows 客户端（PowerShell）**

```powershell
$codexDir = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
$skillsDir = Join-Path $codexDir 'skills'
$destination = Join-Path $skillsDir 'agent-led-inference-tuner'
if (Test-Path -LiteralPath $destination) { throw "已有安装，请先核对版本和实际目录：$destination" }
New-Item -ItemType Directory -Path $skillsDir -Force | Out-Null
Copy-Item -LiteralPath 'skills/inference-tuning/agent-led-inference-tuner' -Destination $destination -Recurse
Get-Item -LiteralPath (Join-Path $destination 'SKILL.md')
```

## 最小使用

新开一个 Codex 会话，输入：

> 使用 $agent-led-inference-tuner。先说明你需要我提供哪些调优目标、基线和发压信息。本次只核对输入。

预期是 Agent 说明如何判定达标、用什么做比较，以及从哪里发压。该请求无需启动服务或使用设备。进入正式实验时，再提供获准的机器、容器、固定参数、目标负载和原有脚本。[Skill 入口](../SKILL.md)

使用内置执行器时，在目标 Linux 环境用 Python 3.10 或以上版本检查 CLI。从已安装的 Skill 根目录运行：

```bash
PYTHONPATH="$PWD/src${PYTHONPATH:+:$PYTHONPATH}" python3 -m agent_tuner.cli --help
```

预期帮助中包含 `init`、`prepare`、`run` 和 `reconcile`。正式部署还需相应推理框架、设备和获准的测量客户端。项目已有部署、压测或评分器时，Agent 可直接采用。[后端与测量说明](../references/backend-workloads.md)

## 更新与接续

升级前确认安装目录是否链接到已有检出、是否有本地改动，记录当前工具库提交。新版本可以在独立目录先行核对。接续运行中的任务时，提供原实验标识、源码快照、状态和原件位置，先观察同一运行。本条目的运行代码取自[固定上游版本](https://github.com/yanceng305-collab/agent-led-inference-tuner/blob/4fa992229db9db429a91e47222d0380e82ee0579/SKILL.md)，复用来源见[来源说明](https://github.com/yanceng305-collab/agent-led-inference-tuner/blob/4fa992229db9db429a91e47222d0380e82ee0579/docs/reuse-map.md)。
