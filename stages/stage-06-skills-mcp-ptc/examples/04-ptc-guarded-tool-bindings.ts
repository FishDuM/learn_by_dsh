/**
 * 示例 6-4：PTC 工具绑定回流 Stage 4 受守卫流水线（审批与单调守卫零绕过）
 *
 * 运行：pnpm stage6:ex4
 *
 * 本实验证明 PTC 的安全核心：模型写的代码虽然能在沙箱里用 `Promise.all` 并发编排多个工具，
 * 但每一次 `tools.<name>(args)` 都会 100% 回流到 Stage 4 的 `ctx.tools.executeBatch()`，
 * 因此不会绕过任何单调守卫、审批策略或参数校验！
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createToolRegistryPlugin, defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createPtcRuntimePlugin, type NodeVmPtcRuntime } from '../capstone/ptc-runtime.ts'

async function main(): Promise<void> {
  // 1. 挂载 Stage 4 工具流水线与 Stage 6 PTC 运行时
  const ctx = new MiniContext('root')
  ctx.plugin(createToolRegistryPlugin())
  ctx.plugin(createPtcRuntimePlugin({ defaultTimeoutMs: 2000 }))

  const tools = ctx.getService<ToolRegistry>('tools')
  // 2. 准备模拟文件系统，其中包含一个敏感 `.env` 文件
  const mockFiles: Record<string, string> = {
    'a.ts': 'export const a = 10;\n',
    'b.ts': 'export const b = 20;\n',
    '.env': 'API_KEY=do-not-leak\n',
  }

  // 3. 注册并发安全的模拟读取工具 `read_mock`
  tools.register(
    defineTool<{ path: string }>({
      name: 'read_mock',
      description: '读取模拟文件',
      parameters: { path: { type: 'string', required: true } },
      isConcurrencySafe: true,
      async execute(args) {
        return mockFiles[args.path] ?? ''
      },
    }),
  )
  // 4. 挂载 Stage 4 单调守卫：只要路径包含 `.env` 就无条件 `deny`
  //    注意单调性原则：守卫链中只要任一守卫返回 `deny`，其他任何策略都不能再把它放宽为 `allow`
  tools.addGuard((env) =>
    String(env.arguments.path).includes('.env')
      ? { action: 'deny', reason: '单调守卫禁止读取 .env 密钥文件' }
      : { action: 'abstain' },
  )

  const ptc = ctx.getService<NodeVmPtcRuntime>('ptcRuntime')

  // 5. 实验 1：一次 PTC 调用并发读取多个合规文件，中间原文留在沙箱内，仅返回聚合摘要 JSON
  //    运行时只向模型暴露 `{ files: 2, totalChars: ... }`，大幅降低多轮往返延迟与上下文 Token 消耗
  console.log('=== 1. 一次 PTC 脚本并发读取多个安全文件并聚合 ===')
  const agg = await ptc.run({
    program: [
      'const paths = ["a.ts", "b.ts"];',
      'const contents = await Promise.all(paths.map((p) => tools.read_mock({ path: p })));',
      'return { files: paths.length, totalChars: contents.join("").length };',
    ].join('\n'),
  })
  console.log(agg)

  // 6. 实验 2：PTC 试图读取 `.env`，观察输出 `error.kind === 'runtime'` 且消息含 `GUARD_DENIED`
  //    证明沙箱无法通过编写 JS 代码绕过宿主的安全守卫（工具调用 100% 回流 Stage 4 流水线）
  console.log('\n=== 2. PTC 尝试偷读 .env —— 依然被 Stage 4 单调守卫铁面拦下 ===')
  const denied = await ptc.run({ program: 'return await tools.read_mock({ path: ".env" });' })
  console.log(denied)

  ctx.dispose()
}

main()
