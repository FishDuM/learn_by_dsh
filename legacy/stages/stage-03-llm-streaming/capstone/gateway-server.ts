/**
 * 阶段 3 完整独立项目：Mini LLM Gateway（零依赖本地多模型 AI 网关 + 实时观测台）
 *
 * 运行方式：
 *   pnpm stage3:server
 *
 * 暴露端点：
 * - POST /v1/chat/completions  完全兼容 OpenAI SSE 流式协议（可直接用 curl / OpenAI SDK / Mini-DSH 接入！）
 * - GET  /api/metrics          实时返回熔断器状态、Token 计量、累计美元费用与最近请求列表
 * - GET  /                     实时暗黑主题 Web 观测台页面
 *
 * 架构组成：
 * - 使用 Node.js 原生 `node:http`，零第三方 Web 框架依赖；
 * - 内部通过 `MiniContext` 按“由内到外”顺序挂载 `llm-runtime` -> `llm-retry` -> `llm-failover-circuit-breaker` -> `llm-quota-meter (prepend: true)`；
 * - 将统一的内部 `StreamChunk` 实时编码为标准 SSE 帧（`data: {...}\n\n` 与终止哨兵 `data: [DONE]\n\n`）。
 */

import * as http from 'node:http'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { Message } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createFailoverCircuitBreakerPlugin, type FailoverCircuitBreakerService } from './circuit-breaker.ts'
import {
  createLlmRetryPlugin,
  createLlmRuntimePlugin,
  MockLlmAdapter,
  OpenAICompatibleAdapter,
  type LlmRuntime,
} from './llm-runtime.ts'
import { createQuotaMeterPlugin, type QuotaMeterService } from './quota-meter.ts'

/**
 * 网关应用实例句柄：聚合插件上下文、核心服务引用、HTTP Server 与优雅停机方法。
 */
export interface GatewayApp {
  /** 网关根插件上下文，用于监听 failover / retry / breaker-skip 等观测事件 */
  readonly ctx: MiniContext
  /** LLM 流式运行时服务 */
  readonly llm: LlmRuntime
  /** 熔断器与主备故障转移服务 */
  readonly breaker: FailoverCircuitBreakerService
  /** Token 计量与硬预算护栏服务 */
  readonly quota: QuotaMeterService
  /** 原生 Node.js HTTP 服务器实例 */
  readonly server: http.Server
  /** 优雅停机：先停止监听 HTTP 连接，再释放插件上下文资源 */
  dispose(): Promise<void>
}

/**
 * 服务端渲染（SSR）实时观测台 HTML 页面。
 * 对所有动态字段执行 HTML 实体转义，防止请求模型名或错误信息触发 XSS 注入。
 *
 * @param metrics 配额与延迟汇总快照（来自 `quota.summary()`）
 * @param breakers 所有路由的熔断器状态快照（来自 `breaker.snapshots()`）
 */
