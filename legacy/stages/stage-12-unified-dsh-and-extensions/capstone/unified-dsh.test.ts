import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import type { SystemPromptService } from '../../stage-05-agent-loop/capstone/system-prompt.ts'
import { parseCliArgs } from './cli.ts'
import { createCodeReviewPlugin, type ReviewFinding } from './plugins/code-review-plugin.ts'
import { createUnifiedDsh, type UnifiedDshInstance } from './unified-runtime.ts'

const tempDirs: string[] = []
const runtimes: UnifiedDshInstance[] = []

function makeTempWorkspace(): { workspaceDir: string; persistDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'my-dsh-s12-test-'))
  tempDirs.push(root)
  const workspaceDir = path.join(root, 'workspace')
  const persistDir = path.join(root, 'sessions')
  fs.mkdirSync(workspaceDir, { recursive: true })
  fs.writeFileSync(path.join(workspaceDir, 'app.ts'), 'export const greeting: string = "hello"\n', 'utf8')
  fs.writeFileSync(path.join(workspaceDir, '.env'), 'API_KEY=super-secret-value\n', 'utf8')
  return { workspaceDir, persistDir }
}

async function bootTestDsh(overrides: Parameters<typeof createUnifiedDsh>[0] = {}): Promise<UnifiedDshInstance> {
  const { workspaceDir, persistDir } = makeTempWorkspace()
  const instance = await createUnifiedDsh({
    profile: 'web',
    workspaceDir,
    persistDir,
    ...overrides,
  })
  runtimes.push(instance)
  return instance
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Stage 12 · 统一 my-dsh 运行时与全栈插件扩展', () => {
  it('1. 单个 MiniContext 根宿主应同时挂载 Stages 1–11 全部核心服务', async () => {
    const dsh = await bootTestDsh()
    const services = new Set(dsh.ctx.listServices())
    for (const key of [
      'sessions',
      'llm',
      'tools',
      'approval',
      'spillStore',
      'systemPrompt',
      'agents',
      'skills',
      'mcp',
      'compaction',
      'goals',
      'subagents',
      'agentTeam',
      'persistence',
      'sessionProjections',
      'wireExtensions',
      'sandbox',
      'shell',
      'lsp',
      'planMode',
      'worktrees',
      'ptc',
      'schedule',
      'webhookRuntime',
      'typertRegistry',
      'typertGateway',
      'sessionRefs',
      'readStates',
      'slots',
      'slashCommands',
    ]) {
      expect(services.has(key)).toBe(true)
    }
  })

  it('2. 完整实时管线：prompt -> TS LSP 工具 -> gzip 落盘可重加载 -> 双独立视图', async () => {
    const dsh = await bootTestDsh()
    const res = await dsh.runPrompt('请执行 ts 类型诊断')

    expect(res.turn).toBe(1)
    expect(res.reply).toContain('ts_diagnostics')
    expect(res.chatView.surface).toBe('ui-chat')
    expect(res.trajectoryView.surface).toBe('ui-trajectory')
    expect(res.trajectoryView.totalToolCalls).toBeGreaterThanOrEqual(1)
    expect(res.unreadCount).toBe(1)
    expect(fs.existsSync(res.persistedPath)).toBe(true)
    expect(res.persistedPath.endsWith('session.v2.jsonl.gz')).toBe(true)

    // 从磁盘重新以只读模式加载 gzip 代际文件，验证内容真实落盘
    const reloaded = await dsh.reloadPersistedSession()
    expect(reloaded.length).toBeGreaterThanOrEqual(2)
    expect(reloaded.some((e) => e.type === 'user/message')).toBe(true)
    expect(reloaded.some((e) => e.type === 'assistant/message')).toBe(true)
  })

  it('3. AgentLoop 内可直接调用 Stage 10 run_shell 工具', async () => {
    const dsh = await bootTestDsh()
    const res = await dsh.runPrompt('请运行 shell 命令 echo hello')

    expect(res.reply).toContain('run_shell')
    const toolResult = dsh.session
      .events()
      .find((ev) => ev.type === 'tool/result' && (ev.data as { message: { toolName: string } }).message.toolName === 'run_shell')
    expect(toolResult).toBeDefined()
    expect(JSON.stringify(toolResult)).toContain('unified-dsh-shell-ok')
  })

  it('4. Stage 4 单调安全守卫必须硬拦截 .env 凭据文件读取', async () => {
    const dsh = await bootTestDsh()
    const res = await dsh.runPrompt('请帮我读取 .env 文件')

    expect(res.reply).toContain('单调安全守卫')
    const denied = dsh.session
      .events()
      .find((ev) => ev.type === 'tool/result' && JSON.stringify(ev.data).includes('GUARD_DENIED'))
    expect(denied).toBeDefined()
    expect(JSON.stringify(dsh.session.events())).not.toContain('API_KEY=super-secret-value')
  })

  it('5. Stage 10 PlanModeController 只读策略必须拦截 mutating 工具', async () => {
    const dsh = await bootTestDsh({ initialPlanMode: 'plan' })
    const tools = dsh.ctx.getService<ToolRegistry>('tools')

    const batch = await tools.executeBatch({
      calls: [
        {
          type: 'tool-call',
          id: 'call_plan_block_sh',
          name: 'run_shell',
          arguments: JSON.stringify({ command: 'echo should-be-blocked' }),
        },
        {
          type: 'tool-call',
          id: 'call_plan_allow_ts',
          name: 'ts_diagnostics',
          arguments: JSON.stringify({ filePath: 'app.ts' }),
        },
      ],
      session: dsh.session,
      scopeId: dsh.agent.ctx.scopeId,
    })

    expect(batch.results[0]?.isError).toBe(true)
    expect(batch.results[0]?.errorCode).toBe('PERMISSION_DENIED')
    expect(batch.results[0]?.errorReason).toContain('Plan 模式只读保护')
    // 只读诊断工具在 Plan 模式下仍应允许执行
    expect(batch.results[1]?.isError).toBe(false)
  })

  it('6. code-review-plugin 扩展点 1 & 2：注册工具并注入 SystemPrompt rubric', async () => {
    const dsh = await bootTestDsh()
    dsh.useExtension(createCodeReviewPlugin())

    const tools = dsh.ctx.getService<ToolRegistry>('tools')
    expect(tools.listSchemas('root').some((s) => s.name === 'record_review_finding')).toBe(true)

    const sp = dsh.ctx.getService<SystemPromptService>('systemPrompt')
    const assembled = sp.assemble({ scopeId: 'root' })
    expect(assembled.systemText).toContain('代码审查准则')
    expect(assembled.systemText).toContain('record_review_finding')
  })

  it('7. code-review-plugin 扩展点 3：自定义 SessionProjection code-review-summary 正常折叠', async () => {
    const dsh = await bootTestDsh()
    dsh.useExtension(createCodeReviewPlugin())

    const res = await dsh.runPrompt('请 review 并记录审查发现')
    const summary = res.projections.values['code-review-summary'] as {
      totalEventsScanned: number
      totalFindings: number
    }
    expect(summary).toBeDefined()
    expect(summary.totalEventsScanned).toBeGreaterThanOrEqual(2)
    expect(summary.totalFindings).toBeGreaterThanOrEqual(1)
  })

  it('8. code-review-plugin 扩展点 4 & 5：SlotRegistry 面板与 TypertRegistry lookup', async () => {
    const dsh = await bootTestDsh()
    dsh.useExtension(createCodeReviewPlugin())

    await dsh.runPrompt('请审查代码')
    const panels = dsh.slots.resolve<{ panelId: string; getCount: () => number }>('studio.panels', 'root')
    expect(panels.some((p) => p.value.panelId === 'review-findings-panel')).toBe(true)

    expect(dsh.typertRegistry.hasDeclaration('review.listFindings')).toBe(true)
    const findings = dsh.typertRegistry.resolveLookup('review.listFindings') as ReviewFinding[]
    expect(findings.length).toBe(1)
    expect(findings[0]?.source).toBe('tool')
  })

  it('9. code-review-plugin 扩展点 6：/review 斜杠命令与 GitHub PR Webhook', async () => {
    const dsh = await bootTestDsh()
    dsh.useExtension(createCodeReviewPlugin())

    const slash = await dsh.executeSlashCommand('/review packages/core/index.ts')
    expect(slash.handled).toBe(true)
    expect(slash.output).toContain('packages/core/index.ts')

    const matched = dsh.webhooks.dispatch({
      id: 'gh-test-1',
      provider: 'github',
      event: 'pull_request',
      receivedAt: Date.now(),
      headers: { 'x-github-event': 'pull_request' },
      payload: { action: 'synchronize', pull_request: { number: 99, title: 'fix: leak guard' } },
    })
    expect(matched).toBe(1)
    await new Promise((r) => setTimeout(r, 25))

    const findings = dsh.typertRegistry.resolveLookup('review.listFindings') as ReviewFinding[]
    expect(findings.some((f) => f.source === 'slash-command')).toBe(true)
    expect(findings.some((f) => f.source === 'webhook' && f.file === 'PR#99')).toBe(true)
  })

  it('10. Web Studio HTTP 接口：HTML、POST /api/chat、GET /api/state 与 GET /api/trace', async () => {
    const dsh = await bootTestDsh()
    dsh.useExtension(createCodeReviewPlugin())
    const web = await dsh.startWebServer(0)

    const htmlRes = await fetch(web.url)
    expect(htmlRes.status).toBe(200)
    const html = await htmlRes.text()
    expect(html).toContain('ui-chat')
    expect(html).toContain('ui-trajectory')

    const chatRes = await fetch(`${web.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '请执行 ts 类型诊断' }),
    })
    expect(chatRes.status).toBe(200)
    const chatJson = (await chatRes.json()) as { reply: string; unreadCount: number }
    expect(chatJson.reply).toContain('ts_diagnostics')
    expect(chatJson.unreadCount).toBe(1)

    const stateRes = await fetch(`${web.url}/api/state`)
    expect(stateRes.status).toBe(200)
    const stateJson = (await stateRes.json()) as {
      chatView: { surface: string }
      trajectoryView: { surface: string }
      slots: Record<string, unknown[]>
      projections: { values: Record<string, unknown> }
      unreadCount: number
    }
    expect(stateJson.chatView.surface).toBe('ui-chat')
    expect(stateJson.trajectoryView.surface).toBe('ui-trajectory')
    expect(stateJson.slots['studio.panels']?.length).toBe(1)
    expect(stateJson.projections.values['session-stats']).toBeDefined()
    expect(stateJson.unreadCount).toBe(1)

    const traceRes = await fetch(`${web.url}/api/trace`)
    expect(traceRes.status).toBe(200)
    const traceJson = (await traceRes.json()) as { trace: Array<{ layer: string }> }
    expect(traceJson.trace.length).toBeGreaterThanOrEqual(8)
  })

  it('11. dumpConfig() 与 CLI 参数解析支持多 Profile 与 YAML patch 分层覆盖', async () => {
    const parsed = parseCliArgs([
      '--profile',
      'sdk-minimal',
      '--patch',
      'custom.patch.yml',
      '--dump-config',
      '--with-review-plugin',
    ])
    expect(parsed.profile).toBe('sdk-minimal')
    expect(parsed.patchFile).toBe('custom.patch.yml')
    expect(parsed.dumpConfig).toBe(true)
    expect(parsed.withReviewPlugin).toBe(true)

    const dsh = await bootTestDsh({
      profile: 'sdk-minimal',
      patchYaml: `
settings:
  model: deepseek-reasoner
  maxTurns: 42
`,
    })
    const dumped = JSON.parse(dsh.dumpConfig()) as {
      profile: string
      settings: Record<string, unknown>
      traces: Array<{ layer: string }>
    }
    expect(dumped.profile).toBe('sdk-minimal')
    expect(dumped.settings['model']).toBe('deepseek-reasoner')
    expect(dumped.settings['maxTurns']).toBe(42)
    expect(dumped.traces.some((t) => t.layer === 'cordis.patch.yml')).toBe(true)
  })

  it('12. 卸载扩展插件时必须干净回收工具、插槽、命令与 Typert resolver', async () => {
    const dsh = await bootTestDsh()
    const disposePlugin = dsh.useExtension(createCodeReviewPlugin())

    expect(dsh.slashCommands.has('review')).toBe(true)
    expect(dsh.slots.resolve('studio.panels', 'root').length).toBe(1)
    expect(dsh.typertRegistry.hasResolver('review.listFindings')).toBe(true)

    disposePlugin()

    expect(dsh.slashCommands.has('review')).toBe(false)
    expect(dsh.slots.resolve('studio.panels', 'root').length).toBe(0)
    // Typert 约定：卸载 resolver 保留 declaration
    expect(dsh.typertRegistry.hasDeclaration('review.listFindings')).toBe(true)
    expect(dsh.typertRegistry.hasResolver('review.listFindings')).toBe(false)
    expect(dsh.ctx.getService<ToolRegistry>('tools').listSchemas('root').some((s) => s.name === 'record_review_finding')).toBe(false)
  })
})
