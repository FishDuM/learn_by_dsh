/**
 * 阶段 6 完整独立项目：DSH-Ext Workbench 交互式终端 CLI
 *
 * 运行方式：
 *   pnpm stage6:cli
 *   DEEPSEEK_API_KEY=sk-xxx pnpm stage6:cli
 *
 * 支持内置诊断斜杠命令：
 * - `/skills`: 查看已合并排序的技能摘要清单（不含正文）
 * - `/mcp`: 查看活跃 MCP 连接及其桥接出的本地工具名
 * - `/tools`: 查看当前作用域内 `ctx.tools` 暴露的全部工具 Schema
 * - `/ptc <JS代码>`: 直接在隔离沙箱中执行一段异步 JS（调试 `tools.*` 绑定）
 */

import * as path from 'node:path'
import * as readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import type { StreamChunk } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import type { MiniAgent } from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import { createDshExtWorkbench } from './workbench.ts'

/**
 * CLI 主循环：装配工作台、挂载流式打印监听器、并持续读取用户输入分发至斜杠命令或 Agent 对话。
 */
async function main(): Promise<void> {
  // 1. 从环境变量解析工作区路径与可选 MCP/LLM 配置
  const workspaceRoot = path.resolve(process.env.WORKSPACE_ROOT ?? process.cwd())
  const rl = readline.createInterface({ input, output })

  const app = await createDshExtWorkbench({
    workspaceRoot,
    mcpMode: (process.env.MCP_MODE as 'stdio' | 'loopback' | 'none') ?? 'stdio',
    apiKey: process.env.DEEPSEEK_API_KEY,
    baseUrl: process.env.DEEPSEEK_BASE_URL,
    model: process.env.DEEPSEEK_MODEL,
  })

  // 2. 订阅助手流式文本增量与工具执行状态，实时反馈到终端
  app.ctx.on('agent/assistant-stream', (_agent: MiniAgent, frame: { type: string; chunk?: StreamChunk }) => {
    if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta') {
      process.stdout.write(frame.chunk.text)
    }
    if (frame.type === 'end') process.stdout.write('\n')
  })
  app.ctx.on('tools/result', (out: { toolName: string; isError: boolean; errorCode?: string }) => {
    console.log(`\x1b[36m  🔧 [${out.toolName}] ${out.isError ? `❌ ${out.errorCode}` : '✅ 完成'}\x1b[0m`)
  })

  // 3. 创建交互会话并打印启动横幅
  const handle = await app.createAgent('workbench-cli')
  console.log('======================================================')
  console.log(`🧩 DSH-Ext Workbench (${app.provider}/${app.model})`)
  console.log('命令: /skills  /mcp  /tools  /ptc <JS代码>  /quit')
  console.log('======================================================\n')

  try {
    // 4. 进入交互 REPL 循环：斜杠命令直接查询服务，普通文本驱动 ReAct Agent 回合
    while (true) {
      const line = (await rl.question('\x1b[32mext > \x1b[0m')).trim()
      if (!line) continue
      if (line === '/quit' || line === '/exit') break

      // 内置命令 1：实时检查合并裁决后的生效技能目录（含 rank 与来源标签）
      if (line === '/skills') {
        const list = await app.skills.list({ scopeId: 'root' })
        for (const s of list) console.log(`  - ${s.name} [rank=${s.rank}, ${s.source}]: ${s.description}`)
        continue
      }
      // 内置命令 2：查看当前活跃的 MCP 连接及命名空间前缀化后的远端工具清单
      if (line === '/mcp') {
        for (const c of app.mcp.listConnections()) {
          console.log(`  - ${c.serverId} (${c.serverName}, v${c.protocolVersion}): ${c.toolNames.join(', ')}`)
        }
        continue
      }
      // 内置命令 3：检查 Stage 4 `ctx.tools` 中对模型与沙箱同时可见的全量工具名
      if (line === '/tools') {
        console.log(' ', app.tools.listSchemas('root').map((t) => t.name).join(', '))
        continue
      }
      // 内置命令 4：像 REPL 一样直接执行一段隔离 JS，调试 `tools.*` 绑定与错误数据字段
      if (line.startsWith('/ptc ')) {
        // 直接把用户输入交给 PTC 运行时，返回的 `PtcRunResult`（含 error 数据字段）格式化打印
        const code = line.slice(5)
        const res = await app.ptcRuntime.run({ program: code, scopeId: 'root' })
        console.log(JSON.stringify(res, null, 2))
        continue
      }

      // 投递用户消息并等待本轮 Agent 空闲（所有工具调用与流式输出结束）
      handle.agent.followup(line)
      await handle.agent.whenIdle()
    }
  } finally {
    // 5. 确保退出时关闭 readline 句柄并优雅回收 MCP 子进程与上下文
    rl.close()
    await app.dispose()
  }
}

// 仅在作为直接 CLI 入口运行时启动交互循环，便于其他模块安全导入
const isEntrypoint = process.argv[1]?.endsWith('cli.ts')
if (isEntrypoint) {
  void main()
}
