# 11.2 Vixie Cron 调度服务与 HMAC-SHA256 Webhook 运行时

> **本讲目标**：让 `dsh` 从“只有人敲回车才会动”的被动工具，升级为能被时间和外部事件可靠唤醒的自动化平台——手写零依赖的 5 字段 **Vixie Cron 解析与求值器**，构建支持乐观并发锁与追赶折叠的 **`ScheduleService`（`ctx.schedule`）**，并用常量时间 **HMAC-SHA256** 原始字节校验实现抗篡改、故障隔离的 **`WebhookRuntime` & `GitHubWebhookAdapter`**。
>
> **配套实验**：`pnpm stage11:ex3`

---

## 1. 被动对话只是 Agent 的一半价值

在前面十个阶段里，每一次 Turn 都始于用户在终端或浏览器里按下发送键。但在真实的研发团队中，大量高价值任务并不等人主动发起：

- 每天早上 9 点（按 `Asia/Shanghai` 时区），汇总过去 24 小时的失败用例并推送到指定会话；
- 每当 GitHub 仓库收到 `push` 或 `pull_request` 事件，在毫秒级返回 `202 Accepted`，然后异步触发代码审查与变更摘要；
- 在笔记本休眠了一整夜、错过 12 次定时轮询之后，醒来时只补投递**最新的一次**，而不是把 12 份重复日报瞬间砸爆模型配额。

把“时间驱动”与“事件驱动”接进 Agent 平台，最容易踩的坑有两个：**一是对 Cron 语义和时区的一知半解，二是 Webhook 验签顺序与并发排空漏洞。**

![阶段 11：自动化触发层（Vixie Cron 调度与 HMAC-SHA256 Webhook 运行时）](/images/stage11-schedule-cron-and-webhook.svg)

`stages/stage-11-protocols-and-multi-surface/capstone/automation-triggers.ts` 用零第三方依赖把这两套机制写得清清楚楚。

---

## 2. 零依赖 5 字段 Vixie Cron：OR vs AND 语义与时区投影

网上很多手写 Cron 解析器会在 `dom`（几号）和 `dow`（星期几）同时出现时写错逻辑。

### 经典 Vixie 规则：不要一律用 AND

考虑表达式 `0 9 15 * 1`：它表示“每月 **15 号**早上 9 点”，同时限制了“**周一**早上 9 点”。在经典 Vixie Cron 规范里：

- 当 `dom` 与 `dow` **都不是**通配符 `*` 时，采用 **OR** 语义——满足“15 号”**或**“周一”任意一条即触发；
- 只有当 `dom` 或 `dow` 至少有一方是 `*` 时，才采用 **AND** 语义。

这就是为什么 `parseCronField()` 除了返回展开后的 `values: Set<number>` 之外，还特意保留了一个 `wildcard: boolean` 标记。随后 `matchesCronParts()` 的核心判断就极其直白：

```ts
const domMatch = cron.dom.values.has(parts.dom)
const dowMatch = cron.dow.values.has(parts.dow)

if (!cron.dom.wildcard && !cron.dow.wildcard) {
  return domMatch || dowMatch
}
return domMatch && dowMatch
```

同时，在解析 `dow` 字段时，我们传入归一化函数 `(v) => (v === 7 ? 0 : v)`，兼容 `0` 与 `7` 同时代表周日的历史习惯。对于步长与范围语法，支持 `*`、单个数字、`a-b`、`*/n`、`a-b/n` 与逗号列表，并在越界或非法步长时第一时间抛出明确错误。

### 用 `Intl.DateTimeFormat` 做显式时区投影

服务器容器通常运行在 `UTC`，而团队排班往往使用 `Asia/Shanghai`、`America/New_York` 等 IANA 时区。`getZonedParts()` 直接复用运行时内建的 `Intl.DateTimeFormat('en-US', { timeZone, ..., hour12: false })`，通过 `formatToParts()` 提取目标时区的本地年月日、星期与时分，并特意处理了部分 ICU 实现在午夜将小时格式化为 `24` 的边界（`rawHour === 24 ? 0 : rawHour`）。

在向前搜索下一次触发时刻时，`nextCronTime()` 先把起始时间戳对齐到下一个整分钟，再执行轻量跳步优化：如果月份、日期或小时不匹配，就直接跳到下一个整点（`minutesToNextHour * 60_000`），并设置默认 `maxScanDays = 732` 上限，避免传入 `0 9 31 2 *`（2 月 31 号）这类永远不可能命中的表达式时把 CPU 跑死在无限循环里。

---

## 3. `ScheduleService`：乐观并发锁、最小间隔下限与追赶折叠

有了精确的时间求值器，`ScheduleService`（`ctx.schedule`）在此基础上补齐了生产调度服务必须具备的五项工程约束。

### 一、六种调度类型与三类投递目标

`ScheduleTiming` 是一个严格的判别联合类型：

| `kind` | 含义 | 是否一次性 |
| :--- | :--- | :--- |
| `after` | 相对当前时刻延迟 `delayMs` 毫秒后执行 | 是（执行后自动禁用） |
| `at` | 在指定绝对时间戳 `timestamp` 执行 | 是（执行后自动禁用） |
| `every` | 每隔 `intervalMs` 毫秒周期执行 | 否 |
| `daily` | 每天按指定 `hour`/`minute`/`timeZone` 执行 | 否 |
| `weekly` | 每周指定 `dayOfWeek`、`hour`/`minute`/`timeZone` 执行 | 否 |
| `cron` | 任意 5 字段 Vixie Cron + 显式 `timeZone` | 否 |

