# 推理成果交付与复测

从手工实验、项目控制器或自动调优记录开始均可。交付单项优化时核查适用范围和对照，交付整版时核查接收者能否重建运行环境。可独立安装，无需调优 Skill 或设备。

[使用规则](SKILL.md) · [清单与检查命令](references/reproduction-check.md) · [910C 启动缓存案例](docs/tuning-runs/20261214-reproduction/README.md) · [工具卡](TOOL-20261215-leafsys1-inference-reproduction.md)

## 安装

在有访问权限的工具库检出根目录执行。若已有安装，先核对版本和本地改动。

```bash
(
  set -eu
  git rev-parse HEAD
  dest="${CODEX_HOME:-$HOME/.codex}/skills/inference-reproduction"
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    echo "请先核对已有安装 $dest" >&2
    exit 1
  fi
  mkdir -p "$(dirname "$dest")"
  cp -R skills/delivery/inference-reproduction "$dest"
  cd "$dest"
  python3 -B -m unittest discover -s tests -q
)
```

用 Python 3.10+ 标准库运行，预期 27 项合成测试通过。也可直接在检出的本 Skill 目录运行最后一条命令。Windows 缺少创建软链接权限时，仅跳过两项软链接测试并注明 WinError 1314。把 `-q` 改为 `-v` 可查看跳过原因。

## 最小使用

新开会话，附上已有实验记录或交付目录，再指定核对范围。例如

> 使用 $inference-reproduction 检查这份整版交付。接收者只有成果仓权限，请核对能否取件和复算，列出缺失材料。本次不部署或发压。

预期分别说明从哪个固定版本取得了什么、哪些指标能从原件复算、哪些结论还需独立实测。只有摘要时保留原始证据缺口。
