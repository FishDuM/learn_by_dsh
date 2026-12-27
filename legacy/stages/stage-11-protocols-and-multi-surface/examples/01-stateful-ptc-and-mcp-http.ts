/**
 * 示例 01：有状态 PTC 运行时与 MCP Streamable HTTP
 *
 * 演示要点：
 * 1. 通过进程内对象身份 `stateOwner` 在多次 PTC 调用间维持隔离内存状态；
 * 2. 记录 `tool/ptc-dispatch` 邻接审计轨迹与三维度 `PtcRunSandbox` 事实；
 * 3. 启动真实 `node:http` MCP Streamable HTTP 服务并用 SSE 帧格式调用工具/资源/Prompt。
 */

import {
  StatefulPtcRuntime,
  McpStreamableHttpServer,
  McpStreamableHttpClient,
} from '../capstone/protocols-hub.ts'

async function main() {
  const ptc = new StatefulPtcRuntime()
  const owner = { label: 'example-01-owner' }
  try {
    const first = await ptc.run(
      'state.items = []; state.items.push(await callTool("double", { n: 21 })); return state.items',
      {
        stateOwner: owner,
        programFormat: 'function-body',
        tools: {
          double: (input) => (input as { n: number }).n * 2,
        },
      },
    )
    const second = await ptc.run('state.items.push(99); return state.items', {
      stateOwner: owner,
      programFormat: 'scoped-repl',
    })
    console.log('PTC 第一次执行:', first.value, '沙箱事实:', first.sandbox)
    console.log('PTC 第二次执行（共享状态）:', second.value)
    console.log('PTC 审计轨迹条数:', ptc.getAuditLog().length)
  } finally {
    ptc.release(owner)
  }

  const server = new McpStreamableHttpServer()
  server.registerTool({
    name: 'greet',
    description: '生成问候语',
    handler: ({ name }) => `你好, ${String(name)}!`,
  })
  server.registerResource({
    uri: 'dsh://guide/ptc',
    name: 'PTC 指南',
    read: () => '状态仅通过对象引用保存在内存中，永不落入会话日志。',
  })
  server.registerPrompt({
    name: 'summarize',
    description: '总结文本',
    render: ({ topic }) => ({
      messages: [{ role: 'user', content: { type: 'text', text: `请总结：${topic}` } }],
    }),
  })

  const { url } = await server.start(0)
  try {
    const client = new McpStreamableHttpClient(url)
    console.log('MCP tools/call (SSE):', await client.callTool('greet', { name: 'dsh' }, { preferSse: true }))
    console.log('MCP resources/read:', await client.readResource('dsh://guide/ptc'))
    console.log('MCP prompts/get:', await client.getPrompt('summarize', { topic: 'Stage 11' }))
  } finally {
    await server.close()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