投递目标 `ScheduleDeliveryTarget` 区分了 `'session'`（续写已有会话 `targetSessionId`）、`'new_once'`（单次新会话）与 `'new'`（每次触发创建新会话），把“什么时候触发”与“结果写到哪里”解耦。

### 二、`expectedUpdatedAt` 乐观并发锁

当用户同时在 Web Studio 和 CLI 里编辑同一条定时任务时，盲目覆盖会让先保存的那份修改悄无声息地丢失。`ScheduleService.update(id, expectedUpdatedAt, patch)` 强制要求调用方携带上一次读取到的 `updatedAt` 版本时间戳。如果与当前记录不一致，立即抛出 `ScheduleConflictError`，携带稳定错误码 `code: 'schedule_conflict'`，让上游 UI 有机会提示用户刷新并解决冲突。

同时，每次更新成功时，服务会计算 `Math.max(this.now(), existing.updatedAt + 1)`，确保即使两次连续更新发生在同一毫秒内，`updatedAt` 仍然严格单调递增——这是一个在高速单元测试里非常容易救命的小细节。

### 三、最小投递间隔下限（`minDeliveryIntervalMs`）

为了防止手误配置 `{ kind: 'every', intervalMs: 10 }` 瞬间打爆宿主与 LLM 账单，`ScheduleService` 默认设置了 `minDeliveryIntervalMs = 1000`。这个下限会在两个地方同时生效：创建/更新时直接拒绝低于下限的 `every` 周期，以及在 `runDue()` 执行时检查 `atMs - record.lastRunAt < this.minDeliveryIntervalMs`。

### 四、追赶折叠（catch-up-latest-only）

假如你的机器合盖休眠了一整天，重新唤醒调用 `runDue()` 时，某个每小时执行一次的任务已经错过了 20 个触发点。错误的做法是在一个 `while` 循环里连续投递 20 次；正确的做法是像 `runDue()` 里那样把中间错过的周期全部折叠跳过：

```ts
let missedCount = 0
let scheduledFor = record.nextRunAt
let nextFuture = computeNextRunAt(record.timing, scheduledFor)
if (record.timing.kind !== 'after' && record.timing.kind !== 'at') {
  while (nextFuture !== null && nextFuture <= atMs) {
    missedCount += 1
    scheduledFor = nextFuture
    nextFuture = computeNextRunAt(record.timing, scheduledFor)
  }
}
```

最终只产生一条 `ScheduleDeliveryEntry`，但把被折叠跳过的次数如实记入 `missedCount` 字段，既避免了消息风暴，又保留了完整的审计线索。

### 五、有界投递历史与 JSON 持久化

投递历史 `deliveryHistory` 通过 `while (this.deliveryHistory.length > this.maxHistorySize) this.deliveryHistory.shift()` 严格限制条数（默认 `50`），防止长跑服务无限膨胀。提供 `persistPath` 时，每次创建、更新、删除或成功投递都会把 `{ version: 1, schedules, deliveryHistory }` 自动落盘并在构造时恢复。

---

## 4. `WebhookRuntime` 与 `GitHubWebhookAdapter`：先验签、快返回、隔离故障

Webhook 是把互联网上的不可信 HTTP 请求直接引入 Agent 宿主的入口，因此安全边界和资源生命周期管理缺一不可。

### 安全红线：在 `JSON.parse` 之前对原始字节执行常量时间 HMAC 校验

在 `GitHubWebhookAdapter` 中，请求处理遵循严格的三步顺序：

1. **原样收集 `Buffer`**：绝不提前把请求体转成 JSON 对象再重新 `JSON.stringify`——空白符、键顺序或数字精度的一丁点变化都会导致 HMAC 摘要彻底失效；
2. **常量时间验签**：调用 `verifyGitHubSignature(rawBody, this.secret, sig)`。它先检查 `sha256=` 前缀与缓冲长度是否相等，再用 `crypto.timingSafeEqual(expected, received)` 比对摘要，杜绝利用字节比较短路时间差进行的时序攻击。验签失败立即返回 HTTP `401`，此时 `JSON.parse` 根本还没被调用，哪怕攻击者发来畸形超大 JSON 也无法触发解析开销；
3. **立即返回 `202 Accepted`**：通过验签和 JSON 解析后，构造 `VerifiedWebhookDelivery`，立刻以 HTTP `202` 响应 GitHub（避免对方因下游 LLM 执行慢而超时重试），再通过 `setImmediate(() => this.runtime.dispatch(delivery))` 异步进入规则分发。

### `deepFreeze` 与即发即弃的按规则故障隔离

`WebhookRuntime.dispatch()` 在把投递对象交给多条订阅规则之前，会调用 `deepFreeze()` 递归冻结整个对象及其 `headers` 副本。这样某条规则即使不小心修改了 `payload` 里的字段，也绝不会污染其他并行规则看到的数据。

分发过程采用 **即发即弃 + 按规则故障隔离**：

- `dispatch()` 不等待慢规则执行完毕，只启动匹配任务并返回启动的在途任务数；
- 每条规则被包裹在独立的 `try / catch` 中，异常会被记录到 `errors` 数组里供观测查询，绝不会中断后续其他规则的执行。

### 可等待排空的 `disposer`

