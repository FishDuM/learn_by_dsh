/**
 * 阶段 0 完整独立项目：dsh-chat-cli
 * DeepSeek 流式终端助手 + KV-Cache 前缀缓存成本分析器 + Markdown 报告导出
 *
 * 架构亮点：将核心会话状态机（`DshChatSession`）与终端交互外壳（`main()`）彻底解耦，
 * 使得 `demo.ts` 与 Vitest 验收测试都可以直接复用状态机而无需模拟标准输入。
 *
 * 运行方式：
 *   pnpm stage0:cli                          # 零 API Key 自动进入离线高保真模拟器
 *   DEEPSEEK_API_KEY=sk-xxx pnpm stage0:cli  # 自动直连真实 DeepSeek API
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import {
  analyzePrefixCache,
  computeOutputCost,
  estimateTokens,
  getPricing,
  renderContextBar,
} from './cost-analyzer.ts'
import { exportSessionMarkdown, loadSessionJson, saveSessionJson } from './session-markdown.ts'
import { DeepSeekHttpClient, OfflineSimulatorClient } from './sse-client.ts'
import type { ChatMessage, ChatStreamClient, SessionSnapshot, TurnMetrics } from './types.ts'

/** 默认的静态 System Prompt；刻意不包含时间/随机数等易变信息以保护第 0 块前缀缓存 */
const DEFAULT_SYSTEM_PROMPT =
  '你是一名专业、耐心的 AI 工程导师，擅长用清晰的结构、准确的技术细节和可运行的例子解答问题。'

/**
 * 单场对话的纯状态机与指标记录器（不直接读写 stdin/stdout 或磁盘）。
 * 负责维护消息历史、剥离 `reasoning` 构造规范请求、消费流事件并计算每轮缓存命中率与费用。
 */
export class DshChatSession {
  /** 本场会话的唯一短 ID（基于当前时间戳 36 进制编码，用于默认导出文件名） */
  readonly id: string
  /** 会话创建时间（ISO 8601 字符串） */
  readonly createdAt: string
  /** 注入的流式客户端能力实现（真实 DeepSeek API 或离线模拟器） */
  readonly client: ChatStreamClient
  /** 当前使用的模型标识，支持会话中途通过 `/model` 切换 */
  model: string
  /** 是否将推理模型的 `reasoning` 增量转发给 UI 回调（不影响内部留存供 Markdown 导出） */
  showReasoning = true
  /** 完整历史消息列表（包含 `system` 角色首条消息与本地展示用 `reasoning`） */
  messages: ChatMessage[]
  /** 已完成各轮次的延迟、Token 与成本指标记录 */
  metrics: TurnMetrics[] = []
  /** 上一轮真实发给模型的规范化消息副本（已剥离 `reasoning`/`createdAt`），用于精确计算 LCP 缓存 */
  private lastSentMessages: ChatMessage[] = []

  /**
   * 初始化一场新会话并写入首条静态 `system` 消息。
   *
   * @param client 流式对话客户端实现
   * @param model 默认模型标识
   * @param systemPrompt 可选自定义系统提示词
   */
  constructor(client: ChatStreamClient, model: string, systemPrompt = DEFAULT_SYSTEM_PROMPT) {
    this.id = `chat_${Date.now().toString(36)}`
    this.createdAt = new Date().toISOString()
    this.client = client
    this.model = model
    this.messages = [{ role: 'system', content: systemPrompt, createdAt: Date.now() }]
  }

  /**
   * 替换会话顶部的 System Prompt，同时保留后续全部用户/助手历史。
   * 注意：修改第 0 条消息会改变 Prefix Cache 第 0 块哈希，下一轮请求将主动触发缓存击穿演示。
   *
   * @param text 新的系统提示词正文
   */
  setSystemPrompt(text: string): void {
    const rest = this.messages.filter((m) => m.role !== 'system')
    this.messages = [{ role: 'system', content: text, createdAt: Date.now() }, ...rest]
  }

  /**
   * 清空对话历史与指标，同时保留当前 `system` 提示词并重置缓存基准记录。
   */
  resetConversation(): void {
    const sys = this.messages.find((m) => m.role === 'system')?.content ?? DEFAULT_SYSTEM_PROMPT
    this.messages = [{ role: 'system', content: sys, createdAt: Date.now() }]
    this.metrics = []
    this.lastSentMessages = []
  }

