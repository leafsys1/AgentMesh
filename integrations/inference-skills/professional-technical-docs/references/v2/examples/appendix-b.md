# 附录 B 操作入口与材料索引

## B.1 先区分三类入口

| 入口 | 用途 | 结果解释 |
| --- | --- | --- |
| 192.0.2.11:8000 | A节点直连，调优基线和候选比较 | 排除网关等待配置影响 |
| 192.0.2.12:8000 | B节点独立验证和维护检查 | 不把A节点结论视为已完成B验证 |
| 192.0.2.10:8080 | 双副本容量、业务接口、网关故障回归 | 同时受路由、代理和后端行为影响 |

## B.2 单长度压测命令演示

下面在load-01的测试容器中运行。前提为已安装与服务端一致的vLLM 0.11.0客户端，并把相同tokenizer挂载到/models/Qwen3-14B。命令采用该版本官方bench参数；这是单一输入长度的工具用法示例，不会重现本书手工构造的W-MIX-01数字。[&#91;S07&#93;](<https://docs.vllm.ai/en/v0.11.0/cli/bench/serve.html>)

```text
vllm bench serve \
  --backend openai \
  --base-url http://192.0.2.11:8000 \
  --endpoint /v1/completions \
  --model /models/Qwen3-14B \
  --tokenizer /models/Qwen3-14B \
  --served-model-name qwen3-14b \
  --dataset-name random \
  --random-input-len 1024 \
  --random-output-len 128 \
  --random-range-ratio 0 \
  --num-prompts 200 \
  --max-concurrency 8 \
  --request-rate inf \
  --ignore-eos \
  --seed 42 \
  --save-result \
  --save-detailed \
  --result-dir /srv/ascend-demo/evidence/cli-smoke \
  --result-filename short-01.json
```

request-rate inf与并发上限8组合表示尽快补发到指定并发，不是固定每秒8个请求。真实复现W-MIX-01时，需要另外准备并核验160短、40长的混合请求集合和执行器；此书没有提供或声称运行该执行器。独立质量评测使用Q-DEMO-100的规则，不能用随机token性能数据替代。

## B.3 材料命名与状态

建议归档根目录为/srv/ascend-demo/evidence/。下表目录是样例命名，现有载体为书中相应表格与描述，没有真实采集文件。

| 材料编号与名称 | 示例归档相对路径 | 本书对应内容 |
| --- | --- | --- |
| E01 环境记录 | environment/manifest.json | 公共场景与DEP-001物料记录 |
| E02 服务配置与改动 | config/serve-C1-to-C2.diff | 8192→4096的服务参数变化 |
| E03 网关配置与改动 | config/gateway-G1-to-G2.diff | 15s→120s的网关读超时变化 |
| E04 性能运行记录 | performance/run-summary.csv | 附录A的12次重复测试的合成数据 |
| E05 用例执行结果 | acceptance/case-results.csv | TSR-001的14项结果 |
| E06 质量记录 | quality/question-scores.csv | Q-DEMO-100的构造评分说明 |
| E07 节点维护记录 | operations/drain-restart-B.md | SOP-001节点维护记录 |
| E08 故障与回归记录 | incidents/TRO-001-timeline.csv；acceptance/I11-regression.csv | 前者为12月1日故障及当日修复，后者为12月2日I11独立回归；分别保存 |
| E09 框架阶段观察 | profiling/framework-observations.csv | TUN-001框架观察表 |
| E10 设备事件分类 | profiling/device-event-summary.csv | TUN-001设备热点表 |

真正采集后，应把文件版本、校验信息、运行批次和精确时间记录到材料索引。不要用样例文件名代替真实存在的日志，也不要把合成事件表命名为厂商profiler实际生成的trace文件。
