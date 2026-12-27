# 3.3 高可用弹性工程：Waterfall 退避重试、三态熔断器与多路由 Failover

> **本讲目标**：线上大模型 API 经常出现 429 限流、503 抖动和跨国链路丢包。这一讲利用 `llm/stream` waterfall 的洋葱结构，在不改 `LlmRuntime` 一行核心代码的前提下，叠加自动退避重试中间件、三态熔断器（`CLOSED / OPEN / HALF_OPEN`）和主备路由自动 Failover 插件。
>
> **配套实验**：`pnpm stage3:ex2` & `pnpm stage3:ex4`

---

## 1. 先算一笔重试风暴的账

假设主路由 `primary` 某个机房出现故障，每次请求都会挂满 10 秒再返回 HTTP 503：

- **只开重试（`maxRetries: 3`）、没有熔断器**：每个用户请求都会死磕 `primary` 三次，每次等 10 秒。用户干等 30 秒后拿到的仍然是报错，与此同时，成倍放大的重试流量还会把刚要恢复的上游再次打垮——这就是典型的重试风暴（Retry Storm）。
- **加上三态熔断器与自动 Failover**：连续失败达到阈值（例如 2 次）后，熔断器跳闸进入 `OPEN`。接下来冷却期（例如 10 秒）内的所有新请求连 1 毫秒都不会浪费在故障主路由上，直接切到健康的备用路由 `backup`；等冷却期结束，再放行探活请求（`HALF_OPEN`），确认主路由恢复就复位回 `CLOSED`。

![阶段 3：Mini LLM Gateway —— 熔断器、Failover 故障转移与实时观测台](/images/stage3-gateway-failover.svg)

---

## 2. 第一道防线：Waterfall 自动退避重试（`createLlmRetryPlugin`）

在 `stages/stage-03-llm-streaming/capstone/llm-runtime.ts` 中，重试中间件守着一条硬边界：

> **只在 `emittedAnyVisible === false`（尚未向上游吐出任何可见 delta）且 `failure.retryable === true` 时才允许原地重试。**

原因很直接。如果模型已经往终端流式吐出了“根据分析，我建议选择方”，此时网络突然断开，你直接重发第二次请求并把新流拼在后面，用户屏幕上就会出现两段拼错位的话：“根据分析，我建议选择方你好！关于你的问题，我认为……”。

因此我们在生成器里先通过 `emittedAnyVisible` 守住首帧边界：在尚未吐出可见内容之前收到可重试错误，就直接丢弃这次失败尝试、退避等待，再调用 `next(request, signal)`；一旦可见内容已经开始输出，就停止原地重试，把终态如实交给上层处理。

> [!TIP]
> **工程权衡**：全量缓冲虽然简单，但会牺牲首字延迟（TTFT）。在真实长文本服务里，更合适的做法是只在收到第一个可见 delta 之前缓冲，拿到首个可见 delta 就立即放行并关掉原地重试开关。这样既能无感消化最常见的首包 429/503，又不拖慢正常请求的 TTFT。

---

## 3. 第二道防线：三态熔断器 `ProviderCircuitBreaker`

打开 `stages/stage-03-llm-streaming/capstone/circuit-breaker.ts`，状态机的转换关系如下：

```text
         连续失败 >= failureThreshold
  ┌──────────────────────────────────────┐
  │                                      ▼
[CLOSED 闭合]                       [OPEN 断开]
  正常放行主路由                     冷却期内直接跳过（秒切备路由）
  ▲                                      │
  │   探活成功                            │  now - openedAt >= cooldownMs
  │  (recordSuccess)                     ▼
  └──────────────────────────── [HALF_OPEN 半开]
         探活失败 -> 立即重新 OPEN ──────┘
```

### 逐行检查三个核心方法