  /**
   * 导出当前会话的浅拷贝快照对象，供 JSON 持久化或 Markdown 报告生成使用。
   *
   * @returns 版本号为 1 的 `SessionSnapshot`
   */
  toSnapshot(): SessionSnapshot {
    return {
      version: 1,
      id: this.id,
      createdAt: this.createdAt,
      updatedAt: new Date().toISOString(),
      provider: this.client.provider,
      model: this.model,
      messages: [...this.messages],
      metrics: [...this.metrics],
    }
  }

  /**
   * 从磁盘加载的快照恢复会话状态，并同步 `lastSentMessages` 基准。
   *
   * @param snap 已校验结构的 `SessionSnapshot`
   */
  loadSnapshot(snap: SessionSnapshot): void {
    this.model = snap.model
    this.messages = [...snap.messages]
    this.metrics = [...snap.metrics]
    this.lastSentMessages = [...snap.messages]
  }

  /**
   * 发送一轮用户提问、流式消费模型输出并记录完整的 KV-Cache 与成本指标。
   *
   * 不变式：
   * - 发往模型的 `requestMessages` 绝不携带 `reasoning` 或 `createdAt`，避免污染上下文并虚增 Token；
   * - `lastSentMessages` 保存的正是本轮真实发出的 `requestMessages`，使下一轮 LCP 对比零误差。
   *
   * @param userText 本轮用户输入文本
   * @param callbacks 可选的增量渲染回调与 `AbortSignal` 取消信号
   * @returns 本轮汇总生成的 `TurnMetrics`
   */
  async send(
    userText: string,
    callbacks: {
      onReasoning?: (delta: string) => void
      onText?: (delta: string) => void
      signal?: AbortSignal
    } = {},
  ): Promise<TurnMetrics> {
    // 1. 追加用户消息并基于上一轮基准预估本轮 Prefix Cache 命中情况（同时检测 System 变更）
    this.messages.push({ role: 'user', content: userText, createdAt: Date.now() })
    const pricing = getPricing(this.model)
    const cache = analyzePrefixCache(this.lastSentMessages, this.messages, pricing)
    const startedAt = Date.now()
    let ttftMs = 0
    let reasoningText = ''
    let answerText = ''
    let reportedInput = 0
    let reportedOutput = 0
    let reportedCached: number | undefined
    let aborted = false

    // 2. 构造纯协议载荷副本：剥离仅用于展示/导出的 reasoning 与 createdAt
    const requestMessages = this.messages.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
      ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
    }))

    // 3. 逐帧消费流式事件：首字到达即锁定 TTFT，推理流与正文流分开累积与渲染
    for await (const event of this.client.streamChat({
      model: this.model,
      messages: requestMessages,
      signal: callbacks.signal,
    })) {
      if (event.type === 'reasoning') {
        if (ttftMs === 0) ttftMs = Date.now() - startedAt
        reasoningText += event.text
        if (this.showReasoning) callbacks.onReasoning?.(event.text)
      } else if (event.type === 'text') {
        if (ttftMs === 0) ttftMs = Date.now() - startedAt
        answerText += event.text
        callbacks.onText?.(event.text)
      } else if (event.type === 'usage') {
        // 服务端在开启 stream_options.include_usage 后发回的真实计费数据
        reportedInput = event.usage.inputTokens
        reportedOutput = event.usage.outputTokens
        reportedCached = event.usage.cachedInputTokens
      } else if (event.type === 'error') {
        // 统一将错误帧追加提示给回调并标记本轮异常终止
        callbacks.onText?.(`\n[错误] ${event.message}`)
        aborted = true
      }
    }

    // 4. 若外部 AbortSignal 已触发，即使流悄然结束也需正确记录为已中断
    if (callbacks.signal?.aborted) {
      aborted = true
    }

    // 5. 结算耗时与 Token：优先采信服务端返回的真实 usage，缺失时优雅回退本地启发式估算
    const totalMs = Date.now() - startedAt
    if (ttftMs === 0) ttftMs = totalMs

    const inputTokens = reportedInput > 0 ? reportedInput : cache.totalInputTokens
    const outputTokens =
      reportedOutput > 0 ? reportedOutput : estimateTokens(reasoningText) + estimateTokens(answerText)
    const cachedTokens = reportedCached !== undefined ? reportedCached : cache.cachedTokens
    const uncached = Math.max(0, inputTokens - cachedTokens)
    // 分别按命中价与未命中价核算实际输入成本，并与“全量 Miss 基准”比较得出节省金额
    const actualInputCost =
      (cachedTokens / 1_000_000) * pricing.inputHitPerMillion +
      (uncached / 1_000_000) * pricing.inputMissPerMillion
    const missOnlyCost = (inputTokens / 1_000_000) * pricing.inputMissPerMillion
    const outputCost = computeOutputCost(outputTokens, pricing)

    // 6. 保存 assistant 消息（保留思考过程用于展示和导出 Markdown，但下一轮请求时已自动剥离）
    this.messages.push({
      role: 'assistant',
      content: answerText,
      ...(reasoningText ? { reasoning: reasoningText } : {}),
      createdAt: Date.now(),
    })
    // 记录本轮真正发上线的请求消息，作为下一轮 LCP 前缀比对的唯一基准
    this.lastSentMessages = requestMessages

    // 7. 组装并归档本轮指标快照
    const turnMetrics: TurnMetrics = {
      turnIndex: this.metrics.length + 1,
      model: this.model,
      ttftMs,
      totalMs,
      inputTokens,
      outputTokens,
      cachedTokens,
      cacheHitRate: inputTokens > 0 ? cachedTokens / inputTokens : 0,
      costUsd: actualInputCost + outputCost,
      savedUsd: Math.max(0, missOnlyCost - actualInputCost),
      systemPromptChanged: cache.systemPromptChanged,
      aborted,
    }
    this.metrics.push(turnMetrics)
    return turnMetrics
  }
}

