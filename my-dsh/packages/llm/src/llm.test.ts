import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CircuitBreaker,
  CredentialStore,
  DeepSeekWireExtensionRegistry,
  LlmGateway,
  MockLlmAdapter,
  OpenAICompatibleAdapter,
  StreamAssembler,
  TokenMeter,
  WireExtensionError,
  computeBackoffDelayMs,
} from './index.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.promises.rm(dir, { recursive: true, force: true })
  }
})

describe('@my-dsh/llm StreamAssembler & TokenMeter', () => {
  it('assembles text, reasoning, tool calls, usage, and preserves prefix on cancel()', () => {
    const assembler = new StreamAssembler()
    assembler.push({ type: 'reasoning_delta', text: 'think ' })
    assembler.push({ type: 'text_delta', text: 'hello ' })
    assembler.push({ type: 'tool_call_delta', index: 0, id: 'tc1', name: 'read', argumentsDelta: '{"p":' })

    const cancelled = assembler.cancel()
    expect(cancelled.cancelled).toBe(true)
    expect(cancelled.finishReason).toBe('cancelled')
    expect(cancelled.text).toBe('hello ')
    expect(cancelled.reasoning).toBe('think ')
    expect(cancelled.toolCalls[0]).toEqual({ index: 0, id: 'tc1', name: 'read', arguments: '{"p":' })

    // 取消后的后续分片必须被忽略，前缀保持不变
    assembler.push({ type: 'text_delta', text: 'SHOULD_NOT_APPEND' })
    assembler.push({ type: 'finish', reason: 'stop' })
    expect(assembler.snapshot().text).toBe('hello ')
    expect(assembler.snapshot().finishReason).toBe('cancelled')
  })

  it('tracks token usage and calculates cost accurately across models', () => {
    const meter = new TokenMeter({
      'test-model': { inputPerMillion: 1.0, cachedInputPerMillion: 0.2, outputPerMillion: 4.0 },
    })

    meter.record('test-model', {
      promptTokens: 1_000_000,
      cachedPromptTokens: 500_000,
      completionTokens: 250_000,
    })

    const summary = meter.getSummary()
    expect(summary.calls).toBe(1)
    // 500k * 1.0 + 500k * 0.2 + 250k * 4.0 = 0.5 + 0.1 + 1.0 = 1.6
    expect(summary.estimatedCostUsd).toBeCloseTo(1.6, 6)
    expect(meter.getByModel('test-model')?.cachedPromptTokens).toBe(500_000)

    meter.reset()
    expect(meter.getSummary().calls).toBe(0)
  })
})

