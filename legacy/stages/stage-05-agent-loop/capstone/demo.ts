/**
 * 阶段 5 完整独立项目演示：Mini-Claude-Code 自动定位并修复真实沙箱代码 Bug！
 *
 * 运行方式：pnpm stage5:capstone
 * 演示效果：在系统临时目录创建一个包含 `return a - b;` Bug 的 `math.ts`，
 * 完整展示 “列目录 -> 读源码 -> 审批高风险编辑 -> 落盘修复 -> 磁盘内容核验” 的闭环过程，
 * 结束后自动清理临时目录，绝不污染仓库。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { StreamChunk } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import type { MiniAgent } from './agent-loop.ts'
import { createMiniClaudeCode } from './coding-agent.ts'

async function main(): Promise<void> {
  // 1. 创建隔离临时沙箱并写入含逻辑 Bug 的 math.ts（add 错误写成了减法）
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-claude-code-demo-'))
  const mathFile = path.join(sandbox, 'math.ts')
  fs.writeFileSync(mathFile, 'export function add(a: number, b: number): number {\n  return a - b;\n}\n', 'utf8')

  try {
    console.log('=== 修复前 math.ts 内容 ===')
    console.log(fs.readFileSync(mathFile, 'utf8').trim())

    // 2. 装配 Mini-Claude-Code（离线模式自动启用 4 步 ReAct 修复剧本，审批回调打印提示并放行本会话）
    const app = createMiniClaudeCode({
      workspaceRoot: sandbox,
      approvalHandler: async (env) => {
        console.log(`  🙋 [审批] 允许高风险编辑工具 "${env.name}" (allow-session)`)
        return 'allow-session' as const
      },
    })

    // 3. 监听瞬态流式输出与工具执行结果，便于直观观察每一步 ReAct 推进过程
    app.ctx.on('agent/assistant-stream', (_agent: MiniAgent, frame: { type: string; chunk?: StreamChunk }) => {
      if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta') {
        process.stdout.write(frame.chunk.text)
      }
      if (frame.type === 'end') {
        process.stdout.write('\n')
      }
    })
    app.ctx.on('tools/result', (out: { toolName: string; isError: boolean }) => {
      console.log(`  🔧 [Tool] ${out.toolName} => ${out.isError ? '失败' : '成功 ✅'}`)
    })

    // 4. 创建会话 Agent、投递修复指令并等待整个多步轮次自然收敛到 idle
    const handle = await app.createSessionAgent('demo-fix')
    console.log('\n=== 启动 Mini-Claude-Code 自主修复任务 ===')
    handle.agent.followup('请检查工作区里的 math.ts 并修复其中的逻辑 Bug。')
    await handle.agent.whenIdle()

    // 5. 直接读取真实磁盘文件验证修复效果，并打印持久事件总数
    console.log('\n=== 修复后 math.ts 真实磁盘内容 ===')
    console.log(fs.readFileSync(mathFile, 'utf8').trim())
    console.log('总持久日志事件数:', handle.agent.session.length)

    // 6. 优雅销毁应用与所有活跃 Agent
    await app.dispose()
  } finally {
    // 7. 无论成功与否，彻底删除临时沙箱目录
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
}

main()
