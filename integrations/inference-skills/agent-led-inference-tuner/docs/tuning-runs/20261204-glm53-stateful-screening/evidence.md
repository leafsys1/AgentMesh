# 如何复核这次取舍

资料取自 2026-12-03 至 12-04 的项目归档。本次整理在本地复算。随文发布指标和配对差值摘录；具备原项目读取权限的审阅者可按下列运行标识和 SHA256 核对完整记录。

## 正式八点

[八点实测 CSV](eight-points.csv) 每行是一项指标。相同负载的请求数在各指标行重复出现，计算分母时每点只取一次。吞吐增幅为 `100 × (候选 / 官方 − 1)`。阶段通过要求吞吐逐点高于官方值，且所有必检延迟严格小于各自官方值的 1.05 倍。最终门槛将吞吐条件提高至每点至少为官方值的 1.50 倍。普通点检查 TTFT、TPOT、ITL 的均值；r057 另查 TTFT、TPOT 的 P90。冻结协议允许正常思考至长度上限，排除空输出和纯控制符循环。

按此口径，C18 与 C19 两轮各有 1,580 条合格输出，每条 1,024 token。C18 的 r057 仅 TTFT 均值超线，阶段通过 7/8。C19 的 r057 吞吐为 4,211.0047 token/s，相对官方提升 26.22%，相对 C18 提升 3.38%。项目将绝对吞吐变化小于 5% 标注为波动。正式八点通过阶段标准后，项目仍保留未来独立最终复验及全 35 点的要求。

## 设备回放

[配对摘录 CSV](device-pairs.csv) 的数值都以微秒/层表示，正值表示候选节时。保留六位小数。

- **C21** 每个样本取同组原生完整调用减去候选完整调用。表中八个差值的中位数为 −353.60 µs。预先给好索引的算子计时另见原件 `precomputed_ID_ABBA`。
- **C22 短图** 从原件 `comparisons.native_vs_corrected_mask.samples` 读取每个 `pair` 内两条记录的先后顺序。CSV 的 `sample` 等于原始 `pair + 1`。专列 `c22_short_order` 中，A 为原版 `native`，B 为候选 `corrected_mask`。第 1、3、5、7 组为 AB，第 2、4、6、8 组为 BA。两种顺序均以 A 的最慢秩时长减去 B 的最慢秩时长。只有第 4、6 组为正，八组中位数为 −65.94 µs/层。该列在其他实验行留空。
- **C22 长图** 以 `chains_per_graph` 区分连续执行次数。每个配对块含正、反次序两次差值，已按链数折算为每层。按比较对象分别对六个块求均值，得到正文表格。例：16 次连续执行时，原生到屏蔽路径节省 37.79 µs/层。此数乘以 42 得 1.59 ms，只是其他层均有同样收益时的外推。
- **C23** 使用速度原件的 `primary_full_ABBA.raw`。A 是原生 C8 注意力，B 每次分配临时 BF16 工作区、反量化、构建块表并执行 BF16 注意力。两侧取同一流上设备事件的 `device_ms`。四轮各按 A₁、B₁、B₂、A₂ 执行，分别取 `(A₁ − B₁) × 1000` 和 `(A₂ − B₂) × 1000` 写入 CSV。八个差值中七个为正，中位数为 **452.43 µs/层**。预建工作区的另一组计时单独保留。这里仅评估已记录数值差异的实现速度，模型质量与端到端收益待验证。

## 归档定位

冻结的官方 35 点为 `test5-rc1-official-thirtyfive-a`，成绩文件 SHA256 为 `bee3438f9e2f28c9835c93f131a37c35359a25add461165be821c73c2615c94f`。原生 benchmark 入口 SHA256 为 `eb3923e1cf8f1a47211c419759dd6c5e49f455adfb452d3e54905232f3250742`。以下指纹对应原件字节，CSV 为其数值摘录。

| 对照 | 原运行或文件 | SHA256 |
|---|---|---|
| C18 两次短筛 | `test5-w4`、`test5-w5` 的 `two-deployments.json` | `591c8f98811ef50cfd5b45f3d37b6a95a4965f6f1b38d5eeac3ffde3a290762d` |
| C18 正式八点 | `test5-x4/c18-eight-point-results.json` | `6006f4b6d0ef3413e2419d2f409958603b2ee7288f47a88e6c2c23cce3211611` |
| C19 同前导、映射提交与计数 | `test5-y5/c19-vs-c18-prefix.json` | `dd917603bfb5423db6eb8ccd7d223d97ddd72d8d4cfa92d00176240389f8bdcd` |
| C19 正式八点 | `test5-y6/c19-eight-point-results.json` | `1a91c27ee72a55f2301d4fb70d5b92d02831168b134c43b4dbd8935937d04d50` |
| C19 冷续算单步 | `C19-cold-attribution.json` | `b4d5c69601cd413cf9494ed2042105b11cfb5cb5f961674b3f9ee3207f97eb61` |
| C20 设备时序、输出对照 | `layer-review.json` / `C20-matched-token-controls.json` | `8aa476f64469f826c1cbddcbd377a1b5ef6b7f1a6c56d25ae2343ba9cce8947a` / `8f93f5245dd5070c3d31e9b36af9726a74c8e0f7f24f7ab987dfdae3367e6dcf` |
| C21 预先给好块号 / 直接打包 | `c21-block4-device.json` / `c21-direct-pack-device.json` | `b713ea01d8dfb57ede502d81eb449c9056bec5d12557cdd678dac287bad19862` / `6ba0eb1144479768548196f9d1221287ddb7d44c198b1637f1f85bf2f3ef1bc6` |
| C22 原波、短图、长图 | `test5-dec4-routing-r2/verified.json`、`d-mask-r1/result.json`、`d-mask-long1/result.json` | `99e7c30b1b5c3b08a7e4d05d1686bd5c1a40ded18019bf8aa9c936c78540acbd` / `108fb212b79dd5e6121de03b4e859b4425ec445928edfe2d518bc12b6ae5d8ec` / `26e43743b97d5ad85b4d8bdfeccb7a4b7ff539900852e556f1618f794a44e061` |
| C23 数值对照 | `c23-workspace-device.json` | `a26050ee82069e8e38ab86533ff35abf80c79843d18bf8c55a56f1275f4276d9` |
| C23 完整路径速度诊断 | `handoff-C19-C23-20261204/材料/c23-speed-only.json` | `b7ab1cdae076b325dee5cef5594d646ddbab01cceba30faf5f64dbeebb516fcc` |
