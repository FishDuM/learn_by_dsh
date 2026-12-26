/**
 * 阶段 4 完整独立项目演示：Guarded Workspace Runner 全链路验收
 *
 * 运行方式：
 *   pnpm stage4:capstone
 *
 * 在临时隔离目录中串起本阶段全部核心机制：
 * 1. 并发安全只读 + 单调守卫拦截 .env + Read-Before-Edit 拦截盲改；
 * 2. 先读后改 + allow-session 审批缓存复用 + Compact Unified Diff；
 * 3. 超长输出自动触发 Spill 溢写 + read_spill 精准回读第 41 行；
 * 4. 子作用域 ToolRestriction 权限收敛与 Session 持久事件核验。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { Session } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createApprovalPolicyPlugin } from './approval-policy.ts'
import { createSpillPolicyPlugin, type SpillStoreService } from './spill-store.ts'
import { createToolRegistryPlugin, type ToolRegistry } from './tool-pipeline.ts'
import { createWorkspaceToolsPlugin } from './workspace-tools.ts'

/**
 * 执行阶段 4 综合验收演示，并在结束时自动清理临时工作区。
 */
async function main(): Promise<void> {
  // 1. 准备隔离临时工作区：写入 config.ts（供编辑测试）与 60 行 build.log（供 Spill 溢写测试）
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-dsh-s4-capstone-'))
  const spillDir = path.join(workDir, '.spills')
  fs.writeFileSync(path.join(workDir, 'config.ts'), 'export const timeout = 1000;\n', 'utf8')
  fs.writeFileSync(
    path.join(workDir, 'build.log'),
    // 在第 41 行（下标 40）埋入关键错误，验证 Spill 溢写不会像粗暴截断那样丢失中后段信息
    Array.from({ length: 60 }, (_, i) => `[${i + 1}] ${i === 40 ? 'FATAL: missing env VAR' : 'compiling module ok'}`).join('\n'),
    'utf8',
  )

  try {
    // 2. 组装插件内核并注入确定性的审批回调（自动返回 allow-session 以验证免重复弹窗）
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createSpillPolicyPlugin({ spillDir, maxInlineChars: 350, previewChars: 90 }))
    ctx.plugin(createWorkspaceToolsPlugin(workDir))
    ctx.plugin(
      createApprovalPolicyPlugin({
        riskyTools: ['ws_edit'],
        askHandler: async (env) => {
          console.log(`  🙋 [审批策略] 收到 "${env.name}" 请求 -> 自动决策：allow-session`)
          return 'allow-session' as const
        },
      }),
    )

    const tools = ctx.getService<ToolRegistry>('tools')
    const spills = ctx.getService<SpillStoreService>('spillStore')
    const session = new Session('stage4-runner-demo')

    // 3. 演示批次 1：
    //    - c1 (ws_list) 正常并发只读成功
    //    - c2 (ws_read .env) 被单调守卫直接拦截，错误码为 GUARD_DENIED
    //    - c3 (ws_edit config.ts) 经审批放行后，在工具内部被 Read-Before-Edit 拦截为 EXECUTION_ERROR
    console.log('=== 1. 并发只读 + 单调守卫拦截 .env + Read-Before-Edit 拦截盲改 ===')
    const batch1 = await tools.executeBatch({
      session,
      calls: [
        { type: 'tool-call', id: 'c1', name: 'ws_list', arguments: '{}' },
        { type: 'tool-call', id: 'c2', name: 'ws_read', arguments: '{"path":".env"}' },
        { type: 'tool-call', id: 'c3', name: 'ws_edit', arguments: '{"path":"config.ts","findText":"1000","replaceText":"5000"}' },
      ],
    })
    for (const r of batch1.results) {
      console.log(`  [${r.callId}:${r.toolName}] err=${r.isError} (${r.errorCode ?? 'ok'})`)
    }

    // 4. 演示批次 2：先 ws_read 记录 observedFiles，再 ws_edit 复用 allow-session（不再弹审批）并输出 Diff
    //    因为 ws_edit 标记为 isConcurrencySafe: false，调度器保证它等 ws_read 完成后才执行
    console.log('\n=== 2. 先读取 config.ts -> 编辑（复用 allow-session 免重复弹窗）-> 产出 Diff ===')
    const batch2 = await tools.executeBatch({
      session,
      calls: [
        { type: 'tool-call', id: 'c4', name: 'ws_read', arguments: '{"path":"config.ts"}' },
        { type: 'tool-call', id: 'c5', name: 'ws_edit', arguments: '{"path":"config.ts","findText":"1000","replaceText":"5000"}' },
      ],
    })
    console.log((batch2.results[1]?.content[0] as { text: string }).text)

    // 5. 演示批次 3：读取 60 行日志超过 maxInlineChars(350) 自动溢写，再用 read_spill 精准回读第 40~42 行
    console.log('\n=== 3. 读取超长 build.log 触发 Spill -> 用 read_spill 精准回读第 41 行 ===')
    await tools.executeBatch({
      session,
      calls: [{ type: 'tool-call', id: 'c6', name: 'ws_read', arguments: '{"path":"build.log","maxLines":100}' }],
    })
    const loc = spills.list()[0]!.locator
    const page = await tools.executeBatch({
      session,
      calls: [{ type: 'tool-call', id: 'c7', name: 'read_spill', arguments: JSON.stringify({ locator: loc, startLine: 40, maxLines: 3 }) }],
    })
    console.log((page.results[0]?.content[0] as { text: string }).text)

    // 6. 演示批次 4：子作用域仅允许继承只读工具（ws_edit 被隐藏），并打印 Session 记录的 tool/call + tool/result 总数
    //    本演示共发起 7 条工具调用，每条均成对写入 1 次 tool/call + 1 次 tool/result，因此事件数应为 14
    console.log('\n=== 4. 作用域权限过滤验证 & Session 事件数 ===')
    const sub = ctx.scope('readonly-sub')
    tools.restrict(sub.scopeId, { allow: ['ws_list', 'ws_read', 'ws_grep'] }, sub)
    console.log('  主作用域工具:', tools.listSchemas('root').map((s) => s.name))
    console.log('  只读子作用域工具:', tools.listSchemas(sub.scopeId).map((s) => s.name))
    console.log('  Session 持久记录事件数:', session.length)

    ctx.dispose()
  } finally {
    // 7. 清理临时目录，避免在系统 /tmp 中残留演示文件
    fs.rmSync(workDir, { recursive: true, force: true })
  }
}

main()
