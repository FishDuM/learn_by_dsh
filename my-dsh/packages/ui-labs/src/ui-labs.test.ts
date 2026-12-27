import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import {
  ALLOWED_IPC_CHANNELS,
  DesktopHostLifecycle,
  InvalidLifecycleTransitionError,
  TerminalSessionBridge,
  UnauthorizedIpcChannelError,
  chatReducer,
  createTerminalGrid,
  createTypedPreloadBridge,
  findFirstUserFrame,
  initialChatState,
  parseAnsiSegments,
  parseGitObjectHeader,
  parseStackTraceFrames,
  readRealGitObject,
  stripAnsi,
} from './index.ts'

const execFileAsync = promisify(execFile)

describe('F03 react-chat-state', () => {
  it('按完整流式回合推进并保持不可变更新', () => {
    const s0 = initialChatState
    const s1 = chatReducer(s0, { type: 'SEND_USER', id: 'u1', content: '你好', createdAt: 1 })
    const s2 = chatReducer(s1, { type: 'START_ASSISTANT', id: 'a1', turnId: 't1', createdAt: 2 })
    const s3 = chatReducer(s2, { type: 'APPEND_DELTA', turnId: 't1', delta: '你好，' })
    const s4 = chatReducer(s3, { type: 'APPEND_DELTA', turnId: 't1', delta: '有什么可以帮你？' })
    const s5 = chatReducer(s4, { type: 'FINISH_ASSISTANT', turnId: 't1' })

    // 历史快照完全不被修改
    expect(s0.messages).toHaveLength(0)
    expect(s1.messages).toHaveLength(1)
    expect(s2.messages[1]?.content).toBe('')
    expect(s3.messages[1]?.content).toBe('你好，')
    expect(s4.messages[1]?.content).toBe('你好，有什么可以帮你？')
    expect(s4.messages).not.toBe(s3.messages)
    expect(s4.messages[1]).not.toBe(s3.messages[1])

    expect(s2.isStreaming).toBe(true)
    expect(s2.activeTurnId).toBe('t1')
    expect(s5.isStreaming).toBe(false)
    expect(s5.activeTurnId).toBeNull()
    expect(s5.messages[1]?.status).toBe('complete')
  })

  it('忽略过期 turnId 的迟到分片与结束事件', () => {
    let state = chatReducer(initialChatState, {
      type: 'START_ASSISTANT',
      id: 'a2',
      turnId: 't2',
      createdAt: 10,
    })
    state = chatReducer(state, { type: 'APPEND_DELTA', turnId: 't2', delta: 'ok' })

    const afterStaleDelta = chatReducer(state, {
      type: 'APPEND_DELTA',
      turnId: 'stale-turn',
      delta: 'BAD',
    })
    const afterStaleFinish = chatReducer(state, {
      type: 'FINISH_ASSISTANT',
      turnId: 'stale-turn',
    })

    expect(afterStaleDelta).toBe(state)
    expect(afterStaleFinish).toBe(state)
    expect(state.messages[0]?.content).toBe('ok')
    expect(state.isStreaming).toBe(true)
  })

  it('支持中断、错误处理与清空会话', () => {
    let state = chatReducer(initialChatState, {
      type: 'START_ASSISTANT',
      id: 'a1',
      turnId: 't1',
      createdAt: 1,
    })
    state = chatReducer(state, { type: 'ABORT' })
    expect(state.isStreaming).toBe(false)
    expect(state.activeTurnId).toBeNull()
    expect(state.messages[0]?.status).toBe('aborted')

    state = chatReducer(state, { type: 'START_ASSISTANT', id: 'a2', turnId: 't2', createdAt: 2 })
    state = chatReducer(state, { type: 'SET_ERROR', message: '网络断开', turnId: 't2' })
    expect(state.isStreaming).toBe(false)
    expect(state.error).toBe('网络断开')
    expect(state.messages[1]?.status).toBe('error')

    const cleared = chatReducer(state, { type: 'CLEAR' })
    expect(cleared.messages).toHaveLength(0)
    expect(cleared.error).toBeNull()
    expect(cleared.isStreaming).toBe(false)
  })
})

