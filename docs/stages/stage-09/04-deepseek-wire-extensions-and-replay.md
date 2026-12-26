# 9.4 DeepSeek 线协议扩展、两阶段水位线事务与 `replayState` 隔离

> **本讲目标**：打通本地 Agent 内核与远程 LLM API 之间的最后一道生产级边界。我们将深入剖析 `DeepSeekLlmApiExtensionRegistry` 的命名空间与冲突校验、`buildDeepSeekHarnessHeaders()` 标准请求头构建、`PluginPackageInventoryContributor` 的确定性排序、`SessionLogExtensionContributor` 的 UTF-8 后缀切片与两阶段水位线事务（2PC），以及 `ReplayStateGuard` 的跨适配器私有状态剥离。
>
> **配套实验**：`pnpm stage9:ex4` ｜ **核心源码**：`stages/stage-09-boot-storage-and-wire/capstone/wire-extensions.ts`

---

## 1. 当插件开始往 LLM 请求里塞字段，协议边界会怎样失控

随着 Agent 插件生态变丰富，各种能力都会想在发往模型供应商的 HTTP 请求里搭一趟顺风车：遥测插件想上报当前安装的插件包清单，会话同步插件想把增量事件日志捎带给服务端，子代理调度器想在请求头里注明父会话 ID，推理适配器想把上一轮的签名状态带回下一轮。

如果没有统一的线协议注册中心，很快就会上演四出事故：

1. **命名空间污染与伪造身份**：某个第三方插件随手往请求头里写了 `x-deepseek-harness-user-id` 或 `x-custom`，直接覆写了宿主签发的身份头；或者在请求体里塞了个 `messages` 字段，把原本拼好的对话历史冲得面目全非。
2. **非确定性载荷破坏缓存与对比**：不同操作系统上的 `localeCompare` 对 `@dsh/core` 和 `core` 排序不一致，导致同一份插件清单在两台机器上序列化出不同字节，白白破坏摘要比对和调试复现。
3. **日志上报丢数据或重复推爆配额**：如果先把本地事件标为“已发送”，然后 `fetch()` 返回了 `503 Service Unavailable`，这段日志就永久丢了；反过来，分叉出的子会话如果继承了父会话的投递水位线，子会话就会误以为自己的事件早就上报完毕。
4. **跨供应商回放崩溃**：同一段对话先由模型 A 生成了带私有签名的 `replayState`，中途切换到模型 B 重试时如果原封不动把 `replayState` 发过去，上游 API 会直接报 400 参数非法。

`wire-extensions.ts` 正是用一套强约束的协议层设计，把这四类事故全部挡在了发包之前。

![阶段 9：DeepSeek 线协议扩展、两阶段水位线事务与 replayState 隔离](/images/stage9-wire-extension-2pc.svg)

---

## 2. `DeepSeekLlmApiExtensionRegistry`：在注册瞬间封死冲突

扩展注册中心把守卫提前到了插件调用 `register()` 的那一刻——与其等发请求时才炸，不如启动阶段就立刻拒绝非法声明。它强制执行三条硬规则：

1. **自定义请求头正则约束**：所有插件声明的请求头（转小写后）必须匹配 `PLUGIN_HEADER_REGEX = /^x-deepseek-harness-[a-z0-9-]+$/`。任何 `x-custom` 或带大写/特殊字符的键都会直接抛错。
2. **系统保留头黑名单**：即使匹配了正则，插件也**严禁**注册或覆写以下三个由宿主独占的保留头（`RESERVED_PLUGIN_HEADERS`）：
   - `x-deepseek-harness-user-id`
   - `x-deepseek-harness-session-id`
   - `x-deepseek-harness-compact`
3. **顶层请求体字段前缀与唯一性**：插件附加到请求体 JSON 的顶层字段必须满足三个条件——不命中 `BASE_REQUEST_BODY_FIELDS`（`model`、`messages`、`stream`、`temperature`、`max_tokens`、`tools`、`tool_choice`）、必须以 `dsh_` 开头、且不能被另一个插件重复占用。