/**
 * 在终端启动时打印 ANSI 彩色欢迎横幅与当前运行的提供方/模型标识。
 */
function printBanner(provider: string, model: string): void {
  console.log('\x1b[36m==============================================================\x1b[0m')
  console.log(`🚀 \x1b[1mdsh-chat-cli\x1b[0m  (${provider} / ${model})`)
  console.log('   阶段 0 完整大作业：原生 SSE 流式助手 + KV-Cache 成本分析器')
  console.log('   输入 /help 查看全部命令 | 输入 /quit 退出')
  console.log('\x1b[36m==============================================================\x1b[0m\n')
}

/**
 * 汇总并打印整场会话的轮次数、128K 上下文窗口进度条、累计命中率与总费用仪表盘。
 */
function printStats(session: DshChatSession): void {
  const pricing = getPricing(session.model)
  const totalIn = session.metrics.reduce((s, m) => s + m.inputTokens, 0)
  const totalOut = session.metrics.reduce((s, m) => s + m.outputTokens, 0)
  const totalHit = session.metrics.reduce((s, m) => s + m.cachedTokens, 0)
  const totalCost = session.metrics.reduce((s, m) => s + m.costUsd, 0)
  const totalSaved = session.metrics.reduce((s, m) => s + m.savedUsd, 0)
  // 上下文占用条取“最后一轮”输入 Token 数，因为它是当前单次请求实际占用的工作台大小
  const lastIn = session.metrics.at(-1)?.inputTokens ?? 0
  console.log('\n📊 会话统计仪表盘')
  console.log(`   轮次数: ${session.metrics.length} | 上下文占用: ${renderContextBar(lastIn, pricing.contextWindow)}`)
  console.log(`   累计 Token: 输入 ${totalIn} (缓存命中 ${totalHit}, ${totalIn > 0 ? ((totalHit / totalIn) * 100).toFixed(1) : '0.0'}%) | 输出 ${totalOut}`)
  console.log(`   累计费用: \$${totalCost.toFixed(6)} | KV Cache 已为你节省: \$${totalSaved.toFixed(6)}\n`)
}

/**
 * 运行 `/cache-demo` 内置对比实验：直观演示“动态时间放 System 开头”与“放最末尾”的命中率天壤之别。
 */
