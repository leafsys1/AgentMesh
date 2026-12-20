# 附录 C 参考资料与使用范围

## C.1 技术机制与参数

核验日期为2026-12-02。本书选定一个有明确版本文档的历史发布组合，便于展示文档写法；未将其推荐为当前生产最新版本。官方依据不包含本书任何合成性能或验收结果。

[&#91;S01&#93;](<https://docs.vllm.ai/projects/ascend/en/v0.11.0/community/versioning_policy.html>) vLLM-Ascend v0.11.0《Versioning Policy》。核对vLLM、CANN、torch、torch-npu的版本组合。[官方资料链接](<https://docs.vllm.ai/projects/ascend/en/v0.11.0/community/versioning_policy.html>)

[&#91;S02&#93;](<https://docs.vllm.ai/projects/ascend/en/v0.11.0/quick_start.html>) vLLM-Ascend v0.11.0《Quickstart》。核对镜像、设备映射和宿主机驱动挂载方式。[官方资料链接](<https://docs.vllm.ai/projects/ascend/en/v0.11.0/quick_start.html>)

[&#91;S03&#93;](<https://docs.vllm.ai/projects/ascend/en/v0.11.0/user_guide/support_matrix/supported_models.html>) vLLM-Ascend v0.11.0《Supported Models》。支持矩阵列出Qwen3系列；不代表本书精确组合已实际验收。[官方资料链接](<https://docs.vllm.ai/projects/ascend/en/v0.11.0/user_guide/support_matrix/supported_models.html>)

[&#91;S04&#93;](<https://docs.vllm.ai/projects/ascend/en/v0.11.0/user_guide/support_matrix/supported_features.html>) vLLM-Ascend v0.11.0《Supported Features》。核对chunked prefill、prefix caching与TP图模式边界。[官方资料链接](<https://docs.vllm.ai/projects/ascend/en/v0.11.0/user_guide/support_matrix/supported_features.html>)

[&#91;S05&#93;](<https://docs.vllm.ai/en/v0.11.0/cli/serve.html>) vLLM v0.11.0《vllm serve》。核对启动参数、开关及上下文决定的默认行为。[官方资料链接](<https://docs.vllm.ai/en/v0.11.0/cli/serve.html>)

[&#91;S06&#93;](<https://docs.vllm.ai/en/v0.11.0/api/vllm/entrypoints/openai/api_server.html>) vLLM v0.11.0《api_server》。核对health、models和生成接口的路由行为。[官方资料链接](<https://docs.vllm.ai/en/v0.11.0/api/vllm/entrypoints/openai/api_server.html>)

S06补充：《protocol》核对请求字段、max_completion_tokens及响应结构。[官方资料链接](<https://docs.vllm.ai/en/v0.11.0/api/vllm/entrypoints/openai/protocol.html>)

[&#91;S07&#93;](<https://docs.vllm.ai/en/v0.11.0/cli/bench/serve.html>) vLLM v0.11.0《vllm bench serve》。核对随机输入、并发上限、保存结果和ignore-eos等参数。[官方资料链接](<https://docs.vllm.ai/en/v0.11.0/cli/bench/serve.html>)

[&#91;S08&#93;](<https://docs.vllm.ai/en/v0.11.0/configuration/optimization.html>) vLLM v0.11.0《Optimization and Tuning》。借鉴chunked prefill的调度机制与预算取舍；不直接移植其GPU推荐值为昇腾结论。[官方资料链接](<https://docs.vllm.ai/en/v0.11.0/configuration/optimization.html>)

[&#91;S09&#93;](<https://docs.vllm.ai/projects/ascend/en/v0.11.0/developer_guide/performance/profile_execute_duration.html>) vLLM-Ascend v0.11.0《Profile Execute Duration》。核对该版本阶段耗时观察功能及离线示例范围。[官方资料链接](<https://docs.vllm.ai/projects/ascend/en/v0.11.0/developer_guide/performance/profile_execute_duration.html>)

[&#91;S10&#93;](<https://nginx.org/en/docs/http/ngx_http_proxy_module.html>) NGINX《ngx_http_proxy_module》。核对proxy_read_timeout、proxy_buffering和上游请求控制语义。[官方资料链接](<https://nginx.org/en/docs/http/ngx_http_proxy_module.html>)

[&#91;S11&#93;](<https://nginx.org/en/docs/control.html>) NGINX《Controlling nginx》。核对reload和旧worker继续服务已有客户端的行为。[官方资料链接](<https://nginx.org/en/docs/control.html>)

[&#91;S12&#93;](<https://huggingface.co/Qwen/Qwen3-14B/blob/main/config.json>) Qwen官方《Qwen3-14B config.json》。核对模型结构与BF16配置，实际权重revision须独立固定。[官方资料链接](<https://huggingface.co/Qwen/Qwen3-14B/blob/main/config.json>)

S12补充：Qwen3-14B官方模型卡，核对enable_thinking等聊天模板用法。[官方资料链接](<https://huggingface.co/Qwen/Qwen3-14B>)

[&#91;S13&#93;](<https://docs.vllm.ai/en/v0.11.0/api/vllm/v1/metrics/loggers.html>) vLLM v0.11.0《V1 metrics loggers》。核对运行中与等待请求的指标名称；排空还要结合连接和客户端完成记录。[官方资料链接](<https://docs.vllm.ai/en/v0.11.0/api/vllm/v1/metrics/loggers.html>)

[&#91;S14&#93;](<https://nginx.org/en/docs/http/ngx_http_upstream_module.html>) NGINX《ngx_http_upstream_module》。核对least_conn和upstream server的down标记等路由配置。[官方资料链接](<https://nginx.org/en/docs/http/ngx_http_upstream_module.html>)

[&#91;S15&#93;](<https://docs.vllm.ai/en/v0.11.0/api/vllm/sampling_params.html>) vLLM v0.11.0《SamplingParams》。核对max_tokens小于1的非法参数校验，支持I05负例设计。[官方资料链接](<https://docs.vllm.ai/en/v0.11.0/api/vllm/sampling_params.html>)

## C.2 用户提供的技术文档体例

[H01]《华为产品测试用例》，用户提供的Word汇编。参考CE设备验收、网管功能测试的固定用例卡，以及步骤和预期结果逐项对应的组织方式。原文件存在两套卡片及部分空白、预填结果和复制残留；本书重新核对字段，不将其视为所有产品共用的唯一标准。

[H02]《Atlas 800I A2 推理服务器26.0.0交付指导书（伙伴单双机场景）》，文档版本04，2026-07-16，用户提供PDF，共219页。参考第2章交付流程、第3章软件部署方案、第5/7/10章操作顺序、第12–13章测试方案和结果解释、第15–16章参考操作及FAQ。代表定位为PDF第10–11、36、138–140、149–153、207、217页；正文印刷页码较PDF序号少7。

[H03]《CloudFabric数据中心网络解决方案V100R024C10最佳实践（高韧性数据中心网络）》，用户提供CHM。参考“场景简介→典型部署方式→方案设计→详细部署指导→维护指导”的主题顺序，以及“部署阶段/子任务/任务说明”“参数规划”“Overlay网络检查”“配置基线化”主题。CHM无固定页码，应按目录主题定位。

本书借鉴上述附件的章节和表格组织，使用自编的昇腾教学内容，没有复制华为标识、版权页或将文档包装为厂商正式交付件。官方技术机制与本书的示例数据分别说明，避免把引用资料当成性能结果来源。
