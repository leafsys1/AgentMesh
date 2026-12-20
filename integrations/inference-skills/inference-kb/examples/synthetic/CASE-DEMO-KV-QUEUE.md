---
id: CASE-DEMO-KV-QUEUE
title: 合成样例｜缓存命中后的首字等待
status: active
assessment: supported
updated_at: '2026-12-03'
env:
  framework: sglang
workload:
  input_tokens: 64
  output_tokens: 16
subsystems: [kv_cache, scheduler]
metrics: [TTFT]
terms: [缓存命中, 首字慢, 排队]
evidence_path: artifacts/CASE-DEMO-KV-QUEUE
---

## 现象

构造的时间线里，请求从发送到首 token 用了 12 ms。

## 机制

时间线把等待拆成 8 ms 排队和 4 ms 准入后等待。

## 结果

证据文件中的三个数值用于检查本地索引及字段读取。

## 反例与边界

数值来自合成样例。真实服务的等待取决于请求、负载和运行环境。

## 复用前检查

有真实数据时，按请求 ID 对齐客户端发送、调度器入队及准入、客户端收到首 token 的事件。
