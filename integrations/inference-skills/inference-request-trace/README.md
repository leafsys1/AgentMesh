# 推理请求时间线

沿单条请求的 RID 关联客户端 SSE、调度轮次、结果回收和 worker 主机调用。有设备 trace 时，可用已核实的关联将设备活动加入时间线。有两份同负载记录时，可按一致的测量边界做对照。[Skill 入口](SKILL.md)

## 安装

使用有本库读取权限的账号检出包含该条目的提交。从仓库根目录运行 `git rev-parse HEAD` 记录安装来源，再复制整个 Skill 目录。

**Windows（PowerShell）**

```powershell
$codexDir = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
$skillsDir = Join-Path $codexDir 'skills'
$destination = Join-Path $skillsDir 'inference-request-trace'
if (Test-Path -LiteralPath $destination) { throw "已有安装，请先核对版本和目录 $destination" }
New-Item -ItemType Directory -Path $skillsDir -Force | Out-Null
Copy-Item -LiteralPath 'skills/inference-tuning/inference-request-trace' -Destination $destination -Recurse -ErrorAction Stop
Get-Item -LiteralPath (Join-Path $destination 'SKILL.md')
```

**Linux / macOS（Bash 或 Zsh）**

```bash
(
  set -e
  skills_dir="${CODEX_HOME:-$HOME/.codex}/skills"
  destination="$skills_dir/inference-request-trace"
  if [ -e "$destination" ] || [ -L "$destination" ]; then
    printf '已有安装，请先核对版本和目录 %s\n' "$destination" >&2
    exit 1
  fi
  mkdir -p "$skills_dir"
  cp -R skills/inference-tuning/inference-request-trace "$destination"
  test -f "$destination/SKILL.md"
)
```

新开 Codex 会话，输入 `使用 $inference-request-trace，按请求 ID R1 分析我提供的 JSONL。`

## 无 NPU 最小用法

使用 Python 3.10 或更高版本，从仓库中的 `skills/inference-tuning/inference-request-trace/` 或已安装的 Skill 目录运行。系统若使用 `python3`，替换下列命令中的 `python`。将下面一行模拟数据以 UTF-8 无 BOM 编码存为 `simulated.jsonl`。

```jsonl
{"request_id":"R1","clock":"scheduler.host","phase":"queue.initial","name":"入队到首次选中","start_ns":1000000,"end_ns":9000000,"scope":"request","source":"simulated-queue#1"}
```

```sh
python -B scripts/timeline.py show simulated.jsonl --request-id R1
```

预期列出 R1 的一条记录，初次排队耗时为 `8.000 ms`，并显示输入文件行号。将 `show` 换成 `brief` 可查看摘要。

```sh
python -B -m unittest discover -s tests
```

离线回归覆盖请求归属、逐轮调度、rank 覆盖、SSE 采集、导入和对照。最近一次运行的环境和结果见工具卡。[事件字段与测量边界](references/events.md) · [验证与适用范围](TOOL-20261203-fengwang324-inference-request-trace.md#验证与维护)

## 整轮到达与排空

已有同一时钟的多请求客户端事件时，用 `python -B scripts/timeline.py window client.jsonl --expected 8` 复核包含 8 条请求的窗口。也可用 `python -B scripts/timeline.py window capture.jsonl --pd-wave 0` 直接分析 `pd_workload.py` 首个正式波次。按需追加 `--at-ns` 查看从首发起指定时刻的在途数和首事件覆盖。[输入约束与计时边界](references/events.md#整轮窗口)

## 真实服务采集

在目标环境核对实际加载的框架版本和入口，沿原负载保留目标请求标记。在隔离副本中启用所需的逐轮采集，按角色与 rank 核对结束和回收记录。worker 主机调用测量的是函数进入至返回。设备耗时需要另采设备事件并建立归属。[SGLang 逐轮采集](references/sglang-scheduler.md) · [vLLM-Ascend 和原生追踪](references/vllm-sglang.md) · [设备证据导入](references/device-export.md)