```ts
// 判断当前时刻是否允许尝试请求该路由（支持显式注入 now 时间戳便于确定性单测）
canAttempt(now = Date.now()): boolean {
  // 1. CLOSED（健康闭合）：正常放行
  if (this.state === 'CLOSED') return true
  // 2. OPEN（熔断断开）：冷却期未满直接短路跳过；已满则转入 HALF_OPEN 放行探活
  if (this.state === 'OPEN') {
    if (now - this.openedAt >= this.cooldownMs) {
      this.state = 'HALF_OPEN'
      return true
    }
    return false
  }
  // 3. HALF_OPEN（半开探活）：放行试探请求
  return true
}

// 探活或正常请求成功：清零连续失败计数并复位为 CLOSED
recordSuccess(): void {
  this.consecutiveFailures = 0
  this.state = 'CLOSED'
}

// 记录一次失败：HALF_OPEN 探活失败立即重新跳闸回 OPEN；CLOSED 连续失败达阈值则跳闸 OPEN
recordFailure(reason: string, now = Date.now()): void {
  this.lastFailure = reason
  this.consecutiveFailures += 1
  if (this.state === 'HALF_OPEN' || this.consecutiveFailures >= this.failureThreshold) {
    this.state = 'OPEN'
    this.openedAt = now
    this.totalTrips += 1
  }
}
```

这里有一个写测试很省心的细节：`canAttempt(now = Date.now())`、`recordFailure(reason, now = Date.now())` 和 `snapshot(now = Date.now())` 都允许显式注入时间戳 `now`。在 Vitest 里可以直接传 `100`、`110`、`120`、`130`、`200`，在 1 毫秒内确定性地验证完 `CLOSED → OPEN → HALF_OPEN → CLOSED`，不需要写容易抖动的 `sleep(10000)`。

---

## 4. 中间件内外顺序为什么不能反

在阶段 3 的 `gateway-server.ts` 中，挂载顺序如下：

1. `createLlmRetryPlugin`（内层：贴近单个适配器）
2. `createFailoverCircuitBreakerPlugin`（外层：包裹主备路由切换）
3. `createQuotaMeterPlugin`（最外层 `{ prepend: true }`：控制总预算并观测全局 TTFT）

请求经过的洋葱链路是：

```text
请求进入 -> QuotaMeter (查预算/起表计时)
         -> Failover + CircuitBreaker (选 primary；若 OPEN 直接跳 backup)
         -> Retry (对选中路由做短暂抖动退避重试)
         -> 真实适配器 (Mock / DeepSeek SSE)
```

把顺序倒过来会产生明显 Bug：

- 如果 `Retry` 套在 `Failover` 外面，备路由切换逻辑会被外层重试反复包裹，很容易出现重复探测甚至把已经熔断的路由再次拖进来。
- 如果 `QuotaMeter` 放在最里面，用户明明只发了 1 次请求，内部重试了 2 次、切了 1 次备路由，观测台就会统计成 3 次失败请求，而且超预算拦截也不再能拦在所有下游动作之前。

---

## 5. 反面踩坑：切换备路由时的 `routedReq` 不可变拷贝

```ts
// 反例：原地修改传入的 request.config.provider
request.config.provider = candidateProvider
// 后果：破坏了调用方的只读对象，事后日志再也查不出用户最初请求的是哪条主路由

// 正例（见 circuit-breaker.ts）：仅在切到备用路由时浅拷贝出新的 routedReq
const routedReq: LlmRequest =
  candidateProvider === request.config.provider
    ? request
    : { ...request, config: { ...request.config, provider: candidateProvider } }
```

---

## 6. 两类重试的分工与策略解耦

随着系统演进，重试逻辑可以进一步从核心运行时中解耦出来：

- 重试策略本身作为独立插件挂载在 `llm/stream` waterfall 上，`ctx.llm` 运行时本身始终不关心具体重试策略。
- 错误分类和退避曲线（含随机抖动 Jitter）抽成纯函数，并尊重服务端返回的 `Retry-After` 响应头。
- 最重要的是严格区分两类重试：“请求成功发出前的传输重试”放在 `llm/stream` 中间件里处理；而“拿到 `context-overflow` 后需要压缩上下文再重发”的恢复重试则交给压缩插件在开放步骤内走 `agent/request-finish` 处理（见 [阶段 5.4](/stages/stage-05/04-cancellation-and-turn-stopping) 与后续上下文压缩章节）。两类重试的触发条件和状态作用域不同，混在一起会导致死循环。

---

## 7. 动手实验与思考题

运行本讲的两份实验脚本，观察退避重试恢复和熔断器三态切换：

