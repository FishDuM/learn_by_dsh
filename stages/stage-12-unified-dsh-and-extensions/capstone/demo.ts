/**
 * 阶段 12 大作业：12 层端到端统一演示脚本（demo.ts）
 *
 * 完整演示：
 * 1. 一个 `MiniContext` 根宿主串联 Stages 1–11 全部核心子系统；
 * 2. AgentLoop 内真实调用 Stage 10 `ts_diagnostics` 与 `run_shell`；
 * 3. 零内核修改挂载 `code-review-plugin`，一次验证全部 6 个官方扩展点；
 * 4. gzip 会话落盘（`session.v2.jsonl.gz`）与只读重新加载核验；
 * 5. 启动纸墨风 Web Studio 并请求 `GET /api/state`、`GET /api/trace`、`POST /api/chat`；
 * 6. 干净调用 `dispose()` 释放所有句柄。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createCodeReviewPlugin } from './plugins/code-review-plugin.ts'
import { createUnifiedDsh } from './unified-runtime.ts'

async function main(): Promise<void> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'my-dsh-stage12-demo-'))
  const workspaceDir = path.join(tempRoot, 'workspace')
  const persistDir = path.join(tempRoot, 'sessions')
  fs.mkdirSync(workspaceDir, { recursive: true })
  fs.writeFileSync(path.join(workspaceDir, 'demo.ts'), 'export const value: number = 42\n', 'utf8')
  fs.writeFileSync(path.join(workspaceDir, '.env'), 'SECRET_TOKEN=never-leak-me\n', 'utf8')

  const dsh = await createUnifiedDsh({
    profile: 'web',
    workspaceDir,
    persistDir,
    sessionId: 'demo-unified',
    patchYaml: `
settings:
  demoLabel: stage-12-unified
  strictMode: true
`,
  })

  try {
    console.log('=== 1. 统一运行时启动成功 ===')
    console.log(`Profile: ${dsh.profile} | 已注册核心服务: ${dsh.ctx.listServices().length} 个`)
    console.log(`配置覆盖 demoLabel = ${String(dsh.composedConfig.settings['demoLabel'])}`)

    // 挂载全栈零内核修改的第三方插件（6 个扩展点）
    dsh.useExtension(createCodeReviewPlugin())

    // 2. 跑通 Stage 10 真实 TS 诊断工具
    const tsRes = await dsh.runPrompt('请帮我运行 ts 类型诊断检查')
    console.log('\n=== 2. AgentLoop 调用 Stage 10 ts_diagnostics ===')
    console.log(`回复: ${tsRes.reply}`)
    console.log(`Chat 气泡数: ${tsRes.chatView.messageCount} | Trajectory 步骤数: ${tsRes.trajectoryView.steps.length}`)

    // 3. 跑通 Stage 10 Shell 执行
    const shRes = await dsh.runPrompt('请执行 shell 命令 echo ok')
    console.log('\n=== 3. AgentLoop 调用 Stage 10 run_shell ===')
    console.log(`回复: ${shRes.reply}`)

    // 4. 触发 code-review-plugin 的工具、系统提示词、投影、插槽、Typert lookup、斜杠命令与 Webhook
    const revRes = await dsh.runPrompt('请 review 当前变更并记录审查发现')
    const slashRes = await dsh.executeSlashCommand('/review src/auth.ts')
    dsh.webhooks.dispatch({
      id: 'demo-gh-1',
      provider: 'github',
      event: 'pull_request',
      receivedAt: Date.now(),
      headers: { 'x-github-event': 'pull_request' },
      payload: { action: 'opened', pull_request: { number: 42, title: 'feat: unify dsh runtime' } },
    })
    await new Promise((r) => setTimeout(r, 30))

    const findings = dsh.typertRegistry.resolveLookup('review.listFindings') as unknown[]
    console.log('\n=== 4. code-review-plugin 全部 6 个扩展点验证 ===')
    console.log(`审查回复: ${revRes.reply}`)
    console.log(`/review 输出: ${slashRes.output}`)
    console.log(`Typert review.listFindings 条数: ${findings.length}`)
    console.log(`Slot studio.panels 数量: ${dsh.slots.resolve('studio.panels', 'root').length}`)
    console.log(`Projection code-review-summary:`, dsh.getState().projections.values['code-review-summary'])

    // 5. 验证 gzip 磁盘持久化并重新加载
    const reloaded = await dsh.reloadPersistedSession()
    console.log('\n=== 5. gzip 会话持久化重加载核验 ===')
    console.log(`落盘路径: ${revRes.persistedPath}`)
    console.log(`文件存在: ${fs.existsSync(revRes.persistedPath)} | 重加载事件数: ${reloaded.length}`)

    // 6. 验证纸墨风 Web Studio HTTP API
    const web = await dsh.startWebServer(0)
    const stateRes = await fetch(`${web.url}/api/state`)
    const stateJson = (await stateRes.json()) as { unreadCount: number; traceCount: number }
    console.log('\n=== 6. Web Studio HTTP 接口核验 ===')
    console.log(`Web Studio URL: ${web.url}`)
    console.log(`/api/state -> unreadCount=${stateJson.unreadCount}, traceCount=${stateJson.traceCount}`)

    console.log('\n=== 12 层生命周期 Trace 摘要（最近 8 条）===')
    for (const ev of dsh.trace.slice(-8)) {
      console.log(`  [${String(ev.index).padStart(2, '0')}] ${ev.layer} :: ${ev.stage} -> ${ev.message}`)
    }
  } finally {
    await dsh.dispose()
    fs.rmSync(tempRoot, { recursive: true, force: true })
    console.log('\n=== 7. dispose() 已优雅释放全部句柄 ===')
  }
}

main().catch((err) => {
  console.error('[stage-12 demo error]', err)
  process.exit(1)
})
