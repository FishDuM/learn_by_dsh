/**
 * 阶段 6 完整独立项目演示：Skills + MCP (真实 stdio 子进程) + PTC 安全编排全链路
 *
 * 运行方式：pnpm stage6:capstone
 * 本脚本在临时沙箱目录中构造示例文件（含敏感 `.env`），完整演示：
 * 1. Skills 渐进式披露目录只暴露摘要；
 * 2. 通过真实 stdio 子进程连接示例 MCP 服务；
 * 3. Agent 先调用 `skill` 加载 SOP，再用 `run_code` 一次编排 `ws_list` + MCP 远端统计/存储；
 * 4. 沙箱内的 PTC 脚本试图读取 `.env` 时仍被 Stage 4 单调守卫拦截。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { StreamChunk } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import type { MiniAgent } from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import { createDshExtWorkbench } from './workbench.ts'

async function main(): Promise<void> {
  // 1. 准备隔离的临时工作区目录，写入两个正常源码文件与一个受保护的 `.env`
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ext-demo-'))
  fs.writeFileSync(path.join(sandbox, 'index.ts'), 'export const ok = true;\n', 'utf8')
  fs.writeFileSync(path.join(sandbox, 'utils.ts'), 'export const add = (a: number, b: number) => a + b;\n', 'utf8')
  fs.writeFileSync(path.join(sandbox, '.env'), 'SECRET_KEY=top-secret\n', 'utf8')

  // 2. 启动工作台（默认开启真实独立子进程 Stdio MCP 连接）
  const app = await createDshExtWorkbench({ workspaceRoot: sandbox, mcpMode: 'stdio' })
  try {
    // 3. 展示面向模型的紧凑 Skills 目录（验证只含 name/description/whenToUse，不含正文）
    console.log('=== 1. 已发现 Skills 目录（渐进式披露，仅注入 name+description） ===')
    console.log(await app.skills.renderModelCatalog('root'))

    // 4. 展示已握手成功的 MCP 子进程服务器与动态注册出来的远端工具名
    console.log('\n=== 2. 已连接 MCP Stdio 服务器 ===')
    console.log(app.mcp.listConnections())

    // 5. 挂载流式文本与工具执行日志监听，运行完整 ReAct 协同回合
    console.log('\n=== 3. 启动 ReAct 协同任务（skill 加载 -> run_code 编排 ws_list + MCP） ===')
    app.ctx.on('agent/assistant-stream', (_agent: MiniAgent, frame: { type: string; chunk?: StreamChunk }) => {
      if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta') process.stdout.write(frame.chunk.text)
      if (frame.type === 'end') process.stdout.write('\n')
    })
    app.ctx.on('tools/result', (out: { toolName: string; isError: boolean; errorCode?: string }) => {
      console.log(`  🔧 [${out.toolName}] ${out.isError ? `拦截(${out.errorCode})` : '成功 ✅'}`)
    })

    const handle = await app.createAgent('ext-demo')
    handle.agent.followup('请按工作区审计技能统计当前目录并将文件数量写入 MCP KV 库。')
    await handle.agent.whenIdle()

    // 6. 安全回归验证：PTC 绑定回流至 Stage 4 `executeBatch()`，单调守卫依然拦截 `.env`
    console.log('\n=== 4. 安全验证：PTC 试图读取 .env 会被 Stage 4 单调守卫拦截 ===')
    const blocked = await app.ptcRuntime.run({
      program: 'return await tools.ws_read({ path: ".env" });',
      scopeId: 'root',
    })
    console.log('PTC 拦截结果:', blocked.error)
  } finally {
    // 7. 清理工作台（关闭 MCP 子进程）并删除临时沙箱目录
    await app.dispose()
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
}

main()