```bash
pnpm stage3:ex2   # 模拟两次 429 限流 -> 第 3 次自动成功
pnpm stage3:ex4   # 模拟主节点故障 -> 熔断 OPEN 秒切备路由 -> 冷却探活恢复 CLOSED
```

**思考题：**
1. 如果 100 个并发请求在 `OPEN` 冷却期刚结束的那一毫秒同时到达 `HALF_OPEN`，目前的 `canAttempt()` 会放行 1 个还是 100 个？如果要实现“单飞探活（只放行 1 笔）”，需要加什么状态字段？
2. 为什么退避延迟通常要叠加随机抖动（Exponential Backoff + Full Jitter），而不是固定写 `delay = 1000ms * attempt`？
3. 当 `emittedVisible === true` 后主路由突然断流，为什么应该停止切换备路由并把错误透传出去？

---

<!-- BEGIN FULL-SOURCE:stage3-retry-cb -->

### 完整可运行源码（重试中间件 + 三态熔断器与 Failover）

#### 示例 3-2：Waterfall 自动退避重试

完整文件：`stages/stage-03-llm-streaming/examples/02-waterfall-retry-middleware.ts`

```ts
/**
 * 示例 3-2：用 llm/stream Waterfall 实现零侵入自动重试
 *
 * 运行方式：
 *   pnpm stage3:ex2
 *
 * 演示 DeepSeek Harness 的精妙解耦：
 * 核心 `LlmRuntime` 根本不知道什么是“重试”——重试只是一个监听 `llm/stream` waterfall 的独立插件！
 *
 * 预期输出说明：
 * - 前 2 次调用返回可重试的 `RATE_LIMIT (429)` 且未产出任何可见内容，中间件自动退避并触发 `llm/retry` 事件；
 * - 第 3 次调用成功，上层调用方只发起过 1 次 `llm.stream()` 却无感拿到了最终回复。
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  assembleStream,
  createLlmRetryPlugin,
  createLlmRuntimePlugin,
  MockLlmAdapter,
  type LlmRuntime,
} from '../capstone/llm-runtime.ts'

async function main() {
  // 1. 创建插件上下文，先注册核心 LlmRuntime，再叠加独立的重试中间件插件
  const ctx = new MiniContext('stage3-retry-demo')
  ctx.plugin(createLlmRuntimePlugin())
  ctx.plugin(createLlmRetryPlugin({ maxRetries: 3, baseDelayMs: 20 }))

  // 2. 监听重试观测事件（方便在生产环境接入告警、日志或 UI 提示条）
  ctx.on('llm/retry', (info: { attempt: number; maxRetries: number; failure: { code: string; message: string } }) => {
    console.log(`⚠️ [Retry 中间件] 第 ${info.attempt}/${info.maxRetries} 次重试，原因: ${info.failure.code} (${info.failure.message})`)
  })

  // 3. 注册故障注入适配器：利用 callIndex 模拟前两次遇到 429 限流，第 3 次恢复正常
  const llm = ctx.getService<LlmRuntime>('llm')
  llm.registerAdapter(
    new MockLlmAdapter((_, callIndex) => {
      if (callIndex < 2) {
        return {
          failWith: { code: 'RATE_LIMIT', status: 429, message: '请求过于频繁，请稍后重试', retryable: true },
        }
      }
      return { text: '🎉 经过自动重试后，成功拿到模型回复！' }
    }),
  )

  // 4. 业务层只发一次请求，自动享受透明退避重试恢复
  const res = await assembleStream(
    llm.stream({
      config: { provider: 'mock', model: 'mock-v1' },
      messages: [{ role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '测试重试' }] }],
    }),
  )

  // 5. 打印最终组装结果并释放插件上下文
  console.log('最终结果:', res.blocks)
  ctx.dispose()
}

main()
```

#### 示例 3-4：三态熔断器与主备自动切换

完整文件：`stages/stage-03-llm-streaming/examples/04-circuit-breaker-failover.ts`

