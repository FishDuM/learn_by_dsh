import { describe, expect, it } from 'vitest'
import {
  analyzePrefixCache,
  computeOutputCost,
  estimateMessagesTokens,
  estimateTokens,
  getPricing,
  longestCommonPrefixLength,
  renderContextBar,
} from './cost-analyzer.ts'
import { OfflineSimulatorClient, parseSseStream } from './sse-client.ts'
import type { ChatMessage } from './cost-analyzer.ts'
import type { ChatStreamEvent } from './sse-client.ts'

describe('Stage 0 Starter：LLM 基础与流式解析', () => {
  it('estimateTokens 应正确区分空文本、中文、英文与代码符号', () => {
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens('你好世界')).toBeGreaterThanOrEqual(2)
    expect(estimateTokens('const x = { a: 1, b: 2 };')).toBeGreaterThan(estimateTokens('hello'))
    expect(estimateMessagesTokens([])).toBe(0)
  })

  it('longestCommonPrefixLength 与 analyzePrefixCache 应能识别前缀命中和 System 变更击穿', () => {
    expect(longestCommonPrefixLength('abcdef', 'abcxyz')).toBe(3)
    const pricing = getPricing('deepseek-chat')
    const baseSystem: ChatMessage = {
      role: 'system',
      content: '你是严谨的 TypeScript 工程助手。'.repeat(20),
    }
    const prev: ChatMessage[] = [baseSystem, { role: 'user', content: '第一轮问题' }]
    const hit: ChatMessage[] = [
      ...prev,
      { role: 'assistant', content: '第一轮回答' },
      { role: 'user', content: '第二轮问题' },
    ]
    const miss: ChatMessage[] = [
      { role: 'system', content: `[时间变更] ${baseSystem.content}` },
      ...prev.slice(1),
      { role: 'assistant', content: '第一轮回答' },
      { role: 'user', content: '第二轮问题' },
    ]

    const hitReport = analyzePrefixCache(prev, hit, pricing)
    const missReport = analyzePrefixCache(prev, miss, pricing)
    expect(hitReport.cachedTokens).toBeGreaterThan(0)
    expect(hitReport.systemPromptChanged).toBe(false)
    expect(missReport.systemPromptChanged).toBe(true)
    expect(missReport.cachedTokens).toBe(0)
  })

  it('computeOutputCost 与 renderContextBar 应返回合理结果', () => {
    const pricing = getPricing('deepseek-chat')
    expect(computeOutputCost(1_000_000, pricing)).toBeCloseTo(pricing.outputPerMillion)
    expect(renderContextBar(50, 100, 10)).toBe('[█████░░░░░] 50.0%')
  })

  it('parseSseStream 应能跨 TCP 拆包正确解码中文 UTF-8 并忽略心跳注释', async () => {
    const encoder = new TextEncoder()
    const raw = encoder.encode(': keep-alive\r\ndata: {"text":"你好世界"}\r\n\r\ndata: [DONE]\r\n\r\n')
    // 故意按 1 字节切分，模拟最极端的多字节 UTF-8 跨包拆解
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < raw.length; i++) {
          controller.enqueue(raw.slice(i, i + 1))
        }
        controller.close()
      },
    })

    const payloads: string[] = []
    for await (const payload of parseSseStream(stream)) {
      payloads.push(payload)
    }
    expect(payloads).toEqual(['{"text":"你好世界"}'])
  })

  it('OfflineSimulatorClient 应对推理模型先输出 reasoning 再输出 text 和 usage', async () => {
    const client = new OfflineSimulatorClient({ chunkDelayMs: 0, prefillDelayMs: 0 })
    const events: ChatStreamEvent[] = []
    for await (const ev of client.streamChat({
      model: 'deepseek-reasoner',
      messages: [{ role: 'user', content: '解释一下 KV Cache' }],
    })) {
      events.push(ev)
    }

    const firstReasoningIdx = events.findIndex((e) => e.type === 'reasoning')
    const firstTextIdx = events.findIndex((e) => e.type === 'text')
    expect(firstReasoningIdx).toBeGreaterThanOrEqual(0)
    expect(firstTextIdx).toBeGreaterThan(firstReasoningIdx)
    expect(events.some((e) => e.type === 'usage')).toBe(true)
    expect(events.at(-1)?.type).toBe('done')
  })
})
