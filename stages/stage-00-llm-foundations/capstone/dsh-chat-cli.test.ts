/**
 * 阶段 0 大作业全量验收测试套件（Vitest）。
 *
 * 覆盖的核心不变式：
 * 1. SSE 字节流解析器在极端 2 字节切片下仍能无损还原中文 UTF-8、CRLF、多行 data、保活注释与 `[DONE]`；
 * 2. 前缀缓存分析器能准确区分“稳定前缀高命中”与“System Prompt 变更击穿”；
 * 3. 离线流式模拟器支持推理流输出与 `AbortSignal` 中途及时中止；
 * 4. `DshChatSession` 支持多轮指标累积、JSON 快照磁盘往返以及 Markdown 审阅报告导出。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DshChatSession } from './cli.ts'
import { analyzePrefixCache, estimateTokens, getPricing, longestCommonPrefixLength } from './cost-analyzer.ts'
import { exportSessionMarkdown, loadSessionJson, saveSessionJson } from './session-markdown.ts'
import { OfflineSimulatorClient, parseSseStream } from './sse-client.ts'
import type { ChatMessage } from './types.ts'

describe('Stage 0 Capstone: dsh-chat-cli & KV-Cache Analyzer', () => {
  it('parseSseStream 能抗 TCP 任意字节切片（中文 UTF-8 跨 chunk、CRLF、注释行与 [DONE]）', async () => {
    // Arrange：构造同时包含保活注释、单行中文、多行 data 拼接、`[DONE]` 哨兵及终止后脏数据的 CRLF 报文
    const encoder = new TextEncoder()
    const raw = [
      ': ping heartbeat',
      '',
      'data: {"text":"你好"}',
      '',
      'data: line1',
      'data: {"text":"世界！"}',
      '',
      'data: [DONE]',
      '',
      'data: {"text":"should-not-emit"}',
      '',
    ].join('\r\n')
    const bytes = encoder.encode(raw)

    // 每 2 字节强制切割，破坏每个中文汉字的 3 字节 UTF-8 边界，也破坏所有行边界
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 2) {
          controller.enqueue(bytes.slice(i, i + 2))
        }
        controller.close()
      },
    })

    // Act：通过异步生成器消费全部解析后的事件载荷
    const events: string[] = []
    for await (const payload of parseSseStream(stream)) {
      events.push(payload)
    }

    // Assert：
    // 1. `: ping heartbeat` 心跳注释行被静默忽略；
    // 2. 多行 `data:` 在空行边界用 `\n` 合并为同一载荷；
    // 3. 被 2 字节切片劈开的 3 字节中文字符被 `TextDecoder({ stream: true })` 无损还原；
    // 4. `[DONE]` 哨兵之后的帧 `should-not-emit` 不会被产出。
    expect(events).toEqual(['{"text":"你好"}', 'line1\n{"text":"世界！"}'])
  })

  it('analyzePrefixCache 准确区分稳定前缀命中与 System Prompt 修改击穿', () => {
    // Arrange：准备超过 64-token 块粒度的稳定 System Prompt，以及“追加新消息”与“改写开头”两组对照
    const pricing = getPricing('deepseek-chat')
    const stableSys = '你是资深系统架构师，请保持回答准确、简洁、可验证。'.repeat(12)

    const prev: ChatMessage[] = [
      { role: 'system', content: stableSys },
      { role: 'user', content: '什么是 SSE？' },
      { role: 'assistant', content: 'SSE 是基于 HTTP 长连接的单向流式事件协议。' },
    ]
    // 命中组：保留全部历史前缀，只在最末尾追加新问题
    const currHit: ChatMessage[] = [...prev, { role: 'user', content: '那如何防止中文乱码？' }]
    // 击穿组：仅在第 0 条 System Prompt 开头插入动态前缀，其余历史完全相同
    const currMiss: ChatMessage[] = [
      { role: 'system', content: `[修改时间] ${stableSys}` },
      ...prev.slice(1),
      { role: 'user', content: '那如何防止中文乱码？' },
    ]

    // Act：分别执行前缀缓存分析
    const hitRes = analyzePrefixCache(prev, currHit, pricing)
    const missRes = analyzePrefixCache(prev, currMiss, pricing)

    // Assert 1：稳定前缀应判定未变更，且按 64-token 块对齐后命中率 > 50% 并产生正额节省
    expect(hitRes.systemPromptChanged).toBe(false)
    expect(hitRes.cachedTokens).toBeGreaterThan(0)
    expect(hitRes.cacheHitRate).toBeGreaterThan(0.5)
    expect(hitRes.savedUsd).toBeGreaterThan(0)

    // Assert 2：开头修改后必须标记击穿、缓存归零（模拟 PagedAttention 链式哈希雪崩）
    expect(missRes.systemPromptChanged).toBe(true)
    expect(missRes.cachedTokens).toBe(0)
    expect(missRes.cacheHitRate).toBe(0)
    // Assert 3：基础辅助函数契约校验（LCP 在首个不等字符处终止，中文非空文本估算 > 0）
    expect(longestCommonPrefixLength('abcde', 'abxyz')).toBe(2)
    expect(estimateTokens('你好世界')).toBeGreaterThan(0)
  })

  it('OfflineSimulatorClient 支持思考流式输出与 AbortSignal 中途取消', async () => {
    // Arrange：配置较短 Prefill 延迟（5ms）与 12ms 分块延迟，确保取消前已产出至少 1 个分块
    const client = new OfflineSimulatorClient({ chunkDelayMs: 12, prefillDelayMs: 5 })
    const ac = new AbortController()
    let gotAny = false

    // Act：在 45ms 后模拟用户点击“停止生成”，触发 AbortSignal 中断流式读取
    setTimeout(() => ac.abort('user-stop'), 45)
    for await (const ev of client.streamChat({
      model: 'deepseek-reasoner',
      messages: [{ role: 'user', content: '详细解释一下 KV Cache 原理' }],
      signal: ac.signal,
    })) {
      if (ev.type === 'reasoning' || ev.type === 'text') gotAny = true
    }

    // Assert：确认取消信号已生效且中断前确实收到过流式输出（不是空流直接退出）
    expect(ac.signal.aborted).toBe(true)
    expect(gotAny).toBe(true)
  })

  it('DshChatSession 支持多轮指标累积、JSON 快照往返与 Markdown 报告导出', async () => {
    // Arrange：零延迟模拟器加快测试执行，选择 deepseek-reasoner 验证 `<details>` 思考折叠输出
    const client = new OfflineSimulatorClient({ chunkDelayMs: 0, prefillDelayMs: 0 })
    const session = new DshChatSession(client, 'deepseek-reasoner')

    // Act：连续完成 2 轮对话并生成快照与 Markdown 审阅报告
    await session.send('请介绍 SSE 流式协议')
    await session.send('那 KV Cache 是什么？')

    // Assert 1：连续两轮后 metrics 应恰好有 2 条记录
    expect(session.metrics).toHaveLength(2)
    const snap = session.toSnapshot()
    const md = exportSessionMarkdown(snap)
    // Assert 2：导出的 Markdown 必须包含标题、推理折叠标签 `<details>` 和成本明细表
    expect(md).toContain('# dsh-chat-cli 会话审阅报告')
    expect(md).toContain('<details>')
    expect(md).toContain('每轮 Token、延迟与 KV-Cache 成本统计')

    // Assert 3：使用隔离临时目录验证 JSON 快照落盘与反序列化往返无损，并在 finally 中清理现场
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-chat-cli-test-'))
    try {
      const file = path.join(tmpDir, 'session.json')
      saveSessionJson(file, snap)
      const loaded = loadSessionJson(file)
      // 消息数组（含 system + 2 轮 user/assistant）与指标数组长度应完整保留
      expect(loaded.messages).toHaveLength(snap.messages.length)
      expect(loaded.metrics).toHaveLength(2)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
