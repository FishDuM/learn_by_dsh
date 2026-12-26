/**
 * 示例 03：`ctx.sessionProjections` 同步折叠、Object.is 去重、故障隔离与头部缓存
 * 运行命令：`pnpm stage9:ex3`
 */

import { asSessionId } from '../capstone/production-persistence.ts'
import {
  SessionProjectionCache,
  SessionProjectionRegistry,
} from '../capstone/session-projections.ts'

const registry = new SessionProjectionRegistry()
registry.onChange((key, sid, seq, value) => {
  console.log(`  [变更通知] ${key} (${sid}@${seq}) =>`, value)
})

const userCountHandle = registry.register({
  key: 'userCount',
  stateVersion: 1,
  wire: { view: 'summary', summary: true },
  init: () => ({ count: 0 }),
  // 只有 user/message 才返回新对象；其他事件返回原引用以触发 Object.is 零通知
  apply: (state, ev) => (ev.type === 'user/message' ? { count: state.count + 1 } : state),
})

registry.register({
  key: 'fragileDetail',
  stateVersion: 1,
  wire: { view: 'detail', summary: false },
  init: () => 0,
  apply: (state, ev) => {
    if (ev.seq === 2) throw new Error('模拟单单元解析异常')
    return state + 1
  },
})

const session = {
  header: {
    kind: 'session/header' as const,
    sessionId: asSessionId('ex3-session'),
    formatVersion: 2 as const,
    createdAt: '2026-01-01T00:00:00.000Z',
    inheritedEventCount: 0,
    projectionCache: {
      userCount: { stateVersion: 1, asOfSeq: 1, value: { count: 1 } },
    },
  },
  inheritedEventCount: 0,
  events: [
    { seq: 1, type: 'user/message' as const, ts: 't1', data: { text: '你好' } },
    { seq: 2, type: 'developer/message' as const, ts: 't2', data: { change: 'tool-addition' as const, toolName: 'grep' } },
    { seq: 3, type: 'user/message' as const, ts: 't3', data: { text: '继续' } },
  ],
}

console.log('1) summaryKeys:', registry.summaryKeys())
console.log('2) 折叠快照:', JSON.stringify(registry.getProjections(session), null, 2))

const reader = userCountHandle.readerFor(session)
userCountHandle.dispose()
console.log('3) dispose 后 reader 仍可读到最后快照:', reader.read())

const cache = new SessionProjectionCache(registry)
console.log('4) 头部缓存查询:', cache.getProjectionsFromCache(session.header, ['userCount']))