热重载插件或关闭宿主时，最怕“规则已经注销了，但后台还有一个正在跑的异步回调往已销毁的数据库连接写数据”。`WebhookRuntime.register()` 为每条规则维护独立的 `AbortController` 与 `inflight: Set<Promise<void>>`。调用它返回的异步 `disposer` 时，会依次：

1. 标记 `disposed = true` 并从规则表移除，阻止新投递进入；
2. 调用 `entry.controller.abort(...)`，把取消信号传递给在途回调；
3. `await Promise.allSettled(Array.from(entry.inflight))`，真正等待所有在途回调排空后再返回。

---

## 5. 动手实验与思考题

运行配套实验 `pnpm stage11:ex3`，重点核对三行输出：

1. `nextCronTime('0 9 15 * 1', new Date('2026-01-04T00:00:00Z'), 'UTC')` 的结果是 `2026-01-05T09:00:00.000Z`（周一，而非 15 号），直接验证了 `dom` 与 `dow` 同时受限时的 OR 语义；
2. `nextCronTime('0 9 * * *', ..., 'Asia/Shanghai')` 自动把上海时间早上 9 点投影为对应的 UTC 时间戳（`01:00:00.000Z`）；
3. `GitHubWebhookAdapter` 返回状态码 `202`，且规则收到的投递对象满足 `Object.isFrozen(delivery) === true`。

**自测思考题：**
1. 如果有人把 `parseCron('0 9 15 * 1')` 中的 `15` 改成 `*`，变成 `0 9 * * 1`，`matchesCronParts()` 的判定逻辑会从 OR 切换成什么？为什么？
2. 为什么 `GitHubWebhookAdapter` 要坚持先 `timingSafeEqual` 再 `JSON.parse`，而不是先解析 JSON 方便打日志后再校验签名？
3. 在 `ScheduleService.update()` 中，如果两次修改发生在同一个 `Date.now()` 毫秒内，没有 `Math.max(this.now(), existing.updatedAt + 1)` 会导致什么 bug？

---

## 6. 2026 前沿拓展实验室

在完成本讲的零依赖调度与 Webhook 引擎后，可以沿着以下三个方向继续演进：

- **Webhook 幂等去重与重试队列**：GitHub 等上游平台在网络抖动时会重发相同 `X-GitHub-Delivery` ID 的事件。可以在 `WebhookRuntime` 前端增加一个带 TTL 的 `deliveryId` 去重集合，并为高价值规则提供可选的持久死信队列（Dead-Letter Queue）。
- **分布式租约与多副本选主**：当 `dsh` 以多副本容器部署在 Kubernetes 上时，单机 `ScheduleService` 需要配合 Redis 租约或数据库行锁确保同一触发窗口只被一个宿主实例认领，同时继续保留 `schedule_conflict` 乐观并发锁。
- **夏令时（DST）切换策略**：对于 `America/New_York` 等存在夏令时跳变的时区，凌晨 `02:30` 在春季可能不存在、在秋季可能出现两次。生产级调度器通常会在策略字段中显式声明 `skip` 或 `shift-forward`，并结合本讲的 `Intl.DateTimeFormat` 逐分钟校验。

---

<!-- BEGIN FULL-SOURCE:stage11-ex3-auto -->

### 完整可运行源码（Vixie Cron 调度器与 HMAC Webhook 运行时）

#### 示例 11-3：宿主级 Schedule 与 GitHub Webhook

完整文件：`stages/stage-11-protocols-and-multi-surface/examples/03-schedule-cron-and-webhook.ts`

```ts
/**
 * 示例 03：Vixie Cron 调度服务与 GitHub HMAC-SHA256 Webhook
 *
 * 演示要点：
 * 1. 演示 `dom` 与 `dow` 同时受限时采用 OR 语义（经典 Vixie Cron）；
 * 2. 演示 `ScheduleService` 的 `expectedUpdatedAt` 乐观并发锁；
 * 3. 启动真实 `GitHubWebhookAdapter`，在 JSON 解析前对原始字节执行常量时间 HMAC 校验并返回 202。
 */

import crypto from 'node:crypto'
import {
  nextCronTime,
  ScheduleService,
  WebhookRuntime,
  GitHubWebhookAdapter,
} from '../capstone/automation-triggers.ts'

async function main() {
  const base = new Date('2026-01-04T00:00:00Z')
  console.log('OR 语义 (0 9 15 * 1, UTC):', nextCronTime('0 9 15 * 1', base, 'UTC').toISOString())
  console.log('时区语义 (0 9 * * *, Asia/Shanghai):', nextCronTime('0 9 * * *', base, 'Asia/Shanghai').toISOString())

  const scheduler = new ScheduleService({ minDeliveryIntervalMs: 1000 })
  const job = scheduler.create({
    name: 'weekly-audit',
    timing: { kind: 'weekly', dayOfWeek: 1, hour: 9, minute: 0, timeZone: 'Asia/Shanghai' },
    target: 'session',
    targetSessionId: 'main',
  })
  console.log('创建调度任务:', job.id, 'nextRunAt:', new Date(job.nextRunAt ?? 0).toISOString())

  const runtime = new WebhookRuntime()
  const disposeRule = runtime.register({
    id: 'print-push',
    provider: 'github',
    event: 'push',
    handler: (delivery) => {
      console.log('收到冻结 Webhook 投递:', delivery.event, 'frozen=', Object.isFrozen(delivery))
    },
  })

  const adapter = new GitHubWebhookAdapter({ secret: 'example-secret', runtime })
  try {
    const { url } = await adapter.start(0)
    const raw = Buffer.from(JSON.stringify({ ref: 'refs/heads/main' }))
    const sig = `sha256=${crypto.createHmac('sha256', 'example-secret').update(raw).digest('hex')}`
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': sig,
      },
      body: raw,
    })
    console.log('GitHub Webhook HTTP 状态码:', res.status)
    await new Promise((r) => setTimeout(r, 30))
  } finally {
    await disposeRule()
    await adapter.close()
    scheduler.dispose()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
```