function runQuickCacheDemo(model: string): void {
  const pricing = getPricing(model)
  // 重复 18 次使前缀足够跨越多个 64-token 缓存块，凸显击穿与命中的差异
  const basePrompt = '你是一位经验丰富的系统架构师，请严格遵守安全规范、输出结构清晰的代码示例。'.repeat(18)
  // 反模式：每轮改动第 0 条 System Prompt 开头的秒级时间戳
  const badPrev: ChatMessage[] = [
    { role: 'system', content: `[当前时间 20:00:01] ${basePrompt}` },
    { role: 'user', content: '什么是 TCP 粘包？' },
    { role: 'assistant', content: 'TCP 是字节流协议，不保留消息边界。' },
  ]
  const badCurr: ChatMessage[] = [
    { role: 'system', content: `[当前时间 20:00:05] ${basePrompt}` },
    ...badPrev.slice(1),
    { role: 'user', content: '那 SSE 怎么处理粘包？' },
  ]
  // 正确姿势：静态 System 保持字节级稳定，动态时间仅追加在最新用户消息末尾
  const goodPrev: ChatMessage[] = [
    { role: 'system', content: basePrompt },
    { role: 'user', content: '什么是 TCP 粘包？' },
    { role: 'assistant', content: 'TCP 是字节流协议，不保留消息边界。' },
  ]
  const goodCurr: ChatMessage[] = [
    ...goodPrev,
    { role: 'user', content: '那 SSE 怎么处理粘包？\n[上下文时间: 20:00:05]' },
  ]
  const bad = analyzePrefixCache(badPrev, badCurr, pricing)
  const good = analyzePrefixCache(goodPrev, goodCurr, pricing)
  console.log('\n🔬 KV-Cache 实时对比实验：')
  console.log(`   ❌ 反模式（开头放动态时间）: 命中 ${bad.cachedTokens}/${bad.totalInputTokens} (${(bad.cacheHitRate * 100).toFixed(1)}%) | 输入费用 \$${bad.inputCostWithCache.toFixed(6)}`)
  console.log(`   ✅ 正确姿势（时间放最末尾）: 命中 ${good.cachedTokens}/${good.totalInputTokens} (${(good.cacheHitRate * 100).toFixed(1)}%) | 输入费用 \$${good.inputCostWithCache.toFixed(6)} | 节省 \$${good.savedUsd.toFixed(6)}\n`)
}

/**
 * 终端交互式 REPL 主循环：根据环境变量自动选择真实 DeepSeek 客户端或离线高保真模拟器。
 */
