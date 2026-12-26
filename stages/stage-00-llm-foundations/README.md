# 阶段 0：LLM 底层原理与上下文经济学

> 详细图文教程请阅读 `docs/stages/stage-00/` 下的全部 5 篇正文章节。

## 本阶段目标

从零建立对大语言模型、HTTP+SSE 流式字节协议、KV Cache（Prefix Caching）成本经济学与原生 Function Calling 的第一性原理认知，并亲手完成一个独立可运行的终端产品 **`dsh-chat-cli`**。

## 运行示例与完整项目

```bash
pnpm stage0:ex1       # Token 分词密度与 128K 上下文窗口占用实验
pnpm stage0:ex2       # 零依赖 SSE 解析器（抗中文 3 字节跨包劈裂）
pnpm stage0:ex3       # KV Cache 命中 vs 击穿账单对比实验
pnpm stage0:ex4       # 原生 Function Calling 两轮 HTTP 往返报文
pnpm stage0:capstone  # 非交互式端到端演示（多轮 + 击穿 + Markdown 导出）
pnpm stage0:cli       # 启动完整交互式 dsh-chat-cli 终端（零 Key 可用！）
```

## 验收测试

```bash
pnpm test stages/stage-00-llm-foundations
```