#### 配套核心模块：automation-triggers.ts

完整文件：`stages/stage-11-protocols-and-multi-surface/capstone/automation-triggers.ts`

```ts
/**
 * ============================================================================
 * Stage 11 · 自动化触发层（Automation Triggers）
 * ----------------------------------------------------------------------------
 * 本模块提供宿主级两大自动化触发能力：
 * 1. 零依赖 5 字段 Vixie Cron 解析与求值器（`parseCron` / `nextCronTime`），
 *    完整保留经典 Vixie 语义：当 `dom` 与 `dow` 同时被限制时采用 OR，
 *    任意一方为通配符 `*` 时采用 AND，并支持基于 `Intl.DateTimeFormat` 的显式时区。
 * 2. `ScheduleService` (`ctx.schedule`)：支持 6 种调度类型、乐观并发锁
 *    (`expectedUpdatedAt` -> `schedule_conflict`)、最小投递间隔下限、
 *    追赶仅补最新一次（catch-up-latest-only）、有界投递历史与 JSON 持久化。
 * 3. `WebhookRuntime` (`ctx.webhookRuntime`) + `GitHubWebhookAdapter`：
 *    支持可等待的 disposer（中止并排空在途回调）、按规则故障隔离的即发即弃分发、
 *    冻结的 `VerifiedWebhookDelivery`，以及先对原始字节执行 `timingSafeEqual`
 *    HMAC-SHA256 校验、再解析 JSON 并立即返回 `202` 的 GitHub 适配器。
 * ============================================================================
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

// ============================================================================
// 一、零依赖 5 字段 Vixie Cron 解析与求值器
// ============================================================================

/** 单个 Cron 字段的解析结果 */
export interface ParsedCronField {
  values: Set<number>
  /** 是否为原始通配符 `*`（用于判断 dom/dow 的 OR vs AND 语义） */
  wildcard: boolean
}

/** 完整 5 字段 Vixie Cron 表达式结构 */
export interface ParsedCron {
  raw: string
  minute: ParsedCronField
  hour: ParsedCronField
  dom: ParsedCronField
  month: ParsedCronField
  dow: ParsedCronField
}

/** 解析单个字段（支持 `*`、数字、`a-b`、`*\/n`、`a-b/n`、逗号列表） */
function parseCronField(
  token: string,
  min: number,
  max: number,
  normalizeValue?: (v: number) => number,
): ParsedCronField {
  const values = new Set<number>()
  const trimmed = token.trim()
  const wildcard = trimmed === '*'

  for (const part of trimmed.split(',')) {
    const piece = part.trim()
    if (!piece) {
      throw new Error(`Empty cron field segment in "${token}"`)
    }

    const slashParts = piece.split('/')
    if (slashParts.length > 2) {
      throw new Error(`Invalid cron step syntax: "${piece}"`)
    }

    const rangePart = slashParts[0]!
    const step = slashParts[1] !== undefined ? Number(slashParts[1]) : 1
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step value: "${piece}"`)
    }

    let start: number
    let end: number

    if (rangePart === '*') {
      start = min
      end = max
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-')
      if (bounds.length !== 2) {
        throw new Error(`Invalid cron range: "${rangePart}"`)
      }
      start = Number(bounds[0])
      end = Number(bounds[1])
    } else {
      start = Number(rangePart)
      end = start
    }

    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      throw new Error(`Cron value out of range [${min}, ${max}]: "${piece}"`)
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalizeValue ? normalizeValue(v) : v)
    }
  }

  return { values, wildcard }
}

/**
 * 解析 5 字段 Vixie Cron 表达式：`minute hour day-of-month month day-of-week`
 *
 * 星期字段支持 `0` 与 `7` 同时映射到周日（`0`）。
 */
export function parseCron(expression: string): ParsedCron {
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5) {
    throw new Error(`Expected 5-field Vixie cron expression, got ${parts.length}: "${expression}"`)
  }

  return {
    raw: expression.trim(),
    minute: parseCronField(parts[0]!, 0, 59),
    hour: parseCronField(parts[1]!, 0, 23),
    dom: parseCronField(parts[2]!, 1, 31),
    month: parseCronField(parts[3]!, 1, 12),
    dow: parseCronField(parts[4]!, 0, 7, (v) => (v === 7 ? 0 : v)),
  }
}

interface LocalDateParts {
  year: number
  month: number
  dom: number
  dow: number
  hour: number
  minute: number
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

/** 使用 `Intl.DateTimeFormat` 将时间戳投影为指定时区的本地年月日时分星期 */
function getZonedParts(date: Date, timeZone: string): LocalDateParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  })

  const parts = formatter.formatToParts(date)
  const map: Record<string, string> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value
  }

  const rawHour = Number(map.hour ?? 0)
  return {
    year: Number(map.year ?? 1970),
    month: Number(map.month ?? 1),
    dom: Number(map.day ?? 1),
    dow: WEEKDAY_MAP[map.weekday ?? 'Sun'] ?? 0,
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(map.minute ?? 0),
  }
}

