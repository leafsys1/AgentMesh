# 离线核对复测交付

[入仓与独立复现](../SKILL.md) · [检查器](../scripts/check_reproduction.py) · [可运行的合成样例和反例](../tests/test_reproduction.py)

适用于要求全部请求成功、以绝对误差判定的逐点比较。已有项目评分器时保留它的资格、误差与聚合规则。检查器只读已取回的文件，不登录、部署、解压、发布或确认设备实测。使用 Python 3.10 以上，在完整 Skill 目录执行。

```bash
python3 -B -m unittest discover -s tests -p test_reproduction.py
python3 scripts/check_reproduction.py /path/to/original/manifest.json
python3 scripts/check_reproduction.py /path/to/original/manifest.json --replay /path/to/repeat/manifest.json
```

## 从项目记录生成清单

按引擎和整版分别输出 JSON。implementation 填受测实现的完整 Git SHA，另在 source 中固定源仓、补丁及所有依赖身份。不要将后续文档提交写成实测源码。每轮用实际 run_id，依项目授权获取制品到各自的干净目录。所有 path 相对清单，禁止指向作者目录。sha256 为对应交付文件内容的 64 位小写十六进制摘要。签出固定版本并核对可信清单来源，不能在收件端重算摘要来覆盖预期值。

下例是字段结构片段。完整生成示例见测试中的 fixture 函数，合成数据仅用于检查代码。

```json
{
  "schema": 1,
  "run_id": "example-A",
  "implementation": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "files": {
    "source": {"path": "source.json", "sha256": "此处填实际摘要"}
  },
  "points": {
    "32K": {
      "successful": 32, "failed": 0, "quality_passed": true,
      "metrics": {"output_tok_s": 100, "ttft_mean_ms": 7000, "tpot_mean_ms": 35}
    }
  }
}
```

| files 的键 | 具体内容 |
| --- | --- |
| source、environment、model | 源码和构建锁、镜像与设备指纹、权重分片和模板身份 |
| launch、effective、workload | 展开后的启动参数与环境、真实回读、客户端版本与请求指纹 |
| initial_state、schedule | 初始状态 JSON、服务代次及清理预热与计分顺序 |
| scorer、criteria | 评分器与公式、逐点目标协议 JSON |
| instructions、timeline | 可照做的重建步骤、逐轮变更和决策记录 |
| requests、official、quality | 含本轮身份的逐请求证据、原生报告、正确性验收回执 |
| 其他自定义键 | 默认是固定依赖。每次运行产生的日志或诊断结果须标为 `"kind":"record"`。 |

同一轮的 `official` 和 `quality` 可以指向同一份综合报告。按项目评分规则核对报告中的运行 ID、质量检查范围、判定依据和实际结果。报告只有性能数据时，仍须补充本轮质量回执。检查器只核验文件和申报字段，无法从任意格式的报告判断质量证据是否充分。

依照原测构建清单，把每个必要补丁、运行二进制、输入包等实际文件分别登记到 `files`。自定义项省略 `kind` 等同于 `"kind":"input"`。两次的固定依赖键及摘要必须相同，复测不能漏项、换件或把依赖改标为记录。初态的 assets 也必须是输入。自定义记录可随轮次增减，各自核验摘要。旧清单里混在依赖中的运行日志需按原始用途标注后再比较。两边都未登记的依赖仍须对照构建清单人工核实。

前十项是同一版本复测的控制条件。对跨机器允许变化的标识按事先定义的映射生成规范化副本，同时另保留实际原件与映射，不能忽略设备规格、有效参数、采样和缓存变化。清单中列出的摘要文件不自动证明其内部引用的制品可得。把实际依赖也列入 files，按项目的原生校验重建和检查加载。不要将密钥、原始客户请求或私有路径写入公开清单。

initial_state 示例中 triton 对应 files 的另一个键，必须实际取回。完全空态使用 empty 和空列表。用配方重建时使用 rebuilt，列出配方、依赖与验证资料。多种缓存分别在 procedure 指向的操作记录中界定。

```json
{"mode":"seeded","assets":["triton"],"procedure":"导入指定编译缓存，前缀缓存按阶段清空，顺序见 schedule"}
```

criteria 示例只展示单位与结构，数值不是默认阈值。必须用项目事先冻结的每点请求数、指标及各自容差。多次独立运行逐次检查并保留所有输出，由原项目评分器按协议核对多轮统计。

```json
{"32K":{"requests":32,"absolute_tolerance":{"output_tok_s":2,"ttft_mean_ms":150,"tpot_mean_ms":1}}}
```

## 解释输出

- 退出 0 的 files_checked 表示所列文件及必要字段通过静态核对。summary_within_tolerance 表示两份申报摘要符合所列绝对容差。
- 绝对差按 JSON 十进制原值比较，等于容差算通过。退出 1 输出 outside_tolerance 和超差点。报告里无法用浮点数无损回写的小数用字符串保留原值。退出 2 表示材料、口径或资格未通过，先修正来源。
- 脚本拒绝重复 run_id。复测的请求、官方报告或质量回执只要与原测三项中任一文件的 SHA-256 相同，即使字段名不同也会拒绝。不同哈希不足以证明独立实测。仍须从真实请求重算指标，核对申报值、实际执行人、干净环境、运行身份和质量。

## 双仓独立交付检查

每仓在交付目录内放一份相同的 `delivery.json`。示例结构为 `{"case":"实验编号","files":{"prepare.sh":"文件的 SHA-256","kit.tar.gz":"文件的 SHA-256"}}`。每份清单的路径均相对自身目录。将两份远端固定提交分别检出到互不嵌套的独立目录后执行以下命令。

```bash
python3 scripts/check_mirrors.py "$LEFT/delivery.json" "$RIGHT/delivery.json"
python3 -B -m unittest discover -s tests -p test_mirrors.py
```

命令行可用绝对路径或 `../left/delivery.json` 这样的相对路径。清单本身不能是软链接。清单内制品路径必须相对本清单目录，不得包含 `..` 或经过软链接。

检查器只比对清单及所列文件，无法判断双方是否都漏了同一项。验收双仓交付时，在互相不可见的目录各执行一次准备命令，对比输入、环境与评分。项目要求且已有设备授权时，再独立实测。两个链接指向同一外部制品时，仍须分别从对应仓验证权限、下载、留存和恢复。