export function renderGatewayDashboardHtml(metrics: ReturnType<QuotaMeterService['summary']>, breakers: ReturnType<FailoverCircuitBreakerService['snapshots']>): string {
  // 基础 HTML 转义辅助函数，确保动态内容以纯文本安全渲染
  const esc = (s: unknown) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  // 1. 按熔断状态映射状态圆点颜色：CLOSED 绿 / OPEN 红 / HALF_OPEN 琥珀黄
  const breakerCards = breakers
    .map((b) => {
      const color = b.state === 'CLOSED' ? '#10b981' : b.state === 'OPEN' ? '#ef4444' : '#f59e0b'
      return `<div class="card"><div class="dot" style="background:${color}"></div><strong>${esc(b.provider)}</strong> · <span>${esc(b.state)}</span><div class="meta">连续失败: ${b.consecutiveFailures} | 累计跳闸: ${b.totalTrips}</div></div>`
    })
    .join('') || '<div class="card">尚无请求进入熔断器</div>'

  // 2. 将最近请求明细渲染为表格行（取 ISO 时间戳中的 HH:mm:ss 片段作为短时间）
  const rows = metrics.recent
    .map(
      (r) =>
        `<tr><td>${esc(r.time.slice(11, 19))}</td><td>${esc(r.provider)}</td><td>${esc(r.model)}</td><td>${r.ok ? '✅' : `❌ ${esc(r.errorCode ?? '')}`}</td><td>${r.ttftMs}ms</td><td>${r.inputTokens}/${r.outputTokens}</td><td>\$${r.costUsd.toFixed(6)}</td></tr>`,
    )
    .join('')

  // 3. 返回零外部依赖的自包含暗黑主题 HTML 页面
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Mini LLM Gateway 观测台</title>
  <style>
    body { margin: 0; padding: 24px; background: #0b1120; color: #e2e8f0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; }
    h1 { color: #38bdf8; margin-top: 0; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; margin-bottom: 18px; }
    .card { background: #152033; border: 1px solid #26354d; border-radius: 10px; padding: 14px; }
    .meta { color: #94a3b8; font-size: 12px; margin-top: 6px; }
    .dot { display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin-right: 6px; }
    table { width: 100%; border-collapse: collapse; background: #152033; border-radius: 10px; overflow: hidden; }
    th, td { padding: 10px 12px; border-bottom: 1px solid #26354d; text-align: left; font-size: 13px; }
    th { color: #7dd3fc; background: #0f172a; }
  </style>
</head>
<body>
  <h1>⚡ Mini LLM Gateway 实时观测台</h1>
  <div class="grid">
    <div class="card"><strong>总请求 / 失败</strong><div class="meta" style="font-size:20px;color:#f8fafc">${metrics.totalRequests} / ${metrics.failedRequests}</div></div>
    <div class="card"><strong>累计 Token (In / Out)</strong><div class="meta" style="font-size:20px;color:#f8fafc">${metrics.totalInputTokens} / ${metrics.totalOutputTokens}</div></div>
    <div class="card"><strong>累计估算费用</strong><div class="meta" style="font-size:20px;color:#34d399">\$${metrics.totalCostUsd.toFixed(6)}</div></div>
  </div>
  <h2>熔断器状态</h2>
  <div class="grid">${breakerCards}</div>
  <h2>最近请求明细</h2>
  <table>
    <thead><tr><th>时间</th><th>Provider</th><th>Model</th><th>状态</th><th>TTFT</th><th>In/Out</th><th>费用</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="7">暂无请求记录</td></tr>'}</tbody>
  </table>
</body>
</html>`
}

/**
 * 使用 `for await` 读取 HTTP 请求体字节流并解析为 JSON 对象。
 * 空请求体时安全返回 `{}`，兼容无 body 的测试调用。
 */
async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? (JSON.parse(text) as Record<string, unknown>) : {}
}

/**
 * 组装并创建 Mini LLM Gateway 应用实例（但不立即调用 `listen`，方便测试随机绑定端口 `0`）。
 *
 * 洋葱拦截顺序（从请求进入到适配器）：
 * `QuotaMeter (prepend: true)` -> `FailoverCircuitBreaker` -> `Retry` -> `LlmRuntime.dispatchToAdapter`
 *
 * @param options 可选网关配置：默认路由、硬预算上限、真实 DeepSeek API Key 与 Base URL
 */
export function createGatewayApp(options: { defaultProvider?: string; maxBudgetUsd?: number; apiKey?: string; baseUrl?: string } = {}): GatewayApp {
  // 1. 创建独立根上下文并按正确职责顺序挂载 4 个核心插件
  const ctx = new MiniContext('gateway')
  ctx.plugin(createLlmRuntimePlugin())
  // 内层重试：仅对单次选中的路由做短暂退避重试
  ctx.plugin(createLlmRetryPlugin({ maxRetries: 1, baseDelayMs: 15 }))
  // 中层熔断器：连续失败 2 次跳闸 OPEN，冷却 8 秒后 HALF_OPEN 探活；主路由 primary 自动切 backup
  ctx.plugin(
    createFailoverCircuitBreakerPlugin({
      failureThreshold: 2,
      cooldownMs: 8_000,
      routes: [{ primary: 'primary', fallbacks: ['backup'] }],
    }),
  )
  // 最外层配额计量（内部使用 prepend: true）：优先拦截超预算请求并测量端到端 TTFT
  ctx.plugin(createQuotaMeterPlugin({ maxBudgetUsd: options.maxBudgetUsd }))

  // 2. 提取核心服务句柄供 HTTP 路由处理函数与调用方使用
  const llm = ctx.getService<LlmRuntime>('llm')
  const breaker = ctx.getService<FailoverCircuitBreakerService>('circuitBreaker')
  const quota = ctx.getService<QuotaMeterService>('quotaMeter')

  // 3. 按是否提供 API Key 注册真实 DeepSeek 适配器；始终注册离线 backup Mock 适配器作为兜底路由
  if (options.apiKey) {
    llm.registerAdapter(new OpenAICompatibleAdapter({ provider: 'deepseek', apiKey: options.apiKey, baseUrl: options.baseUrl }))
  }
  llm.registerAdapter(
    new MockLlmAdapter(
      (req) => {
        const last = req.messages.at(-1)
        const text = last ? last.content.map((b) => ('text' in b ? b.text : '')).join('') : ''
        return { text: `[Mini LLM Gateway · backup] 已流式收到请求：“${text}”` }
      },
      'backup',
    ),
  )

  // 未显式指定默认路由时：有 API Key 默认走 deepseek，否则开箱即用走本地 backup
  const defaultProvider = options.defaultProvider ?? (options.apiKey ? 'deepseek' : 'backup')

  // 4. 创建原生 HTTP 服务器，路由分发 /api/metrics、/ 与 OpenAI 兼容 SSE 接口 /v1/chat/completions
  const server = http.createServer(async (req, res) => {
    const url = req.url ?? '/'

    // 端点 A：实时 JSON 指标 API（供前端轮询或外部 Prometheus 采集脚本消费）
    if (req.method === 'GET' && url === '/api/metrics') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ quota: quota.summary(), breakers: breaker.snapshots() }, null, 2))
      return
    }

    // 端点 B：暗黑主题实时 Web 观测台页面
    if (req.method === 'GET' && (url === '/' || url.startsWith('/?'))) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(renderGatewayDashboardHtml(quota.summary(), breaker.snapshots()))
      return
    }

    // 端点 C：OpenAI Chat Completions 兼容流式代理端点
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      // 4a. 解析入站 JSON 请求，并将 OpenAI 消息数组归一化为内部 Message[] 结构
      const body = await readJsonBody(req)
      const model = typeof body.model === 'string' ? body.model : 'deepseek-chat'
      const provider = typeof body.provider === 'string' ? body.provider : defaultProvider
      const rawMessages = Array.isArray(body.messages) ? body.messages : []
      const messages: Message[] = rawMessages.map((m, idx) => {
        const item = m as { role?: string; content?: string }
        if (item.role === 'system') {
          return { role: 'system', content: [{ type: 'text', text: String(item.content ?? '') }] }
        }
        if (item.role === 'assistant') {
          return { role: 'assistant', content: [{ type: 'text', text: String(item.content ?? '') }] }
        }
        return { role: 'user', id: `gw_${idx}`, source: 'user', content: [{ type: 'text', text: String(item.content ?? '') }] }
      })

      // 4b. 设置 SSE 标准响应头：禁用缓存、保持长连接，告知客户端按事件流逐帧解析
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })

      // 4c. 消费内部 StreamChunk 流并实时编码为 OpenAI 兼容 SSE 帧（每帧以 `\n\n` 双换行分隔）
      for await (const chunk of llm.stream({ config: { provider, model }, messages })) {
        if (chunk.type === 'text-delta') {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk.text } }] })}\n\n`)
        } else if (chunk.type === 'reasoning-delta') {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: chunk.text } }] })}\n\n`)
        } else if (chunk.type === 'usage') {
          res.write(
            `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: chunk.usage.inputTokens, completion_tokens: chunk.usage.outputTokens } })}\n\n`,
          )
        } else if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
          // 规范化错误同样通过 SSE data 帧透传给客户端，不粗暴中断 TCP 连接
          res.write(`data: ${JSON.stringify({ error: chunk.reason.failure })}\n\n`)
        }
      }
      // 4d. 发送 OpenAI SSE 协议规定的结束哨兵帧并关闭响应流
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    // 兜底：未匹配任何路由返回标准 404 JSON
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'Not Found' }))
  })

  return {
    ctx,
    llm,
    breaker,
    quota,
    server,
    async dispose() {
      // 先优雅关闭 HTTP 监听（若未启动则直接跳过），再销毁插件上下文触发全部 Effect 清理
      await new Promise<void>((resolve) => {
        if (!server.listening) return resolve()
        server.close(() => resolve())
      })
      ctx.dispose()
    },
  }
}

// 5. 仅在作为独立 CLI 入口直接运行时自动监听端口（被测试或 demo import 时不会产生副作用）
const isEntrypoint = process.argv[1]?.endsWith('gateway-server.ts')
if (isEntrypoint) {
  const port = Number(process.env.PORT ?? 4320)
  const app = createGatewayApp({
    apiKey: process.env.DEEPSEEK_API_KEY,
    baseUrl: process.env.DEEPSEEK_BASE_URL,
    maxBudgetUsd: process.env.MAX_BUDGET_USD ? Number(process.env.MAX_BUDGET_USD) : 1.0,
  })
  // 仅绑定 127.0.0.1 本地回环地址，避免演示网关意外暴露到局域网
  app.server.listen(port, '127.0.0.1', () => {
    console.log(`⚡ Mini LLM Gateway 已启动:`)
    console.log(`   观测台:     http://127.0.0.1:${port}/`)
    console.log(`   指标 API:   http://127.0.0.1:${port}/api/metrics`)
    console.log(`   OpenAI SSE: POST http://127.0.0.1:${port}/v1/chat/completions`)
  })
}
