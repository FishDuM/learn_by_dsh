#!/usr/bin/env node
/**
 * ============================================================================
 * Stage 11 · 示例 ACP 子进程代理（NDJSON 协议）
 * ----------------------------------------------------------------------------
 * 本脚本是一个独立运行的轻量级 ACP (Agent Client Protocol) 子进程 responder，
 * 通过标准输入/输出（stdin / stdout）按行收发 NDJSON 消息。
 *
 * 教学要点：
 * 1. 所有协议帧必须是单行 JSON（以 `\n` 结尾），调试日志必须输出到 stderr，
 *    否则会污染协议流导致宿主解析失败。
 * 2. 当 stdin 关闭（EOF）或收到 `shutdown` 请求时，子进程必须主动释放资源并
 *    以退出码 0 优雅退出，避免形成孤儿进程或拖慢 Vitest 退出。
 * ============================================================================
 */

import readline from 'node:readline'

interface AcpRequest {
  jsonrpc?: '2.0'
  id?: string | number
  method: string
  params?: Record<string, unknown>
}

interface AcpResponse {
  jsonrpc: '2.0'
  id?: string | number
  result?: unknown
  error?: { code: number; message: string }
  method?: string
  params?: Record<string, unknown>
}

/** 当前子进程维护的内存会话集合（仅演示会话生命周期） */
const sessions = new Map<string, { cwd: string; turns: number }>()
let sessionSeq = 0

/** 向 stdout 写入单行 NDJSON 帧 */
function sendFrame(frame: AcpResponse): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`)
}

/** 处理单条 ACP 请求并返回响应 */
function handleRequest(req: AcpRequest): void {
  const { id, method, params } = req

  if (method === 'initialize') {
    sendFrame({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-01-01',
        agentInfo: {
          name: 'dsh-sample-acp-agent',
          version: '1.0.0',
        },
        capabilities: {
          streaming: true,
          sessions: true,
          tools: true,
        },
      },
    })
    return
  }

  if (method === 'ping') {
    sendFrame({
      jsonrpc: '2.0',
      id,
      result: { ok: true, pid: process.pid, ts: Date.now() },
    })
    return
  }

  if (method === 'session/new') {
    sessionSeq += 1
    const sessionId = `acp-session-${sessionSeq}`
    const cwd = typeof params?.cwd === 'string' ? params.cwd : process.cwd()
    sessions.set(sessionId, { cwd, turns: 0 })
    sendFrame({
      jsonrpc: '2.0',
      id,
      result: { sessionId, cwd },
    })
    return
  }

  if (method === 'session/prompt') {
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : ''
    const prompt = typeof params?.prompt === 'string' ? params.prompt : ''
    const session = sessions.get(sessionId)

    if (!session) {
      sendFrame({
        jsonrpc: '2.0',
        id,
        error: { code: -32004, message: `Session not found: ${sessionId}` },
      })
      return
    }

    session.turns += 1

    // 先发送一条通知帧模拟流式输出（不带 id）
    sendFrame({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        turn: session.turns,
        delta: `[acp-agent] received: ${prompt}`,
      },
    })

    // 再返回最终结果帧
    sendFrame({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId,
        turn: session.turns,
        stopReason: 'end_turn',
        reply: `Echo(${session.turns}): ${prompt}`,
      },
    })
    return
  }

  if (method === 'shutdown') {
    sendFrame({
      jsonrpc: '2.0',
      id,
      result: { ok: true, draining: true },
    })
    // 稍微等待 stdout 刷新后优雅退出
    setImmediate(() => {
      rl.close()
      process.exit(0)
    })
    return
  }

  sendFrame({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  })
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
})

rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return

  let parsed: AcpRequest
  try {
    parsed = JSON.parse(trimmed) as AcpRequest
  } catch (err) {
    sendFrame({
      jsonrpc: '2.0',
      error: {
        code: -32700,
        message: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
      },
    })
    return
  }

  if (!parsed || typeof parsed.method !== 'string') {
    sendFrame({
      jsonrpc: '2.0',
      id: parsed?.id,
      error: { code: -32600, message: 'Invalid ACP request frame' },
    })
    return
  }

  handleRequest(parsed)
})

// 宿主关闭 stdin 时立即退出，保证不残留孤儿进程
rl.on('close', () => {
  process.exit(0)
})

process.on('SIGTERM', () => {
  rl.close()
  process.exit(0)
})
