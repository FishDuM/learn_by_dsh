/**
 * F02 TypeScript 基础实验单元测试（使用 Vitest 运行）。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  compareTimeoutFallback,
  createScopedResource,
  err,
  ok,
  pickTimeoutMs,
  summarizeOrderPrices,
  unwrapOr,
  waitWithAbort,
  type OrderItem,
  type Result,
} from './ts-foundations.ts'

describe('ts-foundations', () => {
  it('summarizeOrderPrices 只统计有货商品并计算小计与总价', () => {
    // 构造包含 2 件有货和 1 件缺货的订单列表
    const orders: OrderItem[] = [
      { name: '原味奶茶', unitPrice: 10, quantity: 2, inStock: true },
      { name: '限量果茶', unitPrice: 25, quantity: 1, inStock: false },
      { name: '珍珠奶茶', unitPrice: 12, quantity: 3, inStock: true },
    ]

    // 调用汇总函数（内部依次执行 filter -> map -> reduce）
    const summary = summarizeOrderPrices(orders)

    // 只有 2 条有货商品
    expect(summary.inStockCount).toBe(2)
    // 小计分别为 10*2=20 和 12*3=36
    expect(summary.lineTotals).toEqual([20, 36])
    // 总价为 20 + 36 = 56
    expect(summary.grandTotal).toBe(56)
  })

  it('summarizeOrderPrices 在空列表或全部缺货时返回 0', () => {
    // 全部缺货的情况
    const summary = summarizeOrderPrices([
      { name: '暂时缺货', unitPrice: 99, quantity: 2, inStock: false },
    ])
    expect(summary.inStockCount).toBe(0)
    expect(summary.lineTotals).toEqual([])
    expect(summary.grandTotal).toBe(0)
  })

  it('pickTimeoutMs 使用 ?? 正确保留 0，并对比 || 的常见陷阱', () => {
    // 核心对比：0 ?? 5000 === 0，而 0 || 5000 === 5000
    const contrast = compareTimeoutFallback(0, 5000)
    expect(contrast.safeNullish).toBe(0)
    expect(contrast.buggyOr).toBe(5000)

    // pickTimeoutMs 必须保留合法的 0
    expect(pickTimeoutMs(0)).toBe(0)
    // 只有 null 或 undefined 才应该使用默认值 5000
    expect(pickTimeoutMs(undefined)).toBe(5000)
    expect(pickTimeoutMs(null)).toBe(5000)
    // 传入正常正数时原样返回
    expect(pickTimeoutMs(1200)).toBe(1200)
  })

  it('Result<T, E> 支持 ok / err 构造与类型安全的 unwrapOr', () => {
    // 成功分支
    const success: Result<number> = ok(42)
    expect(success.ok).toBe(true)
    expect(unwrapOr(success, -1)).toBe(42)

    // 失败分支
    const failure: Result<number> = err('解析失败')
    expect(failure.ok).toBe(false)
    expect(unwrapOr(failure, -1)).toBe(-1)
  })

  it('waitWithAbort 在未被取消时正常等待完成', async () => {
    // 创建一个真实的 AbortController，但不触发取消
    const controller = new AbortController()
    // 短暂等待 15 毫秒，应该顺利完成而不抛错
    await expect(waitWithAbort(15, controller.signal)).resolves.toBeUndefined()
  })

  it('waitWithAbort 在等待中途收到 AbortController.abort() 时立刻取消', async () => {
    // 创建一个真实的 AbortController
    const controller = new AbortController()
    // 启动一个很长的等待（10 秒），如果没被取消测试会超时
    const waitPromise = waitWithAbort(10_000, controller.signal)

    // 10 毫秒后主动触发取消
    setTimeout(() => controller.abort(new Error('用户取消了操作')), 10)

    // 验证 Promise 确实以我们传入的错误消息被拒绝
    await expect(waitPromise).rejects.toThrow('用户取消了操作')
  })

  it('waitWithAbort 在 signal 已经提前取消时立刻拒绝', async () => {
    // 创建一个 AbortController 并提前调用 abort()
    const controller = new AbortController()
    controller.abort(new Error('已经提前取消'))

    // 即使还没开始计时，也应该立刻拒绝
    await expect(waitWithAbort(5_000, controller.signal)).rejects.toThrow('已经提前取消')
  })

  it('createScopedResource 的 dispose() 是幂等的：多次或并发调用只执行一次', async () => {
    // 用 vi.fn() 记录清理回调被实际调用了多少次
    const cleanup = vi.fn(async () => {
      // 模拟一点点异步清理耗时
      await Promise.resolve()
    })

    // 创建资源句柄
    const resource = createScopedResource(cleanup)
    // 初始状态尚未释放
    expect(resource.disposed).toBe(false)

    // 故意并发调用三次 dispose()
    const p1 = resource.dispose()
    const p2 = resource.dispose()
    const p3 = resource.dispose()
    // 三次应该拿到同一个 Promise 引用
    expect(p1).toBe(p2)
    expect(p2).toBe(p3)

    // 等待全部完成
    await Promise.all([p1, p2, p3])
    // 再顺序调用一次
    await resource.dispose()

    // 状态应为已释放，且真正的清理回调只执行过 1 次
    expect(resource.disposed).toBe(true)
    expect(cleanup).toHaveBeenCalledTimes(1)
  })
})
