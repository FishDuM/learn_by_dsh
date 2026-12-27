import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { renderToString } from 'ink'
import React from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ChatTuiApp,
  createInitialTuiState,
  formatDiffLines,
  formatTuiSummary,
  tuiReducer,
} from './ChatTuiApp.tsx'
import {
  SUPPORTED_PROFILES,
  composeProfileConfig,
  parseCliArgs,
  runCli,
} from './cli.ts'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('@my-dsh/cli argument parsing', () => {
  it('parses defaults cleanly', () => {
    expect(parseCliArgs([])).toEqual({
      profile: 'cli',
      dumpConfig: false,
      withReviewPlugin: false,
      tui: false,
    })
  })

  it('parses all supported flags', () => {
    const parsed = parseCliArgs([
      '--profile',
      'web',
      '--patch',
      'override.yaml',
      '--dump-config',
      '--prompt',
      'hello',
      '--with-review-plugin',
      '--tui',
    ])
    expect(parsed).toEqual({
      profile: 'web',
      patchFile: 'override.yaml',
      dumpConfig: true,
      prompt: 'hello',
      withReviewPlugin: true,
      tui: true,
    })
  })

  it('rejects unsupported profiles and unknown flags', () => {
    expect(() => parseCliArgs(['--profile', 'invalid'])).toThrow(/Unsupported profile/)
    expect(() => parseCliArgs(['--unknown'])).toThrow(/Unknown flag/)
    expect(() => parseCliArgs(['--patch'])).toThrow(/Missing value/)
  })
})

describe('@my-dsh/cli --dump-config composition', () => {
  for (const profile of SUPPORTED_PROFILES) {
    it(`dumps valid composed JSON for profile "${profile}"`, async () => {
      const out: string[] = []
      const err: string[] = []
      const code = await runCli(['--profile', profile, '--dump-config'], {
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
      })
      expect(code).toBe(0)
      expect(err).toEqual([])
      expect(out).toHaveLength(1)

      const parsed = JSON.parse(out[0]!) as {
        data: Record<string, unknown>
        sources: Record<string, string>
        layerOrder: string[]
      }
      expect(parsed.data['profile']).toBe(profile)
      expect(parsed.data['surface']).toBe(profile)
      expect(parsed.layerOrder).toEqual(['profile:default', `profile:${profile}`])
      expect(parsed.sources['surface']).toBe(`profile:${profile}`)
    })
  }

  it('applies --with-review-plugin and --patch override layers', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-test-'))
    tempDirs.push(dir)
    const patchPath = path.join(dir, 'custom.json')
    writeFileSync(patchPath, JSON.stringify({ model: { name: 'custom-model' } }), 'utf8')

    const composed = composeProfileConfig(
      parseCliArgs(['--profile', 'web', '--with-review-plugin', '--patch', patchPath, '--dump-config']),
    )
    expect(composed.layerOrder).toEqual([
      'profile:default',
      'profile:web',
      'bundle:review-plugin',
      'patch:custom.json',
    ])
    expect(composed.data['reviewPlugin']).toEqual({ enabled: true, mode: 'diff-approval' })
    expect((composed.data['model'] as Record<string, unknown>)['name']).toBe('custom-model')
    expect(composed.sources['model.name']).toBe('patch:custom.json')
  })
})

describe('@my-dsh/cli pure TUI formatting and Ink rendering', () => {
  it('classifies unified diff lines accurately', () => {
    const lines = formatDiffLines('@@ -1,2 +1,2 @@\n-old line\n+new line\n context')
    expect(lines).toEqual([
      { kind: 'header', text: '@@ -1,2 +1,2 @@' },
      { kind: 'remove', text: '-old line' },
      { kind: 'add', text: '+new line' },
      { kind: 'context', text: ' context' },
    ])
  })

  it('handles approval state transitions and summary formatting', () => {
    const initial = createInitialTuiState({
      profile: 'cli',
      messages: [
        { id: '1', role: 'user', content: 'Patch file' },
        { id: '2', role: 'assistant', content: 'Applying...', streaming: true },
      ],
      pendingApproval: {
        id: 'ap-1',
        toolName: 'apply_patch',
        summary: 'edit a.ts',
        diff: '+line',
      },
    })
    expect(formatTuiSummary(initial)).toContain('messages=2 streaming=1 approval=pending(apply_patch)')

    const approved = tuiReducer(initial, { type: 'APPROVE' })
    expect(approved.approvalDecision).toBe('approved')
    expect(approved.status).toBe('approved:apply_patch')

    const denied = tuiReducer(initial, { type: 'DENY' })
    expect(denied.approvalDecision).toBe('denied')
    expect(formatTuiSummary(denied)).toContain('approval=denied(apply_patch)')
  })

  it('renders ChatTuiApp to string with Ink', () => {
    const output = renderToString(
      React.createElement(ChatTuiApp, {
        interactive: false,
        initialState: {
          profile: 'cli',
          messages: [{ id: '1', role: 'assistant', content: 'Hello from Ink', streaming: true }],
          pendingApproval: {
            id: 'ap-1',
            toolName: 'write_file',
            summary: 'create demo.ts',
            diff: '@@ -0,0 +1 @@\n+export const ok = true',
          },
        },
      }),
    )
    expect(output).toContain('dsh TUI (cli)')
    expect(output).toContain('Hello from Ink')
    expect(output).toContain('Approval required: write_file')
    expect(output).toContain('Approve')
    expect(output).toContain('Deny')
  })
})
