/**
 * 示例 1-4：能力 Seam 三角模型与运行中零停机热切换服务提供方
 *
 * 运行：pnpm stage1:ex4
 *
 * 体会 DeepSeek Harness 最核心的架构美学：
 * 1. Service Definition（抽象接口契约）：`KeyValueStore`；
 * 2. Consumer（消费方）：`profile-service` 只声明 `inject: ['kv']`，绝不直接 import 具体实现；
 * 3. Service Provider（提供方）：我们可以在程序运行过程中把底层存储从 `kv-memory-a`
 *    无缝热切换为带审计前缀的 `kv-audited-b`，消费方一行代码不改！
 */

import { MiniContext } from '../capstone/mini-cordis.ts'

// 1. Service Definition（契约定义）：只规定能力签名，不绑定任何具体存储引擎
interface KeyValueStore {
  set(k: string, v: string): void
  get(k: string): string | undefined
}

const ctx = new MiniContext('seam-demo')

// 2. Consumer（消费方：只声明 inject: ['kv']，绝不 import 具体实现）
//    关键细节：每次方法调用都通过 `c.getService<KeyValueStore>('kv')` 动态解析当前在线提供方，
//    而不是在 `apply()` 时把 Provider A 的对象引用缓存到闭包变量里！
//    这样运行中热切换 Provider 后，调用会自动路由到新的 Provider B。
ctx.plugin({
  name: 'profile-service',
  inject: ['kv'],
  provides: ['profiles'],
  apply(c) {
    c.provide('profiles', {
      saveUser(id: string, name: string) {
        c.getService<KeyValueStore>('kv').set(`user:${id}`, name)
      },
      readUser(id: string) {
        return c.getService<KeyValueStore>('kv').get(`user:${id}`)
      },
    })
  },
})

// 3. Provider A：极简内存 Map 实现；挂载后立即唤醒上方的 `profile-service`
const mapA = new Map<string, string>()
const disposeA = ctx.plugin({
  name: 'kv-memory-a',
  provides: ['kv'],
  apply(c) {
    c.provide<KeyValueStore>('kv', {
      set: (k, v) => { mapA.set(k, v) },
      get: (k) => mapA.get(k),
    })
  },
})

// 观察点 1：通过 Proxy 语法糖 `ctx.profiles` 调用服务，写入并读出 Provider A 的数据 `'Alice'`
ctx.profiles.saveUser('101', 'Alice')
console.log('Provider A 读取:', ctx.profiles.readUser('101'))

// 4. 运行中热切换：必须先调用 `disposeA()` 释放 `'kv'` 槽位（避免触发 `provide()` 重名保护），
//    再挂入带审计日志与前缀包装的 Provider B！
disposeA()
const mapB = new Map<string, string>()
ctx.plugin({
  name: 'kv-audited-b',
  provides: ['kv'],
  apply(c) {
    c.provide<KeyValueStore>('kv', {
      set: (k, v) => {
        console.log(`  [AuditKV] 写入 ${k} = ${v}`)
        mapB.set(k, `[audited] ${v}`)
      },
      get: (k) => mapB.get(k),
    })
  },
})

// 观察点 2：`profile-service` 无需重启或改代码，自动切换至 Provider B 并输出 `'[audited] Bob'`
ctx.profiles.saveUser('102', 'Bob')
console.log('Provider B 读取:', ctx.profiles.readUser('102'))
// 观察点 3：子作用域数仍严格为 2（`profile-service` + `kv-audited-b`），证明 Provider A 已零泄漏摘除
console.log('当前作用域树节点数:', ctx.inspectTree().children.length)

ctx.dispose()
