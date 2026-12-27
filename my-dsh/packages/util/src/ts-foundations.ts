/**
 * F02：TypeScript 基础与异步资源管理入门实验。
 *
 * 这个文件包含 5 个小而清晰的工具函数/类型，并用通俗的中文逐行注释解释：
 * 1. summarizeOrderPrices：使用 filter / map / reduce 统计有货订单总价。
 * 2. pickTimeoutMs（及对比辅助函数）：演示 0 ?? 5000 与 0 || 5000 的常见陷阱。
 * 3. Result<T, E> 判别联合类型 + ok / err / unwrapOr：安全表达“可能成功或失败”。
 * 4. waitWithAbort：使用 Promise + setTimeout + AbortSignal 实现可取消等待并清理定时器。
 * 5. createScopedResource：提供幂等（多次调用只执行一次）的 AsyncDisposable 风格清理句柄。
 */

/** 一条订单商品的清晰结构定义。 */
export interface OrderItem {
  /** 商品名称。 */
  name: string
  /** 商品单价（元）。 */
  unitPrice: number
  /** 购买数量。 */
  quantity: number
  /** 当前是否有货：true 表示有货，false 表示缺货。 */
  inStock: boolean
}

/** 订单汇总结果。 */
export interface OrderPriceSummary {
  /** 有货商品的条目数。 */
  inStockCount: number
  /** 每条有货商品的小计金额列表。 */
  lineTotals: number[]
  /** 所有有货商品的总金额。 */
  grandTotal: number
}

/**
 * 统计有货订单的价格汇总（链式使用 filter -> map -> reduce）。
 */
export function summarizeOrderPrices(orders: readonly OrderItem[]): OrderPriceSummary {
  // 第一步（filter）：只保留有货（inStock === true）的商品
  const availableOrders = orders.filter((item) => item.inStock)

  // 第二步（map）：把每条有货商品转换成它的小计金额（单价 × 数量）
  const lineTotals = availableOrders.map((item) => item.unitPrice * item.quantity)

  // 第三步（reduce）：把所有小计金额从 0 开始逐个相加，得到总价
  const grandTotal = lineTotals.reduce((sum, lineTotal) => sum + lineTotal, 0)

  // 返回条目数、每行小计以及总金额
  return {
    inStockCount: availableOrders.length,
    lineTotals,
    grandTotal,
  }
}

/**
 * 演示空值合并运算符（??）与逻辑或运算符（||）的区别。
 *
 * 重点看 rawTimeout = 0 的情况：
 * - 0 ?? 5000 结果是 0（只有 null 或 undefined 才会走默认值，保留合法的 0）
 * - 0 || 5000 结果是 5000（会把 0 当成假值误覆盖，这是一个非常常见的 Bug！）
 */
export function compareTimeoutFallback(
  rawTimeout: number | null | undefined,
  defaultMs = 5000,
): { safeNullish: number; buggyOr: number } {
  // ?? 只在左侧是 null 或 undefined 时才使用右侧默认值
  const safeNullish = rawTimeout ?? defaultMs
  // || 会把 0、""、false、NaN 都当成假值，容易不小心覆盖掉合法的 0
  const buggyOr = rawTimeout || defaultMs
  // 返回两种写法的结果，方便测试直接对比
  return { safeNullish, buggyOr }
}

/**
 * 安全挑选超时时间（毫秒）：使用 ?? 保证 0 不会被误改成默认值。
 */
export function pickTimeoutMs(
  rawTimeout: number | null | undefined,
  defaultMs = 5000,
): number {
  // 使用空值合并运算符 ??，只有 rawTimeout 是 null 或 undefined 才回退到 defaultMs
  return rawTimeout ?? defaultMs
}

/**
 * 判别联合类型 Result<T, E>：
 * 用 ok: true / ok: false 明确区分“成功带数据”和“失败带错误”。
 */
export type Result<T, E = string> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E }