```ts
/**
 * 示例 3-4：三态熔断器（CLOSED / OPEN / HALF_OPEN）+ 主备路由自动 Failover
 *
 * 运行方式：
 *   pnpm stage3:ex4
 *
 * 预期输出说明：
 * - 请求 #1、#2：primary 连续故障达到阈值 2，每次自动 Failover 至 backup，第 2 次后熔断器跳闸为 OPEN；
 * - 请求 #3：冷却期（80ms）内直接触发 `llm/breaker-skip`，不再浪费时间请求故障主节点；
 * - 等待 100ms 冷却到期且 primary 恢复后：第 4 次请求进入 HALF_OPEN 探活并成功，熔断器自动归位 CLOSED。
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createFailoverCircuitBreakerPlugin, type FailoverCircuitBreakerService } from '../capstone/circuit-breaker.ts'
import { assembleStream, createLlmRuntimePlugin, MockLlmAdapter, type LlmRuntime } from '../capstone/llm-runtime.ts'

async function main(): Promise<void> {
  // 1. 挂载核心运行时与熔断转移插件（连续失败 2 次跳闸，冷却 80ms，primary -> backup）
  const ctx = new MiniContext('failover-demo')
  ctx.plugin(createLlmRuntimePlugin())
  ctx.plugin(
    createFailoverCircuitBreakerPlugin({
      failureThreshold: 2,
      cooldownMs: 80,
      routes: [{ primary: 'primary', fallbacks: ['backup'] }],
    }),
  )

  // 2. 订阅故障转移与熔断跳过事件，直观展示状态机每一次保护动作
  ctx.on('llm/failover', (info: { from: string; to: string }) => {
    console.log(`  🔁 [Failover] 主路由 "${info.from}" 失败，已自动切换至备路由 "${info.to}"`)
  })
  ctx.on('llm/breaker-skip', (info: { provider: string; state: string }) => {
    console.log(`  ⛔ [Breaker] 路由 "${info.provider}" 状态为 ${info.state}，跳过主路由直连备路由！`)
  })

  const llm = ctx.getService<LlmRuntime>('llm')
  const cb = ctx.getService<FailoverCircuitBreakerService>('circuitBreaker')

  // 3. 用布尔开关控制主节点健康状态，配合永远健康的 backup 节点演练完整自愈周期
  let primaryHealthy = false
  llm.registerAdapter(
    new MockLlmAdapter(() => {
      if (!primaryHealthy) {
        return { failWith: { code: 'NETWORK_ERROR', status: 503, message: '主节点维护中', retryable: true } }
      }
      return { text: '✅ 主路由 primary 已恢复健康并响应！' }
    }, 'primary'),
  )
  llm.registerAdapter(new MockLlmAdapter(() => ({ text: '🛡️ 备路由 backup 接管响应！' }), 'backup'))

  // 4. 第一阶段：连续发送 3 次请求，观察 CLOSED -> OPEN 跳闸以及短路跳过行为
  console.log('=== 第 1~3 次请求：主路由故障 -> 触发熔断 OPEN -> 第 3 次直接跳过主路由 ===')
  for (let i = 1; i <= 3; i++) {
    const res = await assembleStream(llm.stream({ config: { provider: 'primary', model: 'm1' }, messages: [] }))
    console.log(`  请求 #${i} 结果:`, (res.blocks[0] as { text?: string })?.text)
  }
  console.log('  当前熔断器快照:', cb.snapshots())

  // 5. 第二阶段：模拟主节点恢复并等待冷却期到期，观察 HALF_OPEN 探活成功后回到 CLOSED
  console.log('\n=== 等待冷却到期 & 主路由恢复，触发 HALF_OPEN 探活 -> 回到 CLOSED ===')
  primaryHealthy = true
  await new Promise((r) => setTimeout(r, 100))
  const recovered = await assembleStream(llm.stream({ config: { provider: 'primary', model: 'm1' }, messages: [] }))
  console.log('  恢复请求结果:', (recovered.blocks[0] as { text?: string })?.text)
  console.log('  恢复后熔断器快照:', cb.snapshots())

  ctx.dispose()
}