为了防止插件“注册时乖巧合规、运行时 `contributeBody()` 却偷偷返回非法键”，`buildExtendedBody(baseBody)` 在每次拼装真实请求体时还会做第二遍运行时校验，确保没有任何越界字段能溜出进程。

### 标准请求头构建器 `buildDeepSeekHarnessHeaders()`

宿主侧通过 `buildDeepSeekHarnessHeaders(input)` 统一签发规范化的线协议头：

- `user-agent`：格式固定为 `deepseek-harness/<ver> dsh-profile/<encodeURIComponent(profile)>`（空格等特殊字符自动 URL 编码，例如 `my profile` 会变成 `my%20profile`）；
- `x-deepseek-harness-user-id`、`x-deepseek-harness-session-id`、`x-deepseek-harness-compact`；
- `x-deepseek-harness-session-type`（`'primary'` 或 `'subagent'`）；
- 当存在 `subagentParentSessionId` 时，附加 `x-deepseek-harness-subagent-parent-session-id` 串联父子追踪链。

对于传入的 `pluginHeaders`，构建器会再次用正则和保留头集合做一道兜底过滤，构成真正的纵深防御。

---

## 3. `PluginPackageInventoryContributor`：确定性排序的 `dsh_plugin_packages`

`dsh_plugin_packages` 扩展用于向上游声明当前运行环境加载了哪些插件包。它虽然逻辑不复杂，却藏着两个很容易被写歪的工程细节：

- **按 `(name, version?)` 复合键去重**：使用 `${entry.name}\0${entry.version ?? ''}` 作为 `Map` 键（`\0` 空字符不可能出现在合法 npm 包名中），确保同一包名与版本号只出现一次；同时注意 `{ name: '@dsh/core' }`（无版本）和 `{ name: '@dsh/core', version: '1.0.0' }`（有版本）被视作两条独立记录。
- **区域设置无关的 ASCII 确定性排序**：刻意放弃 `String.prototype.localeCompare()`，改用纯字典序比较 `asciiCompare(a, b)`。同名包比较时，**缺失 `version` 的条目排在最前面**，其次再按版本号升序排列。

这样不管运行在中文 Windows、英文 macOS 还是 `C.UTF-8` 的 Linux 容器里，同一组插件永远产出字节级完全一致的 `dsh_plugin_packages` 数组。

---

## 4. `SessionLogExtensionContributor`：UTF-8 后缀切片与两阶段水位线事务

`dsh_session_log` 是整个线协议里最精巧的部分：它要在**不阻塞主请求、不超字节预算、不丢最新事件、且能正确处理分叉会话**的前提下，把尚未被服务端确认的增量事件捎带上去。

### 关键细节一：分叉会话忽略外部 `sessionId` 的水位线

在 `getAcceptedWatermark(sessionId, events)` 中，扫描历史里的 `session-log-deepseek/delivery-accepted` 事件时有一行至关重要的守卫：

```ts
if (data.sessionId !== sessionId) continue
```

为什么要专门加这一行？因为当 `child-session` 从 `parent-session` 分叉出来时，它继承了父会话的历史事件，其中很可能就包含一条 `{ sessionId: 'parent-session', acceptedThroughSeq: 99 }` 的投递确认事件。如果不做归属校验，子会话就会误以为自己前 99 条事件都已经被服务端确认过了！跳过异源水位线后，`child-session` 会准确从自身未确认的事件开始上报。

### 关键细节二：按 UTF-8 字节上限截取连续尾部后缀

HTTP 请求体有严格的大小限制，而 JavaScript 的 `str.length` 统计的是 UTF-16 代码单元数，遇到中文或 Emoji 会严重低估真实字节数。`sliceSuffixByUtf8Bytes(events, maxBytes)` 使用 `Buffer.byteLength(JSON.stringify(ev), 'utf8') + 1` 计算真实 UTF-8 成本，并**从末尾向前**贪心选取连续事件：