describe('F04 tui-and-pty', () => {
  it('正确剥离 ANSI 转义序列并解析 SGR 颜色与加粗片段', () => {
    const raw = '\x1b[32;1mOK\x1b[0m plain \x1b[31mERR\x1b[22m\x1b[39m!'
    expect(stripAnsi(raw)).toBe('OK plain ERR!')

    const segments = parseAnsiSegments(raw)
    expect(segments).toEqual([
      { text: 'OK', bold: true, fg: 'green' },
      { text: ' plain ', bold: false, fg: null },
      { text: 'ERR', bold: false, fg: 'red' },
      { text: '!', bold: false, fg: null },
    ])
  })

  it('终端网格支持光标移动、自动换行、滚动与 resize 裁剪', () => {
    const grid = createTerminalGrid(5, 2)
    grid.write('hello')
    grid.write('ab')
    expect(grid.getLine(0)).toBe('hello')
    expect(grid.getLine(1)).toBe('ab')
    expect(grid.getCursor()).toEqual({ col: 2, row: 1 })

    // 再换行触发滚屏
    grid.write('\ncd')
    expect(grid.getLine(0)).toBe('ab')
    expect(grid.getLine(1)).toBe('cd')

    // 缩小网格时保留重叠区域并钳制光标
    grid.moveCursor(4, 1)
    grid.resize(3, 1)
    expect(grid.cols).toBe(3)
    expect(grid.rows).toBe(1)
    expect(grid.getCursor()).toEqual({ col: 2, row: 0 })
    expect(grid.getLine(0)).toBe('ab')
  })

  it('TerminalSessionBridge 在 pipe 回退模式下派发数据与 SIGWINCH resize 事件', () => {
    const bridge = new TerminalSessionBridge({ cols: 80, rows: 24 })
    expect(bridge.mode).toBe('pipe')

    const receivedData: string[] = []
    const receivedResizes: Array<{ cols: number; rows: number; signal: string }> = []
    const offData = bridge.onData((chunk) => receivedData.push(chunk))
    const offResize = bridge.onResize((ev) => receivedResizes.push(ev))

    bridge.write('ls -la\n')
    const ev = bridge.resize(120, 40)
    expect(ev).toEqual({ cols: 120, rows: 40, signal: 'SIGWINCH' })
    expect(bridge.getSize()).toEqual({ cols: 120, rows: 40 })
    expect(receivedData).toEqual(['ls -la\n'])
    expect(receivedResizes).toEqual([{ cols: 120, rows: 40, signal: 'SIGWINCH' }])

    offData()
    offResize()
    bridge.write('ignored')
    expect(receivedData).toHaveLength(1)

    bridge.dispose()
    expect(bridge.isDisposed()).toBe(true)
    expect(() => bridge.write('after-dispose')).toThrow()
    expect(() => bridge.resize(80, 24)).toThrow()
  })
})

describe('F05 electron-ipc', () => {
  it('允许白名单通道通过 preload 桥接并透传强类型结果', async () => {
    const transport = {
      invoke: vi.fn(async (channel: string, payload: unknown) => {
        if (channel === 'session:send') {
          const req = payload as { sessionId: string; text: string }
          return { messageId: `msg-${req.sessionId}`, accepted: true }
        }
        if (channel === 'config:get') {
          return { key: 'theme', value: 'dark' }
        }
        return { ok: true }
      }),
    }

    const bridge = createTypedPreloadBridge(transport)
    expect(bridge.allowedChannels).toEqual(ALLOWED_IPC_CHANNELS)

    const sendRes = await bridge.invoke('session:send', { sessionId: 's1', text: 'hi' })
    expect(sendRes).toEqual({ messageId: 'msg-s1', accepted: true })

    const cfgRes = await bridge.invoke('config:get', { key: 'theme' })
    expect(cfgRes).toEqual({ key: 'theme', value: 'dark' })
    expect(transport.invoke).toHaveBeenCalledTimes(2)
  })

  it('拒绝未知或未授权通道，且绝不触发底层 transport', async () => {
    const transport = { invoke: vi.fn(async () => null) }
    const bridge = createTypedPreloadBridge(transport)

    await expect(bridge.invokeUnsafe('shell:exec', { cmd: 'whoami' })).rejects.toBeInstanceOf(
      UnauthorizedIpcChannelError,
    )
    await expect(bridge.invokeUnsafe('__proto__', {})).rejects.toBeInstanceOf(
      UnauthorizedIpcChannelError,
    )
    await expect(bridge.invokeUnsafe('constructor', {})).rejects.toBeInstanceOf(
      UnauthorizedIpcChannelError,
    )
    expect(transport.invoke).not.toHaveBeenCalled()
  })

  it('DesktopHostLifecycle 按合法路径转移并阻止非法跳转', () => {
    const lifecycle = new DesktopHostLifecycle()
    const transitions: string[] = []
    lifecycle.onTransition((ev) => transitions.push(`${ev.from}->${ev.to}`))

    expect(lifecycle.getState()).toBe('idle')
    expect(() => lifecycle.markReady()).toThrow(InvalidLifecycleTransitionError)

    lifecycle.boot()
    lifecycle.markReady()
    lifecycle.beginShutdown()
    lifecycle.markStopped()

    expect(lifecycle.getState()).toBe('stopped')
    expect(transitions).toEqual([
      'idle->booting',
      'booting->ready',
      'ready->shutting_down',
      'shutting_down->stopped',
    ])
    expect(() => lifecycle.boot()).toThrow(InvalidLifecycleTransitionError)
  })

  it('DesktopHostLifecycle 支持任意运行态进入 fatal 并记录原因', () => {
    const lifecycle = new DesktopHostLifecycle()
    lifecycle.boot()
    lifecycle.fail('preload 初始化失败')

    expect(lifecycle.getState()).toBe('fatal')
    expect(lifecycle.getLastError()).toBe('preload 初始化失败')
    expect(lifecycle.getHistory()).toHaveLength(2)
    expect(() => lifecycle.markReady()).toThrow(InvalidLifecycleTransitionError)
  })
})

