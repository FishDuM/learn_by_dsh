/**
 * 示例 4-2：tools/pre-execute 审批策略 + 单调守卫 (Monotonic Guard)
 *
 * 运行：pnpm stage4:ex2
 * 演示为什么 dsh 同时需要 waterfall 策略与单调守卫：
 * - 普通风险操作（如读取 app.config.json）经由 `tools/pre-execute` 弹出审批询问（ask -> ctx.approval）。
 * - 绝对红线（如访问 .env 密钥文件）由单调守卫一票否决，即使审批通过也会被拦下！
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  createToolRegistryPlugin,
  defineTool,
  type ApprovalService,
  type ToolExecutionEnvelope,
  type ToolRegistry,
} from '../capstone/tool-pipeline.ts'

async function main() {
  // 初始化插件内核并加载工具注册表服务
  const ctx = new MiniContext('stage4-guard-demo')
  ctx.plugin(createToolRegistryPlugin())
  const tools = ctx.getService<ToolRegistry>('tools')

  // 1. 注册一个模拟“读文件”工具（未设 isConcurrencySafe，默认保守串行）
  tools.register(
    defineTool<{ path: string }>({
      name: 'read_file',
      description: '读取文件内容',
      parameters: { path: { type: 'string', required: true } },
      async execute(args) {
        return `文件 ${args.path} 的内容...`
      },
    }),
  )

  // 2. 挂载审批服务（模拟用户点击了“同意”）：验证若缺乏此服务则会 fail-closed 拒绝
  ctx.provide<ApprovalService>('approval', {
    async ask(env, reason) {
      console.log(`  🙋 [审批弹窗] 工具=${env.name} 参数=${JSON.stringify(env.arguments)} 原因=${reason} -> 用户选择：允许`)
      return true
    },
  })

  // 3. 在 pre-execute waterfall 上挂载询问策略：命中 config 时返回 ask，其余情况委派 next()
  ctx.on('tools/pre-execute', (env: ToolExecutionEnvelope, next: () => unknown) => {
    if (String(env.arguments.path).includes('config')) {
      return { action: 'ask', reason: '正在读取敏感配置文件' }
    }
    return next()
  })

  // 4. 注册单调安全守卫（绝对红线：禁止读取 .env；只能返回 deny 或 abstain，不能覆盖他人的 deny）
  tools.addGuard((env) => {
    if (String(env.arguments.path).includes('.env')) {
      return { action: 'deny', reason: '禁止读取 .env 凭据文件' }
    }
    return { action: 'abstain' }
  })

  // 5. 同一批发起 3 个差异化调用，对比观察三条流水线分支：
  //    - c1: README.md -> 直接放行成功
  //    - c2: app.config.json -> 触发审批弹窗，用户同意后成功
  //    - c3: .env -> 被单调守卫强制拦截为 GUARD_DENIED
  const res = await tools.executeBatch({
    calls: [
      { type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{"path":"README.md"}' },
      { type: 'tool-call', id: 'c2', name: 'read_file', arguments: '{"path":"app.config.json"}' },
      { type: 'tool-call', id: 'c3', name: 'read_file', arguments: '{"path":".env"}' },
    ],
  })

  // 6. 打印每条结果，验证错误与成功都按统一 ToolExecutionOutcome 结构返回
  for (const r of res.results) {
    console.log(`  [${r.callId}] isError=${r.isError} =>`, (r.content[0] as { text: string }).text)
  }
  ctx.dispose()
}

main()
