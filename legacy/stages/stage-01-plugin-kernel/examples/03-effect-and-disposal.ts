/**
 * 示例 1-3：作用域隔离与可逆副作用 (Scope & Effect Disposal)
 *
 * 运行：pnpm stage1:ex3
 *
 * 为什么 `dsh` 能够实现热插拔（HMR）以及 Agent 销毁时零内存泄漏？
 * 因为每一次服务提供（`provide`）、事件监听（`on`）、自定义资源句柄（`effect`）
 * 都是绑定在插件子作用域上的“可逆副作用”。
 * 只要卸载插件（调用 disposer），所有副作用会自动按 LIFO（后进先出）顺序撤销！
 */

import { MiniContext } from '../capstone/mini-cordis.ts'

// 创建根上下文，模拟长期运行的宿主进程
const root = new MiniContext('root')

// 挂载一个临时插件：在它自己的子作用域中依次注册 3 项副作用：
// 副作用 #1：provide('telemetry', ...)
// 副作用 #2：on('ping', ...)
// 副作用 #3：自定义清理回调 effect(...)
const disposePlugin = root.plugin({
  name: 'temp-telemetry',
  apply(ctx) {
    ctx.provide('telemetry', { count: 0 })

    // 事件监听器绑定在当前插件子作用域上，卸载时会先于 telemetry 服务被摘除
    ctx.on('ping', () => {
      const tel = ctx.getService<{ count: number }>('telemetry')
      tel.count += 1
      console.log(`  [telemetry] 收到第 ${tel.count} 次 ping`)
    })

    // 自定义副作用（实际工程中常用于 clearInterval、关闭文件句柄或数据库连接）
    ctx.effect(() => {
      console.log('  [清理] 关闭遥测连接，释放句柄')
    })
  },
})

// 观察点 1：插件存活期间，两次 ping 正常递增计数，服务表包含 `['telemetry']`
console.log('1) 插件运行中：')
root.emit('ping')
root.emit('ping')
console.log('   已注册服务:', root.listServices())

// 观察点 2：调用 disposer 后，子作用域按 LIFO 逆序清理：
// 先执行自定义清理回调打印 `[清理] ...`，再注销 `ping` 监听器，最后移除 `telemetry` 服务
console.log('\n2) 卸载插件（调用 disposer）：')
disposePlugin()

// 观察点 3：再次广播 `ping` 不会再触发任何回调，服务表恢复为空数组 `[]`
console.log('\n3) 卸载后再发 ping（不会再有任何响应，服务也已移除）：')
root.emit('ping')
console.log('   已注册服务:', root.listServices())