describe('@my-dsh/llm CircuitBreaker, retry backoff & LlmGateway failover', () => {
  it('computes exponential backoff capped at maxDelayMs', () => {
    const policy = { maxAttempts: 4, baseDelayMs: 100, maxDelayMs: 350, jitterRatio: 0 }
    expect(computeBackoffDelayMs(1, policy)).toBe(100)
    expect(computeBackoffDelayMs(2, policy)).toBe(200)
    expect(computeBackoffDelayMs(3, policy)).toBe(350)
    expect(computeBackoffDelayMs(4, policy)).toBe(350)
  })

  it('transitions through closed -> open -> half-open -> closed/open', () => {
    let clock = 1000
    const breaker = new CircuitBreaker({
      failureThreshold: 2,
      cooldownMs: 5000,
      now: () => clock,
    })

    expect(breaker.getState()).toBe('closed')
    breaker.recordFailure()
    expect(breaker.getState()).toBe('closed')
    breaker.recordFailure()
    expect(breaker.getState()).toBe('open')
    expect(breaker.canExecute()).toBe(false)

    // 冷却期结束后进入 half-open 试探
    clock += 5000
    expect(breaker.getState()).toBe('half-open')
    expect(breaker.canExecute()).toBe(true)

    // 试探失败重新回到 open
    breaker.recordFailure()
    expect(breaker.getState()).toBe('open')

    // 再次冷却并试探成功则恢复 closed
    clock += 5000
    expect(breaker.getState()).toBe('half-open')
    breaker.recordSuccess()
    expect(breaker.getState()).toBe('closed')
  })

  it('retries primary with backoff and fails over to secondary provider', async () => {
    const slept: number[] = []
    const primary = new MockLlmAdapter({
      name: 'primary',
      script: async () => {
        throw new Error('upstream 503')
      },
    })
    const secondary = new MockLlmAdapter({
      name: 'secondary',
      script: async () => [
        { type: 'text_delta', text: 'fallback ok' },
        { type: 'finish', reason: 'stop' },
      ],
    })

    const gateway = new LlmGateway({
      providers: [primary, secondary],
      retryPolicy: { maxAttempts: 2, baseDelayMs: 50, maxDelayMs: 200 },
      breakerOptions: { failureThreshold: 2, cooldownMs: 5000 },
      sleep: async (ms) => {
        slept.push(ms)
      },
    })

    const assembler = new StreamAssembler()
    for await (const chunk of gateway.stream({
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      assembler.push(chunk)
    }

    expect(assembler.snapshot().text).toBe('fallback ok')
    expect(slept).toEqual([50])
    expect(gateway.getBreakerState('primary')).toBe('open')
    expect(gateway.getBreakerState('secondary')).toBe('closed')
    expect(gateway.attempts).toHaveLength(3)
  })
})

describe('@my-dsh/llm OpenAICompatibleAdapter & DeepSeekWireExtensionRegistry', () => {
  it('streams SSE from a local OpenAI-compatible HTTP server and validates harness headers', async () => {
    let seenAuth: string | undefined
    let seenHarnessHeader: string | undefined

    const server = http.createServer((req, res) => {
      seenAuth = req.headers['authorization']
      seenHarnessHeader = req.headers['x-deepseek-harness-session'] as string | undefined
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'r1 ' } }] })}\n\n`,
      )
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'local ' } }] })}\n\n`,
      )
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'sse' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
      )
      res.write('data: [DONE]\n\n')
      res.end()
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0

      const registry = new DeepSeekWireExtensionRegistry().registerHeader({
        name: 'x-deepseek-harness-session',
        pattern: /^[a-z0-9-]+$/,
      })

      const adapter = new OpenAICompatibleAdapter({
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: 'sk-local-test',
        extensionRegistry: registry,
      })

      // 未注册扩展头必须被拦截
      await expect(async () => {
        for await (const _ of adapter.stream({
          model: 'local-mini',
          messages: [{ role: 'user', content: 'ping' }],
          headers: { 'x-deepseek-harness-unknown': 'bad' },
        })) {
          void _
        }
      }).rejects.toBeInstanceOf(WireExtensionError)

      const assembler = new StreamAssembler()
      for await (const chunk of adapter.stream({
        model: 'local-mini',
        messages: [{ role: 'user', content: 'ping' }],
        headers: { 'x-deepseek-harness-session': 'sess-001' },
      })) {
        assembler.push(chunk)
      }

      const snap = assembler.snapshot()
      expect(seenAuth).toBe('Bearer sk-local-test')
      expect(seenHarnessHeader).toBe('sess-001')
      expect(snap.reasoning).toBe('r1 ')
      expect(snap.text).toBe('local sse')
      expect(snap.usage).toEqual({ promptTokens: 10, completionTokens: 5 })
      expect(snap.finishReason).toBe('stop')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('enforces dsh_session_log 2PC watermark prepare -> accept and replayState guard', () => {
    const registry = new DeepSeekWireExtensionRegistry()

    const prep1 = registry.prepareWatermark('s-1', 10)
    expect(prep1.seq).toBe(10)

    // 存在未决 prepare 时禁止重复 prepare
    expect(() => registry.prepareWatermark('s-1', 12)).toThrow(WireExtensionError)

    const accepted = registry.acceptWatermark('s-1', prep1.token)
    expect(accepted.acceptedSeq).toBe(10)
    expect(registry.getAcceptedWatermark('s-1')).toBe(10)

    // replayState 守卫拦截重放 token
    expect(() => registry.acceptWatermark('s-1', prep1.token)).toThrow('replayState')

    // 水位线禁止回退
    expect(() => registry.prepareWatermark('s-1', 8)).toThrow('回退')
  })
})

describe('@my-dsh/llm CredentialStore (AES-256-GCM)', () => {
  it('encrypts, persists, reloads, and detects wrong key or tampering', async () => {
    const dir = await makeTempDir('dsh-cred-')
    const filePath = path.join(dir, 'credentials.enc.json')

    const store = new CredentialStore({ filePath, masterKey: 'correct-passphrase' })
    store.set('deepseek', 'sk-secret-deepseek-value')
    store.set('openai', 'sk-secret-openai-value')
    await store.save()

    // 磁盘内容不应包含明文 API Key
    const rawFile = await fs.promises.readFile(filePath, 'utf8')
    expect(rawFile).not.toContain('sk-secret-deepseek-value')
    expect(rawFile).toContain('aes-256-gcm')

    // 正确密钥解密恢复
    const loaded = new CredentialStore({ filePath, masterKey: 'correct-passphrase' })
    await loaded.load()
    expect(loaded.get('deepseek')).toBe('sk-secret-deepseek-value')
    expect(loaded.listProviders()).toEqual(['deepseek', 'openai'])

    // 错误密钥必须解密失败
    const wrong = new CredentialStore({ filePath, masterKey: 'wrong-passphrase' })
    await expect(wrong.load()).rejects.toThrow()

    // 篡改密文必须触发 GCM 认证失败
    const parsed = JSON.parse(rawFile) as Record<string, string>
    const ctBuf = Buffer.from(parsed['ciphertext'] ?? '', 'base64')
    ctBuf[0] = (ctBuf[0] ?? 0) ^ 0xff
    parsed['ciphertext'] = ctBuf.toString('base64')
    await fs.promises.writeFile(filePath, JSON.stringify(parsed), 'utf8')

    const tampered = new CredentialStore({ filePath, masterKey: 'correct-passphrase' })
    await expect(tampered.load()).rejects.toThrow()
  })
})
