#!/usr/bin/env node
/**
 * 将各阶段的真实完整源码无损同步到对应 Markdown 教程的标准围栏代码块中。
 * 已覆盖：阶段 0 ～ 阶段 8 全部示例与大作业源码。
 *
 * 原则：
 * 1. 使用 indexOf + slice 精确拼接（避免 String.replace 误解析代码中的 `$` 元字符）；
 * 2. 只同步“目标 Markdown 文件已存在”的章节，便于逐篇编写与逐篇校验。
 */

import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()

/**
 * 读取仓库内某个真实源文件的 UTF-8 内容，并去掉末尾多余空白/换行。
 * 注意：与 verify-chapter.mjs 的 trimEnd() 归一化规则严格对齐，确保字节级比对 100% 一致。
 */
function readSource(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8').trimEnd()
}

/**
 * 将一个真实源文件包装成标准 Markdown 围栏代码块（同时兼容 GitHub 与 VitePress）。
 * 生成的 `完整文件：\`<relPath>\`` 标记会被 verify-chapter.mjs 扫描并做字节级一致性校验。
 */
function makeFence(relPath, title) {
  const code = readSource(relPath)
  const heading = title ? `#### ${title}\n\n` : ''
  return `${heading}完整文件：\`${relPath}\`\n\n\`\`\`ts\n${code}\n\`\`\``
}

/**
 * 幂等地把生成好的源码块插入或更新到目标 Markdown 文件中。
 *
 * 三种定位策略（按优先级）：
 * 1. 若已存在 BEGIN/END 注释标记，则精确替换区间内容（支持重复执行零副作用）；
 * 2. 若未存在标记但提供了锚点标题（insertBeforeAnchor），则插在该锚点之前；
 * 3. 否则直接追加到文档末尾（适合大作业章的完整源码清单）。
 */
function upsertBlock(docRelPath, blockId, content, insertBeforeAnchor) {
  const fullPath = path.join(ROOT, docRelPath)
  // 若目标章节尚未创建则静默跳过，支持逐章编写、逐章同步
  if (!fs.existsSync(fullPath)) return false

  const startMarker = `<!-- BEGIN FULL-SOURCE:${blockId} -->`
  const endMarker = `<!-- END FULL-SOURCE:${blockId} -->`
  const wrapped = `${startMarker}\n\n${content}\n\n${endMarker}`

  let md = fs.readFileSync(fullPath, 'utf8')
  const startIdx = md.indexOf(startMarker)
  const endIdx = md.indexOf(endMarker)

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    // 使用 indexOf + slice 拼接，防止源码中的 `$&` / `$1` / `$$` 被 String.replace 误解析
    md = md.slice(0, startIdx) + wrapped + md.slice(endIdx + endMarker.length)
  } else if (insertBeforeAnchor && md.includes(insertBeforeAnchor)) {
    const anchorIdx = md.indexOf(insertBeforeAnchor)
    md = md.slice(0, anchorIdx) + `${wrapped}\n\n---\n\n` + md.slice(anchorIdx)
  } else {
    md = `${md.trimEnd()}\n\n---\n\n${wrapped}\n`
  }

  fs.writeFileSync(fullPath, md, 'utf8')
  console.log(`✅ 已同步 ${docRelPath} [${blockId}]`)
  return true
}

// 全书 9 阶段（0～8）的「目标 Markdown 章节 -> 真实源码清单」映射表