/** 构造一个表示成功的 Result 对象。 */
export function ok<T>(value: T): Result<T, never> {
  // ok 字段固定为 true，TypeScript 看到它就知道 value 一定存在
  return { ok: true, value }
}

/** 构造一个表示失败的 Result 对象。 */
export function err<E = string>(error: E): Result<never, E> {
  // ok 字段固定为 false，TypeScript 看到它就知道 error 一定存在
  return { ok: false, error }
}

/**
 * 安全取出 Result 里的成功值；如果是失败状态，就返回给定的兜底值。
 */
export function unwrapOr<T, E>(result: Result<T, E>, fallback: T): T {
  // 通过检查 result.ok，TypeScript 会自动缩小联合类型（类型收窄）
  if (result.ok) {
    // 此时可以安全访问 result.value
    return result.value
  }
  // 失败时直接返回兜底值，不会抛出异常
  return fallback
}

/**
 * 等待指定毫秒数，但支持通过 AbortSignal 提前取消，并保证清理定时器与监听器。
 */
export function waitWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  // 返回一个 Promise，让调用者可以用 await 等待
  return new Promise<void>((resolve, reject) => {
    // 如果还没开始等，signal 就已经处于取消状态，直接拒绝并返回
    if (signal?.aborted) {
      // 优先使用 signal.reason 作为拒绝原因，没有则创建标准 AbortError
      const reason =
        signal.reason instanceof Error
          ? signal.reason
          : new Error('操作在开始前已被取消')
      reject(reason)
      return
    }

    // 定义一个收到取消信号时的处理函数
    const onAbort = (): void => {
      // 第一时间清理还没触发的定时器，避免内存泄漏或进程卡住
      clearTimeout(timerId)
      // 把取消原因传给 reject，让 await 处捕获到取消错误
      const reason =
        signal?.reason instanceof Error
          ? signal.reason
          : new Error('等待已被 AbortSignal 取消')
      reject(reason)
    }

    // 启动定时器：正常到时间后执行回调
    const timerId = setTimeout(() => {
      // 正常完成后立刻移除 abort 事件监听器，防止监听器堆积造成内存泄漏
      signal?.removeEventListener('abort', onAbort)
      // 标记 Promise 成功完成
      resolve()
    }, delayMs)

    // 如果传入了 signal，就监听它的 abort 事件（once: true 确保只触发一次）
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * AsyncDisposable 兼容风格的资源句柄。
 *
 * 说明：在开启了 ESNext.Disposable 库的环境中，可以把 dispose() 挂到
 * [Symbol.asyncDispose] 上配合 `await using` 语法使用；在 ES2022 配置下，
 * 这里直接暴露语义清晰的 dispose(): Promise<void> 方法与 disposed 状态。
 */
export interface ScopedResource {
  /** 标记该资源是否已经完成（或正在进行）清理。 */
  readonly disposed: boolean
  /** 执行清理逻辑；无论被调用多少次，onDispose 只会真正执行一次。 */
  dispose(): Promise<void>
}

/**
 * 创建一个带幂等清理能力的资源句柄（类似 Python 的 with 上下文清理思想）。
 */
export function createScopedResource(
  onDispose: () => void | Promise<void>,
): ScopedResource {
  // 用变量保存首次清理的 Promise；只要不为 null，就说明已经触发过清理
  let disposePromise: Promise<void> | null = null
  // 记录资源是否已经标记为已释放
  let isDisposed = false

  return {
    // 使用 getter 暴露只读状态，防止外部不小心改写
    get disposed(): boolean {
      return isDisposed
    },

    // 幂等的 dispose 方法：重复调用或并发调用都只会执行一次 onDispose
    dispose(): Promise<void> {
      // 如果之前已经开始清理了，直接复用同一个 Promise 返回
      if (disposePromise !== null) {
        return disposePromise
      }
      // 立刻标记为已释放，避免并发再次进入
      isDisposed = true
      // 把同步或异步的 onDispose 统一包装成 Promise，方便调用者统一 await
      disposePromise = Promise.resolve().then(() => onDispose())
      return disposePromise
    },
  }
}