main()
```

#### 配套核心模块：circuit-breaker.ts

完整文件：`stages/stage-03-llm-streaming/capstone/circuit-breaker.ts`

```ts
/**
 * 阶段 3 大作业模块：三态熔断器（Circuit Breaker）与多路由故障转移（Failover）中间件
 *
 * 为什么光靠重试不够？
 * 当主路由出现持续宕机时，无限重试会制造“重试风暴”，让每个用户都干等到超时。
 * 三态熔断器在检测到连续故障后迅速跳闸，配合 Failover 自动将流量切换至健康备路由。
 *
 * 状态机：
 * - CLOSED（闭合）：正常放行主路由；连续失败次数达到 `failureThreshold` 时跳闸进入 OPEN。
 * - OPEN（断开）：冷却期 `cooldownMs` 内直接短路跳过故障主路由，秒切备用路由（Failover）！
 * - HALF_OPEN（半开）：冷却期到期后放行探活请求；若成功则归位 CLOSED，失败则重新进入 OPEN。
 */

import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { LlmFailure, LlmRequest, StreamChunk } from './llm-runtime.ts'

/** 熔断器三态枚举：闭合(正常) / 断开(短路跳过) / 半开(冷却结束等待探活) */
export type BreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN'

/** 供观测台与 `/api/metrics` 展示的单路由熔断器只读快照。 */
export interface BreakerSnapshot {
  /** 路由对应的 provider 名称 */
  readonly provider: string
  /** 当前所处状态（若冷却期已到，读取快照时会自动推进到 HALF_OPEN） */
  readonly state: BreakerState
  /** 当前连续失败次数（一次成功即清零） */
  readonly consecutiveFailures: number
  /** 历史累计跳闸进入 OPEN 的总次数 */
  readonly totalTrips: number
  /** 最近一次失败原因摘要（可选） */
  readonly lastFailure?: string
  /** 仅在 OPEN 状态下存在：预计结束冷却、可重新探活的时间戳（ms） */
  readonly nextRetryAt?: number
}

/** 主备故障转移路由规则。 */
export interface FailoverRouteRule {
  /** 首选主路由 provider */
  readonly primary: string
  /** 按优先级顺序尝试的备用路由列表 */
  readonly fallbacks: readonly string[]
}

/** 熔断器与 Failover 插件配置项。 */
export interface CircuitBreakerOptions {
  /** 连续失败多少次后熔断（默认 2） */
  readonly failureThreshold?: number
  /** 熔断后冷却时间毫秒数（默认 10_000） */
  readonly cooldownMs?: number
  /** 主备路由映射表 */
  readonly routes?: readonly FailoverRouteRule[]
}

/**
 * 单个 provider 的三态熔断器状态机。
 * 所有时间相关方法都支持显式传入 `now = Date.now()`，便于单元测试用固定时间戳在 1ms 内验证完整状态流转。
 */
export class ProviderCircuitBreaker {
  readonly provider: string
  /** 连续失败阈值：在 CLOSED 状态下达到该值即跳闸进入 OPEN */
  private readonly failureThreshold: number
  /** 冷却时长（毫秒）：在 OPEN 状态下经过该时间后转入 HALF_OPEN 探活 */
  private readonly cooldownMs: number
  /** 当前熔断器状态 */
  private state: BreakerState = 'CLOSED'
  /** 连续失败计数器（任意一次成功请求都会归零） */
  private consecutiveFailures = 0
  /** 最近一次跳闸进入 OPEN 的时间戳（ms） */
  private openedAt = 0
  /** 历史累计跳闸总次数，用于运维告警与观测统计 */
  private totalTrips = 0
  /** 最近一次失败原因描述 */
  private lastFailure?: string

  constructor(provider: string, failureThreshold = 2, cooldownMs = 10_000) {
    this.provider = provider
    this.failureThreshold = failureThreshold
    this.cooldownMs = cooldownMs
  }

  /**
   * 判断当前时刻是否允许向该 provider 发起请求。
   * 状态转换副作用：当处于 `OPEN` 且冷却期已过时，会自动推进到 `HALF_OPEN` 并返回 `true`。
   */
  canAttempt(now = Date.now()): boolean {
    // CLOSED：正常健康状态，直接放行
    if (this.state === 'CLOSED') return true
    // OPEN：检查是否熬过冷却期；未满则短路拒绝，已满则进入 HALF_OPEN 放行探活
    if (this.state === 'OPEN') {
      if (now - this.openedAt >= this.cooldownMs) {
        this.state = 'HALF_OPEN'
        return true
      }
      return false
    }
    // HALF_OPEN：允许当前探活请求
    return true
  }

