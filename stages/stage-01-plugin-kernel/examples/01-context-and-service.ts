/**
 * 示例 1-1：共享上下文与声明式依赖注入 (Context & inject)
 *
 * 运行：pnpm stage1:ex1
 *
 * 体验 DeepSeek Harness (Cordis) 的核心思想：
 * 即使“消费者插件”比“提供者插件”更早挂载，只要声明了 `inject`，
 * 微内核会自动将其挂起在等待队列中，待服务就绪后再立刻激活消费者，
 * 彻底消除手动编排启动顺序的脆弱代码！
 */

import { MiniContext } from '../capstone/mini-cordis.ts'

/** 本实验定义的服务契约：消费者与提供者只通过该接口协作。 */
interface LoggerService {
  info(msg: string): void
}

// 创建整个实验的根上下文（负责集中维护服务表、事件总线与插件等待队列）
const ctx = new MiniContext('app')

// 1. 先挂载“消费者插件”：它声明依赖 `'logger'`，但此时 `'logger'` 尚未注册。
//    微内核不会报错，而是把 `greeter-plugin` 放入 `pendingPlugins` 等待队列，暂不执行 `apply()`。
console.log('[启动] 挂载业务插件（依赖 logger）...')
ctx.plugin({
  name: 'greeter-plugin',
  inject: ['logger'],
  apply(pluginCtx) {
    // 只有当 `'logger'` 已在根注册表就绪时，这一行才会被微内核调用
    const logger = pluginCtx.getService<LoggerService>('logger')
    logger.info('你好！我等 logger 就绪后才被微内核自动激活！')
  },
})

// 观察点 1：输出应为 `[]`，且上面的 `logger.info(...)` 尚未打印
console.log('[状态] 当前已注册服务:', ctx.listServices())

// 2. 再挂载“提供者插件”：一旦它执行 `provide('logger', ...)`，
//    微内核会立刻触发 `tryActivatePendingPlugins()`，当场唤醒等待中的 `greeter-plugin`！
console.log('[启动] 挂载 logger 提供者插件...')
ctx.plugin({
  name: 'console-logger',
  apply(pluginCtx) {
    pluginCtx.provide<LoggerService>('logger', {
      info: (msg) => console.log(`[Logger] ${msg}`),
    })
  },
})

// 观察点 2：此时上方应该已经打印出 `[Logger] 你好！...`，且服务列表输出 `['logger']`
console.log('[状态] 当前已注册服务:', ctx.listServices())

// 3. 销毁根上下文，按先子后父与 LIFO 顺序清理全部插件与服务注册
ctx.dispose()
