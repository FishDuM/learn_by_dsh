# 阶段 3：LLM 流式协议与网关（LLM Seam）

> [!TIP]
> **阶段 3 已全面升级为 5 讲书本级深度分卷 + 完整独立项目 `Mini LLM Gateway`（兼容 OpenAI SSE + 熔断/Failover + 实时观测台）！**

请按顺序阅读全新精写正文：

1. **[3.1 统一多厂商协议：封闭联合 `StreamChunk` 与交错流式分块设计](/stages/stage-03/01-stream-chunk-protocol)**
2. **[3.2 `StreamAssembler` 状态机、错误收敛与中途取消前缀保全](/stages/stage-03/02-stream-assembler-and-interruption)**
3. **[3.3 高可用弹性工程：Waterfall 退避重试、三态熔断器与多路由 Failover](/stages/stage-03/03-waterfall-retry-and-circuit-breaker)**
4. **[3.4 适配器 Seam 与预算护栏：离线 Mock、DeepSeek SSE 与实时计量插件](/stages/stage-03/04-multi-provider-adapter-and-quota)**
5. **[3.5 大作业实战：从零构建『Mini LLM Gateway 本地多模型 AI 网关与观测台』](/stages/stage-03/05-capstone-mini-llm-gateway)**

## 快速运行

```bash
pnpm stage3:ex1       # StreamChunk 交错分块与组装
pnpm stage3:ex2       # Waterfall 自动退避重试
pnpm stage3:ex3       # Mock 与 DeepSeek SSE 无缝切换
pnpm stage3:ex4       # 三态熔断器与主备 Failover
pnpm stage3:capstone  # 全链路演示（含真实本地 HTTP SSE 请求）
pnpm stage3:server    # 启动常驻网关与实时观测台
pnpm test stages/stage-03-llm-streaming
```