/**
 * 判断某个本地时间切片是否匹配 Vixie Cron 表达式
 *
 * 经典 Vixie 规则：
 * - 当 `dom` 与 `dow` 都不是 `*` 时，采用 **OR**（满足其一即触发）；
 * - 否则（至少有一方是 `*`），采用 **AND**（同时满足）。
 */
export function matchesCronParts(cron: ParsedCron, parts: LocalDateParts): boolean {
  if (!cron.month.values.has(parts.month)) return false
  if (!cron.hour.values.has(parts.hour)) return false
  if (!cron.minute.values.has(parts.minute)) return false

  const domMatch = cron.dom.values.has(parts.dom)
  const dowMatch = cron.dow.values.has(parts.dow)

  if (!cron.dom.wildcard && !cron.dow.wildcard) {
    return domMatch || dowMatch
  }
  return domMatch && dowMatch
}

/**
 * 计算严格晚于 `from` 的下一次 Vixie Cron 触发时间。
 * 最多向前扫描 `maxScanDays`（默认 366*2 天）以防止非法/不可能日期导致死循环。
 */
export function nextCronTime(
  expression: string | ParsedCron,
  from: Date | number,
  timeZone = 'UTC',
  maxScanDays = 732,
): Date {
  const cron = typeof expression === 'string' ? parseCron(expression) : expression
  const startMs = typeof from === 'number' ? from : from.getTime()
  // 对齐到下一个整分钟
  let cursorMs = Math.floor(startMs / 60_000) * 60_000 + 60_000
  const maxMs = cursorMs + maxScanDays * 86_400_000

  while (cursorMs <= maxMs) {
    const candidate = new Date(cursorMs)
    const parts = getZonedParts(candidate, timeZone)
    if (matchesCronParts(cron, parts)) {
      return candidate
    }

    // 轻量跳步优化：若月份或日期不匹配则按小时/天加速，保证零依赖且足够快
    if (!cron.month.values.has(parts.month) || (!cron.dom.wildcard && !cron.dow.wildcard
      ? !(cron.dom.values.has(parts.dom) || cron.dow.values.has(parts.dow))
      : !(cron.dom.values.has(parts.dom) && cron.dow.values.has(parts.dow)))) {
      const minutesToNextHour = 60 - parts.minute
      cursorMs += minutesToNextHour * 60_000
      continue
    }

    if (!cron.hour.values.has(parts.hour)) {
      const minutesToNextHour = 60 - parts.minute
      cursorMs += minutesToNextHour * 60_000
      continue
    }

    cursorMs += 60_000
  }

  throw new Error(`No matching cron occurrence found within ${maxScanDays} days for "${cron.raw}"`)
}

// ============================================================================
// 二、ScheduleService（ctx.schedule）
// ============================================================================

export type ScheduleTiming =
  | { kind: 'after'; delayMs: number }
  | { kind: 'at'; timestamp: number }
  | { kind: 'every'; intervalMs: number }
  | { kind: 'daily'; hour: number; minute: number; timeZone?: string }
  | { kind: 'weekly'; dayOfWeek: number; hour: number; minute: number; timeZone?: string }
  | { kind: 'cron'; expression: string; timeZone?: string }

export type ScheduleDeliveryTarget = 'session' | 'new_once' | 'new'

export interface ScheduleRecord {
  id: string
  name: string
  timing: ScheduleTiming
  target: ScheduleDeliveryTarget
  targetSessionId?: string
  payload: unknown
  enabled: boolean
  nextRunAt: number | null
  lastRunAt: number | null
  createdAt: number
  updatedAt: number
}

export interface ScheduleDeliveryEntry {
  deliveryId: string
  scheduleId: string
  scheduleName: string
  target: ScheduleDeliveryTarget
  targetSessionId?: string
  scheduledFor: number
  deliveredAt: number
  /** 若因离线错过多次触发，采用 catch-up-latest-only 策略时记录被折叠跳过的次数 */
  missedCount: number
  payload: unknown
}

export class ScheduleConflictError extends Error {
  readonly code = 'schedule_conflict' as const

  constructor(scheduleId: string, expectedUpdatedAt: number, actualUpdatedAt: number) {
    super(
      `schedule_conflict: "${scheduleId}" expected updatedAt=${expectedUpdatedAt}, actual=${actualUpdatedAt}`,
    )
    this.name = 'ScheduleConflictError'
  }
}

export interface ScheduleServiceOptions {
  /** JSON 持久化文件路径（可选；提供后变更会自动落盘） */
  persistPath?: string
  /** 最小投递间隔下限（毫秒），默认 1000ms，防止高频任务打爆宿主 */
  minDeliveryIntervalMs?: number
  /** 有界投递历史最大条数，默认 50 */
  maxHistorySize?: number
  /** 时钟函数，便于测试注入确定性时间 */
  now?: () => number
  /** 投递回调 */
  onDeliver?: (entry: ScheduleDeliveryEntry) => Promise<void> | void
}

interface PersistedScheduleFile {
  version: 1
  schedules: ScheduleRecord[]
  deliveryHistory: ScheduleDeliveryEntry[]
}

