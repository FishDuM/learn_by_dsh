/**
 * 阶段 1 完整大作业端到端演示：MiniCordis 自动化宿主引擎
 *
 * 运行方式：pnpm stage1:capstone
 *
 * 一次演示完整微内核生命周期：
 * 乱序依赖自动激活 -> 命令总线执行 -> 敏感黑名单短路拦截 -> 令牌桶限流 ->
 * 配置热重载（动态卸载并重载插件） -> 实时作用域树与循环依赖诊断 -> LIFO 优雅销毁。
 */

import { createHostEngine } from './host-app.ts'
import { MiniContext } from './mini-cordis.ts'

/**
 * 依次执行 5 组端到端场景，直观展示微内核的核心不变量与运行时输出。
 */
async function main(): Promise<void> {
  // 1. 验证乱序挂载下的 inject 拓扑激活：此时应能看到 logger / commands / hmr 全部就绪
  console.log('=== 1. 启动宿主引擎（故意打乱插件挂载顺序，由 inject 自动拓扑激活）===')
  const engine = createHostEngine()
  console.log((await engine.commands.execute('sys:services')).output)
  console.log('\n可用命令：\n' + (await engine.commands.execute('help')).output)

  // 2. 验证命令执行、令牌桶突发配额耗尽以及黑名单最高优先级短路拦截
  //    默认桶容量 capacity=4，因此前 4 条普通命令通过，第 5 条触发限流，黑名单命令直接拒绝
  console.log('\n=== 2. 执行业务命令 + 黑名单拦截 + 令牌桶限流 ===')
  for (const cmd of ['calc 12 * 8', 'greet 小白', 'echo 第3次', 'echo 第4次', 'echo 第5次(应触发限流)', 'echo rm -rf /']) {
    const res = await engine.commands.execute(cmd)
    console.log(`  [${cmd}] => ${res.ok ? '✅' : '⛔'} ${res.output}`)
  }

  // 3. 验证配置驱动热重载：
  //    - rate-limit 从 enabledPlugins 中移除 -> disposed 列表包含 'rate-limit'；
  //    - greeting-ext 的 prefix 变更 -> 先卸载旧实例再挂载新实例，reloaded 包含 'greeting-ext'
  console.log('\n=== 3. 配置热重载：热卸载 rate-limit 并修改 greeting-ext 前缀 ===')
  const summary = engine.hmr.applyConfig({
    enabledPlugins: ['greeting-ext'],
    pluginConfigs: {
      'greeting-ext': { prefix: '热重载成功！Hello' },
    },
  })
  console.log('  HMR 变更摘要:', JSON.stringify(summary))
  console.log('  重载后再次执行:', (await engine.commands.execute('greet MiniCordis')).output)

  // 4. 验证实时可观测能力：作用域树中应已彻底移除 plugin:rate-limit-guard，日志记录完整审计轨迹
  console.log('\n=== 4. 实时作用域树与最近审计日志 ===')
  console.log((await engine.commands.execute('sys:tree')).output)
  console.log('\n最近 5 条审计日志：')
  console.log((await engine.commands.execute('sys:logs 5')).output)

  // 5. 在独立诊断上下文中构造 A <-> B 相互依赖，验证未激活清单与循环依赖环路检测
  console.log('\n=== 5. 演示循环依赖死锁诊断 ===')
  const diagCtx = new MiniContext('diag')
  diagCtx.plugin({ name: 'plugin-a', inject: ['svcB'], provides: ['svcA'], apply() {} })
  diagCtx.plugin({ name: 'plugin-b', inject: ['svcA'], provides: ['svcB'], apply() {} })
  console.log('  未激活插件:', diagCtx.inspectPendingPlugins())
  console.log('  循环依赖检测:', diagCtx.detectCircularDependencies())
  diagCtx.dispose()

  // 6. 收尾销毁宿主根作用域，按 DFS 先子后父与 LIFO 逆序释放全部资源
  engine.ctx.dispose()
  console.log('\n🎉 阶段 1 大作业演示完成！运行 `pnpm stage1:cli` 可进入交互控制台！')
}

main()
