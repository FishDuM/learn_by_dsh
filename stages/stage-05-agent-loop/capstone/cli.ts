/**
 * 阶段 5 完整独立项目：Mini-Claude-Code 交互式 CLI 编程助手
 *
 * 职责：
 * - 基于 `node:readline/promises` 构建轻量终端 REPL；
 * - 将 `agent/assistant-stream` 瞬态帧实时渲染为双色流（灰色思考链 + 正常正文）；
 * - 将高风险工具（如 `ws_edit`）的审批请求转为 `[y/a/n]` 交互确认；
 * - 提供 `/steer`、`/inject`、`/prompt`、`/log`、`/quit` 五个内省与控制命令。
 *
 * 运行方式：
 *   pnpm stage5:cli
 *   DEEPSEEK_API_KEY=sk-xxx pnpm stage5:cli
 */

import * as path from 'node:path'
import * as readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import type { StreamChunk } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import type { MiniAgent } from './agent-loop.ts'
import { createMiniClaudeCode } from './coding-agent.ts'

/**
 * CLI 主入口：装配应用 -> 订阅瞬态流与工具事件 -> 创建会话 Agent -> 运行 REPL 交互循环。
 */
async function main(): Promise<void> {
  // 1. 解析目标工作区目录（默认当前终端目录），并创建交互式 readline 接口
  const workspaceRoot = path.resolve(process.env.WORKSPACE_ROOT ?? process.cwd())
  const rl = readline.createInterface({ input, output })

  // 2. 构建 Mini-Claude-Code 应用实例，并注入交互式三态审批回调
  const app = createMiniClaudeCode({
    workspaceRoot,
    apiKey: process.env.DEEPSEEK_API_KEY,
    baseUrl: process.env.DEEPSEEK_BASE_URL,
    model: process.env.DEEPSEEK_MODEL,
    approvalHandler: async (env, reason) => {
      console.log(`\n\x1b[33m⚠️ 审批请求: 工具=${env.name} 参数=${JSON.stringify(env.arguments)} (${reason})\x1b[0m`)
      const ans = (await rl.question('   允许执行？[y]仅本次 / [a]本会话总是允许 / [n]拒绝 > ')).trim().toLowerCase()
      if (ans === 'a') return 'allow-session'
      if (ans === 'y') return 'allow-once'
      return 'deny'
    },
  })

  // 3. 订阅瞬态流事件：灰色输出思考过程（reasoning-delta），默认色输出正文（text-delta）
  app.ctx.on('agent/assistant-stream', (_agent: MiniAgent, frame: { type: string; chunk?: StreamChunk }) => {
    if (frame.type === 'chunk' && frame.chunk?.type === 'reasoning-delta') {
      process.stdout.write(`\x1b[90m${frame.chunk.text}\x1b[0m`)
    }
    if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta') {
      process.stdout.write(frame.chunk.text)
    }
    if (frame.type === 'end') {
      process.stdout.write('\n')
    }
  })

  // 4. 订阅工具结果事件，实时打印每个工具的完成状态或错误码
  app.ctx.on('tools/result', (out: { toolName: string; isError: boolean; errorCode?: string }) => {
    console.log(`\x1b[36m  🔧 [${out.toolName}] ${out.isError ? `❌ ${out.errorCode}` : '✅ 完成'}\x1b[0m`)
  })

  // 5. 创建默认会话 Agent 并打印启动横幅与可用命令提示
  const handle = await app.createSessionAgent('coder-cli')
  console.log('======================================================')
  console.log(`💻 Mini-Claude-Code (${app.provider}/${app.model})`)
  console.log(`   工作区: ${workspaceRoot}`)
  console.log('命令: /steer <纠偏>  /inject <背景>  /prompt  /log  /quit')
  console.log('======================================================\n')

  // 6. REPL 主循环：在 finally 中确保关闭 readline 并优雅销毁整个应用
  try {
    while (true) {
      const line = (await rl.question('\x1b[32mcoder > \x1b[0m')).trim()
      if (!line) continue
      if (line === '/quit' || line === '/exit') break

      // 6a. /steer：进入 nextStep 队列并唤醒 Agent（纠偏指令）
      if (line.startsWith('/steer ')) {
        handle.agent.steer(line.slice(7).trim())
        await handle.agent.whenIdle()
        continue
      }
      // 6b. /inject：进入 nextStep 队列但不唤醒空闲 Agent（静默背景上下文）
      if (line.startsWith('/inject ')) {
        handle.agent.inject(line.slice(8).trim())
        console.log('ℹ️ 已静默注入背景上下文（等待下次唤醒一并发送）。')
        continue
      }
      // 6c. /prompt：即时查看 KV-Cache 友好的静态 System Prompt 与动态 Runtime Context 拆分结果
      if (line === '/prompt') {
        const asm = app.systemPrompt.assemble({
          scopeId: handle.agent.ctx.scopeId,
          variables: { cwd: workspaceRoot, provider: app.provider, model: app.model },
        })
        console.log('--- 静态 System Prompt ---\n' + asm.systemText)
        console.log('--- 动态 Runtime Context ---\n' + asm.runtimeContextText)
        continue
      }
      // 6d. /log：按 seq 顺序打印当前 Session 的全部不可变事件类型轨迹
      if (line === '/log') {
        for (const ev of handle.agent.session.events()) {
          console.log(`  seq=${ev.seq} [${ev.type}]`)
        }
        continue
      }

      // 6e. 普通输入：作为 followup 排入 nextTurn 并等待本次驱动彻底进入 idle
      handle.agent.followup(line)
      await handle.agent.whenIdle()
    }
  } finally {
    rl.close()
    await app.dispose()
  }
}

// 仅当本文件被直接作为入口执行时才启动 REPL，避免被导入时误触发
const isEntrypoint = process.argv[1]?.endsWith('cli.ts')
if (isEntrypoint) {
  void main()
}
