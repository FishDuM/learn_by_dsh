import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  Session,
  SessionHandle,
  SessionLeaseError,
  SessionProjectionRegistry,
  SessionSearchIndex,
  migrateSessionRecord,
  type SessionEvent,
  type SessionEventV0,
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

describe('@my-dsh/session immutable log & dual views', () => {
  it('assigns contiguous seq and deep-freezes appended events', () => {
    const session = new Session('s1')
    const e0 = session.append({ kind: 'user_message', content: 'hello' })
    const e1 = session.append({
      kind: 'assistant_message',
      content: 'hi',
      toolCalls: [{ id: 'tc1', name: 'read', arguments: '{}' }],
    })

    expect(e0.seq).toBe(0)
    expect(e1.seq).toBe(1)
    expect(Object.isFrozen(e0)).toBe(true)
    expect(Object.isFrozen(e1)).toBe(true)
    if (e1.kind === 'assistant_message' && e1.toolCalls !== undefined) {
      expect(Object.isFrozen(e1.toolCalls)).toBe(true)
      expect(Object.isFrozen(e1.toolCalls[0])).toBe(true)
    }

    expect(() => {
      ;(e0 as { content: string }).content = 'mutated'
    }).toThrow()
  })

  it('rejects non-contiguous event sequences in fromEvents', () => {
    const bad: SessionEvent[] = [
      { schemaVersion: 2, id: 'a', seq: 0, timestamp: 1, kind: 'user_message', content: 'ok' },
      { schemaVersion: 2, id: 'b', seq: 2, timestamp: 2, kind: 'user_message', content: 'gap' },
    ]
    expect(() => Session.fromEvents('s-gap', bad)).toThrow('不连续')
  })

  it('separates toTranscriptView and toModelMessages under surface_replace', () => {
    const session = new Session('s-dual')
    session.append({ kind: 'system_message', content: 'sys' })
    const hugeTool = session.append({
      kind: 'tool_result',
      toolCallId: 'c1',
      name: 'shell',
      content: 'VERY_LARGE_RAW_OUTPUT',
      surfaceId: 'surf-tool-1',
    })
    const noisy = session.append({ kind: 'user_message', content: 'temporary note' })
    session.append({ kind: 'metadata', key: 'cost', value: 0.01 })
    session.append({
      kind: 'surface_replace',
      targetSurfaceId: 'surf-tool-1',
      reason: 'compact large tool output',
      replacement: { role: 'tool', toolCallId: 'c1', name: 'shell', content: '[summary: 42 lines]' },
    })
    session.append({
      kind: 'surface_replace',
      targetSeq: noisy.seq,
      reason: 'omit ephemeral message',
      replacement: null,
    })

    // 审计视图保留全部 6 条事件，包括原始输出与替换记录
    const transcript = session.toTranscriptView()
    expect(transcript).toHaveLength(6)
    expect(hugeTool.kind).toBe('tool_result')

    // 模型视图仅保留 2 条消息：system + 替换后的 tool 摘要，且移除 noisy 与 metadata
    const modelMsgs = session.toModelMessages()
    expect(modelMsgs).toHaveLength(2)
    expect(modelMsgs[0]).toMatchObject({ role: 'system', content: 'sys', sourceSeq: 0 })
    expect(modelMsgs[1]).toMatchObject({
      role: 'tool',
      content: '[summary: 42 lines]',
      toolCallId: 'c1',
      sourceSeq: 1,
    })
  })
})

