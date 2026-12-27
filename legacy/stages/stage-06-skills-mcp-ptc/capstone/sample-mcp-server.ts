/**
 * 阶段 6 大作业配套：真实可独立运行的本地 MCP Stdio 示例服务端
 *
 * 通过 stdin 接收换行分隔的 JSON-RPC 2.0 请求，通过 stdout 返回响应。
 * 注意（Stdio 协议铁律）：任何诊断日志、启动横幅或报错堆栈只能输出到 `stderr`（如 `console.error`），
 * 绝不能污染 `stdout` 的协议流！否则宿主端的 `JSON.parse()` 会把日志误判为损坏帧并丢弃，导致握手挂起。
 */

import * as readline from 'node:readline'
import { dispatchMcpRequest, type JsonRpcRequest, type McpServerHandler } from './mcp-bridge.ts'

/** 进程内示例状态：演示远端 MCP 服务可以维护跨多次工具调用的持久化会话状态 */
const kvStore = new Map<string, string>()

/**
 * 构造示例 MCP 服务端业务处理器（暴露 4 个演示工具：`kv_set`、`kv_get`、`math_stats`、`server_info`）。
 * 该函数同时被真实独立子进程（Stdio）和内存直连（Loopback）复用，确保两种传输模式的语义完全一致。
 */
export function createSampleMcpHandler(): McpServerHandler {
  return {
    name: 'dsh-sample-mcp-server',
    version: '1.0.0',
    tools: [
      // 工具 1：有状态写入操作，演示 MCP 服务如何维护跨调用共享内存状态
      {
        name: 'kv_set',
        description: '向远端 MCP 内存键值库写入一条记录',
        inputSchema: {
          type: 'object',
          properties: {
            key: { type: 'string', description: '键名' },
            value: { type: 'string', description: '值内容' },
          },
          required: ['key', 'value'],
        },
        // 写操作会修改共享 Map 状态，显式标记为非并发安全，提示 Stage 4 调度器串行执行
        isConcurrencySafe: false,
      },
      // 工具 2：幂等只读查询操作，可与其他只读工具并行派发
      {
        name: 'kv_get',
        description: '从远端 MCP 内存键值库读取指定键',
        inputSchema: {
          type: 'object',
          properties: {
            key: { type: 'string', description: '键名' },
          },
          required: ['key'],
        },
        // 纯读操作可与其他只读工具并行执行
        isConcurrencySafe: true,
      },
      // 工具 3：纯计算聚合工具，常与 PTC 脚本配合完成多文件统计摘要
      {
        name: 'math_stats',
        description: '计算一组数字的个数、总和、平均值、最小值与最大值',
        inputSchema: {
          type: 'object',
          properties: {
            numbers: { type: 'array', description: '数值数组' },
          },
          required: ['numbers'],
        },
        isConcurrencySafe: true,
      },
      // 工具 4：无参数健康/环境探针，用于确认远端独立进程的运行版本与当前键数
      {
        name: 'server_info',
        description: '返回 MCP 服务端运行时元数据',
        inputSchema: { type: 'object', properties: {} },
        isConcurrencySafe: true,
      },
    ],
    /**
     * 执行具体的远端工具逻辑。
     * 参数缺失或校验不通过时返回 `isError: true`，让客户端将其作为业务级工具错误呈现给模型或 PTC 脚本。
     */
    async callTool(name, args) {
      // 1. 写入键值：统一转为字符串存入 Map
      if (name === 'kv_set') {
        const key = String(args.key)
        const value = String(args.value)
        kvStore.set(key, value)
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, key, value }) }] }
      }
      // 2. 读取键值：显式返回 exists 布尔值，区分“键不存在”与“空字符串值”
      if (name === 'kv_get') {
        const key = String(args.key)
        const found = kvStore.get(key)
        return { content: [{ type: 'text', text: JSON.stringify({ key, exists: found !== undefined, value: found ?? null }) }] }
      }
      // 3. 数值统计：过滤掉非有限数（如 NaN / Infinity / 非数字），为空时返回业务错误
      //    注意这里返回 `isError: true` 而非抛出协议错误，以便模型或 PTC 脚本理解并修正输入参数
      if (name === 'math_stats') {
        const raw = Array.isArray(args.numbers) ? args.numbers : []
        const nums = raw.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
        if (nums.length === 0) {
          return { isError: true, content: [{ type: 'text', text: 'numbers 必须包含至少一个有限数字' }] }
        }
        const sum = nums.reduce((a, b) => a + b, 0)
        // 统一序列化为 JSON 文本块（MCP 规范的 standard text content 形态），
        // PTC 绑定层会自动 `JSON.parse()` 还原为结构化对象
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                count: nums.length,
                sum,
                avg: Number((sum / nums.length).toFixed(2)),
                min: Math.min(...nums),
                max: Math.max(...nums),
              }),
            },
          ],
        }
      }
      // 4. 元数据探针：可用于验证真实独立子进程的 Node 版本与键总数
      if (name === 'server_info') {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ server: 'dsh-sample-mcp-server', node: process.version, keys: kvStore.size }),
            },
          ],
        }
      }
      // 5. 未注册的工具名返回业务错误而非崩溃退出
      return { isError: true, content: [{ type: 'text', text: `未知远端工具: ${name}` }] }
    },
  }
}

// 仅当本文件作为独立子进程入口被直接执行时才启动 stdin/stdout 循环，
// 被测试或 workbench.ts import 时不会意外劫持宿主进程的 stdin！
const isEntrypoint = process.argv[1]?.endsWith('sample-mcp-server.ts')
if (isEntrypoint) {
  const handler = createSampleMcpHandler()
  const rl = readline.createInterface({ input: process.stdin })
  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    try {
      // 1. 解析单行 JSON-RPC 2.0 请求报文（NDJSON 协议帧以换行符 `\n` 分隔）
      const req = JSON.parse(trimmed) as JsonRpcRequest
      // 2. 交由通用分发器处理并生成严格对应的响应对象（复用与 Loopback 完全相同的路由逻辑）
      const res = await dispatchMcpRequest(handler, req)
      // 3. 独占 stdout 输出单行 JSON + 换行符（禁止在此混入任何 `console.log` 调试文本）
      //    若需要排查服务端问题，务必改用 `console.error(...)` 写往 stderr 通道
      process.stdout.write(`${JSON.stringify(res)}\n`)
    } catch (err) {
      // 4. JSON 解析失败时按协议返回标准错误码 -32700 (Parse error)，
      //    因为未能解析出请求 `id`，规范约定此处回填 `id: 0`（或 null）且保持服务循环存活
      const errRes = {
        jsonrpc: '2.0',
        id: 0,
        error: { code: -32700, message: err instanceof Error ? err.message : String(err) },
      }
      process.stdout.write(`${JSON.stringify(errRes)}\n`)
    }
  })
}
