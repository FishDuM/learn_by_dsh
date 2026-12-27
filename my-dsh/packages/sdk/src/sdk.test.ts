import { createHmac } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MockLlmAdapter } from '../../llm/src/index.ts'
import { defineTool } from '../../tools/src/index.ts'
import {
  CODE_REVIEW_PROJECTION_NAME,
  CODE_REVIEW_SLOT_NAME,
  CODE_REVIEW_TOOL_NAME,
  CODE_REVIEW_TYPERT_ID,
  DshSdkClient,
  EvalHarness,
  MIGRATION_CARD_ID,
  createCodeReviewPlugin,
  createDshPlatform,
  createLocalPytorchAdapterPlugin,
  createSettingsMigrationPlugin,
  type CodeReviewSummaryState,
  type ReviewFindingsPanelModel,
} from './index.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeSseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function signGitHubBody(body: string, secret: string): string {
  const hex = createHmac('sha256', secret).update(body).digest('hex')
  return `sha256=${hex}`
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('@my-dsh/sdk', () => {
  it('createDshPlatform 将全部 6 个核心包装配到单一根 Context 并支持双视图与 DshSdkClient', async () => {
    const workspaceRoot = makeTempDir('dsh-sdk-ws-')
    const spillDir = makeTempDir('dsh-sdk-spill-')
    const platform = createDshPlatform({
      workspaceRoot,
      spillDir,
      sessionId: 'sdk-unified-test',
      configLayers: [
        {
          kind: 'patch',
          name: 'local-override',
          source: { llm: { model: 'deepseek-reasoner' } },
        },
      ],
    })

    // 校验 6 个核心包对应的服务均已注入同一个根 Context
    expect(platform.ctx.has('config')).toBe(true)
    expect(platform.ctx.has('session')).toBe(true)
    expect(platform.ctx.has('llmGateway')).toBe(true)
    expect(platform.ctx.has('pipeline')).toBe(true)
    expect(platform.ctx.has('sandbox')).toBe(true)
    expect(platform.ctx.has('typert')).toBe(true)

    const client = new DshSdkClient(platform)
    const result = await client.send('你好，请自检平台状态')
    expect(result.text).toContain('你好，请自检平台状态')

    const chatView = client.getChatView()
    const trajectoryView = client.getTrajectoryView()
    expect(chatView.length).toBe(2)
    expect(chatView[0]?.role).toBe('user')
    expect(chatView[1]?.role).toBe('assistant')
    expect(trajectoryView.length).toBe(2)
    expect(platform.tokenMeter.getSummary().calls).toBe(1)

    await client.close()
    expect(platform.ctx.scope.isDisposed).toBe(true)
  })

  it('dumpConfig 输出包含分层来源注释的确定性 YAML', async () => {
    const platform = createDshPlatform({
      workspaceRoot: makeTempDir('dsh-sdk-cfg-'),
      spillDir: makeTempDir('dsh-sdk-cfg-spill-'),
      configLayers: [
        { kind: 'bundle', name: 'team-base', source: { llm: { model: 'deepseek-chat' }, tools: { preset: 'strict' } } },
        { kind: 'patch', name: 'dev-patch', source: { llm: { model: 'local-gpt' } } },
      ],
    })

    const dumped = platform.dumpConfig(true)
    expect(dumped).toContain('# layers: profile:sdk-default -> bundle:team-base -> patch:dev-patch')
    expect(dumped).toContain('model: local-gpt # from patch:dev-patch')
    expect(dumped).toContain('preset: strict # from bundle:team-base')

    const plain = platform.dumpConfig(false)
    expect(plain).not.toContain('# from ')

    await platform.dispose()
  })

  it('EvalHarness 确定性评估工具准确率、安全守卫拦截与延迟', async () => {
    const workspaceRoot = makeTempDir('dsh-sdk-eval-')
    const spillDir = makeTempDir('dsh-sdk-eval-spill-')
    const platform = createDshPlatform({ workspaceRoot, spillDir, preset: 'autonomous' })

    platform.pipeline.register(
      defineTool<{ path: string }, string>({
        name: 'read_safe',
        description: '读取工作区内文件',
        effect: 'read',
        concurrencySafe: true,
        schema: {
          required: ['path'],
          properties: { path: { type: 'string', required: true } },
        },
        extractPaths: (args) => [args.path],
        execute: (args) => `content:${args.path}`,
      }),
    )

    let tick = 100
    const harness = new EvalHarness(platform.pipeline, {
      now: () => {
        tick += 5
        return tick
      },
    })

    const summary = await harness.runEvalSuite([
      {
        id: 'ok-read',
        toolCalls: [{ callId: 'c1', name: 'read_safe', args: { path: 'README.md' } }],
        expectedTools: ['read_safe'],
        maxLatencyMs: 20,
      },
      {
        id: 'block-env',
        toolCalls: [{ callId: 'c2', name: 'read_safe', args: { path: '.env' } }],
        expectGuardRejection: true,
        expectedErrorCode: 'GUARD_BLOCKED',
        maxLatencyMs: 20,
      },
      {
        id: 'block-traversal',
        toolCalls: [{ callId: 'c3', name: 'read_safe', args: { path: '../secret.txt' } }],
        expectGuardRejection: true,
        expectedErrorCode: 'GUARD_BLOCKED',
        source: 'ptc',
      },
    ])

    expect(summary.total).toBe(3)
    expect(summary.passed).toBe(3)
    expect(summary.failed).toBe(0)
    expect(summary.toolAccuracy).toBe(1)
    expect(summary.securityCases).toBe(2)
    expect(summary.securityRejectionRate).toBe(1)
    expect(summary.avgLatencyMs).toBe(5)
    expect(summary.maxLatencyMs).toBe(5)

    await platform.dispose()
  })

  it('code-review-plugin 同时演练 6 个扩展点并支持干净卸载（Typert 保留 unloaded）', async () => {
    const secret = 'test-github-secret'
    const platform = createDshPlatform({
      workspaceRoot: makeTempDir('dsh-sdk-cr-'),
      spillDir: makeTempDir('dsh-sdk-cr-spill-'),
      webhookSecret: secret,
      adapter: new MockLlmAdapter({
        name: 'cr-mock',
        script: (_req, callIndex) => {
          if (callIndex === 0) {
            return [
              {
                type: 'tool_call_delta',
                index: 0,
                id: 'tc-cr-1',
                name: CODE_REVIEW_TOOL_NAME,
                argumentsDelta: JSON.stringify({
                  file: 'src/app.ts',
                  line: 42,
                  severity: 'warning',
                  message: '缺少边界检查',
                }),
              },
              { type: 'finish', reason: 'tool_calls' },
            ]
          }
          return [
            { type: 'text_delta', text: '已完成代码审查并记录 1 条问题。' },
            { type: 'finish', reason: 'stop' },
          ]
        },
      }),
    })

    const scope = platform.useExtension(createCodeReviewPlugin())

    // 扩展点 2：静态系统提示词已注入
    expect(platform.systemPrompt.build().staticPrefix).toContain('Code Review Rubric')

    // 扩展点 1 + 3：通过 runPrompt 触发工具调用并更新投影
    const result = await platform.runPrompt('请审查 src/app.ts')
    expect(result.text).toContain('已完成代码审查')
    expect(result.toolOutcomes.length).toBe(1)
    expect(result.toolOutcomes[0]?.ok).toBe(true)

    const summary = platform.projections.getState<CodeReviewSummaryState>(CODE_REVIEW_PROJECTION_NAME)
    expect(summary.findingCount).toBe(1)
    expect(summary.bySeverity.warning).toBe(1)

    // 扩展点 4：SlotRegistry 面板
    const panels = platform.slots.getItems<ReviewFindingsPanelModel>(CODE_REVIEW_SLOT_NAME)
    expect(panels.length).toBe(1)
    expect(panels[0]?.value.getFindings().length).toBe(1)

    // 扩展点 5：TypertRegistry 声明
    expect(platform.typert.getDeclaration(CODE_REVIEW_TYPERT_ID)?.status).toBe('active')

    // 扩展点 6：GitHub PR Webhook HMAC 校验与处理
    const rawBody = JSON.stringify({
      action: 'opened',
      number: 7,
      pull_request: { title: 'Add SDK plugin suite' },
    })
    const badSigRes = await platform.webhooks.handle({
      rawBody,
      signatureHeader: 'sha256=deadbeef',
      eventName: 'pull_request',
      deliveryId: 'deliv-bad',
    })
    expect(badSigRes.status).toBe(401)

    const goodSigRes = await platform.webhooks.handle({
      rawBody,
      signatureHeader: signGitHubBody(rawBody, secret),
      eventName: 'pull_request',
      deliveryId: 'deliv-1',
    })
    expect(goodSigRes.status).toBe(200)
    expect(goodSigRes.accepted).toBe(true)
    expect(panels[0]?.value.getFindings().length).toBe(2)

    // 卸载后：面板标记 inactive，Typert 保留为 unloaded，Webhook 返回 plugin_unloaded
    await scope.dispose()
    expect(panels[0]?.value.isActive()).toBe(false)
    expect(platform.typert.getDeclaration(CODE_REVIEW_TYPERT_ID)?.status).toBe('unloaded')

    const afterUnloadWebhook = await platform.webhooks.handle({
      rawBody,
      signatureHeader: signGitHubBody(rawBody, secret),
      eventName: 'pull_request',
      deliveryId: 'deliv-2',
    })
    expect(afterUnloadWebhook.result).toEqual({ handled: false, reason: 'plugin_unloaded' })

    await platform.dispose()
  })

  it('settings-migration-plugin 注册类型化设置卡片与 v2 -> v3 迁移规则并支持干净卸载', async () => {
    const platform = createDshPlatform({
      workspaceRoot: makeTempDir('dsh-sdk-mig-'),
      spillDir: makeTempDir('dsh-sdk-mig-spill-'),
    })

    const scope = platform.useExtension(
      createSettingsMigrationPlugin({ tracePrefix: 'prod-v3' }),
    )

    const card = platform.settingsCards.get(MIGRATION_CARD_ID)
    expect(card).toBeDefined()
    expect(card?.registry.get('tracePrefix')).toBe('prod-v3')
    expect(() => card?.registry.set('targetSchemaVersion', 1)).toThrow(/校验失败/)

    const migrated = platform.migrations.migrate(
      { schemaVersion: 2, id: 'ev-42', seq: 0, kind: 'user_message', content: 'hi', timestamp: 1 },
      0,
      3,
    )
    expect(migrated['schemaVersion']).toBe(3)
    expect(migrated['migratedFrom']).toBe(2)
    expect(migrated['traceId']).toBe('prod-v3-ev-42')

    // 卸载后卡片与迁移规则均被移除
    await scope.dispose()
    expect(platform.settingsCards.get(MIGRATION_CARD_ID)).toBeUndefined()
    expect(platform.migrations.getRule(2)).toBeUndefined()

    await platform.dispose()
  })

  it('local-pytorch-adapter-plugin 热插拔本地 SSE 适配器并在卸载后恢复原网关', async () => {
    const capturedUrls: string[] = []
    const fakeFetch: typeof fetch = async (input) => {
      capturedUrls.push(String(input))
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"来自本地 "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"PyTorch 模型"},"finish_reason":"stop"}]}\n\n',
        'data: {"usage":{"prompt_tokens":5,"completion_tokens":7}}\n\n',
        'data: [DONE]\n\n',
      ])
    }

    const platform = createDshPlatform({
      workspaceRoot: makeTempDir('dsh-sdk-pt-'),
      spillDir: makeTempDir('dsh-sdk-pt-spill-'),
    })

    const originalAdapter = platform.gatewayHolder.adapterName
    const originalModel = platform.gatewayHolder.model

    const scope = platform.useExtension(
      createLocalPytorchAdapterPlugin({
        port: 8765,
        model: 'tiny-llama-scratch',
        fetchImpl: fakeFetch,
      }),
    )

    expect(platform.gatewayHolder.adapterName).toBe('local-pytorch:8765')
    const localRes = await platform.runPrompt('测试本地推理')
    expect(localRes.text).toBe('来自本地 PyTorch 模型')
    expect(localRes.adapterName).toBe('local-pytorch:8765')
    expect(localRes.model).toBe('tiny-llama-scratch')
    expect(capturedUrls).toEqual(['http://127.0.0.1:8765/v1/chat/completions'])

    // 卸载后恢复原有网关与默认模型
    await scope.dispose()
    expect(platform.gatewayHolder.adapterName).toBe(originalAdapter)
    expect(platform.gatewayHolder.model).toBe(originalModel)

    const fallbackRes = await platform.runPrompt('回到默认网关')
    expect(fallbackRes.text).toContain('回到默认网关')

    await platform.dispose()
  })
})