describe('@my-dsh/session persistence, gzip generations, torn-tail & migration', () => {
  it('enforces single-writer lease and releases via AsyncDisposable', async () => {
    const dir = await makeTempDir('dsh-lease-')

    await using handle = await SessionHandle.open({ directory: dir, sessionId: 'lease-test' })
    await expect(SessionHandle.open({ directory: dir })).rejects.toBeInstanceOf(SessionLeaseError)
    await handle.append({ kind: 'user_message', content: 'first' })

    // 退出作用域后应自动释放锁
    await handle.close()
    await using handle2 = await SessionHandle.open({ directory: dir, sessionId: 'lease-test' })
    expect(handle2.session.length).toBe(1)
  })

  it('compacts to real gzip session.vN.jsonl.gz and recovers torn tail on reload', async () => {
    const dir = await makeTempDir('dsh-gzip-')

    {
      await using handle = await SessionHandle.open({ directory: dir, sessionId: 'compact-test' })
      await handle.append({ kind: 'user_message', content: 'message one' })
      await handle.append({ kind: 'assistant_message', content: 'reply one' })

      const compacted = await handle.compact()
      expect(compacted.generation).toBe(1)
      expect(path.basename(compacted.filePath)).toBe('session.v1.jsonl.gz')
      expect(compacted.bytes).toBeGreaterThan(0)

      // 验证确实是标准 gzip 魔数 0x1f 0x8b
      const rawGz = await fs.promises.readFile(compacted.filePath)
      expect(rawGz[0]).toBe(0x1f)
      expect(rawGz[1]).toBe(0x8b)

      await handle.append({ kind: 'user_message', content: 'after compact' })
    }

    // 模拟崩溃导致的撕裂尾行
    const journalPath = path.join(dir, 'session.journal.jsonl')
    const partial = '{"schemaVersion":2,"id":"broken","seq":3,"kind":"user_message"'
    await fs.promises.appendFile(journalPath, partial, 'utf8')

    await using reopened = await SessionHandle.open({ directory: dir, sessionId: 'compact-test' })
    expect(reopened.currentGeneration).toBe(1)
    expect(reopened.droppedTailBytes).toBe(Buffer.byteLength(partial, 'utf8'))
    expect(reopened.session.length).toBe(3)
    expect(reopened.session.events[2]).toMatchObject({ kind: 'user_message', content: 'after compact' })
  })

  it('migrates legacy records along adjacent v0 -> v1 -> v2 chain', async () => {
    const v0: SessionEventV0 = { type: 'msg', role: 'user', text: 'legacy hi', ts: 1700000000 }
    const migrated = migrateSessionRecord(v0 as unknown as Record<string, unknown>, 0, 2)
    expect(migrated).toMatchObject({
      schemaVersion: 2,
      id: 'mig-v1-0',
      seq: 0,
      kind: 'user_message',
      content: 'legacy hi',
      timestamp: 1700000000,
    })

    // 通过持久化层自动加载 v0 日志
    const dir = await makeTempDir('dsh-mig-')
    await fs.promises.writeFile(
      path.join(dir, 'session.journal.jsonl'),
      `${JSON.stringify(v0)}\n`,
      'utf8',
    )
    await using handle = await SessionHandle.open({ directory: dir, sessionId: 'mig-test' })
    expect(handle.session.length).toBe(1)
    expect(handle.session.events[0]).toMatchObject({ schemaVersion: 2, kind: 'user_message', content: 'legacy hi' })
  })
})

describe('@my-dsh/session projections & search index', () => {
  it('skips notifications on Object.is match and isolates projection errors at prior seq', () => {
    const session = new Session('s-proj')
    const registry = new SessionProjectionRegistry()
    const msgChanges: number[] = []

    registry.register<number>({
      name: 'userCount',
      initialState: 0,
      fold(state, event) {
        return event.kind === 'user_message' ? state + 1 : state
      },
      onChange(next) {
        msgChanges.push(next)
      },
    })

    registry.register<string[]>({
      name: 'flaky',
      initialState: [],
      fold(state, event) {
        if (event.kind === 'user_message' && event.content === 'BOOM') {
          throw new Error('projection exploded')
        }
        return event.kind === 'user_message' ? [...state, event.content] : state
      },
    })

    const e0 = session.append({ kind: 'user_message', content: 'first' })
    const e1 = session.append({ kind: 'metadata', key: 'noop', value: true })
    const e2 = session.append({ kind: 'user_message', content: 'BOOM' })
    const e3 = session.append({ kind: 'user_message', content: 'third' })

    registry.apply(e0)
    registry.apply(e1)
    registry.apply(e2)
    registry.apply(e3)

    // e1 为 metadata，Object.is 未变，未触发额外 onChange
    expect(msgChanges).toEqual([1, 2, 3])
    expect(registry.getState<number>('userCount')).toBe(3)
    expect(registry.getCursor('userCount')).toBe(3)

    // flaky 在 e2 抛错，错误信息被记录，并在 e3 继续；验证错误捕获后状态正确
    expect(registry.getError('flaky')?.seq).toBe(2)
    expect(registry.getState<string[]>('flaky')).toEqual(['first', 'third'])

    // 验证若只回放到 e2，cursor 仍停留在出错前的 e1
    const isolated = new SessionProjectionRegistry()
    isolated.register<string[]>({
      name: 'flaky',
      initialState: [],
      fold(state, event) {
        if (event.kind === 'user_message' && event.content === 'BOOM') {
          throw new Error('projection exploded')
        }
        return event.kind === 'user_message' ? [...state, event.content] : state
      },
    })
    isolated.apply(e0)
    isolated.apply(e1)
    isolated.apply(e2)
    expect(isolated.getCursor('flaky')).toBe(1)
    expect(isolated.getState<string[]>('flaky')).toEqual(['first'])
  })

  it('indexes and searches keywords across multiple sessions including CJK', () => {
    const s1 = new Session('session-a')
    s1.append({ kind: 'user_message', content: '排查 Gzip 压缩世代恢复失败问题' })
    s1.append({ kind: 'assistant_message', content: 'Check torn-tail truncation logic.' })

    const s2 = new Session('session-b')
    s2.append({ kind: 'user_message', content: 'TypeScript strict noUncheckedIndexedAccess guide' })

    const index = new SessionSearchIndex()
    index.indexSession(s1.id, s1.events)
    index.indexSession(s2.id, s2.events)

    const hitEn = index.search('gzip truncation')
    expect(hitEn.length).toBeGreaterThan(0)
    expect(hitEn[0]?.sessionId).toBe('session-a')

    const hitCjk = index.search('压缩恢复')
    expect(hitCjk.length).toBe(1)
    expect(hitCjk[0]?.seq).toBe(0)

    index.removeSession('session-b')
    expect(index.search('noUncheckedIndexedAccess')).toEqual([])
  })
})
