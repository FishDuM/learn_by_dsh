/**
 * 示例 6-2：真实 Stdio 子进程 MCP JSON-RPC 2.0 握手与工具桥接
 *
 * 运行：pnpm stage6:ex2
 *
 * 本实验演示完整的 MCP 客户端生命周期：
 * 1. 通过 `spawn(process.execPath, [tsxCliPath, serverScript])` 拉起独立子进程并完成握手；
 * 2. 远端工具自动以 `mcp_demo_<name>` 挂载进 `ctx.tools`，并发调用也能靠 `pending` Map 正确回包；
 * 3. 调用 `mcp.disconnect('demo')` 后，依托 `ctx.effect()` 自动从工具注册表注销全部远端工具。
 */

import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createToolRegistryPlugin, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createMcpPlugin, StdioMcpTransport, type McpClientManager } from '../capstone/mcp-bridge.ts'

async function main(): Promise<void> {
  // 1. 初始化根上下文并挂载工具注册表与 MCP 桥接插件
  const ctx = new MiniContext('root')
  ctx.plugin(createToolRegistryPlugin())
  ctx.plugin(createMcpPlugin())

  const mcp = ctx.getService<McpClientManager>('mcp')
  const tools = ctx.getService<ToolRegistry>('tools')
  const serverScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../capstone/sample-mcp-server.ts')

  // 2. 启动独立子进程完成 `initialize` 与 `tools/list`，观察输出中的 `protocolVersion` 与 `toolNames`
  console.log('=== 1. 通过 stdio 拉起独立 MCP Server 子进程并握手 ===')
  const conn = await mcp.connect('demo', new StdioMcpTransport(serverScript))
  console.log('已连接:', conn)

  // 3. 通过 Stage 4 `executeBatch()` 连续调用 3 个远端工具：统计计算 + KV 写入 + KV 读取回查
  //    观察输出确认子进程状态跨调用持久化（`kv_get` 读回 `"mini-dsh"`）
  console.log('\n=== 2. 经由 Stage 4 流水线调用远端 MCP 工具 ===')
  const batch = await tools.executeBatch({
    calls: [
      { type: 'tool-call', id: 'm1', name: 'mcp_demo_math_stats', arguments: '{"numbers":[12,18,30,40]}' },
      { type: 'tool-call', id: 'm2', name: 'mcp_demo_kv_set', arguments: '{"key":"course","value":"mini-dsh"}' },
      { type: 'tool-call', id: 'm3', name: 'mcp_demo_kv_get', arguments: '{"key":"course"}' },
    ],
  })
  for (const r of batch.results) {
    console.log(`  [${r.toolName}] => ${(r.content[0] as { text: string }).text}`)
  }

  // 4. 断开连接，观察输出中剩余可见工具列表已变为 `[]`，且子进程被优雅回收
  console.log('\n=== 3. 断开连接，验证远端工具已自动注销 ===')
  await mcp.disconnect('demo')
  console.log('剩余可见工具:', tools.listSchemas('root').map((t) => t.name))
  ctx.dispose()
}

main()