/** 计算给定调度规则在 `fromMs` 之后的下一次触发时间戳 */
function computeNextRunAt(timing: ScheduleTiming, fromMs: number): number | null {
  switch (timing.kind) {
    case 'after':
      return fromMs + Math.max(0, timing.delayMs)
    case 'at':
      return timing.timestamp > fromMs ? timing.timestamp : null
    case 'every':
      return fromMs + Math.max(1, timing.intervalMs)
    case 'daily':
      return nextCronTime(`${timing.minute} ${timing.hour} * * *`, fromMs, timing.timeZone ?? 'UTC').getTime()
    case 'weekly':
      return nextCronTime(
        `${timing.minute} ${timing.hour} * * ${timing.dayOfWeek}`,
        fromMs,
        timing.timeZone ?? 'UTC',
      ).getTime()
    case 'cron':
      return nextCronTime(timing.expression, fromMs, timing.timeZone ?? 'UTC').getTime()
  }
}

/**
 * 宿主级调度服务（`ctx.schedule`）
 */
export class ScheduleService {
  private readonly schedules = new Map<string, ScheduleRecord>()
  private readonly deliveryHistory: ScheduleDeliveryEntry[] = []
  private readonly persistPath?: string
  private readonly minDeliveryIntervalMs: number
  private readonly maxHistorySize: number
  private readonly now: () => number
  private readonly onDeliver?: (entry: ScheduleDeliveryEntry) => Promise<void> | void
  private timer: NodeJS.Timeout | null = null

  constructor(options: ScheduleServiceOptions = {}) {
    this.persistPath = options.persistPath
    this.minDeliveryIntervalMs = options.minDeliveryIntervalMs ?? 1000
    this.maxHistorySize = options.maxHistorySize ?? 50
    this.now = options.now ?? (() => Date.now())
    this.onDeliver = options.onDeliver

    if (this.persistPath) {
      this.loadFromDisk()
    }
  }

  /** 注册一条新的调度任务 */
  create(input: {
    id?: string
    name: string
    timing: ScheduleTiming
    target: ScheduleDeliveryTarget
    targetSessionId?: string
    payload?: unknown
    enabled?: boolean
  }): ScheduleRecord {
    if (input.timing.kind === 'every' && input.timing.intervalMs < this.minDeliveryIntervalMs) {
      throw new Error(
        `Interval ${input.timing.intervalMs}ms is below minimum delivery floor ${this.minDeliveryIntervalMs}ms`,
      )
    }

    const nowMs = this.now()
    const id = input.id ?? `sched-${crypto.randomUUID().slice(0, 8)}`
    const enabled = input.enabled ?? true
    const record: ScheduleRecord = {
      id,
      name: input.name,
      timing: input.timing,
      target: input.target,
      targetSessionId: input.targetSessionId,
      payload: input.payload ?? null,
      enabled,
      nextRunAt: enabled ? computeNextRunAt(input.timing, nowMs) : null,
      lastRunAt: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    }

    this.schedules.set(id, record)
    this.persist()
    return { ...record }
  }

  /** 读取单条调度任务快照 */
  get(id: string): ScheduleRecord | undefined {
    const rec = this.schedules.get(id)
    return rec ? { ...rec } : undefined
  }

  /** 列出全部调度任务快照 */
  list(): ScheduleRecord[] {
    return Array.from(this.schedules.values()).map((r) => ({ ...r }))
  }

  /** 返回有界投递历史 */
  getDeliveryHistory(): ScheduleDeliveryEntry[] {
    return this.deliveryHistory.slice()
  }

  /**
   * 乐观并发更新调度任务。
   * 当 `expectedUpdatedAt` 与当前记录不一致时抛出 `ScheduleConflictError` (`schedule_conflict`)。
   */
  update(
    id: string,
    expectedUpdatedAt: number,
    patch: Partial<Pick<ScheduleRecord, 'name' | 'timing' | 'target' | 'targetSessionId' | 'payload' | 'enabled'>>,
  ): ScheduleRecord {
    const existing = this.schedules.get(id)
    if (!existing) {
      throw new Error(`Schedule not found: ${id}`)
    }
    if (existing.updatedAt !== expectedUpdatedAt) {
      throw new ScheduleConflictError(id, expectedUpdatedAt, existing.updatedAt)
    }

    const nextTiming = patch.timing ?? existing.timing
    if (nextTiming.kind === 'every' && nextTiming.intervalMs < this.minDeliveryIntervalMs) {
      throw new Error(
        `Interval ${nextTiming.intervalMs}ms is below minimum delivery floor ${this.minDeliveryIntervalMs}ms`,
      )
    }

    const nowMs = Math.max(this.now(), existing.updatedAt + 1)
    const enabled = patch.enabled ?? existing.enabled
    const updated: ScheduleRecord = {
      ...existing,
      name: patch.name ?? existing.name,
      timing: nextTiming,
      target: patch.target ?? existing.target,
      targetSessionId: patch.targetSessionId ?? existing.targetSessionId,
      payload: patch.payload !== undefined ? patch.payload : existing.payload,
      enabled,
      nextRunAt: enabled ? computeNextRunAt(nextTiming, nowMs) : null,
      updatedAt: nowMs,
    }

    this.schedules.set(id, updated)
    this.persist()
    return { ...updated }
  }

  /** 删除指定调度任务 */
  remove(id: string): boolean {
    const deleted = this.schedules.delete(id)
    if (deleted) this.persist()
    return deleted
  }

