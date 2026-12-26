/**
 * 示例 6-3：node:vm PTC 隔离沙箱、超时控制与无损 JSON 边界校验
 *
 * 运行：pnpm stage6:ex3
 *
 * 本实验依次验证 PTC 运行时的 4 条核心契约：
 * 1. 正常异步脚本的返回值与 `console.log` 输出都能被安全捕获；
 * 2. 无原型纯净沙箱中不存在 `require` / `process` / `fetch` 等宿主逃逸入口；
 * 3. 同步死循环会被 `vm` 超时打断，且错误作为 `result.error` 数据字段返回（绝不崩溃）；
 * 4. 返回函数等非 JSON 值会被跨 Realm `validateLosslessJson()` 拦截为 `kind: 'boundary'`。
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createPtcRuntimePlugin, type NodeVmPtcRuntime } from '../capstone/ptc-runtime.ts'

async function main(): Promise<void> {
  // 1. 创建仅挂载 PTC 插件的最小上下文，默认超时设为 150ms
  const ctx = new MiniContext('root')
  ctx.plugin(createPtcRuntimePlugin({ defaultTimeoutMs: 150 }))
  const ptc = ctx.getService<NodeVmPtcRuntime>('ptcRuntime')

  // 2. 实验 1：正常计算并打印日志，观察 `value` 与 `output` 数组（含 `channel: 'stdout'`）
  console.log('=== 1. 正常执行 + console 输出捕获 ===')
  const ok = await ptc.run({
    program: [
      'const nums = [1, 2, 3, 4, 5];',
      'const total = nums.reduce((a, b) => a + b, 0);',
      'console.log("计算完成 total =", total);',
      'return { count: nums.length, total };',
    ].join('\n'),
  })
  console.log(ok)

  // 3. 实验 2：探测宿主全局 API，观察输出三项全部为 `'undefined'`
  console.log('\n=== 2. 尝试访问宿主 Node API (require / process) ===')
  const escape = await ptc.run({
    program: 'return { hasRequire: typeof require, hasProcess: typeof process, hasFetch: typeof fetch };',
  })
  console.log(escape)

  // 4. 实验 3：同步死循环，观察返回对象中 `error.kind === 'timeout'` 而非抛出异常中断主程序
  console.log('\n=== 3. 同步死循环触发超时（错误以数据字段返回，绝不抛崩溃） ===')
  const loop = await ptc.run({ program: 'while (true) {}', timeoutMs: 80 })
  console.log(loop)

  // 5. 实验 4：尝试把闭包函数带出沙箱，观察返回 `error.kind === 'boundary'`
  console.log('\n=== 4. 尝试返回函数（被无损 JSON 边界拦截） ===')
  const badJson = await ptc.run({ program: 'return { leak: () => "no" };' })
  console.log(badJson)

  ctx.dispose()
}

main()