- 一旦再加一条就会超过 `maxBytes`，立刻设置 `truncated = true` 并停止；
- 最后调用 `selected.reverse()` 恢复升序。

从尾部向前切片保证了**最新的上下文事件永远优先保留**，并且绝不会把单个 JSON 字符串劈成半个多字节字符。

### 关键细节三：`prepare() → HTTP 2xx → accept()` 两阶段提交

`prepare(header, events, options)` 返回一个 `PreparedSessionLogDelivery` 对象，里面既包含待发送的 `payload`（含不可变 `session` 头摘要、`environment` 宿主事实、`fromSeq`、`throughSeq`、`events`、`truncated`、`byteLength`），也包含一个闭包方法 `accept(httpStatus)`：

- **非 2xx 响应**（例如 `429`、`500`、`503`）：`accept(503)` 立即返回 `null`，水位线纹丝不动，下一轮请求会自动重带这批未确认事件；
- **2xx 响应** 且本次确实发送了事件：`accept(200)` 才生成一条新的 `session-log-deepseek/delivery-accepted` 事件，记录 `acceptedThroughSeq: throughSeq`，由宿主追加进本地 `Session` 日志。

这就构成了一个极简却极其可靠的客户端两阶段提交（2PC）事务，配合阶段 9.2 的 `deriveMessagesFromProductionEvents()`（会自动跳过水位线事件），既不污染模型上下文，又保证投递水位线单调安全推进。

---

## 5. `ReplayStateGuard`：单适配器私有的回放状态隔离

在多模型网关和自动故障转移（Failover）场景里，不同供应商的推理适配器可能会在 `assistant/message` 上附加私有元数据 `AssistantProviderMetadata`：

```ts
export interface AssistantProviderMetadata {
  readonly adapterId: string
  readonly replayState?: unknown
}
```

这些 `replayState`（例如思考链签名、上游内部缓存句柄）严格绑定于创建它的那个适配器。`ReplayStateGuard.sanitizeForAdapter(metadata, targetAdapterId)` 的规则只有一条，却能挡住无数线上 400 报错：

- 当 `metadata.adapterId === targetAdapterId` 时，原样放行 `replayState`；
- 当切换到了不同适配器时，保留 `adapterId` 供审计追踪，但**显式剥离** `replayState`。

---

## 6. 动手实验与思考题

运行配套命令，验证保留头拦截、确定性排序、分叉水位线隔离和 `replayState` 剥离：

```bash
# 运行 CLI 的线协议演示
pnpm stage9:cli -- --demo-wire --profile studio-prod

# 运行阶段 9 全量测试（重点观察用例 13 和 14）
pnpm test stages/stage-09-boot-storage-and-wire/capstone/production-kernel.test.ts
```

**思考题**：
1. 为什么 `SessionLogExtensionContributor` 的 `sliceSuffixByUtf8Bytes()` 选择从事件数组末尾向前截取连续后缀，而不是从头向后截取？如果某单条事件本身的 JSON 序列化字节数就超过了 `maxBytes`，当前实现会返回什么？
2. 在 `prepare()` 拿到 `throughSeq` 之后、HTTP 200 返回并调用 `accept(200)` 之前，如果用户又向本地会话追加了两条新事件，这会影响 `accept(200)` 生成的水位线正确性吗？为什么？
3. 如果未来某个插件想通过 `dsh_` 字段上报敏感的用户环境变量，`DeepSeekLlmApiExtensionRegistry` 应该在哪个环节接入脱敏或策略审计钩子？

---

## 7. 前沿拓展

把模型调用的 HTTP 边缘抽象成受守卫的扩展注册表，为 Agent 工程打开了三个极具价值的进阶方向：