const TASKS = [
  // ==================== 阶段 0 ====================
  {
    doc: 'docs/stages/stage-00/01-how-llm-works.md',
    id: 'stage0-ex1',
    anchor: '## 9. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（从零复现本讲实验）',
      '',
      '如果你在空白目录跟着从头搭建，只需先准备好最简 `package.json`（含 `tsx`）与 `tsconfig.json`（`"type": "module"`、`"allowImportingTsExtensions": true`），然后创建以下文件并执行 `npx tsx 01-tokenizer-and-cost.ts`（本仓库内直接运行 `pnpm stage0:ex1`）：',
      '',
      makeFence('stages/stage-00-llm-foundations/examples/01-tokenizer-and-cost.ts', '示例 0-1：Token 密度与 128K 上下文窗口实验'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-00/02-http-sse-and-streaming.md',
    id: 'stage0-ex2',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（从零复现本讲实验）',
      '',
      makeFence('stages/stage-00-llm-foundations/examples/02-raw-sse-parser.ts', '示例 0-2：抗 3 字节中文跨包劈裂的 SSE 解析实验'),
      '',
      makeFence('stages/stage-00-llm-foundations/capstone/sse-client.ts', '配套核心模块：sse-client.ts（零依赖 SSE 解析 + DeepSeek HTTP + 离线模拟器）'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-00/03-kv-cache-and-context-economics.md',
    id: 'stage0-ex3',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（从零复现本讲实验）',
      '',
      makeFence('stages/stage-00-llm-foundations/examples/03-kv-cache-experiment.ts', '示例 0-3：Prefix Cache 命中 vs 击穿对比实验'),
      '',
      makeFence('stages/stage-00-llm-foundations/capstone/cost-analyzer.ts', '配套核心模块：cost-analyzer.ts（Token 估算 + 64-token 块对齐 LCP 缓存分析器）'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-00/04-structured-output-and-function-calling.md',
    id: 'stage0-ex4',
    anchor: '## 6. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（从零复现本讲实验）',
      '',
      makeFence('stages/stage-00-llm-foundations/examples/04-raw-function-calling.ts', '示例 0-4：原生 Function Calling 两轮 HTTP 往返报文演示'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-00/05-capstone-dsh-chat-cli.md',
    id: 'stage0-capstone-all',
    anchor: null,
    build: () => [
      '## 7. 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现！）',
      '',
      '> 下面附带 `dsh-chat-cli` 的全部 **7 个完整源文件**，没有任何省略号。你可以从空白文件夹逐一创建并运行 `pnpm stage0:capstone`、`pnpm stage0:cli` 和 `pnpm test stages/stage-00-llm-foundations`！',
      '',
      makeFence('stages/stage-00-llm-foundations/capstone/types.ts', '文件 1/7：核心数据契约 types.ts'),
      '',
      makeFence('stages/stage-00-llm-foundations/capstone/cost-analyzer.ts', '文件 2/7：Token 估算与 KV-Cache 成本分析器 cost-analyzer.ts'),
      '',
      makeFence('stages/stage-00-llm-foundations/capstone/sse-client.ts', '文件 3/7：零依赖 SSE 解析器 + DeepSeek 客户端 + 离线模拟器 sse-client.ts'),
      '',
      makeFence('stages/stage-00-llm-foundations/capstone/session-markdown.ts', '文件 4/7：JSON 快照与 Markdown 审阅报告导出 session-markdown.ts'),
      '',
      makeFence('stages/stage-00-llm-foundations/capstone/cli.ts', '文件 5/7：会话状态机与彩色交互终端 cli.ts'),
      '',
      makeFence('stages/stage-00-llm-foundations/capstone/demo.ts', '文件 6/7：非交互式端到端演示 demo.ts'),
      '',
      makeFence('stages/stage-00-llm-foundations/capstone/dsh-chat-cli.test.ts', '文件 7/7：完整 Vitest 验收测试 dsh-chat-cli.test.ts'),
    ].join('\n'),
  },

  // ==================== 阶段 1 ====================
  {
    doc: 'docs/stages/stage-01/02-context-ioc-and-capability-seams.md',
    id: 'stage1-ex1-ex4',
    anchor: '## 7. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（从零复现本讲两份实验）',
      '',
      makeFence('stages/stage-01-plugin-kernel/examples/01-context-and-service.ts', '示例 1-1：共享上下文与声明式乱序依赖注入'),
      '',
      makeFence('stages/stage-01-plugin-kernel/examples/04-capability-seam-hotswap.ts', '示例 1-4：能力 Seam 三角模型与零停机热切换'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-01/03-five-event-dispatch-modes.md',
    id: 'stage1-ex2',
    anchor: '## 6. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（从零复现本讲实验）',
      '',
      makeFence('stages/stage-01-plugin-kernel/examples/02-event-dispatch-modes.ts', '示例 1-2：五种事件分发模式全量对比实验'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-01/04-scope-tree-effects-and-hmr.md',
    id: 'stage1-ex3',
    anchor: '## 7. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（从零复现本讲实验）',
      '',
      makeFence('stages/stage-01-plugin-kernel/examples/03-effect-and-disposal.ts', '示例 1-3：作用域隔离与可逆副作用清理'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-01/05-capstone-plugin-host-engine.md',
    id: 'stage1-capstone-all',
    anchor: null,
    build: () => [
      '## 6. 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现！）',
      '',
      '> 下面附带 **`mini-cordis-engine`** 的全部 **9 个完整源文件**，没有任何省略！',
      '',
      makeFence('stages/stage-01-plugin-kernel/capstone/mini-cordis.ts', '文件 1/9：插件微内核 mini-cordis.ts'),
      '',
      makeFence('stages/stage-01-plugin-kernel/capstone/plugins/logger-plugin.ts', '文件 2/9：结构化审计日志插件 logger-plugin.ts'),
      '',
      makeFence('stages/stage-01-plugin-kernel/capstone/plugins/command-bus-plugin.ts', '文件 3/9：命令总线 Seam 插件 command-bus-plugin.ts'),
      '',
      makeFence('stages/stage-01-plugin-kernel/capstone/plugins/rate-limit-plugin.ts', '文件 4/9：令牌桶限流与黑名单安全中间件 rate-limit-plugin.ts'),
      '',
      makeFence('stages/stage-01-plugin-kernel/capstone/plugins/config-watcher-plugin.ts', '文件 5/9：配置驱动 HMR 热重载引擎 config-watcher-plugin.ts'),
      '',
      makeFence('stages/stage-01-plugin-kernel/capstone/plugins/builtin-commands-plugin.ts', '文件 6/9：内置实用与系统诊断命令集 builtin-commands-plugin.ts'),
      '',
      makeFence('stages/stage-01-plugin-kernel/capstone/host-app.ts', '文件 7/9：宿主装配与交互式控制台 host-app.ts'),
      '',
      makeFence('stages/stage-01-plugin-kernel/capstone/demo.ts', '文件 8/9：非交互式端到端演示 demo.ts'),
      '',
      makeFence('stages/stage-01-plugin-kernel/capstone/mini-cordis.test.ts', '文件 9/9：完整 Vitest 验收测试 mini-cordis.test.ts'),
    ].join('\n'),
  },

  // ==================== 阶段 2 ====================
  {
    doc: 'docs/stages/stage-02/01-event-sourcing-and-append-only.md',
    id: 'stage2-ex1',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（从零复现本讲实验）',
      '',
      makeFence('stages/stage-02-session-log/examples/01-append-only-events.ts', '示例 2-1：仅追加事件日志与纯函数派生历史'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-02/02-surface-vs-transcript.md',
    id: 'stage2-ex2',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（从零复现本讲实验）',
      '',
      makeFence('stages/stage-02-session-log/examples/02-derive-and-surface-replace.ts', '示例 2-2：Surface Replace 无损遮蔽对比实验'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-02/03-jsonl-persistence-and-crash-recovery.md',
    id: 'stage2-ex3-mig',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（从零复现本讲实验与迁移器）',
      '',
      makeFence('stages/stage-02-session-log/examples/03-jsonl-persistence.ts', '示例 2-3：JSONL 持久化与崩溃重启自动修复'),
      '',
      makeFence('stages/stage-02-session-log/examples/04-fork-and-migration.ts', '示例 2-4：精确 Fork 与 v0→v1 无损迁移'),
      '',
      makeFence('stages/stage-02-session-log/capstone/format-migration.ts', '配套核心模块：format-migration.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-02/04-session-fork-and-search.md',
    id: 'stage2-search',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（会话摘要、跨会话检索与时间线导出）',
      '',
      makeFence('stages/stage-02-session-log/capstone/search-index.ts', '配套核心模块：search-index.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-02/05-capstone-session-timemachine.md',
    id: 'stage2-capstone-all',
    anchor: null,
    build: () => [
      '## 6. 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现！）',
      '',
      '> 下面附带 **`Session TimeMachine`** 的全部 **7 个完整源文件**，没有任何省略！',
      '',
      makeFence('stages/stage-02-session-log/capstone/session-engine.ts', '文件 1/7：事件溯源核心引擎 session-engine.ts'),
      '',
      makeFence('stages/stage-02-session-log/capstone/format-migration.ts', '文件 2/7：v0→v1 无损迁移器 format-migration.ts'),
      '',
      makeFence('stages/stage-02-session-log/capstone/search-index.ts', '文件 3/7：会话摘要与跨会话全文检索 search-index.ts'),
      '',
      makeFence('stages/stage-02-session-log/capstone/web-replay-server.ts', '文件 4/7：本地 Web 可视化回放服务器 web-replay-server.ts'),
      '',
      makeFence('stages/stage-02-session-log/capstone/cli.ts', '文件 5/7：交互式时光机终端 cli.ts'),
      '',
      makeFence('stages/stage-02-session-log/capstone/demo.ts', '文件 6/7：全链路演示脚本 demo.ts'),
      '',
      makeFence('stages/stage-02-session-log/capstone/session-engine.test.ts', '文件 7/7：完整 Vitest 验收测试 session-engine.test.ts'),
    ].join('\n'),
  },

  // ==================== 阶段 3 ====================
  {
    doc: 'docs/stages/stage-03/01-stream-chunk-protocol.md',
    id: 'stage3-ex1',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（从零复现本讲实验）',
      '',
      makeFence('stages/stage-03-llm-streaming/examples/01-stream-chunks-and-assembler.ts', '示例 3-1：统一 StreamChunk 交错流式分块与组装'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-03/02-stream-assembler-and-interruption.md',
    id: 'stage3-core',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（LlmRuntime + StreamAssembler + 双适配器）',
      '',
      makeFence('stages/stage-03-llm-streaming/capstone/llm-runtime.ts', '配套核心模块：llm-runtime.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-03/03-waterfall-retry-and-circuit-breaker.md',
    id: 'stage3-retry-cb',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（重试中间件 + 三态熔断器与 Failover）',
      '',
      makeFence('stages/stage-03-llm-streaming/examples/02-waterfall-retry-middleware.ts', '示例 3-2：Waterfall 自动退避重试'),
      '',
      makeFence('stages/stage-03-llm-streaming/examples/04-circuit-breaker-failover.ts', '示例 3-4：三态熔断器与主备自动切换'),
      '',
      makeFence('stages/stage-03-llm-streaming/capstone/circuit-breaker.ts', '配套核心模块：circuit-breaker.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-03/04-multi-provider-adapter-and-quota.md',
    id: 'stage3-adapter-quota',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（双适配器切换 + 实时预算计量插件）',
      '',
      makeFence('stages/stage-03-llm-streaming/examples/03-mock-and-deepseek-adapter.ts', '示例 3-3：Mock 与真实 DeepSeek 无缝切换'),
      '',
      makeFence('stages/stage-03-llm-streaming/capstone/quota-meter.ts', '配套核心模块：quota-meter.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-03/05-capstone-mini-llm-gateway.md',
    id: 'stage3-capstone-all',
    anchor: null,
    build: () => [
      '## 6. 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现！）',
      '',
      '> 下面附带 **`Mini LLM Gateway`** 的全部 **6 个完整源文件**，没有任何省略！',
      '',
      makeFence('stages/stage-03-llm-streaming/capstone/llm-runtime.ts', '文件 1/6：统一流式运行时与双适配器 llm-runtime.ts'),
      '',
      makeFence('stages/stage-03-llm-streaming/capstone/circuit-breaker.ts', '文件 2/6：三态熔断器与 Failover 插件 circuit-breaker.ts'),
      '',
      makeFence('stages/stage-03-llm-streaming/capstone/quota-meter.ts', '文件 3/6：多模型计量与预算护栏插件 quota-meter.ts'),
      '',
      makeFence('stages/stage-03-llm-streaming/capstone/gateway-server.ts', '文件 4/6：OpenAI 兼容本地网关与实时观测台 gateway-server.ts'),
      '',
      makeFence('stages/stage-03-llm-streaming/capstone/demo.ts', '文件 5/6：全链路演示脚本 demo.ts'),
      '',
      makeFence('stages/stage-03-llm-streaming/capstone/llm-runtime.test.ts', '文件 6/6：完整 Vitest 验收测试 llm-runtime.test.ts'),
    ].join('\n'),
  },

  // ==================== 阶段 4 ====================
  {
    doc: 'docs/stages/stage-04/01-tool-schema-and-validation.md',
    id: 'stage4-ex1',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（从零复现本讲实验）',
      '',
      makeFence('stages/stage-04-tool-pipeline/examples/01-define-tool-and-validation.ts', '示例 4-1：defineTool 参数 Schema 与白名单投影'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-04/02-six-stage-guarded-pipeline.md',
    id: 'stage4-ex2-approval',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（审批策略 + 单调安全守卫）',
      '',
      makeFence('stages/stage-04-tool-pipeline/examples/02-guard-and-approval-waterfall.ts', '示例 4-2：pre-execute 审批与单调守卫'),
      '',
      makeFence('stages/stage-04-tool-pipeline/capstone/approval-policy.ts', '配套核心模块：approval-policy.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-04/03-parallel-pool-and-exclusive-barrier.md',
    id: 'stage4-ex3',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（并发安全池与独占屏障时间线）',
      '',
      makeFence('stages/stage-04-tool-pipeline/examples/03-parallel-vs-exclusive-batch.ts', '示例 4-3：并行安全池 vs 独占屏障调度'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-04/04-spill-storage-and-fs-guards.md',
    id: 'stage4-ex4-spill',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（Spill 溢写 + 工作区工具与 Read-Before-Edit）',
      '',
      makeFence('stages/stage-04-tool-pipeline/examples/04-spill-and-read-before-edit.ts', '示例 4-4：Spill 溢写与 Read-Before-Edit 实验'),
      '',
      makeFence('stages/stage-04-tool-pipeline/capstone/spill-store.ts', '配套核心模块：spill-store.ts'),
      '',
      makeFence('stages/stage-04-tool-pipeline/capstone/workspace-tools.ts', '配套核心模块：workspace-tools.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-04/05-capstone-guarded-workspace-runner.md',
    id: 'stage4-capstone-all',
    anchor: null,
    build: () => [
      '## 6. 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现！）',
      '',
      '> 下面附带 **`Guarded Workspace Runner`** 的全部 **7 个完整源文件**，没有任何省略！',
      '',
      makeFence('stages/stage-04-tool-pipeline/capstone/tool-pipeline.ts', '文件 1/7：受守卫工具流水线核心 tool-pipeline.ts'),
      '',
      makeFence('stages/stage-04-tool-pipeline/capstone/spill-store.ts', '文件 2/7：Spill 大输出溢写存储 spill-store.ts'),
      '',
      makeFence('stages/stage-04-tool-pipeline/capstone/approval-policy.ts', '文件 3/7：会话级审批策略 approval-policy.ts'),
      '',
      makeFence('stages/stage-04-tool-pipeline/capstone/workspace-tools.ts', '文件 4/7：工作区工具与 Read-Before-Edit workspace-tools.ts'),
      '',
      makeFence('stages/stage-04-tool-pipeline/capstone/cli.ts', '文件 5/7：交互式执行器终端 cli.ts'),
      '',
      makeFence('stages/stage-04-tool-pipeline/capstone/demo.ts', '文件 6/7：全链路演示脚本 demo.ts'),
      '',
      makeFence('stages/stage-04-tool-pipeline/capstone/tool-pipeline.test.ts', '文件 7/7：完整 Vitest 验收测试 tool-pipeline.test.ts'),
    ].join('\n'),
  },

  // ==================== 阶段 5 ====================
  {
    doc: 'docs/stages/stage-05/01-context-engineering-and-prompt-assembly.md',
    id: 'stage5-ex1-sp',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（KV-Cache 友好系统提示词组装）',
      '',
      makeFence('stages/stage-05-agent-loop/examples/01-system-prompt-assembly.ts', '示例 5-1：静态段落与动态上下文分离组装'),
      '',
      makeFence('stages/stage-05-agent-loop/capstone/system-prompt.ts', '配套核心模块：system-prompt.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-05/02-inbox-state-machine.md',
    id: 'stage5-ex2',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（followup / steer / inject 三种收件箱语义）',
      '',
      makeFence('stages/stage-05-agent-loop/examples/02-inbox-followup-steer-inject.ts', '示例 5-2：收件箱双队列异步实验'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-05/03-turn-step-react-lifecycle.md',
    id: 'stage5-ex3',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（极简多步 ReAct 闭环）',
      '',
      makeFence('stages/stage-05-agent-loop/examples/03-minimal-react-loop.ts', '示例 5-3：极简 ReAct 循环'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-05/04-cancellation-and-turn-stopping.md',
    id: 'stage5-ex4',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（开放步骤原地重试与取消前缀保全）',
      '',
      makeFence('stages/stage-05-agent-loop/examples/04-cancel-and-request-finish-retry.ts', '示例 5-4：agent/request-finish 原地重试'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-05/05-capstone-mini-claude-code.md',
    id: 'stage5-capstone-all',
    anchor: null,
    build: () => [
      '## 6. 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现！）',
      '',
      '> 下面附带 **`Mini-Claude-Code`** 的全部 **6 个完整源文件**，没有任何省略！',
      '',
      makeFence('stages/stage-05-agent-loop/capstone/system-prompt.ts', '文件 1/6：提示词与动态上下文服务 system-prompt.ts'),
      '',
      makeFence('stages/stage-05-agent-loop/capstone/agent-loop.ts', '文件 2/6：ReAct 智能体循环驱动器 agent-loop.ts'),
      '',
      makeFence('stages/stage-05-agent-loop/capstone/coding-agent.ts', '文件 3/6：Mini-Claude-Code 总装器 coding-agent.ts'),
      '',
      makeFence('stages/stage-05-agent-loop/capstone/cli.ts', '文件 4/6：交互式编程助手终端 cli.ts'),
      '',
      makeFence('stages/stage-05-agent-loop/capstone/demo.ts', '文件 5/6：自动修复 Bug 端到端演示 demo.ts'),
      '',
      makeFence('stages/stage-05-agent-loop/capstone/agent-loop.test.ts', '文件 6/6：完整 Vitest 验收测试 agent-loop.test.ts'),
    ].join('\n'),
  },

  // ==================== 阶段 6 ====================
  {
    doc: 'docs/stages/stage-06/01-agent-skills-progressive-disclosure.md',
    id: 'stage6-ex1-skills',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（Skills 注册表与渐进式披露实验）',
      '',
      makeFence('stages/stage-06-skills-mcp-ptc/examples/01-skills-progressive-disclosure.ts', '示例 6-1：Skills frontmatter、优先级与渐进式披露'),
      '',
      makeFence('stages/stage-06-skills-mcp-ptc/capstone/skills-registry.ts', '配套核心模块：skills-registry.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-06/02-mcp-protocol-and-stdio-bridge.md',
    id: 'stage6-ex2-mcp',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（MCP 桥接器与真实 stdio 示例服务端）',
      '',
      makeFence('stages/stage-06-skills-mcp-ptc/examples/02-mcp-stdio-jsonrpc.ts', '示例 6-2：真实 Stdio MCP 子进程 JSON-RPC 2.0 握手'),
      '',
      makeFence('stages/stage-06-skills-mcp-ptc/capstone/mcp-bridge.ts', '配套核心模块：mcp-bridge.ts'),
      '',
      makeFence('stages/stage-06-skills-mcp-ptc/capstone/sample-mcp-server.ts', '配套示例服务端：sample-mcp-server.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-06/03-ptc-programmatic-tool-calling.md',
    id: 'stage6-ex3-ptc',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（node:vm PTC 运行时与隔离实验）',
      '',
      makeFence('stages/stage-06-skills-mcp-ptc/examples/03-ptc-vm-sandbox.ts', '示例 6-3：PTC 沙箱隔离、超时与无损 JSON 边界'),
      '',
      makeFence('stages/stage-06-skills-mcp-ptc/capstone/ptc-runtime.ts', '配套核心模块：ptc-runtime.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-06/04-sandbox-boundaries-and-capability-composition.md',
    id: 'stage6-ex4-guard',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（PTC 工具绑定回流 Stage 4 单调守卫）',
      '',
      makeFence('stages/stage-06-skills-mcp-ptc/examples/04-ptc-guarded-tool-bindings.ts', '示例 6-4：PTC 绑定回流受守卫流水线'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-06/05-capstone-dsh-ext-workbench.md',
    id: 'stage6-capstone-all',
    anchor: null,
    build: () => [
      '## 6. 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现！）',
      '',
      '> 下面附带 **`DSH-Ext Workbench`** 的全部 **8 个完整源文件**，没有任何省略！',
      '',
      makeFence('stages/stage-06-skills-mcp-ptc/capstone/skills-registry.ts', '文件 1/8：Agent Skills 注册表 skills-registry.ts'),
      '',
      makeFence('stages/stage-06-skills-mcp-ptc/capstone/mcp-bridge.ts', '文件 2/8：MCP JSON-RPC 2.0 桥接器 mcp-bridge.ts'),
      '',
      makeFence('stages/stage-06-skills-mcp-ptc/capstone/sample-mcp-server.ts', '文件 3/8：本地 Stdio MCP 示例服务端 sample-mcp-server.ts'),
      '',
      makeFence('stages/stage-06-skills-mcp-ptc/capstone/ptc-runtime.ts', '文件 4/8：PTC 隔离沙箱运行时 ptc-runtime.ts'),
      '',
      makeFence('stages/stage-06-skills-mcp-ptc/capstone/workbench.ts', '文件 5/8：DSH-Ext Workbench 总装器 workbench.ts'),
      '',
      makeFence('stages/stage-06-skills-mcp-ptc/capstone/cli.ts', '文件 6/8：交互式工作台终端 cli.ts'),
      '',
      makeFence('stages/stage-06-skills-mcp-ptc/capstone/demo.ts', '文件 7/8：全链路协同演示 demo.ts'),
      '',
      makeFence('stages/stage-06-skills-mcp-ptc/capstone/dsh-ext.test.ts', '文件 8/8：完整 Vitest 验收测试 dsh-ext.test.ts'),
    ].join('\n'),
  },

  // ==================== 阶段 7 ====================
  {
    doc: 'docs/stages/stage-07/01-tool-pairing-compaction-and-overflow-recovery.md',
    id: 'stage7-ex1-cmp',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（双触发工具配对安全压缩引擎）',
      '',
      makeFence('stages/stage-07-teams-and-goals/examples/01-tool-pairing-and-overflow-compaction.ts', '示例 7-1：工具配对平衡与旧结果剪枝实验'),
      '',
      makeFence('stages/stage-07-teams-and-goals/capstone/compaction.ts', '配套核心模块：compaction.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-07/02-goal-event-sourcing-and-turn-stopping.md',
    id: 'stage7-ex2-goal',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（事件溯源 Goal 引擎与 CAS 自主续跑）',
      '',
      makeFence('stages/stage-07-teams-and-goals/examples/02-goal-cas-and-turn-stopping.ts', '示例 7-2：Goal CAS 乐观锁与 turn-stopping 续跑'),
      '',
      makeFence('stages/stage-07-teams-and-goals/capstone/goal-engine.ts', '配套核心模块：goal-engine.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-07/03-subagent-tree-and-least-privilege.md',
    id: 'stage7-ex3-sub',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（子代理命名树与最小权限隔离）',
      '',
      makeFence('stages/stage-07-teams-and-goals/examples/03-subagent-tree-and-restrictions.ts', '示例 7-3：子代理命名树与 ToolRestriction 隔离'),
      '',
      makeFence('stages/stage-07-teams-and-goals/capstone/subagent.ts', '配套核心模块：subagent.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-07/04-agent-teams-dag-and-write-scopes.md',
    id: 'stage7-ex4-team',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（Agent Teams 无环 DAG 任务板）',
      '',
      makeFence('stages/stage-07-teams-and-goals/examples/04-agent-team-dag-and-write-scopes.ts', '示例 7-4：DAG 环检测与 writeScopes 重叠提示'),
      '',
      makeFence('stages/stage-07-teams-and-goals/capstone/agent-team.ts', '配套核心模块：agent-team.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-07/05-capstone-mini-agent-team.md',
    id: 'stage7-capstone-all',
    anchor: null,
    build: () => [
      '## 6. 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现！）',
      '',
      '> 下面附带 **`Mini Agent Team`** 的全部 **8 个完整源文件**，没有任何省略！',
      '',
      makeFence('stages/stage-07-teams-and-goals/capstone/compaction.ts', '文件 1/8：双触发安全压缩引擎 compaction.ts'),
      '',
      makeFence('stages/stage-07-teams-and-goals/capstone/goal-engine.ts', '文件 2/8：事件溯源 Goal 引擎 goal-engine.ts'),
      '',
      makeFence('stages/stage-07-teams-and-goals/capstone/subagent.ts', '文件 3/8：最小权限子代理管理器 subagent.ts'),
      '',
      makeFence('stages/stage-07-teams-and-goals/capstone/agent-team.ts', '文件 4/8：共享无环 DAG 任务板 agent-team.ts'),
      '',
      makeFence('stages/stage-07-teams-and-goals/capstone/team-app.ts', '文件 5/8：Mini Agent Team 总装器 team-app.ts'),
      '',
      makeFence('stages/stage-07-teams-and-goals/capstone/cli.ts', '文件 6/8：交互式团队控制台 cli.ts'),
      '',
      makeFence('stages/stage-07-teams-and-goals/capstone/demo.ts', '文件 7/8：全链路自主协作演示 demo.ts'),
      '',
      makeFence('stages/stage-07-teams-and-goals/capstone/team-and-goals.test.ts', '文件 8/8：完整 Vitest 验收测试 team-and-goals.test.ts'),
    ].join('\n'),
  },

  // ==================== 阶段 8 ====================
  {
    doc: 'docs/stages/stage-08/01-profile-bundle-and-host-assembly.md',
    id: 'stage8-ex1-host',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（Profile/Bundle 纯插件化总装宿主）',
      '',
      makeFence('stages/stage-08-studio-and-evals/examples/01-profile-and-bundle-assembly.ts', '示例 8-1：Profile/Bundle 总装验证'),
      '',
      makeFence('stages/stage-08-studio-and-evals/capstone/studio-host.ts', '配套核心模块：studio-host.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-08/02-session-follow-and-live-streaming.md',
    id: 'stage8-ex2-follow',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（Session-Follow SSE 实时推流与断线补帧）',
      '',
      makeFence('stages/stage-08-studio-and-evals/examples/02-session-follow-sse-stream.ts', '示例 8-2：Session-Follow 与 afterSeq 补帧实验'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-08/03-conversation-projection-and-studio-ui.md',
    id: 'stage8-ex3-proj',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（ConversationProjector 与 Web Studio 服务端）',
      '',
      makeFence('stages/stage-08-studio-and-evals/examples/03-conversation-node-projection.ts', '示例 8-3：持久事件与 live-chunk 合并投影'),
      '',
      makeFence('stages/stage-08-studio-and-evals/capstone/conversation-projector.ts', '配套核心模块：conversation-projector.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-08/04-agent-evals-and-trajectory-regression.md',
    id: 'stage8-ex4-eval',
    anchor: '## 8. 2026 前沿拓展实验室',
    build: () => [
      '### 完整可运行源码（Agent Evals 轨迹评测套件）',
      '',
      makeFence('stages/stage-08-studio-and-evals/examples/04-agent-evals-benchmark.ts', '示例 8-4：Agent Evals 基准运行示例'),
      '',
      makeFence('stages/stage-08-studio-and-evals/capstone/eval-harness.ts', '配套核心模块：eval-harness.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-08/05-capstone-mini-dsh-studio.md',
    id: 'stage8-capstone-all',
    anchor: null,
    build: () => [
      '## 6. 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现！）',
      '',
      '> 下面附带终极毕业项目 **`Mini-DSH Studio`** 的全部 **7 个完整源文件**，没有任何省略！',
      '',
      makeFence('stages/stage-08-studio-and-evals/capstone/conversation-projector.ts', '文件 1/7：纯函数对话投影器 conversation-projector.ts'),
      '',
      makeFence('stages/stage-08-studio-and-evals/capstone/studio-host.ts', '文件 2/7：统一宿主总装器 studio-host.ts'),
      '',
      makeFence('stages/stage-08-studio-and-evals/capstone/studio-server.ts', '文件 3/7：零依赖 Web Studio HTTP+SSE 服务器 studio-server.ts'),
      '',
      makeFence('stages/stage-08-studio-and-evals/capstone/eval-harness.ts', '文件 4/7：Agent Evals 轨迹评测引擎 eval-harness.ts'),
      '',
      makeFence('stages/stage-08-studio-and-evals/capstone/cli.ts', '文件 5/7：统一 mini-dsh CLI 终端 cli.ts'),
      '',
      makeFence('stages/stage-08-studio-and-evals/capstone/demo.ts', '文件 6/7：全栈演示与 4 用例 Evals 回归 demo.ts'),
      '',
      makeFence('stages/stage-08-studio-and-evals/capstone/studio-and-evals.test.ts', '文件 7/7：完整 Vitest 验收测试 studio-and-evals.test.ts'),
    ].join('\n'),
  },

  // ==================== 阶段 9 ====================
  {
    doc: 'docs/stages/stage-09/01-declarative-yaml-profile-and-hmr.md',
    id: 'stage9-ex1-config',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（YAML 配置树、Profile 叠加与 HMR 协调器）',
      '',
      makeFence('stages/stage-09-boot-storage-and-wire/examples/01-yaml-profile-and-hmr.ts', '示例 9-1：多层 YAML Profile 叠加与 HMR 协调'),
      '',
      makeFence('stages/stage-09-boot-storage-and-wire/capstone/config-loader.ts', '配套核心模块：config-loader.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-09/02-compressed-generations-and-handles.md',
    id: 'stage9-ex2-persist',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（压缩代际持久化与 SessionHandle 单写者锁）',
      '',
      makeFence('stages/stage-09-boot-storage-and-wire/examples/02-compressed-generations-and-locks.ts', '示例 9-2：gzip 压缩代际、撕裂尾修复与 v0→v2 迁移'),
      '',
      makeFence('stages/stage-09-boot-storage-and-wire/capstone/production-persistence.ts', '配套核心模块：production-persistence.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-09/03-session-projections-and-cache.md',
    id: 'stage9-ex3-proj',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（SessionProjection 注册表与检查点缓存）',
      '',
      makeFence('stages/stage-09-boot-storage-and-wire/examples/03-session-projections-and-cache.ts', '示例 9-3：同步折叠、Object.is 跳过与冷读缓存'),
      '',
      makeFence('stages/stage-09-boot-storage-and-wire/capstone/session-projections.ts', '配套核心模块：session-projections.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-09/04-deepseek-wire-extensions-and-replay.md',
    id: 'stage9-ex4-wire',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（DeepSeek 协议扩展两阶段水位与 replayState 隔离）',
      '',
      makeFence('stages/stage-09-boot-storage-and-wire/examples/04-deepseek-wire-extensions-2pc.ts', '示例 9-4：dsh_plugin_packages、dsh_session_log 与 2PC 水位'),
      '',
      makeFence('stages/stage-09-boot-storage-and-wire/capstone/wire-extensions.ts', '配套核心模块：wire-extensions.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-09/05-capstone-dsh-production-kernel.md',
    id: 'stage9-capstone-all',
    anchor: null,
    build: () => [
      '## 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现）',
      '',
      '> 下面附带 **`DSH Production Kernel`** 的全部 **8 个完整源文件**，没有任何省略。',
      '',
      makeFence('stages/stage-09-boot-storage-and-wire/capstone/config-loader.ts', '文件 1/8：config-loader.ts'),
      '',
      makeFence('stages/stage-09-boot-storage-and-wire/capstone/production-persistence.ts', '文件 2/8：production-persistence.ts'),
      '',
      makeFence('stages/stage-09-boot-storage-and-wire/capstone/session-projections.ts', '文件 3/8：session-projections.ts'),
      '',
      makeFence('stages/stage-09-boot-storage-and-wire/capstone/wire-extensions.ts', '文件 4/8：wire-extensions.ts'),
      '',
      makeFence('stages/stage-09-boot-storage-and-wire/capstone/production-kernel.ts', '文件 5/8：production-kernel.ts'),
      '',
      makeFence('stages/stage-09-boot-storage-and-wire/capstone/cli.ts', '文件 6/8：cli.ts'),
      '',
      makeFence('stages/stage-09-boot-storage-and-wire/capstone/demo.ts', '文件 7/8：demo.ts'),
      '',
      makeFence('stages/stage-09-boot-storage-and-wire/capstone/production-kernel.test.ts', '文件 8/8：production-kernel.test.ts'),
    ].join('\n'),
  },

  // ==================== 阶段 10 ====================
  {
    doc: 'docs/stages/stage-10/01-subprocess-seam-and-os-sandbox.md',
    id: 'stage10-ex1-sandbox',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（子进程 seam 与 OS 沙箱多证据分类器）',
      '',
      makeFence('stages/stage-10-sandbox-runtime-and-coding-tools/examples/01-subprocess-and-sandbox-rules.ts', '示例 10-1：Seatbelt/bwrap 包装与 RunnerFailureRule 分类'),
      '',
      makeFence('stages/stage-10-sandbox-runtime-and-coding-tools/capstone/subprocess-and-sandbox.ts', '配套核心模块：subprocess-and-sandbox.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-10/02-shell-persistent-terminals-and-jobs.md',
    id: 'stage10-ex2-shell',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（Shell 融合截止时间、持久终端与后台任务）',
      '',
      makeFence('stages/stage-10-sandbox-runtime-and-coding-tools/examples/02-shell-terminal-and-jobs.ts', '示例 10-2：Shell、PTY 归属与 JobService 演示'),
      '',
      makeFence('stages/stage-10-sandbox-runtime-and-coding-tools/capstone/shell-and-terminals.ts', '配套核心模块：shell-and-terminals.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-10/03-lsp-diagnostics-and-attachments.md',
    id: 'stage10-ex3-lsp',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（TypeScript Compiler API LSP 与内容寻址附件存储）',
      '',
      makeFence('stages/stage-10-sandbox-runtime-and-coding-tools/examples/03-lsp-ts-api-and-attachments.ts', '示例 10-3：语义导航、类型诊断与魔数校验附件'),
      '',
      makeFence('stages/stage-10-sandbox-runtime-and-coding-tools/capstone/lsp-and-attachments.ts', '配套核心模块：lsp-and-attachments.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-10/04-git-worktrees-and-plan-mode.md',
    id: 'stage10-ex4-worktree',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（Git Worktree 工作池与 Plan Mode 控制器）',
      '',
      makeFence('stages/stage-10-sandbox-runtime-and-coding-tools/examples/04-git-worktree-and-plan-mode.ts', '示例 10-4：真实 git worktree 与渐进式 Plan Mode'),
      '',
      makeFence('stages/stage-10-sandbox-runtime-and-coding-tools/capstone/worktrees-and-plan.ts', '配套核心模块：worktrees-and-plan.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-10/05-capstone-dsh-local-runtime.md',
    id: 'stage10-capstone-all',
    anchor: null,
    build: () => [
      '## 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现）',
      '',
      '> 下面附带 **`DSH Local Runtime Workbench`** 的全部 **8 个完整源文件**，没有任何省略。',
      '',
      makeFence('stages/stage-10-sandbox-runtime-and-coding-tools/capstone/subprocess-and-sandbox.ts', '文件 1/8：subprocess-and-sandbox.ts'),
      '',
      makeFence('stages/stage-10-sandbox-runtime-and-coding-tools/capstone/shell-and-terminals.ts', '文件 2/8：shell-and-terminals.ts'),
      '',
      makeFence('stages/stage-10-sandbox-runtime-and-coding-tools/capstone/lsp-and-attachments.ts', '文件 3/8：lsp-and-attachments.ts'),
      '',
      makeFence('stages/stage-10-sandbox-runtime-and-coding-tools/capstone/worktrees-and-plan.ts', '文件 4/8：worktrees-and-plan.ts'),
      '',
      makeFence('stages/stage-10-sandbox-runtime-and-coding-tools/capstone/local-runtime.ts', '文件 5/8：local-runtime.ts'),
      '',
      makeFence('stages/stage-10-sandbox-runtime-and-coding-tools/capstone/cli.ts', '文件 6/8：cli.ts'),
      '',
      makeFence('stages/stage-10-sandbox-runtime-and-coding-tools/capstone/demo.ts', '文件 7/8：demo.ts'),
      '',
      makeFence('stages/stage-10-sandbox-runtime-and-coding-tools/capstone/local-runtime.test.ts', '文件 8/8：local-runtime.test.ts'),
    ].join('\n'),
  },

  // ==================== 阶段 11 ====================
  {
    doc: 'docs/stages/stage-11/01-mcp-streamable-http-acp-and-stateful-ptc.md',
    id: 'stage11-ex1-ex2-proto',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（有状态 PTC、MCP Streamable HTTP 与 ACP 桥接）',
      '',
      makeFence('stages/stage-11-protocols-and-multi-surface/examples/01-stateful-ptc-and-mcp-http.ts', '示例 11-1：有状态 PTC 与 MCP Streamable HTTP'),
      '',
      makeFence('stages/stage-11-protocols-and-multi-surface/examples/02-acp-subprocess-bridge.ts', '示例 11-2：ACP NDJSON 子进程桥接'),
      '',
      makeFence('stages/stage-11-protocols-and-multi-surface/capstone/protocols-hub.ts', '配套核心模块：protocols-hub.ts'),
      '',
      makeFence('stages/stage-11-protocols-and-multi-surface/capstone/sample-acp-agent.ts', '配套示例代理：sample-acp-agent.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-11/02-schedule-cron-and-webhook-runtime.md',
    id: 'stage11-ex3-auto',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（Vixie Cron 调度器与 HMAC Webhook 运行时）',
      '',
      makeFence('stages/stage-11-protocols-and-multi-surface/examples/03-schedule-cron-and-webhook.ts', '示例 11-3：宿主级 Schedule 与 GitHub Webhook'),
      '',
      makeFence('stages/stage-11-protocols-and-multi-surface/capstone/automation-triggers.ts', '配套核心模块：automation-triggers.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-11/03-typert-rpc-gateway-and-read-state.md',
    id: 'stage11-ex4-typert',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（Typert 远程调用网关、连接代际与阅读状态）',
      '',
      makeFence('stages/stage-11-protocols-and-multi-surface/examples/04-typert-rpc-and-slots.ts', '示例 11-4：Typert RPC、Slots 与双视图'),
      '',
      makeFence('stages/stage-11-protocols-and-multi-surface/capstone/typert-gateway.ts', '配套核心模块：typert-gateway.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-11/04-ui-slots-desktop-ipc-and-sdk.md',
    id: 'stage11-platform',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（ui-slots、双视图、Desktop IPC 与 SDK 启动器）',
      '',
      makeFence('stages/stage-11-protocols-and-multi-surface/capstone/dsh-platform.ts', '配套核心模块：dsh-platform.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-11/05-capstone-complete-dsh-platform.md',
    id: 'stage11-capstone-all',
    anchor: null,
    build: () => [
      '## 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现）',
      '',
      '> 下面附带终极平台 **`Complete DSH Platform`** 的全部 **8 个完整源文件**，没有任何省略。',
      '',
      makeFence('stages/stage-11-protocols-and-multi-surface/capstone/protocols-hub.ts', '文件 1/8：protocols-hub.ts'),
      '',
      makeFence('stages/stage-11-protocols-and-multi-surface/capstone/sample-acp-agent.ts', '文件 2/8：sample-acp-agent.ts'),
      '',
      makeFence('stages/stage-11-protocols-and-multi-surface/capstone/automation-triggers.ts', '文件 3/8：automation-triggers.ts'),
      '',
      makeFence('stages/stage-11-protocols-and-multi-surface/capstone/typert-gateway.ts', '文件 4/8：typert-gateway.ts'),
      '',
      makeFence('stages/stage-11-protocols-and-multi-surface/capstone/dsh-platform.ts', '文件 5/8：dsh-platform.ts'),
      '',
      makeFence('stages/stage-11-protocols-and-multi-surface/capstone/cli.ts', '文件 6/8：cli.ts'),
      '',
      makeFence('stages/stage-11-protocols-and-multi-surface/capstone/demo.ts', '文件 7/8：demo.ts'),
      '',
      makeFence('stages/stage-11-protocols-and-multi-surface/capstone/dsh-platform.test.ts', '文件 8/8：dsh-platform.test.ts'),
    ].join('\n'),
  },

  // ==================== 第三部：LLM Training Lab ====================
  {
    doc: 'docs/llm-mastery/01-transformer-attention-mla-moe-dsa.md',
    id: 'llm-ex1-attention',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（注意力、MLA、DSA 与无辅助损失 MoE）',
      '',
      makeFence('stages/llm-training-lab/examples/01-attention-mla-moe.ts', '示例 LLM-1：Attention、MLA KV 压缩、DSA 与 DeepSeekMoE'),
      '',
      makeFence('stages/llm-training-lab/capstone/attention-mla-moe.ts', '配套核心模块：attention-mla-moe.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/llm-mastery/02-pretraining-bpe-fp8-dualpipe-mtp.md',
    id: 'llm-ex2-pretrain',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（BPE、交叉熵、MTP 与 FP8 分块量化）',
      '',
      makeFence('stages/llm-training-lab/examples/02-bpe-pretrain-fp8-mtp.ts', '示例 LLM-2：BPE 分词、FP8 分块量化与 MTP 损失'),
      '',
      makeFence('stages/llm-training-lab/capstone/pretrain-bpe-fp8.ts', '配套核心模块：pretrain-bpe-fp8.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/llm-mastery/03-posttraining-sft-lora-dpo.md',
    id: 'llm-ex3-posttrain',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（SFT 掩码、LoRA 低秩适应与 DPO）',
      '',
      makeFence('stages/llm-training-lab/examples/03-sft-lora-dpo.ts', '示例 LLM-3：助手掩码 SFT、LoRA 与 DPO'),
      '',
      makeFence('stages/llm-training-lab/capstone/posttrain-sft-lora-dpo.ts', '配套核心模块：posttrain-sft-lora-dpo.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/llm-mastery/04-rl-ppo-grpo-rlvr-r1-and-agentic-rl.md',
    id: 'llm-ex4-grpo',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（RLVR、GRPO 策略更新与 R1 蒸馏）',
      '',
      makeFence('stages/llm-training-lab/examples/04-grpo-rlvr-distill.ts', '示例 LLM-4：GRPO + RLVR 无 Critic 训练与蒸馏'),
      '',
      makeFence('stages/llm-training-lab/capstone/rl-grpo-rlvr.ts', '配套核心模块：rl-grpo-rlvr.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/llm-mastery/05-capstone-llm-training-lab.md',
    id: 'llm-capstone-all',
    anchor: null,
    build: () => [
      '## 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现）',
      '',
      '> 下面附带 **`LLM Training Lab`** 的全部 **7 个完整源文件**，没有任何省略。',
      '',
      makeFence('stages/llm-training-lab/capstone/attention-mla-moe.ts', '文件 1/7：attention-mla-moe.ts'),
      '',
      makeFence('stages/llm-training-lab/capstone/pretrain-bpe-fp8.ts', '文件 2/7：pretrain-bpe-fp8.ts'),
      '',
      makeFence('stages/llm-training-lab/capstone/posttrain-sft-lora-dpo.ts', '文件 3/7：posttrain-sft-lora-dpo.ts'),
      '',
      makeFence('stages/llm-training-lab/capstone/rl-grpo-rlvr.ts', '文件 4/7：rl-grpo-rlvr.ts'),
      '',
      makeFence('stages/llm-training-lab/capstone/cli.ts', '文件 5/7：cli.ts'),
      '',
      makeFence('stages/llm-training-lab/capstone/demo.ts', '文件 6/7：demo.ts'),
      '',
      makeFence('stages/llm-training-lab/capstone/llm-training-lab.test.ts', '文件 7/7：llm-training-lab.test.ts'),
    ].join('\n'),
  },

  // ==================== 阶段 12：终极总装与插件扩展 ====================
  {
    doc: 'docs/stages/stage-12/01-unified-twelve-layer-assembly.md',
    id: 'stage12-ex1',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（12 层统一宿主总装示例）',
      '',
      makeFence('stages/stage-12-unified-dsh-and-extensions/examples/01-unified-boot-and-trace.ts', '示例 12-1：单一 MiniContext 总装 30 个核心服务'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-12/02-end-to-end-request-lifecycle-trace.md',
    id: 'stage12-ex2',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（AgentLoop 内驱动 Stage 10 工具链）',
      '',
      makeFence('stages/stage-12-unified-dsh-and-extensions/examples/02-stage10-tools-in-agent-loop.ts', '示例 12-2：端到端请求穿过 LSP/Shell/PlanMode 与 Gzip 存储'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-12/03-extension-points-and-plugin-contracts.md',
    id: 'stage12-ex3',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（扩展点全景巡礼）',
      '',
      makeFence('stages/stage-12-unified-dsh-and-extensions/examples/03-extension-points-tour.ts', '示例 12-3：零改内核挂载工具、提示词、投影、插槽与 RPC'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-12/04-building-fullstack-third-party-plugin.md',
    id: 'stage12-ex4-plugin',
    anchor: '## 前沿拓展',
    build: () => [
      '### 完整可运行源码（全栈第三方代码审查插件）',
      '',
      makeFence('stages/stage-12-unified-dsh-and-extensions/examples/04-custom-plugin-live.ts', '示例 12-4：实时挂载与干净卸载 code-review-plugin'),
      '',
      makeFence('stages/stage-12-unified-dsh-and-extensions/capstone/plugins/code-review-plugin.ts', '完整插件源码：plugins/code-review-plugin.ts'),
    ].join('\n'),
  },
  {
    doc: 'docs/stages/stage-12/05-capstone-complete-unified-dsh.md',
    id: 'stage12-capstone-all',
    anchor: null,
    build: () => [
      '## 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现）',
      '',
      '> 下面附带终极总装项目 **`Unified DSH`** 的全部 **5 个完整源文件**，没有任何省略。',
      '',
      makeFence('stages/stage-12-unified-dsh-and-extensions/capstone/unified-runtime.ts', '文件 1/5：unified-runtime.ts'),
      '',
      makeFence('stages/stage-12-unified-dsh-and-extensions/capstone/plugins/code-review-plugin.ts', '文件 2/5：plugins/code-review-plugin.ts'),
      '',
      makeFence('stages/stage-12-unified-dsh-and-extensions/capstone/cli.ts', '文件 3/5：cli.ts'),
      '',
      makeFence('stages/stage-12-unified-dsh-and-extensions/capstone/demo.ts', '文件 4/5：demo.ts'),
      '',
      makeFence('stages/stage-12-unified-dsh-and-extensions/capstone/unified-dsh.test.ts', '文件 5/5：unified-dsh.test.ts'),
    ].join('\n'),
  },
]

let syncedCount = 0
for (const task of TASKS) {
  if (upsertBlock(task.doc, task.id, task.build(), task.anchor)) {
    syncedCount += 1
  }
}

console.log(`\n🎉 共同步 ${syncedCount} 个文档代码块！`)
