/**
 * 阶段 4 完整独立项目：Guarded Workspace Runner 交互式终端
 *
 * 运行方式：
 *   pnpm stage4:cli
 *
 * 演示如何将 4 个可插拔模块（工具注册表、Spill 溢写策略、工作区工具、交互审批策略）
 * 组装成一个可直接在终端手动调试的受守卫工具执行器。
 */

import * as path from 'node:path'
import * as readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createApprovalPolicyPlugin } from './approval-policy.ts'
import { createSpillPolicyPlugin, type SpillStoreService } from './spill-store.ts'
import { createToolRegistryPlugin, type ToolRegistry } from './tool-pipeline.ts'
import { createWorkspaceToolsPlugin } from './workspace-tools.ts'

/**
 * 启动 Guarded Workspace Runner 的交互式 REPL 循环。
 *
 * 内部步骤：
 * 1. 解析工作区根目录与 Spill 落盘目录，并创建异步 readline 界面；
 * 2. 按依赖顺序挂载 4 个核心插件（registry -> spill -> workspace -> approval）；
 * 3. 持续解析 `/tools`、`/spills`、`/call` 与 `/quit` 指令并调用 `ctx.tools.executeBatch()`；
 * 4. 在 `finally` 中确保关闭输入流并销毁根上下文，释放所有注册资源。
 */
async function main(): Promise<void> {
  // 1. 解析目标工作区（支持通过 WORKSPACE_ROOT 环境变量覆盖）与 Spill 存储目录
  const workspaceRoot = path.resolve(process.env.WORKSPACE_ROOT ?? process.cwd())
  const spillDir = path.resolve('.mini-dsh-data/spills')
  const rl = readline.createInterface({ input, output })

  // 2. 构建插件内核并依次挂载工具注册表、Spill 策略、工作区工具与审批策略
  const ctx = new MiniContext('guarded-runner')
  ctx.plugin(createToolRegistryPlugin())
  ctx.plugin(createSpillPolicyPlugin({ spillDir, maxInlineChars: 1200, previewChars: 200 }))
  ctx.plugin(createWorkspaceToolsPlugin(workspaceRoot))
  ctx.plugin(
    createApprovalPolicyPlugin({
      // 仅把具有文件写入副作用的 ws_edit 设为需要人工审批的高风险工具
      riskyTools: ['ws_edit'],
      // 将终端 y / a / n 键映射为 allow-once / allow-session / deny 三态决策
      askHandler: async (env, reason) => {
        console.log(`\n\x1b[33m⚠️ 审批请求: 工具=${env.name} 参数=${JSON.stringify(env.arguments)} 原因=${reason}\x1b[0m`)
        const ans = (await rl.question('   允许执行？[y]仅本次 / [a]本会话总是允许 / [n]拒绝 > ')).trim().toLowerCase()
        if (ans === 'a') return 'allow-session'
        if (ans === 'y') return 'allow-once'
        return 'deny'
      },
    }),
  )

  const tools = ctx.getService<ToolRegistry>('tools')
  const spills = ctx.getService<SpillStoreService>('spillStore')

  console.log('======================================================')
  console.log('🛡️ Guarded Workspace Runner 交互式工具执行器')
  console.log(`   工作区: ${workspaceRoot}`)
  console.log('可用命令: /tools  /spills  /call <工具名> <JSON参数>  /quit')
  console.log('======================================================\n')

  try {
    // 3. REPL 命令分发循环
    while (true) {
      const line = (await rl.question('runner > ')).trim()
      if (!line) continue
      if (line === '/quit' || line === '/exit') break

      // 3.1 /tools：列出经 projectToolSchema() 投影后的面向模型工具清单
      if (line === '/tools') {
        for (const s of tools.listSchemas()) {
          console.log(`  - ${s.name}: ${s.description}`)
        }
        continue
      }
      // 3.2 /spills：查看当前已溢写落盘的记录摘要（仅暴露不透明 locator）
      if (line === '/spills') {
        const list = spills.list()
        console.log(list.length > 0 ? list : '(暂无 Spill 溢写文件)')
        continue
      }
      // 3.3 /call <工具名> <JSON参数>：构造单条 tool-call 走完整 6 步受守卫流水线执行
      if (line.startsWith('/call ')) {
        const rest = line.slice(6).trim()
        const spaceIdx = rest.indexOf(' ')
        const name = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)
        const rawArgs = spaceIdx === -1 ? '{}' : rest.slice(spaceIdx + 1).trim()
        const res = await tools.executeBatch({
          calls: [{ type: 'tool-call', id: `cli_${Date.now()}`, name, arguments: rawArgs }],
        })
        const out = res.results[0]!
        console.log(out.isError ? `\x1b[31m${(out.content[0] as { text: string }).text}\x1b[0m` : (out.content[0] as { text: string }).text)
        continue
      }
      console.log('提示：示例 `/call ws_list {}` 或 `/call ws_read {"path":"package.json"}`')
    }
  } finally {
    // 4. 无论正常退出还是异常中断，都关闭 readline 并销毁插件作用域
    rl.close()
    ctx.dispose()
  }
}

// 仅作为脚本入口直接运行时才启动交互终端，便于其他模块安全导入
const isEntrypoint = process.argv[1]?.endsWith('cli.ts')
if (isEntrypoint) {
  void main()
}
