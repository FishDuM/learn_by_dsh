import { describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  LlmRuntime,
  MockLlmAdapter,
  assembleStream,
  createLlmRetryPlugin,
  createLlmRuntimePlugin,
} from './llm-runtime.ts'
import type { StreamChunk } from './llm-runtime.ts'

describe('Stage 3 Starter：LLM 流式协议与适配器层', () => {
  it('assembleStream 应按 index 升序组装文本、思考与并行工具调用', async () => {
    async function* fake(): AsyncIterable<StreamChunk> {
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index: 0, text: '先思考' }
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '先思考' } }
      yield { type: 'block-start', index: 1, blockType: 'text' }
      yield { type: 'text-delta', index: 1, text: '再回答' }
      yield { type: 'block-end', index: 1, block: { type: 'text', text: '再回答' } }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }

    const res = await assembleStream(fake())
    expect(res.blocks).toEqual([
      { type: 'reasoning', text: '先思考' },
      { type: 'text', text: '再回答' },
    ])
    expect(res.usage).toEqual({ inputTokens: 10, outputTokens: 5 })
    expect(res.finishReason.kind).toBe('stop')
  })

  it('assembleStream 中断时应保留 text/reasoning 前缀但丢弃残缺 tool-call', async () => {
    async function* interrupted(): AsyncIterable<StreamChunk> {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '写到一半' }
      yield { type: 'block-start', index: 1, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 1, id: 'c1', name: 'read_file', argumentsDelta: '{"pa' }
    }

    const res = await assembleStream(interrupted())
    expect(res.blocks).toEqual([{ type: 'text', text: '写到一半' }])
  })

  it('LlmRuntime 在适配器缺失时应收敛为 NO_ADAPTER 错误而非抛异常', async () => {
    const ctx = new MiniContext('root')
    ctx.plugin(createLlmRuntimePlugin())
    const llm = ctx.getService<LlmRuntime>('llm')

    const res = await assembleStream(
      llm.stream({ config: { provider: 'missing', model: 'none' }, messages: [] }),
    )
    expect(res.finishReason.kind).toBe('error')
    if (res.finishReason.kind === 'error') {
      expect(res.finishReason.failure.code).toBe('NO_ADAPTER')
      expect(res.finishReason.failure.retryable).toBe(false)
    }
  })

  it('createLlmRetryPlugin 应在首次返回可重试错误且未输出可见内容时自动重试', async () => {
    const ctx = new MiniContext('root')
    ctx.plugin(createLlmRuntimePlugin())
    ctx.plugin(createLlmRetryPlugin({ maxRetries: 2, baseDelayMs: 1 }))

    const llm = ctx.getService<LlmRuntime>('llm')
    let calls = 0
    llm.registerAdapter(
      new MockLlmAdapter(() => {
        calls += 1
        if (calls === 1) {
          return {
            failWith: { code: 'RATE_LIMIT', message: '429', status: 429, retryable: true },
          }
        }
        return { text: '重试成功' }
      }),
    )

    const res = await assembleStream(
      llm.stream({ config: { provider: 'mock', model: 'mock-1' }, messages: [] }),
    )
    expect(calls).toBe(2)
    expect(res.finishReason.kind).toBe('stop')
    expect(res.blocks).toEqual([{ type: 'text', text: '重试成功' }])
  })
})
