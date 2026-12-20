# TOOL-20261203-fengwang324-inference-request-trace｜推理请求时间线

- **类型**　Skill
- **状态**　待复核
- **作者与条目维护联络人**　fengwang324，2026-12-03。Codex 协助开发、验证及文档整理。
- **用途**　追踪请求的排队、组批、主机执行与输出，按共同边界对照框架。

## 获取与环境

- 使用有本私有工具库读取权限的账号，检出包含此条目的提交并复制 [本仓 Skill 入口](SKILL.md) 所在的完整目录。安装时记录 `git rev-parse HEAD` 的结果。
- 收录来源为已审核的 Skill 包，其 SHA256 为 `65fbec7a97ba675bd3cdf20d525bcb676910e930267cc2b03382669cb4a88d53`。该校验值对应原始交付包。
- 本地分析与回归使用 Python 3.10 或以上。真机采集依赖目标框架环境、相应设备和获准使用的隔离复现环境。设备导入所需工具取决于原始事件格式。[设备采样与导入](references/device-export.md)
- 复用上游代码前核对对应版本的许可证和再分发要求。[Skill 复用说明](SKILL.md#解读和对照)

## 安装与最小使用

从仓库根目录复制整个 Skill 目录。用模拟 JSONL 和 `timeline.py show` 核对读取、时间计算和来源行号，再按目标 RID 导入同次实验的真实记录。[跨平台安装与模拟示例](README.md)

## 验证与维护

- **2026-12-14 原生 P/D 收尾诊断（待复核）**。yanceng305-collab 提交，Codex 协助实现。Windows Python 3.12.15 与 WSL Ubuntu Python 3.12.3 各通过 106 项离线回归。用模拟帧验证首次累计多 token、末帧计数不变、旧记录没有收尾字段时的行为。不改变原计数 TPOT 和窗口计时。[计时定义](references/events.md#原生-pd-的计数跨度与收尾) · [测试源码](tests/test_stream_capture.py)

- **2026-12-14 原生 P/D 波次归属（待复核）**。yanceng305-collab 提交，Codex 协助实现。根据[评审反例](https://github.com/wio1997/Inference-Toolbox/pull/22#issuecomment-7689734633)核对 `room - slot`，另用自动生成的 `capture_id` 区分复用同一 room 范围的不同采集。Windows Python 3.12.15 与 WSL Ubuntu Python 3.12.3 各通过 105 项离线回归。模拟两次采集，核对请求字节一致、标识不同、乱序计时不变，跨次混拼被拒绝。[旧记录的限制](references/events.md#整轮窗口)

- **2026-12-14 整轮窗口（待复核）**。yanceng305-collab 提交，Codex 协助实现。Windows（Python 3.12.15）、WSL Ubuntu（Python 3.12.3）和两个 aarch64 Linux 容器（Python 3.12.16）各通过 103 项离线回归，覆盖总在途与首事件后并发反向变化、原有单请求功能、末发和末完成分离、截止时首事件缺测、重复与跨时钟拒绝、P/D 两种派发边界、预热隔离、波次缺行与重复槽位。原生窗口逐条校验后仅保留计时端点，[单请求仍可回查逐帧记录](tests/test_stream_capture.py)。新增用例使用合成记录，无设备性能结论。[测试源码](tests/test_timeline.py) · [复现入口](README.md#无-npu-最小用法) · [窗口口径](references/events.md#整轮窗口)

- **2026-12-07 离线验证**　Windows、Python 3.11.7 通过 95 项回归。对调 usage 帧与角色帧后，首个非空 OpenAI `choices` 的时间分别为 8 ms 和 5 ms，两次的首个可归属帧均为 5 ms、首段正文均为 12 ms。SGLang 原生流 `1 → 1 → 2` 的新旧导出均按跨度折算；新导出的 `1 → 2` 在帧数吻合且两帧相邻时报告逐 token 收包间隔。另覆盖帧数不符、无生成内容完成、断流和非法 choice。[旧版探针样本](tests/fixtures/probe-e64c179-native-1-1-2.jsonl) · [成功流用例](tests/test_stream_capture.py) · [断流用例](tests/test_probe_interruption.py)
- **2026-12-03 离线验证**　评审修订在 Windows、Python 3.12.13 通过 87 项回归。用例覆盖跨 EngineCore 的 RID 路由、P/D 提前停止、批次对照和跨 rank 的 KV 计时摘要。用本地 HTTP 服务验证了两种 SSE 协议在断流和读取超时后保留帧，残缺流仅供诊断。此前的 910B1 实测记录另经离线回放。[回归用法](README.md#无-npu-最小用法) · [测试源码](tests/)
- **SGLang**　在 Ascend 910B1 上验证 `fa21c172` 双机 P/D，两端各 TP8。通过共同请求标记关联两侧记录，按角色读取 bootstrap、KV 交接和调度回收。[采集与证据边界](references/sglang-scheduler.md#pd-分离)
- **vLLM-Ascend**　在 Ascend 910B1 上验证 `0.30.0rc2` 单机 TP8。独占请求的 16 轮选中与回收逐一闭合。单独启用 worker 采集的 C1 实验中，同一目标请求的 16 轮均关联到 8 个 TP rank，共 128 条主机调用区间。C2 实验验证了并发组批。设备区间需要独立的设备证据。[验证范围与命令](references/vllm-sglang.md#vllm-ascend)
- **排错与更新**　缺少事件时先检查实际模块路径、RID 映射和进程落盘，再核对角色、rank 与轮次。更新框架或调度模式后复验受影响的采集路径，回退时用此前记录的工具库提交和框架源码快照。[适配与排错](references/sglang-scheduler.md#运行) · [事件对照规则](references/events.md)