  /**
   * 执行一次到期扫描（采用 catch-up-latest-only 策略）。
   * 若离线期间某周期任务错过了多次触发，只投递最新一次，并在 `missedCount` 中记录折叠数量。
   */
  async runDue(atMs = this.now()): Promise<ScheduleDeliveryEntry[]> {
    const delivered: ScheduleDeliveryEntry[] = []

    for (const record of this.schedules.values()) {
      if (!record.enabled || record.nextRunAt === null) continue
      if (record.nextRunAt > atMs) continue

      // 强制最小投递间隔下限
      if (record.lastRunAt !== null && atMs - record.lastRunAt < this.minDeliveryIntervalMs) {
        continue
      }

      // 计算被错过的触发次数，仅保留最新一次（catch-up-latest-only）
      let missedCount = 0
      let scheduledFor = record.nextRunAt
      let nextFuture = computeNextRunAt(record.timing, scheduledFor)
      if (record.timing.kind !== 'after' && record.timing.kind !== 'at') {
        while (nextFuture !== null && nextFuture <= atMs) {
          missedCount += 1
          scheduledFor = nextFuture
          nextFuture = computeNextRunAt(record.timing, scheduledFor)
        }
      } else {
        // 一次性任务执行后自动禁用
        nextFuture = null
        record.enabled = false
      }

      record.lastRunAt = atMs
      record.nextRunAt = nextFuture
      record.updatedAt = Math.max(atMs, record.updatedAt + 1)

      const entry: ScheduleDeliveryEntry = {
        deliveryId: `del-${crypto.randomUUID().slice(0, 8)}`,
        scheduleId: record.id,
        scheduleName: record.name,
        target: record.target,
        targetSessionId: record.targetSessionId,
        scheduledFor,
        deliveredAt: atMs,
        missedCount,
        payload: record.payload,
      }

      this.deliveryHistory.push(entry)
      while (this.deliveryHistory.length > this.maxHistorySize) {
        this.deliveryHistory.shift()
      }

      delivered.push(entry)
      await this.onDeliver?.(entry)
    }

    if (delivered.length > 0) {
      this.persist()
    }
    return delivered
  }

  /** 启动周期性轮询定时器 */
  startPolling(intervalMs = 500): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.runDue()
    }, intervalMs)
    this.timer.unref?.()
  }

  /** 停止轮询并清理定时器 */
  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** 从 JSON 文件恢复状态 */
  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return
    const raw = fs.readFileSync(this.persistPath, 'utf8')
    const parsed = JSON.parse(raw) as PersistedScheduleFile
    if (Array.isArray(parsed.schedules)) {
      for (const s of parsed.schedules) {
        this.schedules.set(s.id, s)
      }
    }
    if (Array.isArray(parsed.deliveryHistory)) {
      this.deliveryHistory.push(...parsed.deliveryHistory.slice(-this.maxHistorySize))
    }
  }

  /** 将当前调度表与有界历史写入 JSON 文件 */
  private persist(): void {
    if (!this.persistPath) return
    const dir = path.dirname(this.persistPath)
    fs.mkdirSync(dir, { recursive: true })
    const data: PersistedScheduleFile = {
      version: 1,
      schedules: Array.from(this.schedules.values()),
      deliveryHistory: this.deliveryHistory.slice(-this.maxHistorySize),
    }
    fs.writeFileSync(this.persistPath, JSON.stringify(data, null, 2), 'utf8')
  }
}

// ============================================================================
// 三、WebhookRuntime（ctx.webhookRuntime）与 GitHubWebhookAdapter
// ============================================================================

/** 已验证且深度冻结的 Webhook 投递对象 */
export interface VerifiedWebhookDelivery {
  readonly id: string
  readonly provider: string
  readonly event: string
  readonly receivedAt: number
  readonly headers: Readonly<Record<string, string>>
  readonly payload: unknown
}

/** 递归冻结对象，确保下游规则无法篡改公共投递载荷 */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

export interface WebhookRule {
  id: string
  provider?: string
  event?: string
  handler: (delivery: VerifiedWebhookDelivery, signal: AbortSignal) => Promise<void> | void
}

interface ActiveRuleEntry {
  rule: WebhookRule
  controller: AbortController
  inflight: Set<Promise<void>>
  disposed: boolean
}

/**
 * 宿主级 Webhook 运行时（`ctx.webhookRuntime`）
 *
 * - `register(rule)` 返回可 await 的 disposer，会先 abort 并等待所有在途回调排空；
 * - `dispatch(delivery)` 采用即发即弃 + 按规则故障隔离，单条规则报错绝不连累其他规则。
 */
export class WebhookRuntime {
  private readonly rules = new Map<string, ActiveRuleEntry>()
  private readonly errors: Array<{ ruleId: string; error: string; ts: number }> = []

  get ruleCount(): number {
    return this.rules.size
  }

  /** 获取规则执行期间被隔离捕获的错误日志 */
  getErrors(): Array<{ ruleId: string; error: string; ts: number }> {
    return this.errors.slice()
  }

  /** 注册 Webhook 规则，返回可等待排空的 disposer */
  register(rule: WebhookRule): () => Promise<void> {
    const entry: ActiveRuleEntry = {
      rule,
      controller: new AbortController(),
      inflight: new Set(),
      disposed: false,
    }
    this.rules.set(rule.id, entry)

    return async () => {
      if (entry.disposed) return
      entry.disposed = true
      this.rules.delete(rule.id)
      entry.controller.abort(new Error(`Webhook rule "${rule.id}" disposed`))
      if (entry.inflight.size > 0) {
        await Promise.allSettled(Array.from(entry.inflight))
      }
    }
  }