- **线协议版本协商与能力发现**：通过在 `user-agent` 和扩展头里携带协议版本号，服务端可以根据客户端声明的能力动态启用压缩传输、增量事件回执或新的推理签名字段，避免升级时的前后兼容断层。
- **端到端背压与批量补传**：当离线或高并发导致未确认事件积累超过单个 `maxBytes` 窗口时，除了在请求体里带连续尾部后缀，还可以配合独立的异步补传通道把 `truncated === true` 留下的空洞区间分片补齐。
- **可审计的隐私边界（Redaction Pipeline）**：在 `buildExtendedBody()` 汇总完所有 `dsh_*` 字段与 `dsh_session_log` 载荷之后，可以统一挂载一个不可绕过的脱敏管道，按规则掩码 API Key、本地绝对路径和 PII（个人可识别敏感信息），确保每一次外发请求都符合企业合规标准。

---

<!-- BEGIN FULL-SOURCE:stage9-ex4-wire -->

### 完整可运行源码（DeepSeek 协议扩展两阶段水位与 replayState 隔离）

#### 示例 9-4：dsh_plugin_packages、dsh_session_log 与 2PC 水位

完整文件：`stages/stage-09-boot-storage-and-wire/examples/04-deepseek-wire-extensions-2pc.ts`

```ts
/**
 * 示例 04：DeepSeek 线协议扩展、`dsh_plugin_packages` 与两阶段水位线事务
 * 运行命令：`pnpm stage9:ex4`
 */

import { asSessionId } from '../capstone/production-persistence.ts'
import {
  buildDeepSeekHarnessHeaders,
  DeepSeekLlmApiExtensionRegistry,
  PluginPackageInventoryContributor,
  ReplayStateGuard,
  SessionLogExtensionContributor,
} from '../capstone/wire-extensions.ts'

const registry = new DeepSeekLlmApiExtensionRegistry()
registry.register({
  name: 'metrics',
  headers: { 'x-deepseek-harness-trace-mode': 'compact' },
  bodyFields: ['dsh_custom_metrics'],
  contributeBody: () => ({ dsh_custom_metrics: { latencyBudgetMs: 1500 } }),
})

const sid = asSessionId('ex4-session')
const headers = buildDeepSeekHarnessHeaders({
  harnessVersion: '0.9.0',
  profile: 'default',
  userId: 'user-7',
  sessionId: sid,
  pluginHeaders: registry.collectPluginHeaders(),
})
console.log('1) 标准请求头:', headers)

const inventory = new PluginPackageInventoryContributor().contribute([
  { name: '@dsh/session', version: '1.0.0' },
  { name: '@dsh/boot' },
  { name: '@dsh/session', version: '1.0.0' },
])
console.log('2) 去重排序后的 dsh_plugin_packages:', inventory)

const body = registry.buildExtendedBody({ model: 'deepseek-chat', messages: [], ...inventory })
console.log('3) 扩展后的请求体:', body)

const logContrib = new SessionLogExtensionContributor()
const header = {
  kind: 'session/header' as const,
  sessionId: sid,
  formatVersion: 2 as const,
  createdAt: '2026-01-01T00:00:00.000Z',
  inheritedEventCount: 0,
}
const prepared = logContrib.prepare(header, [
  { seq: 1, type: 'user/message', ts: 't1', data: { text: '你好' } },
  { seq: 2, type: 'user/message', ts: 't2', data: { text: '第二句' } },
])
console.log('4) 非 2xx (500) accept:', prepared.accept(500))
console.log('5) 2xx (200) accept:', prepared.accept(200))

const guard = new ReplayStateGuard()
const meta = { adapterId: 'deepseek-v3', replayState: { token: 'opaque' } }
console.log('6) 跨 provider 隔离:', guard.sanitizeForAdapter(meta, 'other-provider'))
```

#### 配套核心模块：wire-extensions.ts

完整文件：`stages/stage-09-boot-storage-and-wire/capstone/wire-extensions.ts`

