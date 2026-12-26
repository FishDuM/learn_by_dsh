import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { LocalAttachmentStore, LspService, parseImageHeader } from './lsp-and-attachments.ts'
import { LocalShellExecutor } from './shell-and-terminals.ts'
import { classifySandboxRunResult, scrubbedParentEnv } from './subprocess-and-sandbox.ts'
import { PlanModeController } from './worktrees-and-plan.ts'

describe('Stage 10 Starter TDD (6 core invariants)', () => {
  it('1. scrubbedParentEnv strips secrets and DSH_* and respects undefined tombstones', () => {
    const env = scrubbedParentEnv(
      { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-1', DSH_FOO: 'bar', KEEP: '1' },
      { KEEP: undefined, ADDED: '2' },
    )
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.DSH_FOO).toBeUndefined()
    expect(env.KEEP).toBeUndefined()
    expect(env.ADDED).toBe('2')
  })

  it('2. classifySandboxRunResult evaluates RunnerFailureRule before denialSignatures', () => {
    const res = classifySandboxRunResult(2, 'fatal crash\noperation not permitted', {
      denialSignatures: ['operation not permitted'],
      runnerFailureRule: { fatalSignatures: ['fatal crash'] },
    })
    expect(res.kind).toBe('runner_failure')
  })

  it('3. LocalShellExecutor marks timedOut and aborted mutually exclusively', async () => {
    const shell = new LocalShellExecutor()
    const res = await shell.run({ command: 'sleep 2', timeoutMs: 50 })
    expect(res.timedOut).toBe(true)
    expect(res.aborted).toBe(false)
  })

  it('4. LspService registers providers atomically with normalized extensions', () => {
    const lsp = new LspService()
    lsp.registerProvider({ id: 'ts', extensions: ['TS'], execute: () => null })
    expect(() => lsp.registerProvider({ id: 'dup', extensions: ['.ts'], execute: () => null })).toThrow()
  })

  it('5. parseImageHeader extracts PNG IHDR dimensions', () => {
    const png = Buffer.alloc(24)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0)
    png.writeUInt32BE(13, 8)
    png.write('IHDR', 12, 'ascii')
    png.writeUInt32BE(16, 16)
    png.writeUInt32BE(8, 20)
    expect(parseImageHeader(png)).toEqual({ mime: 'image/png', width: 16, height: 8 })
    expect(() => new LocalAttachmentStore({ rootDir: path.join(os.tmpdir(), 'dsh-starter-s10') }).putImage(png, 'image/jpeg')).toThrow()
  })

  it('6. PlanModeController returns noop when already in target mode', () => {
    const ctrl = new PlanModeController()
    expect(ctrl.get('s1')).toBe('off')
    expect(ctrl.set('s1', 'off')).toBe('noop')
  })
})