  /** 记录一次成功响应：清零连续失败计数，并将状态恢复为 `CLOSED`。 */
  recordSuccess(): void {
    this.consecutiveFailures = 0
    this.state = 'CLOSED'
  }

  /**
   * 记录一次失败响应并按规则推进状态机。
   * - `HALF_OPEN` 下探活失败只需 1 次就会立即重新跳闸回 `OPEN` 并重置冷却计时；
   * - `CLOSED` 下连续失败达到 `failureThreshold` 时跳闸进入 `OPEN`。
   */
  recordFailure(reason: string, now = Date.now()): void {
    this.lastFailure = reason
    this.consecutiveFailures += 1
    if (this.state === 'HALF_OPEN' || this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'OPEN'
      this.openedAt = now
      this.totalTrips += 1
    }
  }

  /** 导出当前熔断器的只读状态快照（若冷却期已过会先同步推进至 `HALF_OPEN`）。 */
  snapshot(now = Date.now()): BreakerSnapshot {
    if (this.state === 'OPEN' && now - this.openedAt >= this.cooldownMs) {
      this.state = 'HALF_OPEN'
    }
    return {
      provider: this.provider,
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      totalTrips: this.totalTrips,
      ...(this.lastFailure ? { lastFailure: this.lastFailure } : {}),
      ...(this.state === 'OPEN' ? { nextRetryAt: this.openedAt + this.cooldownMs } : {}),
    }
  }
}

/**
 * 熔断与多路由转移管理服务（挂载在 `ctx.circuitBreaker`）。
 * 负责维护每个 provider 独立的熔断器实例，以及 `primary -> fallbacks` 候选路由表。
 */
export class FailoverCircuitBreakerService {
  private readonly breakers = new Map<string, ProviderCircuitBreaker>()
  private readonly routeMap = new Map<string, readonly string[]>()
  private readonly failureThreshold: number
  private readonly cooldownMs: number

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 2
    this.cooldownMs = options.cooldownMs ?? 10_000
    for (const rule of options.routes ?? []) {
      // 复制数组以避免调用方后续修改外部数组影响内部路由表
      this.routeMap.set(rule.primary, [...rule.fallbacks])
    }
  }

  /** 动态注册或更新某个主路由对应的备用路由列表。 */
  registerRoute(primary: string, fallbacks: readonly string[]): void {
    this.routeMap.set(primary, [...fallbacks])
  }

  /** 懒加载获取指定 provider 的熔断器实例（首次访问时自动按全局默认阈值创建）。 */
  breakerFor(provider: string): ProviderCircuitBreaker {
    let b = this.breakers.get(provider)
    if (!b) {
      b = new ProviderCircuitBreaker(provider, this.failureThreshold, this.cooldownMs)
      this.breakers.set(provider, b)
    }
    return b
  }

  /** 返回按尝试优先级排列的候选路由列表：`[primary, ...fallbacks]`。 */
  candidatesFor(primary: string): string[] {
    return [primary, ...(this.routeMap.get(primary) ?? [])]
  }

  /** 返回所有已创建熔断器的实时状态快照数组，供观测台展示。 */
  snapshots(): BreakerSnapshot[] {
    return [...this.breakers.values()].map((b) => b.snapshot())
  }
}

/**
 * 创建三态熔断器与自动 Failover 插件，挂载在 `llm/stream` waterfall 上。
 *
 * 推荐挂载顺序（从内到外）：
 * `Retry`（内层，贴近单路由应对瞬时抖动） -> `FailoverCircuitBreaker`（中层，负责跳闸切备） -> `QuotaMeter`（最外层 `prepend: true`，守住总预算与全局 TTFT）。
 *
 * 安全不变式：
 * - 切备路由时使用浅拷贝创建 `routedReq`，绝不原地篡改调用方传入的只读 `request` 对象；
 * - 仅在尚未发出任何可见 delta（`emittedVisible === false`）时才允许切换到备路由。
 */
