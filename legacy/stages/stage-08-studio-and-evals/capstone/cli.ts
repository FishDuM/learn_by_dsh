/**
 * 阶段 8 完整独立项目：统一 mini-dsh CLI 终端（与 Web Studio 共享同一个 StudioHost 内核！）
 *
 * 运行方式：
 *   pnpm mini-dsh
 *   pnpm stage8:cli
 *   DEEPSEEK_API_KEY=sk-xxx pnpm mini-dsh
 *
 * 设计要点：
 * - CLI 本身不包含任何 Agent 循环、工具注册或安全守卫逻辑；
 * - 它只是 `StudioHost` 的一个终端壳：通过 `subscribeFollow()` 消费流式输出与审批请求，
 *   并通过 `sendPrompt()` / `resolveApproval()` / `forkSession()` 向统一宿主发指令。
 */

import * as path from 'node:path'
import * as readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { createMiniDshStudio } from './studio-host.ts'

/**
 * 启动交互式 `mini-dsh` CLI REPL 循环。
 *
 * 完整生命周期：装配 `profile: 'cli'` 的宿主 -> 创建主会话 -> 订阅流与审批 -> 进入命令循环 -> `finally` 回收资源。
 */
async function main(): Promise<void> {
  // 1. 解析工作区根目录（允许通过 WORKSPACE_ROOT 覆盖），并初始化 Promise 化终端输入输出接口。
  const workspaceRoot = path.resolve(process.env.WORKSPACE_ROOT ?? process.cwd())
  const rl = readline.createInterface({ input, output })

  // 2. 装配与 Web Studio 完全一致的 StudioHost；仅将 profile 设为 'cli' 且开启交互式人工审批（autoApprove: false）。
  const host = await createMiniDshStudio({
    workspaceRoot,
    profile: 'cli',
    autoApprove: false,
    enableLoopbackMcp: true,
    apiKey: process.env.DEEPSEEK_API_KEY,
    baseUrl: process.env.DEEPSEEK_BASE_URL,
    model: process.env.DEEPSEEK_MODEL,
  })

  // 3. 创建主会话，拿到供后续指令投递与事件订阅使用的 sessionId。
  const handle = await host.createSession('cli-main')
  const sessionId = handle.agent.id

  // 4. 订阅同一套 Session-Follow 协议：实时打印瞬态文本分块，并在风险工具挂起时弹出终端审批提示。
  //    注意：此处只消费 live-chunk 的 text-delta 实现打字机流式输出，避免在 live-end 后重复打印完整消息。
  host.subscribeFollow(sessionId, (frame) => {
    if (frame.type === 'live-chunk' && frame.chunk.type === 'text-delta') {
      process.stdout.write(frame.chunk.text)
    }
    if (frame.type === 'live-end') {
      process.stdout.write('\n')
    }
    if (frame.type === 'approval-changed') {
      for (const a of frame.pendingApprovals) {
        // 异步询问用户并把结果回传给统一审批队列（与 Web UI 调用的 resolveApproval 完全同源）。
        // 映射规则：'a' 本会话免再询问 -> 'allow-session'；'y' 仅本次放行 -> 'allow-once'；其余一律按最安全的 'deny' 处理。
        void (async () => {
          console.log(`\n\x1b[33m⚠️ 审批请求: ${a.toolName} ${a.argumentsText} (${a.reason})\x1b[0m`)
          const ans = (await rl.question('   允许执行？[y]允许 / [a]本会话总是 / [n]拒绝 > ')).trim().toLowerCase()
          host.resolveApproval(a.approvalId, ans === 'a' ? 'allow-session' : ans === 'y' ? 'allow-once' : 'deny')
        })()
      }
    }
  })

  // 打印启动横幅与内置斜杠管理命令提示。
  console.log('======================================================')
  console.log(`🚀 Mini-DSH Studio CLI (${host.provider}/${host.model})`)
  console.log('命令: /sessions  /tools  /skills  /fork  /quit')
  console.log('======================================================\n')

  try {
    // 5. REPL 主循环：先拦截斜杠管理命令，其余文本作为普通用户指令发给 Agent。
    while (true) {
      const line = (await rl.question('\x1b[32mmini-dsh > \x1b[0m')).trim()
      if (!line) continue
      // 退出命令：跳出循环并进入 finally 安全销毁资源。
      if (line === '/quit' || line === '/exit') break
      // /sessions：查看宿主管理的全部会话（含 Fork 出来的分支）。
      if (line === '/sessions') {
        console.log(host.listSessions())
        continue
      }
      // /tools：查看当前作用域已装配的所有工具名称（含 MCP 桥接工具）。
      if (line === '/tools') {
        console.log(host.tools.listSchemas('root').map((t) => t.name).join(', '))
        continue
      }
      // /skills：列出已预热的 Agent Skills 目录摘要。
      if (line === '/skills') {
        console.log(await host.skills.list({ scopeId: 'root' }))
        continue
      }
      // /fork：基于当前主会话创建保留完整历史前缀的新分支会话。
      if (line === '/fork') {
        const f = await host.forkSession(sessionId)
        console.log('已创建分支会话:', f?.agent.id)
        continue
      }

      // 6. 投递提示词并等待本轮 Agent 完全回到 idle 状态后再显示下一条提示符。
      host.sendPrompt(sessionId, line)
      await handle.agent.whenIdle()
    }
  } finally {
    // 7. 确保退出时关闭 readline 并调用 host.dispose()（同时自动 deny 挂起审批、断开 MCP 与销毁作用域）。
    rl.close()
    await host.dispose()
  }
}

// 仅在作为直接脚本入口运行时启动 REPL，方便被其他模块安全导入而不产生副作用。
const isEntrypoint = process.argv[1]?.endsWith('cli.ts')
if (isEntrypoint) {
  void main()
}
