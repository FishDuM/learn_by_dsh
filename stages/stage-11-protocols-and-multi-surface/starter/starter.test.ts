/**
 * Stage 11 Starter · 6 个 TDD 验收测试
 * 在完成 starter/ 目录中的 TODO 实现后，运行 `pnpm test:starter` 验证全部通过。
 */

import { describe, it, expect } from 'vitest'
import { StatefulPtcRuntime } from './protocols-hub.ts'
import { parseCron, nextCronTime, verifyGitHubSignature } from './automation-triggers.ts'
import { TypertRegistry, SessionReferenceManager, SessionReadStateStore } from './typert-gateway.ts'
import { SlotRegistry, buildChatView, buildTrajectoryView, DshLauncher } from './dsh-platform.ts'

describe('Stage 11 Starter TDD Suite', () => {
  it('1. StatefulPtcRuntime keeps isolated state per stateOwner object', async () => {
    const rt = new StatefulPtcRuntime()
    const owner = { id: 'starter-1' }
    await rt.run('state.n = 7; return state.n', { stateOwner: owner, programFormat: 'function-body' })
    const res = await rt.run('state.n * 6', { stateOwner: owner, programFormat: 'repl' })
    expect(res.value).toBe(42)
    expect(rt.release(owner)).toBe(true)
  })

  it('2. Vixie Cron applies OR semantics when both dom and dow are restricted', () => {
    const parsed = parseCron('0 9 15 * 1')
    expect(parsed.dom.wildcard).toBe(false)
    expect(parsed.dow.wildcard).toBe(false)
    const next = nextCronTime(parsed, new Date('2026-01-04T00:00:00Z'), 'UTC')
    expect(next.toISOString()).toBe('2026-01-05T09:00:00.000Z')
  })

  it('3. verifyGitHubSignature rejects tampered signatures before JSON parsing', () => {
    expect(verifyGitHubSignature(Buffer.from('not-json'), 'secret', 'sha256=bad')).toBe(false)
  })

  it('4. TypertRegistry retains wire lookup declarations after resolver unloads', () => {
    const reg = new TypertRegistry()
    reg.declareLookup({ name: 'session', wireKey: 'sid' })
    const unload = reg.registerResolver('session', () => ({ sid: '1' }))
    unload()
    expect(reg.hasResolver('session')).toBe(false)
    expect(reg.hasDeclaration('session')).toBe(true)
  })

  it('5. SessionReferenceManager evicts only when refCount === 0 && inflight === 0', () => {
    const refs = new SessionReferenceManager()
    const rel = refs.acquire('s1')
    const end = refs.beginInflight('s1')
    rel()
    expect(refs.evictIdle()).toEqual([])
    end()
    expect(refs.evictIdle()).toEqual(['s1'])
  })

  it('6. SlotRegistry, dual views, ReadStateStore, and DshLauncher satisfy multi-surface contracts', () => {
    const slots = new SlotRegistry()
    slots.declareSlot({ slotId: 'header', ownerPlugin: 'core', cardinality: 'single', scope: 'global' })
    slots.contribute({ id: 'a', slotId: 'header', ownerPlugin: 'p1', priority: 10, value: 'Title' })
    expect(slots.resolve('header')[0]?.value).toBe('Title')

    const entries = [{ id: '1', type: 'user' as const, text: 'hi', timestamp: 1 }]
    expect(buildChatView(entries).surface).toBe('ui-chat')
    expect(buildTrajectoryView(entries).surface).toBe('ui-trajectory')

    const readState = new SessionReadStateStore()
    readState.recordTurnCompleted('s1', 1)
    expect(readState.isUnread('s1')).toBe(true)

    const launcher = new DshLauncher({ profile: 'sdk-minimal' })
    expect(launcher.dumpConfig().profile).toBe('sdk-minimal')
  })
})