```ts
/**
 * 阶段 9 核心模块 4：DeepSeek LLM API 线协议扩展与两阶段水位线事务
 *
 * 对应 dsh 源码思想：
 * - packages/providers/deepseek/src/wire-extensions.ts
 * - packages/providers/deepseek/src/session-log-extension.ts
 * - packages/providers/deepseek/src/replay-state.ts
 *
 * 核心教学目标：
 * 1. `DeepSeekLlmApiExtensionRegistry`：
 *    - 强制插件自定义头匹配 `/^x-deepseek-harness-[a-z0-9-]+$/`；
 *    - 禁止插件覆写保留头（`user-id` / `session-id` / `compact`）；
 *    - 强制顶层扩展 body 字段以 `dsh_` 开头、唯一且不与基础请求字段冲突。
 * 2. 标准请求头构建器 `buildDeepSeekHarnessHeaders()`：
 *    输出 `user-agent`（`deepseek-harness/<ver> dsh-profile/<encoded>`）以及完整的追踪头。
 * 3. `PluginPackageInventoryContributor` (`dsh_plugin_packages`)：
 *    按 `(name, version?)` 去重并执行与区域设置无关的确定性排序（缺失 version 排在最前）。
 * 4. `SessionLogExtensionContributor` (`dsh_session_log`)：
 *    - 不可变 `session` 头部投影与 `environment` 宿主事实；
 *    - UTF-8 `maxBytes` 连续尾部切片（确保不劈开多字节字符且不丢尾事件）；
 *    - 两阶段事务：`prepare -> HTTP 2xx -> accept()` 追加 `session-log-deepseek/delivery-accepted` 水位线；
 *    - 分叉会话忽略外部 `sessionId` 的旧水位线；非 2xx 响应绝不推进水位线。
 * 5. `ReplayStateGuard`：
 *    确保 `AssistantProviderMetadata.replayState` 严格归属于创建它的单个适配器，跨 provider 自动剥离。
 */

import * as os from 'node:os'
import type {
  DeliveryAcceptedData,
  PersistedSessionHeader,
  ProductionSessionEvent,
  SessionId,
} from './production-persistence.ts'

// ===================== 1. 线协议扩展注册中心 =====================

/** 允许插件声明的自定义请求头正则 */
export const PLUGIN_HEADER_REGEX = /^x-deepseek-harness-[a-z0-9-]+$/

/** 系统保留头（禁止插件注册或覆写） */
export const RESERVED_PLUGIN_HEADERS = new Set([
  'x-deepseek-harness-user-id',
  'x-deepseek-harness-session-id',
  'x-deepseek-harness-compact',
])

/** 禁止插件 `dsh_*` 覆盖的基础请求体字段 */
export const BASE_REQUEST_BODY_FIELDS = new Set([
  'model',
  'messages',
  'stream',
  'temperature',
  'max_tokens',
  'tools',
  'tool_choice',
])

/** 线协议插件扩展声明 */
export interface WireExtensionRegistration {
  /** 扩展名 */
  readonly name: string
  /** 插件要附加的额外 HTTP 头 */
  readonly headers?: Record<string, string>
  /** 插件要附加的顶层 `dsh_*` 请求体字段名列表 */
  readonly bodyFields?: readonly string[]
  /** 每次构造请求时生成对应 `dsh_*` 字段的值 */
  contributeBody?: () => Record<string, unknown>
}

/**
 * DeepSeek LLM API 线协议扩展注册中心。
 */
export class DeepSeekLlmApiExtensionRegistry {
  private readonly registrations = new Map<string, WireExtensionRegistration>()
  private readonly claimedBodyFields = new Map<string, string>()

  /** 注册一个线协议扩展，并在注册瞬间执行完整命名空间与冲突校验 */
  register(reg: WireExtensionRegistration): () => void {
    if (this.registrations.has(reg.name)) {
      throw new Error(`线协议扩展 "${reg.name}" 已存在`)
    }

    // 1. 校验请求头命名空间与保留字
    for (const rawKey of Object.keys(reg.headers ?? {})) {
      const key = rawKey.toLowerCase()
      if (!PLUGIN_HEADER_REGEX.test(key)) {
        throw new Error(`非法扩展头 "${rawKey}"：必须匹配 ${PLUGIN_HEADER_REGEX}`)
      }
      if (RESERVED_PLUGIN_HEADERS.has(key)) {
        throw new Error(`禁止覆盖保留请求头 "${rawKey}"`)
      }
    }

    // 2. 校验顶层 body 字段必须以 `dsh_` 开头、不冲突且不覆盖基础字段
    for (const field of reg.bodyFields ?? []) {
      if (BASE_REQUEST_BODY_FIELDS.has(field)) {
        throw new Error(`扩展字段 "${field}" 与基础请求字段冲突`)
      }
      if (!field.startsWith('dsh_')) {
        throw new Error(`扩展字段 "${field}" 必须以 "dsh_" 前缀开头`)
      }
      const owner = this.claimedBodyFields.get(field)
      if (owner) {
        throw new Error(`扩展字段 "${field}" 已被插件 "${owner}" 占用`)
      }
    }

    this.registrations.set(reg.name, reg)
    for (const field of reg.bodyFields ?? []) {
      this.claimedBodyFields.set(field, reg.name)
    }

    return () => {
      this.registrations.delete(reg.name)
      for (const field of reg.bodyFields ?? []) {
        this.claimedBodyFields.delete(field)
      }
    }
  }

  /** 合并基础请求体与所有扩展贡献的 `dsh_*` 字段 */
  buildExtendedBody(baseBody: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = { ...baseBody }
    for (const reg of this.registrations.values()) {
      const extra = reg.contributeBody?.() ?? {}
      for (const [k, v] of Object.entries(extra)) {
        if (BASE_REQUEST_BODY_FIELDS.has(k)) {
          throw new Error(`插件 "${reg.name}" 试图在运行时覆盖基础请求字段 "${k}"`)
        }
        if (!k.startsWith('dsh_')) {
          throw new Error(`插件 "${reg.name}" 运行时输出非法字段 "${k}"（必须以 dsh_ 开头）`)
        }
        out[k] = v
      }
    }
    return out
  }

  /** 收集所有插件允许附加的自定义头 */
  collectPluginHeaders(): Record<string, string> {
    const headers: Record<string, string> = {}
    for (const reg of this.registrations.values()) {
      for (const [k, v] of Object.entries(reg.headers ?? {})) {
        headers[k.toLowerCase()] = v
      }
    }
    return headers
  }
}

// ===================== 2. 标准请求头构建器 =====================

export interface HarnessHeaderInput {
  harnessVersion: string
  profile: string
  userId: string
  sessionId: SessionId
  compact?: boolean
  sessionType?: 'primary' | 'subagent'
  subagentParentSessionId?: SessionId
  pluginHeaders?: Record<string, string>
}

/**
 * 构建 DeepSeek Harness 标准线协议请求头。
 */
export function buildDeepSeekHarnessHeaders(input: HarnessHeaderInput): Record<string, string> {
  const headers: Record<string, string> = {
    'user-agent': `deepseek-harness/${input.harnessVersion} dsh-profile/${encodeURIComponent(input.profile)}`,
    'x-deepseek-harness-user-id': input.userId,
    'x-deepseek-harness-session-id': input.sessionId,
    'x-deepseek-harness-compact': String(Boolean(input.compact)),
    'x-deepseek-harness-session-type': input.sessionType ?? 'primary',
  }

  if (input.subagentParentSessionId) {
    headers['x-deepseek-harness-subagent-parent-session-id'] = input.subagentParentSessionId
  }

  for (const [k, v] of Object.entries(input.pluginHeaders ?? {})) {
    const lower = k.toLowerCase()
    if (!PLUGIN_HEADER_REGEX.test(lower) || RESERVED_PLUGIN_HEADERS.has(lower)) continue
    headers[lower] = v
  }

  return headers
}

// ===================== 3. dsh_plugin_packages 贡献器 =====================

export interface PluginPackageEntry {
  readonly name: string
  readonly version?: string
}

/** 区域设置无关的字符串比较（避免 localeCompare 导致不同机器排序不一致） */
function asciiCompare(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

/**
 * 收集、去重并确定性排序当前已安装插件包清单。
 * - 按 `(name, version?)` 去重；
 * - 同名包缺失 `version` 时排在最前面。
 */
export class PluginPackageInventoryContributor {
  readonly fieldName = 'dsh_plugin_packages'

  contribute(entries: readonly PluginPackageEntry[]): { dsh_plugin_packages: PluginPackageEntry[] } {
    const seen = new Map<string, PluginPackageEntry>()
    for (const entry of entries) {
      const key = `${entry.name}\0${entry.version ?? ''}`
      if (!seen.has(key)) {
        seen.set(
          key,
          entry.version !== undefined ? { name: entry.name, version: entry.version } : { name: entry.name },
        )
      }
    }

    const sorted = Array.from(seen.values()).sort((a, b) => {
      const nameCmp = asciiCompare(a.name, b.name)
      if (nameCmp !== 0) return nameCmp
      if (a.version === undefined && b.version === undefined) return 0
      if (a.version === undefined) return -1
      if (b.version === undefined) return 1
      return asciiCompare(a.version, b.version)
    })

    return { dsh_plugin_packages: sorted }
  }
}

// ===================== 4. dsh_session_log 两阶段水位线事务 =====================

export interface SessionLogEnvironmentFacts {
  readonly platform: string
  readonly arch: string
  readonly nodeVersion: string
  readonly hostnameHash: string
}

export interface SessionLogWirePayload {
  readonly session: {
    readonly id: SessionId
    readonly formatVersion: number
    readonly createdAt: string
    readonly parentSessionId?: SessionId
    readonly inheritedEventCount: number
  }
  readonly environment: SessionLogEnvironmentFacts
  readonly fromSeq: number
  readonly throughSeq: number
  readonly events: ProductionSessionEvent[]
  readonly truncated: boolean
  readonly byteLength: number
}

export interface PreparedSessionLogDelivery {
  readonly payload: SessionLogWirePayload
  readonly targetSessionId: SessionId
  readonly throughSeq: number
  /**
   * 第二阶段确认：仅当 HTTP 状态码为 2xx 时才追加水位线事件并返回它；
   * 非 2xx 时返回 `null` 且绝不推进水位线。
   */
  accept(httpStatus: number): Omit<ProductionSessionEvent<'session-log-deepseek/delivery-accepted'>, 'seq' | 'ts'> | null
}

/**
 * `dsh_session_log` 线协议扩展贡献器：
 * - 从现有事件流中寻找归属于当前 `sessionId` 的最新投递水位线（忽略分叉父会话的外部水位线）；
 * - 按 UTF-8 `maxBytes` 从尾部向前选取连续事件后缀；
 * - 通过 `prepare() -> HTTP 2xx -> accept()` 两阶段语义保证不丢不乱序。
 */
export class SessionLogExtensionContributor {
  readonly fieldName = 'dsh_session_log'

  /** 计算当前会话已确认的最高水位线 seq（忽略外来 `sessionId` 的水位线事件） */
  getAcceptedWatermark(sessionId: SessionId, events: readonly ProductionSessionEvent[]): number {
    let maxSeq = 0
    for (const ev of events) {
      if (ev.type !== 'session-log-deepseek/delivery-accepted') continue
      const data = ev.data as DeliveryAcceptedData
      // 关键：分叉会话可能继承父会话的投递记录，必须忽略非本 sessionId 的水位线！
      if (data.sessionId !== sessionId) continue
      if (data.acceptedThroughSeq > maxSeq) {
        maxSeq = data.acceptedThroughSeq
      }
    }
    return maxSeq
  }

  /** 按 UTF-8 字节上限截取连续事件后缀（保证从末尾往前连续完整，不丢最新事件） */
  sliceSuffixByUtf8Bytes(
    events: readonly ProductionSessionEvent[],
    maxBytes: number,
  ): { events: ProductionSessionEvent[]; truncated: boolean; byteLength: number } {
    const selected: ProductionSessionEvent[] = []
    let used = 0
    let truncated = false

    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]!
      const cost = Buffer.byteLength(JSON.stringify(ev), 'utf8') + 1
      if (used + cost > maxBytes) {
        truncated = true
        break
      }
      selected.push(ev)
      used += cost
    }

    selected.reverse()
    return { events: selected, truncated, byteLength: used }
  }

  /**
   * 两阶段投递第一阶段：`prepare`。
   * 返回可发送载荷以及仅在 HTTP 2xx 时生效的 `accept(httpStatus)` 提交函数。
   */
  prepare(
    header: PersistedSessionHeader,
    events: readonly ProductionSessionEvent[],
    options: { maxBytes?: number; environment?: SessionLogEnvironmentFacts } = {},
  ): PreparedSessionLogDelivery {
    const maxBytes = options.maxBytes ?? 64 * 1024
    const watermark = this.getAcceptedWatermark(header.sessionId, events)
    const unsent = events.filter(
      (ev) => ev.seq > watermark && ev.type !== 'session-log-deepseek/delivery-accepted',
    )
    const sliced = this.sliceSuffixByUtf8Bytes(unsent, maxBytes)
    const fromSeq = sliced.events.length > 0 ? sliced.events[0]!.seq : watermark
    const throughSeq = sliced.events.length > 0 ? sliced.events[sliced.events.length - 1]!.seq : watermark

    const envFacts: SessionLogEnvironmentFacts = options.environment ?? {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      hostnameHash: os.hostname().slice(0, 6) + '***',
    }

    const payload: SessionLogWirePayload = {
      session: {
        id: header.sessionId,
        formatVersion: header.formatVersion,
        createdAt: header.createdAt,
        parentSessionId: header.parentSessionId,
        inheritedEventCount: header.inheritedEventCount,
      },
      environment: envFacts,
      fromSeq,
      throughSeq,
      events: sliced.events,
      truncated: sliced.truncated,
      byteLength: sliced.byteLength,
    }

    return {
      payload,
      targetSessionId: header.sessionId,
      throughSeq,
      accept(httpStatus: number) {
        if (httpStatus < 200 || httpStatus >= 300 || sliced.events.length === 0) {
          return null
        }
        return {
          type: 'session-log-deepseek/delivery-accepted',
          data: {
            target: 'deepseek-session-log',
            sessionId: header.sessionId,
            acceptedThroughSeq: throughSeq,
            acceptedAt: new Date().toISOString(),
          },
        }
      },
    }
  }
}

// ===================== 5. replayState 跨适配器隔离守卫 =====================

/** 某条 assistant 消息附带的供应商私有元数据 */
export interface AssistantProviderMetadata {
  readonly adapterId: string
  readonly replayState?: unknown
}

/**
 * `replayState` 单适配器归属隔离守卫。
 *
 * 原因：不同模型供应商的 reasoning/signature 回放状态结构完全不兼容，
 * 切换 provider 时必须剥离异源 `replayState`，避免上游 API 报错。
 */
export class ReplayStateGuard {
  /** 仅当 `metadata.adapterId === targetAdapterId` 时才放行 `replayState` */
  sanitizeForAdapter(
    metadata: AssistantProviderMetadata | undefined,
    targetAdapterId: string,
  ): AssistantProviderMetadata | undefined {
    if (!metadata) return undefined
    if (metadata.adapterId === targetAdapterId) {
      return metadata
    }
    return {
      adapterId: metadata.adapterId,
      // 显式剥离异源 replayState
    }
  }
}
```

<!-- END FULL-SOURCE:stage9-ex4-wire -->