describe('F06 git-debug-tdd', () => {
  it('parseGitObjectHeader 正确解析标准对象并拒绝损坏头部或长度不匹配', () => {
    const payload = Buffer.from('blob 12\0hello world\n', 'utf8')
    const parsed = parseGitObjectHeader(payload)
    expect(parsed.type).toBe('blob')
    expect(parsed.size).toBe(12)
    expect(parsed.body.toString('utf8')).toBe('hello world\n')

    expect(() => parseGitObjectHeader(Buffer.from('blob 12 no-null'))).toThrow()
    expect(() => parseGitObjectHeader(Buffer.from('unknown 1\0a'))).toThrow()
    expect(() => parseGitObjectHeader(Buffer.from('blob 99\0short'))).toThrow()
  })

  it('通过真实 git init && git commit 生成松散对象，并使用 node:zlib 解压读取 blob', async () => {
    const repoDir = await mkdtemp(join(tmpdir(), 'ui-labs-git-'))
    try {
      const content = 'hello real git object\n'
      await writeFile(join(repoDir, 'note.txt'), content, 'utf8')

      await execFileAsync('git', ['init'], { cwd: repoDir })
      await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
      await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
      await execFileAsync('git', ['add', 'note.txt'], { cwd: repoDir })
      await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir })

      const { stdout: blobSha } = await execFileAsync('git', ['rev-parse', 'HEAD:note.txt'], {
        cwd: repoDir,
      })
      const parsed = await readRealGitObject(repoDir, blobSha.trim())
      expect(parsed.type).toBe('blob')
      expect(parsed.size).toBe(Buffer.byteLength(content, 'utf8'))
      expect(parsed.body.toString('utf8')).toBe(content)
    } finally {
      await rm(repoDir, { recursive: true, force: true })
    }
  })

  it('parseStackTraceFrames 与 findFirstUserFrame 跳过 node_modules 与内部帧', () => {
    const stack = [
      'Error: boom',
      '    at assert (node:internal/assert:12:5)',
      '    at runTask (/repo/node_modules/runner/index.js:42:9)',
      '    at async handleSend (/repo/my-dsh/packages/ui-labs/src/app.ts:18:11)',
      '    at /repo/my-dsh/packages/ui-labs/src/entry.ts:7:3',
    ].join('\n')

    const frames = parseStackTraceFrames(stack)
    expect(frames).toHaveLength(4)
    expect(frames[0]).toMatchObject({
      fn: 'assert',
      file: 'node:internal/assert',
      line: 12,
      col: 5,
      isUserCode: false,
    })
    expect(frames[1]).toMatchObject({
      fn: 'runTask',
      isUserCode: false,
    })

    const firstUser = findFirstUserFrame(stack)
    expect(firstUser).toMatchObject({
      fn: 'handleSend',
      file: '/repo/my-dsh/packages/ui-labs/src/app.ts',
      line: 18,
      col: 11,
      isUserCode: true,
    })
  })
})