async function main(): Promise<void> {
  // 1. 检测 API Key 决定能力实现；无 Key 时自动无缝降级到离线模拟器
  const apiKey = process.env.DEEPSEEK_API_KEY
  const model = process.env.DEEPSEEK_MODEL ?? (apiKey ? 'deepseek-reasoner' : 'deepseek-reasoner')
  const client: ChatStreamClient = apiKey
    ? new DeepSeekHttpClient({ apiKey, baseUrl: process.env.DEEPSEEK_BASE_URL })
    : new OfflineSimulatorClient({ chunkDelayMs: 10, prefillDelayMs: 50 })

  const session = new DshChatSession(client, model)
  // 使用 Promise 版 readline 简化异步 REPL 交互，并在 finally 中确保关闭句柄
  const rl = readline.createInterface({ input, output })
  printBanner(client.provider, session.model)

  try {
    // 2. REPL 主循环：斜杠命令直接本地处理，普通文本发往当前会话进行流式对话
    while (true) {
      const line = (await rl.question('\x1b[32m你 > \x1b[0m')).trim()
      if (!line) continue
      if (line === '/quit' || line === '/exit') break

      if (line === '/help') {
        console.log([
          '\n可用命令：',
          '  /stats              查看累计 Token、上下文窗口占用与缓存账单',
          '  /cache-demo         一键演示 Prefix Caching 命中 vs 击穿对比',
          '  /system <新内容>    修改 System Prompt（观察下一轮缓存击穿警告！）',
          '  /reasoning on|off   开启/关闭推理思考过程流式打印',
          '  /model <模型名>     切换 deepseek-chat / deepseek-reasoner',
          '  /export [路径]      导出带思考折叠和成本表的 Markdown 报告',
          '  /save [路径]        保存会话快照 JSON',
          '  /load [路径]        加载会话快照 JSON',
          '  /clear              清空历史重新开始',
          '  /quit               退出终端\n',
        ].join('\n'))
        continue
      }
      // 斜杠命令：/stats 输出累计 Token、上下文进度条与节省金额
      if (line === '/stats') {
        printStats(session)
        continue
      }
      // 斜杠命令：/cache-demo 运行离线对比实验，直观展示 Prefix Cache 命中与击穿
      if (line === '/cache-demo') {
        runQuickCacheDemo(session.model)
        continue
      }
      // 斜杠命令：/system 替换第 0 条系统提示词，下一轮必触发第 0 块缓存击穿告警
      if (line.startsWith('/system ')) {
        session.setSystemPrompt(line.slice(8).trim())
        console.log('⚠️ System Prompt 已更新，下一轮请求将触发 Prefix Cache 击穿！\n')
        continue
      }
      // 斜杠命令：/reasoning 控制是否在终端打印思考流（不影响保存到快照/导出 Markdown）
      if (line === '/reasoning on' || line === '/reasoning off') {
        session.showReasoning = line.endsWith('on')
        console.log(`思考过程显示已设为: ${session.showReasoning ? '开启' : '关闭'}\n`)
        continue
      }
      // 斜杠命令：/model 支持对话中途热切换 deepseek-chat 与 deepseek-reasoner
      if (line.startsWith('/model ')) {
        session.model = line.slice(7).trim()
        console.log(`模型已切换为: ${session.model}\n`)
        continue
      }
      // 斜杠命令：/export 生成带 `<details>` 思考折叠块与成本统计表的 Markdown 报告
      if (line.startsWith('/export')) {
        const target = line.slice(7).trim() || `.mini-dsh-data/${session.id}.md`
        fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true })
        fs.writeFileSync(path.resolve(target), exportSessionMarkdown(session.toSnapshot()), 'utf8')
        console.log(`✅ 已导出 Markdown 审阅报告: ${path.resolve(target)}\n`)
        continue
      }
      // 斜杠命令：/save 将完整消息与指标序列化为 version: 1 的 JSON 快照
      if (line.startsWith('/save')) {
        const target = line.slice(5).trim() || `.mini-dsh-data/${session.id}.json`
        saveSessionJson(target, session.toSnapshot())
        console.log(`✅ 已保存会话快照: ${path.resolve(target)}\n`)
        continue
      }
      // 斜杠命令：/load 从磁盘恢复快照并同步 lastSentMessages 缓存对比基准
      if (line.startsWith('/load ')) {
        session.loadSnapshot(loadSessionJson(line.slice(6).trim()))
        console.log(`✅ 已加载会话（${session.messages.length} 条消息）\n`)
        continue
      }
      // 斜杠命令：/clear 仅保留当前 system 消息，清空历史、指标与缓存基准
      if (line === '/clear') {
        session.resetConversation()
        console.log('🧹 已清空对话历史。\n')
        continue
      }

      // 3. 普通提问：灰色流式打印思考过程，切换到正文时自动换行并重置终端样式
      let wroteReasoning = false
      const m = await session.send(line, {
        onReasoning: (d) => {
          if (!wroteReasoning) {
            process.stdout.write('\x1b[90m💭 思考: ')
            wroteReasoning = true
          }
          process.stdout.write(d)
        },
        onText: (d) => {
          if (wroteReasoning) {
            process.stdout.write('\x1b[0m\n\x1b[1m🤖 助手 > \x1b[0m')
            wroteReasoning = false
          }
          process.stdout.write(d)
        },
      })
      process.stdout.write('\x1b[0m\n')
      // 4. 在每轮回复末尾输出单行遥测指标；若检测到 System Prompt 变更则亮红报警
      const hitStr = `${(m.cacheHitRate * 100).toFixed(1)}%`
      const warn = m.systemPromptChanged ? ' \x1b[31m[⚠️ 缓存击穿]\x1b[0m' : ''
      console.log(
        `\x1b[33m  ↳ [指标] TTFT=${m.ttftMs}ms | In=${m.inputTokens} Out=${m.outputTokens} | KV命中=${m.cachedTokens} (${hitStr}) | 费用=\$${m.costUsd.toFixed(6)}${warn}\x1b[0m\n`,
      )
    }
  } finally {
    // 无论正常退出还是抛异常，始终释放 readline 对 stdin 的监听
    rl.close()
  }
}

// 入口保护：只有直接执行 cli.ts 时才启动 REPL；被 demo.ts 或测试文件 import 时保持纯净无副作用
const isEntrypoint = process.argv[1]?.endsWith('cli.ts')
if (isEntrypoint) {
  void main()
}
