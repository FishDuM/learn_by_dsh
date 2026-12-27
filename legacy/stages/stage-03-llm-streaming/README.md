# 阶段 3：LLM 流式协议与适配器（LLM Seam）

> 详细图文教程请阅读：`docs/stages/stage-03-llm-streaming.md`

## 本阶段目标

理解 DeepSeek Harness 如何将“模型推理协议”抽象为一个可替换的能力 Seam，实现统一的 `StreamChunk` 协议、流组装器、重试中间件以及离线 Mock + 真实 DeepSeek SSE 适配器。

## 运行示例代码

```bash
pnpm stage3:ex1   # StreamChunk 流式分块与 StreamAssembler 组装
pnpm stage3:ex2   # 用 llm/stream waterfall 挂载零侵入自动重试插件
pnpm stage3:ex3   # 无缝切换离线 Mock 与真实 DeepSeek API
```

## 大作业任务：实现 `LlmRuntime` + 双适配器 + `RetryPlugin`

参考实现位于 `capstone/llm-runtime.ts`，演示入口位于 `capstone/demo.ts`。

### 验收标准

- [ ] `StreamChunk` 完整支持 `reasoning-delta`、`text-delta`、`tool-call-delta`、`usage`、`finish`
- [ ] `assembleStream()` 能正确拼装交错块，并在中途取消时保留已输出前缀
- [ ] `LlmRuntime.stream()` 经过 `llm/stream` waterfall，所有异常收敛为规范 `LlmFailure`
- [ ] 同时支持离线 `MockLlmAdapter` 和真实 `OpenAICompatibleAdapter`（SSE）
- [ ] 运行 `pnpm stage3:capstone` 和 `pnpm test stages/stage-03-llm-streaming` 全部通过