  /**
   * 构造冻结的投递对象并即发即弃分发给所有匹配规则（按规则故障隔离）。
   * 返回当前启动的在途任务数（不等待回调完成）。
   */
  dispatch(delivery: VerifiedWebhookDelivery): number {
    const frozen = deepFreeze({
      ...delivery,
      headers: { ...delivery.headers },
    })

    let matched = 0
    for (const entry of this.rules.values()) {
      if (entry.disposed) continue
      if (entry.rule.provider && entry.rule.provider !== frozen.provider) continue
      if (entry.rule.event && entry.rule.event !== frozen.event) continue

      matched += 1
      const task = (async () => {
        try {
          await entry.rule.handler(frozen, entry.controller.signal)
        } catch (err) {
          this.errors.push({
            ruleId: entry.rule.id,
            error: err instanceof Error ? err.message : String(err),
            ts: Date.now(),
          })
        }
      })()

      entry.inflight.add(task)
      void task.finally(() => {
        entry.inflight.delete(task)
      })
    }

    return matched
  }

  /** 排空并注销所有规则 */
  async disposeAll(): Promise<void> {
    const entries = Array.from(this.rules.values())
    this.rules.clear()
    await Promise.allSettled(
      entries.map(async (entry) => {
        entry.disposed = true
        entry.controller.abort(new Error(`WebhookRuntime disposed`))
        if (entry.inflight.size > 0) {
          await Promise.allSettled(Array.from(entry.inflight))
        }
      }),
    )
  }
}

/** 对原始字节执行 GitHub HMAC-SHA256 签名常量时间校验 */
export function verifyGitHubSignature(
  rawBody: Buffer,
  secret: string,
  signatureHeader: string | undefined,
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false
  }
  const expectedHex = crypto.createHmac('sha256', secret).update(rawBody).digest('hex')
  const expected = Buffer.from(`sha256=${expectedHex}`, 'utf8')
  const received = Buffer.from(signatureHeader, 'utf8')
  if (expected.length !== received.length) {
    return false
  }
  return crypto.timingSafeEqual(expected, received)
}

/**
 * GitHub Webhook HTTP 适配器
 *
 * 关键安全流程：
 * 1. 先读取原始字节 `Buffer`；
 * 2. 在 `JSON.parse` **之前** 使用 `crypto.timingSafeEqual` 校验 `X-Hub-Signature-256`；
 * 3. 校验通过后立即返回 HTTP `202 Accepted`，并将冻结的投递对象异步分发给 `WebhookRuntime`。
 */
export class GitHubWebhookAdapter {
  private readonly secret: string
  private readonly runtime: WebhookRuntime
  private server: http.Server | null = null
  private port = 0

  constructor(options: { secret: string; runtime: WebhookRuntime }) {
    this.secret = options.secret
    this.runtime = options.runtime
  }

  async start(port = 0, host = '127.0.0.1'): Promise<{ url: string; port: number }> {
    if (this.server) {
      return { url: `http://${host}:${this.port}/webhooks/github`, port: this.port }
    }

    this.server = http.createServer(async (req, res) => {
      if (req.method !== 'POST' || (req.url ?? '').split('?')[0] !== '/webhooks/github') {
        res.statusCode = 404
        res.end('Not Found')
        return
      }

      const chunks: Buffer[] = []
      await new Promise<void>((resolve, reject) => {
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => resolve())
        req.on('error', reject)
      })
      const rawBody = Buffer.concat(chunks)

      // 关键安全边界：必须在 JSON.parse 之前对原始字节执行常量时间 HMAC 校验
      const sig = typeof req.headers['x-hub-signature-256'] === 'string'
        ? req.headers['x-hub-signature-256']
        : undefined
      if (!verifyGitHubSignature(rawBody, this.secret, sig)) {
        res.statusCode = 401
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ error: 'Invalid X-Hub-Signature-256' }))
        return
      }

      let payload: unknown
      try {
        payload = JSON.parse(rawBody.toString('utf8'))
      } catch {
        res.statusCode = 400
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ error: 'Invalid JSON payload' }))
        return
      }

      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers[k.toLowerCase()] = v
      }

      const delivery: VerifiedWebhookDelivery = {
        id: headers['x-github-delivery'] ?? `gh-${crypto.randomUUID().slice(0, 8)}`,
        provider: 'github',
        event: headers['x-github-event'] ?? 'unknown',
        receivedAt: Date.now(),
        headers,
        payload,
      }

      // 立即返回 202，不阻塞等待规则执行
      res.statusCode = 202
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ accepted: true, deliveryId: delivery.id }))

      setImmediate(() => {
        this.runtime.dispatch(delivery)
      })
    })

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(port, host, () => resolve())
    })

    const address = this.server.address()
    this.port = typeof address === 'object' && address ? address.port : port
    return { url: `http://${host}:${this.port}/webhooks/github`, port: this.port }
  }

  async close(): Promise<void> {
    if (!this.server) return
    const srv = this.server
    this.server = null
    srv.closeAllConnections?.()
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
}
```

<!-- END FULL-SOURCE:stage11-ex3-auto -->
