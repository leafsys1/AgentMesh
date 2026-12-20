# TOOL-20261215-leafsys1-inference-reproduction｜推理成果交付与复测

- 类型为独立 Skill 和 Python 离线检查器，状态待复核。维护人及提交者 leafsys1，Codex 协助拆分和测试。
- 2026-12-15 从[原调优职责](https://github.com/wio1997/Inference-Toolbox/blob/1c36e91af1f0ad5b9bdf46ed5d9fb330f4fc2643/skills/agent-led-inference-tuner/roles/reproduction/SKILL.md)拆出。保留 TOOL-20261124-yanceng305-collab-agent-led-inference-tuner 原编号与维护关系。当前交付版本见 [PR #23](https://github.com/wio1997/Inference-Toolbox/pull/23) 的最终提交。

## 获取与环境

从有读取权限的 Inference-Toolbox 检出固定提交，记录 `git rev-parse HEAD`。离线核对只需 Python 3.10+ 标准库和本地材料读取权限。取件、发布和实机验证各自需要对应授权。

## 安装与最小使用

按[安装与示例](README.md#安装)复制完整目录，使用[清单说明](references/reproduction-check.md)核验单次材料、两轮摘要或两份独立交付物。项目已有评分器时保留原评分规则。

## 验证与维护

- 2026-12-15 在 Linux x86_64、Python 3.12.3 使用[复测清单](tests/test_reproduction.py)和[双份交付](tests/test_mirrors.py)的合成数据离线验证。漏依赖、复用质量回执均返回 2，等于绝对容差返回 0，超差返回 1。
- [历史案例](docs/tuning-runs/20261214-reproduction/README.md)记录了单仓恢复入口和接收者权限限制。离线验收不证明新设备性能。
- 旧清单中自定义的逐轮日志需按原始用途标注为记录。遇到缺件先检查版本、相对路径和授权。升级时保留原件、清单和旧版提交，在独立目录验证。回退时恢复原固定版本的整个目录。