export function createFailoverCircuitBreakerPlugin(options: CircuitBreakerOptions = {}): PluginDefinition {
  return {
    name: 'llm-failover-circuit-breaker',
    inject: ['llm'],
    provides: ['circuitBreaker'],
    apply(ctx: MiniContext) {
      const svc = new FailoverCircuitBreakerService(options)
      ctx.provide('circuitBreaker', svc)

      ctx.on(
        'llm/stream',
        (
          request: LlmRequest,
          signal: AbortSignal | undefined,
          next: (req?: LlmRequest, sig?: AbortSignal) => AsyncIterable<StreamChunk>,
        ) => {
          async function* guardedStream(): AsyncIterable<StreamChunk> {
            // 1. 生成有序候选路由列表：主路由优先，备用路由依次兜底
            const candidates = svc.candidatesFor(request.config.provider)
            let lastFailure: LlmFailure | null = null

            for (const candidateProvider of candidates) {
              const breaker = svc.breakerFor(candidateProvider)
              // 2. 若该候选路由正处于熔断 OPEN 且未过冷却期，直接跳过并发出观测事件
              if (!breaker.canAttempt()) {
                ctx.emit('llm/breaker-skip', { provider: candidateProvider, state: breaker.snapshot().state })
                continue
              }

              // 3. 不可变路由改写：仅在切换至备用路由时浅拷贝 config.provider，保留原 request 纯净
              const routedReq: LlmRequest =
                candidateProvider === request.config.provider
                  ? request
                  : { ...request, config: { ...request.config, provider: candidateProvider } }

              const buffered: StreamChunk[] = []
              let emittedVisible = false
              let failed: LlmFailure | null = null

              // 4. 调用下游（Retry + 真实适配器），缓冲分片并检测是否报错
              for await (const chunk of next(routedReq, signal)) {
                if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
                  failed = chunk.reason.failure
                  break
                }
                if (
                  chunk.type === 'text-delta' ||
                  chunk.type === 'reasoning-delta' ||
                  chunk.type === 'tool-call-delta'
                ) {
                  emittedVisible = true
                }
                buffered.push(chunk)
              }

              // 5. 若当前路由成功完成：通知熔断器恢复健康（清零失败计数 / 回到 CLOSED）
              if (!failed) {
                breaker.recordSuccess()
                if (candidateProvider !== request.config.provider) {
                  ctx.emit('llm/failover', { from: request.config.provider, to: candidateProvider })
                }
                for (const c of buffered) yield c
                return
              }

              // 6. 当前路由失败：记录失败次数（可能触发熔断跳闸 OPEN）
              //    只有尚未吐出可见内容前出错才安全切换到备路由（防止用户看到拼接混乱的半截回复！）
              breaker.recordFailure(`${failed.code}: ${failed.message}`)
              lastFailure = failed
              if (emittedVisible) {
                for (const c of buffered) yield c
                yield { type: 'finish', reason: { kind: 'error', failure: failed } }
                return
              }
            }

            // 7. 所有候选路由均失败或均处于 OPEN 熔断状态：返回最后一次错误或合成全部熔断错误
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: lastFailure ?? {
                  code: 'NETWORK_ERROR',
                  message: `所有候选路由均处于熔断 OPEN 状态: [${candidates.join(', ')}]`,
                  retryable: false,
                },
              },
            }
          }

          return guardedStream()
        },
      )
    },
  }
}
```

<!-- END FULL-SOURCE:stage3-retry-cb -->

---

## 8. 2026 前沿拓展实验室

1. **多级模型降级（Semantic / Cost Failover）**：Failover 不只是“DeepSeek 官方 API → 第三方托管 DeepSeek”，还可以配置降级链——例如 `deepseek-reasoner` 超时或限流时自动切到响应更快的 `deepseek-chat`（或本地 Ollama 模型），高峰期优先保住可用率。
2. **动手挑战**：给 `ProviderCircuitBreaker` 增加一个 `halfOpenProbeInFlight: boolean` 字段，实现严格的“半开单飞探活”，并补一条并发探活测试验证不会同时放行多笔请求。
3. **下一讲预告**：[3.4 适配器 Seam 与预算护栏：离线 Mock、DeepSeek SSE 与实时计量插件](/stages/stage-03/04-multi-provider-adapter-and-quota)。
