/**
 * 阶段 2 大作业：事件溯源会话引擎 (Event-Sourced Session Log)
 *
 * 对应 dsh 源码：
 * - packages/core/session/src/types.ts
 * - packages/core/session/src/session.ts
 * - packages/core/session/src/surface.ts
 * - packages/core/session/src/fork.ts
 * - packages/core/session/src/repair.ts
 *
 * 核心设计原则（来自 DeepSeek Harness）：
 * 1. 模型可见即已记录（Model-visible is logged）：
 *    不直接维护可变的 `messages[]` 数组，而是把一切事实追加到不可变的仅追加日志
 *    （append-only log）中，每次请求 LLM 前通过 `deriveMessages()` 纯函数重新投影。
 * 2. Surface 与 Transcript 分离：
 *    上下文压缩通过追加一条携带 `surfaceOp: { op: 'replace', startSeq, endSeq }` 的
 *    摘要事件来遮蔽旧节点，绝不删除原日志！人类回看记录（transcript）依旧完整，
 *    大模型只看到最新的逻辑表层（surface）。
 * 3. JSON 无损校验与深冻结：
 *    在 `append()` 入口处先做 JSON 往返克隆再递归 `Object.freeze`，
 *    确保事件可 100% 持久化落盘并在内存与磁盘之间比特级等价回放。
 * 4. 崩溃尾部修复与会话分叉（fork）：
 *    JSONL 按行 O(1) 追加落盘；进程重启发现未闭合的 `turn/start` 时，
 *    自动补写 `turn/end (interrupted)` 与 `session/end-seed` 界碑，保持状态机健康。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'

// ===================== 1. 内容块与消息词汇 =====================

/** 纯文本内容块：对应模型输入或输出的一段可见文字 */
export interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

/** 推理过程内容块：记录模型思考链（reasoning/thinking）文本 */
export interface ReasoningBlock {
  readonly type: 'reasoning'
  readonly text: string
}

/** 工具调用内容块：挂载在 assistant 消息里，声明本步请求调用的工具与原始参数 */
export interface ToolCallBlock {
  readonly type: 'tool-call'
  readonly id: string
  readonly name: string
  /** 保留模型输出的原始 JSON 字符串而非预解析对象，确保无损记录与参数校验可溯源 */
  readonly arguments: string
}

/** 消息内容的判别联合类型，按 `type` 字段收窄 */
export type ContentBlock = TextBlock | ReasoningBlock | ToolCallBlock

/** 单次模型调用的 Token 消耗统计，仅作为观测元数据附着在 `assistant/message` 上 */
export interface TokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
}

/** 系统提示词消息：通常占据 Surface 第一个槽位，空内容时不会发给模型但仍保留槽位 */
export interface SystemMessage {
  readonly role: 'system'
  readonly content: readonly ContentBlock[]
}

/**
 * 用户侧消息：
 * - `user`: 真实用户输入
 * - `context`: 运行时环境注入或迁移降级文本
 * - `steer`: 运行中动态插入的引导指令
 * - `compaction-summary`: 上下文压缩生成的历史摘要（通常配合 `surfaceOp: replace`）
 * - `subagent-result`: 子代理执行完成后回传给父会话的结果
 */
export interface UserMessage {
  readonly role: 'user'
  readonly id: string
  readonly source: 'user' | 'context' | 'steer' | 'compaction-summary' | 'subagent-result'
  readonly content: readonly ContentBlock[]
}

/** 模型回复消息：可同时包含 reasoning、text 和 tool-call 块，并可选记录 provider/model */
export interface AssistantMessage {
  readonly role: 'assistant'
  readonly content: readonly ContentBlock[]
  readonly provider?: string
  readonly model?: string
}

/** 工具执行结果消息：必须通过 `toolCallId` 与前面的 assistant `tool-call` 一一配对 */
export interface ToolResultMessage {
  readonly role: 'tool-result'
  readonly toolCallId: string
  readonly toolName: string
  readonly content: readonly ContentBlock[]
  readonly isError?: boolean
}

/** 所有会进入大模型上下文的消息联合类型 */
export type Message = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage

// ===================== 2. 会话事件词汇（可辨识联合） =====================

/**
 * 轮次结束原因：
 * - `completed`: 正常完成
 * - `cancelled`: 用户或上游主动取消
 * - `error`: 执行过程发生未恢复错误
 * - `interrupted`: 进程异常退出后，由崩溃修复器在重启时合成补齐
 */
export type TurnEndReason = 'completed' | 'cancelled' | 'error' | 'interrupted'

/**
 * 会话事件映射表：定义事件名称（key）到载荷类型（value）的一一映射。
 *
 * 为什么用 `SessionEventMap` 映射对象而不是 `data: unknown`？
 * 因为 `Session.append<T extends SessionEventType>(type: T, data: SessionEventMap[T])`
 * 能够利用泛型关联在编译期精确锁定每个事件的载荷字段，杜绝漏字段或传错类型。
 *
 * 其中事件分为两大类：
 * - 可进入 Surface 的消息事件（`system/message`、`user/message`、`assistant/message`、`tool/result`）
 * - 纯审计/控制流事件（`turn/*`、`step/*`、`assistant/attempt`、`tool/call`、`compaction/*`、`session/end-seed`）
 *   它们只用于状态机边界、计费审计、压缩锁与回放，不会被投影给模型。
 */
export interface SessionEventMap {
  /** 标记一个用户轮次开始；用于轮次计数与崩溃恢复配对检查 */
  'turn/start': { turn: number }
  /** 标记一个用户轮次结束；与 `turn/start` 成对出现 */
  'turn/end': { turn: number; reason: TurnEndReason; detail?: string }
  /** 标记轮次内部一次推理+工具执行步骤开始 */
  'step/start': { turn: number; step: number }
  /** 标记轮次内部一个步骤结束 */
  'step/end': { turn: number; step: number }
  /** 系统消息事件（可进入 Surface） */
  'system/message': { turn: number; step: number; message: SystemMessage }
  /** 用户/摘要/上下文注入消息事件（可进入 Surface） */
  'user/message': { turn: number; step: number; message: UserMessage }
  /** 模型输出消息事件（可进入 Surface）；`interrupted: true` 表示流式输出中途被打断 */
  'assistant/message': {
    turn: number
    step: number
    message: AssistantMessage
    usage?: TokenUsage
    interrupted?: true
  }
  /** 模型请求失败、重试或取消的纯日志事件（不进入 Surface，避免污染模型上下文） */
  'assistant/attempt': {
    turn: number
    step: number
    status: 'failed' | 'retried' | 'cancelled'
    error?: string
  }
  /** 工具调用审计事件：与 `assistant/message` 中的 tool-call 块区分开，仅作纯日志留痕 */
  'tool/call': {
    turn: number
    step: number
    callId: string
    name: string
    arguments: string
  }
  /** 工具执行结果事件（可进入 Surface），可选附带结构化错误码便于诊断 */
  'tool/result': {
    turn: number
    step: number
    message: ToolResultMessage
    error?: { code: string; reason?: string }
  }
  /** 压缩事务开始标记；与 `compaction/end` 配对，防止并发或崩溃后重复压缩 */
  'compaction/start': { turn: number | null; compactionId: string }
  /** 压缩统计摘要：记录被遮蔽的 seq 范围以及压缩前后的 Token 估算 */
  'compaction/summary': {
    compactionId: string
    shadowedRange: { startSeq: number; endSeq: number }
    shadowedSeqs: number[]
    estimatedTokensBefore: number
    estimatedTokensAfter: number
  }
  /** 压缩事务结束标记；失败时携带 `error` 描述 */
  'compaction/end': { turn: number | null; compactionId: string; error?: string }
  /**
   * 生命周期界碑事件（不进入 Surface）：
   * 用来明确分隔“已导入/继承/已修复的历史前缀”与“当前进程的新写入”。
   * - `fork()` 创建子会话时写入 `{ inherited: true, parentSessionId }`
   * - 崩溃修复器补齐未闭合轮次后写入 `{}`
   * - 格式迁移器在转换结果末尾写入 `{}`
   * 下游压缩锁、遥测统计等插件只需关注最后一个 `session/end-seed` 之后的事件，
   * 从而避免被父会话或上一次崩溃遗留的半截状态锁死。
   */
  'session/end-seed': { inherited?: true; parentSessionId?: string }
}

/** 所有合法会话事件类型名的联合类型 */
export type SessionEventType = keyof SessionEventMap

/**
 * Surface 操作标记（控制某条消息事件如何投影到模型可见表层 Surface）：
 * - `append`: 追加到模型可见视图末尾（所有消息类事件的默认值）
 * - `replace`: 在**当前 Surface 数组的位置顺序**上，用本事件原地替换从
 *   `startSeq` 所在位置到 `endSeq` 所在位置之间的所有旧节点（用于上下文压缩）。
 *
 * 重要不变式：`replace` 表达的是“Surface 上的位置跨度”（`startIdx <= endIdx`），
 * 而不是数值大小关系（`startSeq <= endSeq`）。在多次压缩后，较新生成的摘要节点
 * 拥有更高的 `seq`，但它可能位于更早的 Surface 位置，因此必须按位置索引判断！
 * 并且原事件永远保留在 `log` 中不会被删除。
 */
export type SurfaceOp =
  | { readonly op: 'append' }
  | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }

/**
 * 持久化到日志中的单条不可变事件信封。
 *
 * 不变式：
 * - `seq` 从 0 开始严格连续递增，恒等于事件写入前的 `log.length`
 * - `time` 为 Epoch 毫秒时间戳
 * - 只有满足 `isSurfaceEligible(type)` 的事件才允许携带 `surfaceOp`
 */
export interface SessionEvent<T extends SessionEventType = SessionEventType> {
  readonly seq: number
  readonly time: number
  readonly type: T
  readonly data: SessionEventMap[T]
  readonly surfaceOp?: SurfaceOp
}

/** 允许携带 `surfaceOp` 并进入模型上下文的消息类事件白名单 */
const SURFACE_ELIGIBLE_TYPES = new Set<SessionEventType>([
  'system/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

/**
 * 判断某事件类型是否允许参与 Surface（模型可见消息视图）。
 *
 * @param type 事件类型名称
 * @returns 若该事件可承载 LLM 消息则返回 `true`，否则为纯日志事件返回 `false`
 */
export function isSurfaceEligible(type: SessionEventType): boolean {
  return SURFACE_ELIGIBLE_TYPES.has(type)
}

/**
 * 无损 JSON 往返克隆并递归深冻结（Lossless JSON Deep Freeze）。
 *
 * 为什么在写入日志前同时做 `JSON.stringify -> JSON.parse` 和 `deepFreeze`？
 * 1. 隔离外部引用：调用方在 `append()` 之后修改原对象不会污染历史日志。
 * 2. 序列化契约检查：提前暴露循环引用、BigInt 或整体不可序列化的值（如纯函数），
 *    保证内存态事件与 JSONL 落盘再读回的结果保持一致。
 * 3. 运行时防篡改：严格模式下，任何试图直接修改 `event.data.xxx` 的代码都会立刻抛出 TypeError。
 *
 * 注意：标准 `JSON.stringify` 会忽略对象中值为 `undefined` 或函数的属性，
 * 教学实现里先用往返序列化保证落盘一致性；若需更严格拦截，可前置递归类型检查。
 */
function cloneAndFreezeJson<T>(value: T): T {
  // 1. 序列化为 JSON 字符串（循环引用、BigInt 会直接抛错）
  const json = JSON.stringify(value)
  // 2. 顶层值是 undefined / function / symbol 时 stringify 会返回 undefined，显式拒绝
  if (json === undefined) {
    throw new Error('事件数据无法序列化为 JSON')
  }
  // 3. 反序列化得到与外部完全断开引用的全新对象树
  const cloned = JSON.parse(json) as T
  // 4. 递归冻结所有嵌套对象与数组，防止任何下游订阅者原地修改
  return deepFreeze(cloned)
}

/**
 * 递归冻结任意对象树中的所有节点。
 * 先检查 `!Object.isFrozen(obj)`，避免重复遍历已冻结子对象（同时天然兼容共享引用）。
 */
function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj)
    for (const val of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(val)
    }
  }
  return obj
}

// ===================== 3. 核心 Session 类 =====================

/** 会话级元数据，创建后通过 `Object.freeze` 保持不可变 */
export interface SessionMeta {
  /** 该会话绑定的工作目录 */
  readonly cwd?: string
  /** 若由 `fork()` 创建，记录直接父会话 ID */
  readonly parentSessionId?: string
  /** 分叉/委派深度：根会话通常为 0，每 fork 一代加 1，用于限制无限套娃 */
  readonly delegationDepth?: number
  /** 可选的人类可读标签 */
  readonly label?: string
}

/** 实时事件订阅回调函数签名 */
export type SessionEventListener = (event: SessionEvent) => void

/**
 * 事件溯源会话核心类。
 *
 * 职责与核心不变式：
 * - 内部维护唯一的仅追加事件数组 `log`，对外只暴露只读快照与派生态。
 * - `log[i].seq === i` 始终成立，不管是构造注入的种子事件还是实时 `append()`。
 * - 每次 `append()` 必须先完成 `surfaceOp` 合法性校验与深冻结并写入 `log`，
 *   最后才通知 `listeners`，确保监听器回调里看到的会话状态已经包含当前事件。
 */
export class Session {
  readonly id: string
  readonly meta: SessionMeta
  private readonly log: SessionEvent[] = []
  private readonly listeners = new Set<SessionEventListener>()
  private _surfaceGeneration = 0

  /**
   * 创建一个新会话，可选地注入已校验的种子事件前缀（用于磁盘恢复或 `fork()`）。
   *
   * @param id 会话唯一标识
   * @param meta 会话元数据（会被浅冻结）
   * @param seedEvents 初始种子事件序列，要求 `seq` 从 0 连续递增
   */
  constructor(id: string, meta: SessionMeta = {}, seedEvents: readonly SessionEvent[] = []) {
    this.id = id
    // 1. 浅冻结元数据，避免运行中意外改动会话血缘或工作目录
    this.meta = Object.freeze({ ...meta })
    // 2. 逐条校验种子事件的连续性不变式，并深冻结写入内部日志
    for (const ev of seedEvents) {
      if (ev.seq !== this.log.length) {
        throw new Error(`种子事件 seq 不连续：期望 ${this.log.length}，实际 ${ev.seq}`)
      }
      this.log.push(cloneAndFreezeJson(ev))
      // 3. 统计种子历史里已发生过几次 replace 压缩，还原正确的 surfaceGeneration
      if (ev.surfaceOp?.op === 'replace') {
        this._surfaceGeneration += 1
      }
    }
  }

  /** 当前日志总事件数（只增不减） */
  get length(): number {
    return this.log.length
  }

  /**
   * Surface 发生 `replace` 压缩替换的累计代数。
   * 上游 AgentLoop 可对比前后代数变化：若发生递增，说明旧上下文已被遮蔽，
   * 需要及时重新同步或重建系统提示词与动态上下文，而在未变化时可安心复用缓存。
   */
  get surfaceGeneration(): number {
    return this._surfaceGeneration
  }

  /**
   * 订阅实时会话事件（如 JSONL 落盘监听器、插件总线转发器）。
   *
   * @param listener 每当新事件落入 `log` 后同步触发的回调
   * @returns 取消订阅的清理函数（幂等）
   */
  subscribe(listener: SessionEventListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /**
   * 返回完整仅追加日志的浅拷贝数组快照。
   * 拷贝数组防止调用方通过 `push`/`pop` 篡改内部 `this.log`；
   * 内部每个事件对象本身已被 `deepFreeze` 冻结，无需重复深拷贝。
   */
  events(): readonly SessionEvent[] {
    return [...this.log]
  }

  /**
   * 追加一条持久事件到日志尾部。
   * 对消息类事件（`system/user/assistant/tool-result`），省略 `surfaceOp` 时默认赋予 `{ op: 'append' }`。
   *
   * @param type 事件类型名称（受 `SessionEventMap` 约束）
   * @param data 与事件类型严格匹配的载荷对象
   * @param surfaceOp 可选的 Surface 操作（仅消息类事件允许携带）
   * @returns 已分配 `seq`/`time` 并完成深冻结的不可变事件对象
   */
  append<T extends SessionEventType>(
    type: T,
    data: SessionEventMap[T],
    surfaceOp?: SurfaceOp,
  ): SessionEvent<T> {
    // 1. 解析默认的 surfaceOp：消息类默认追加到表层，非消息类保持 undefined
    const resolvedSurfaceOp: SurfaceOp | undefined =
      surfaceOp ?? (isSurfaceEligible(type) ? { op: 'append' } : undefined)

    // 2. 守卫校验：禁止 turn/start、tool/call 等非消息事件进入 Surface
    if (resolvedSurfaceOp && !isSurfaceEligible(type)) {
      throw new Error(`非消息事件 "${type}" 不允许携带 surfaceOp`)
    }

    // 3. 若是 replace 压缩操作，校验起止 seq 在**当前 Surface 节点数组**中均存在且位置合法
    if (resolvedSurfaceOp?.op === 'replace') {
      const active = this.surfaceNodes()
      const startIdx = active.findIndex((e) => e.seq === resolvedSurfaceOp.startSeq)
      const endIdx = active.findIndex((e) => e.seq === resolvedSurfaceOp.endSeq)
      if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
        throw new Error(
          `无效的 surface replace 区间: startSeq=${resolvedSurfaceOp.startSeq}, endSeq=${resolvedSurfaceOp.endSeq}`,
        )
      }
      // 通过校验后才递增压缩代数，触发上游感知 Surface 结构变更
      this._surfaceGeneration += 1
    }

    // 4. 构造事件信封（seq 恒等于写入前的 log.length），并执行 JSON 无损克隆与深冻结
    const event: SessionEvent<T> = cloneAndFreezeJson({
      seq: this.log.length,
      time: Date.now(),
      type,
      data,
      ...(resolvedSurfaceOp ? { surfaceOp: resolvedSurfaceOp } : {}),
    })

    // 5. 先落入内部日志，再遍历订阅者快照广播（保证回调内读取 session.length/events() 一致，
    //    且快照 `[...this.listeners]` 避免某回调在遍历中退订/新增引发迭代异常）
    this.log.push(event as SessionEvent)
    for (const listener of [...this.listeners]) {
      listener(event as SessionEvent)
    }
    return event
  }

  /**
   * 按日志顺序重放所有 `surfaceOp`，计算当前模型可见的 Surface 事件节点列表：
   * - `append`: 追加到节点列表末尾
   * - `replace`: 在当前节点列表中按位置定位 `startSeq` 与 `endSeq`，
   *   原地替换 `[startIdx, endIdx]` 闭区间内的所有节点（旧节点被遮蔽，但仍完整保留在 `this.log` 中）
   *
   * @returns 当前处于活跃可见表层的事件列表（按发送给模型的顺序排列）
   */
  surfaceNodes(): SessionEvent[] {
    const nodes: SessionEvent[] = []
    for (const ev of this.log) {
      // 跳过所有无 surfaceOp 的纯日志/控制流事件
      if (!ev.surfaceOp) continue
      const op = ev.surfaceOp
      if (op.op === 'append') {
        nodes.push(ev)
      } else {
        // 关键：通过 findIndex 按当前表层位置定位区间，而非按 seq 数值大小比较
        const startIdx = nodes.findIndex((n) => n.seq === op.startSeq)
        const endIdx = nodes.findIndex((n) => n.seq === op.endSeq)
        if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
          nodes.splice(startIdx, endIdx - startIdx + 1, ev)
        }
      }
    }
    return nodes
  }

  /**
   * 纯函数派生 LLM 消息历史（Model-facing View）。
   *
   * 与 `transcript()` 的核心区别：
   * - `deriveMessages()` 只读取经过 `replace` 遮蔽后的 `surfaceNodes()`，
   *   给模型看的永远是最新浓缩后的上下文窗口，直接决定每次 API 请求的 Prompt 与 KV Cache 命中。
   * - 必须保持无副作用与确定性：相同日志在任意时间重算，结果必须完全一致。
   *
   * @returns 发送给大模型的消息数组
   */
  deriveMessages(): Message[] {
    const messages: Message[] = []
    for (const ev of this.surfaceNodes()) {
      switch (ev.type) {
        case 'system/message': {
          const msg = (ev.data as SessionEventMap['system/message']).message
          // 空内容的 system 消息保留在 Surface 占位，但不产出空消息发给模型
          if (msg.content.length > 0) messages.push(msg)
          break
        }
        case 'user/message':
          messages.push((ev.data as SessionEventMap['user/message']).message)
          break
        case 'assistant/message': {
          const msg = (ev.data as SessionEventMap['assistant/message']).message
          // 与 dsh 一致：空内容的 assistant 消息不进入派生历史，防止 API 报非法消息错
          if (msg.content.length > 0) messages.push(msg)
          break
        }
        case 'tool/result':
          messages.push((ev.data as SessionEventMap['tool/result']).message)
          break
      }
    }
    return messages
  }

  /**
   * 人类可读完整对话记录（Human-facing Transcript）。
   *
   * 与 `deriveMessages()` 的核心区别：
   * - 只扫描原始 `this.log` 中 `surfaceOp.op === 'append'` 的事件，完全忽略 `replace` 摘要事件。
   * - 因此：被压缩遮蔽的原始对话依然完整可见，而给模型看的内部压缩摘要不会突然插进聊天界面。
   *
   * @returns 完整的原始对话消息列表
   */
  transcript(): Message[] {
    const result: Message[] = []
    for (const ev of this.log) {
      // 仅保留原始追加消息；跳过无 surfaceOp 的纯日志事件和 op==='replace' 的压缩摘要事件
      if (ev.surfaceOp?.op !== 'append') continue
      if (
        ev.type === 'system/message' ||
        ev.type === 'user/message' ||
        ev.type === 'assistant/message' ||
        ev.type === 'tool/result'
      ) {
        result.push((ev.data as { message: Message }).message)
      }
    }
    return result
  }

  /**
   * 扫描日志中的 `turn/start` 事件，获取当前已到达的最新轮次号（尚无轮次时返回 0）。
   */
  currentTurnNumber(): number {
    let maxTurn = 0
    for (const ev of this.log) {
      if (ev.type === 'turn/start') {
        const t = (ev.data as SessionEventMap['turn/start']).turn
        if (t > maxTurn) maxTurn = t
      }
    }
    return maxTurn
  }

  /**
   * 在指定 `seq` 边界分叉出一个全新的子 Session（默认继承全部历史）。
   *
   * 分叉语义：
   * 1. 若指定 `upToSeq`，则截取 `[0, upToSeq]` 闭区间（注意是 `upToSeq + 1` 作为 slice 上界）。
   * 2. 子会话继承父会话元数据，同时写入 `parentSessionId` 并将 `delegationDepth` 加 1。
   * 3. 构造函数会对继承前缀重新深冻结，保证父子会话物理隔离、互不串台。
   * 4. 紧跟继承前缀追加 `session/end-seed { inherited: true, parentSessionId }` 界碑，
   *    清晰划分“继承自父会话的过去”与“子会话自己的新工作”。
   *
   * 提醒：调用方应避免把 `upToSeq` 切在 `assistant(tool-call)` 尚未收到 `tool/result` 的半截位置。
   *
   * @param childId 新子会话 ID
   * @param upToSeq 可选的截断事件序号（包含该事件本身）
   * @returns 独立演进的新 Session 实例
   */
  fork(childId: string, upToSeq?: number): Session {
    // 1. 计算要继承的前缀长度：未传 upToSeq 则复制全部；否则钳制在 [..., log.length] 内
    const limit = upToSeq === undefined ? this.log.length : Math.min(upToSeq + 1, this.log.length)
    const inheritedPrefix = this.log.slice(0, limit)
    // 2. 构造独立子会话，更新血缘指针与委派深度
    const child = new Session(
      childId,
      {
        ...this.meta,
        parentSessionId: this.id,
        delegationDepth: (this.meta.delegationDepth ?? 0) + 1,
      },
      inheritedPrefix,
    )
    // 3. 写入 inherited 界碑，让下游插件/UI 明确识别继承前缀的结束边界
    child.append('session/end-seed', {
      inherited: true,
      parentSessionId: this.id,
    })
    return child
  }
}

// ===================== 4. JSONL 持久化与崩溃修复 =====================

/**
 * 基于 JSONL（每行一个独立 JSON 对象）的本地磁盘会话存储。
 *
 * 相比每次全量重写单个 `session.json` 大数组：
 * - 追加写入复杂度为 O(1)，无写放大。
 * - 每行独立可解析，极端故障时影响局部化。
 * - 文件名显式携带 `.v1.jsonl` 格式版本号，为后续相邻版本无损迁移预留演进空间。
 */
export class JsonlSessionStore {
  readonly baseDir: string

  /**
   * 初始化存储目录；若目录不存在则递归创建。
   */
  constructor(baseDir: string) {
    this.baseDir = baseDir
    fs.mkdirSync(baseDir, { recursive: true })
  }

  /**
   * 将任意 `sessionId` 清洗为安全的文件路径，格式为 `<safeId>.v1.jsonl`。
   * 正则替换非字母数字/下划线/短横线字符，防止 `../` 等路径穿越风险。
   */
  filePath(sessionId: string): string {
    const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')
    return path.join(this.baseDir, `${safeId}.v1.jsonl`)
  }

  /**
   * 将内存 Session 绑定到磁盘 JSONL 文件：
   * - 首次绑定且文件不存在时，先写入 `_header` 行和全部已有种子事件；
   * - 此后每 `append()` 一条事件，自动同步追加一行 JSONL。
   *
   * @param session 需要持久化的会话对象
   * @returns 解除磁盘绑定（取消订阅）的清理函数
   */
  attach(session: Session): () => void {
    const file = this.filePath(session.id)
    // 1. 若目标文件尚未建立，先一次性写入元数据头与现有历史前缀
    if (!fs.existsSync(file)) {
      const header = JSON.stringify({ _header: true, id: session.id, meta: session.meta })
      const lines = [header, ...session.events().map((ev) => JSON.stringify(ev))]
      fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
    }
    // 2. 订阅后续实时事件，以 O(1) 行追加方式同步落盘
    return session.subscribe((ev) => {
      fs.appendFileSync(file, `${JSON.stringify(ev)}\n`, 'utf8')
    })
  }

  /**
   * 从磁盘 JSONL 文件恢复 Session 并执行崩溃尾部修复。
   * 如果上次进程在某个 turn 中途异常退出（存在未闭合的 `turn/start`），
   * 会自动通过**纯追加**方式补写 `turn/end (interrupted)` 与 `session/end-seed`，
   * 既不删除任何原记录，又让依赖轮次配对的状态机可以安全继续运行。
   *
   * @param sessionId 要打开的会话 ID
   * @returns 已恢复并修复完毕的 Session 实例
   */
  open(sessionId: string): Session {
    const file = this.filePath(sessionId)
    if (!fs.existsSync(file)) {
      throw new Error(`找不到会话持久化文件: ${file}`)
    }
    // 1. 读取文件内容并按行拆分，跳过空白行
    const rawLines = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)

    // 2. 逐行解析：带 `_header: true` 的首行提取会话元数据，其余行作为历史事件
    let meta: SessionMeta = {}
    const events: SessionEvent[] = []
    for (const line of rawLines) {
      const parsed = JSON.parse(line) as Record<string, unknown>
      if (parsed._header === true) {
        meta = (parsed.meta as SessionMeta) ?? {}
        continue
      }
      events.push(parsed as unknown as SessionEvent)
    }

    // 3. 用历史事件重建内存会话，然后检查并修复可能存在的未闭合崩溃轮次
    const session = new Session(sessionId, meta, events)
    this.repairInterruptedTurn(session)
    return session
  }

  /**
   * 检测并修复未关闭的崩溃轮次。
   * 扫描整条日志跟踪 `openTurn`：遇到 `turn/start` 置为当前轮次号，遇到 `turn/end` 清零。
   * 若扫描结束后仍非 `null`，说明进程在轮次中途退出，立即追加合成收尾与界碑事件。
   */
  private repairInterruptedTurn(session: Session): void {
    let openTurn: number | null = null
    for (const ev of session.events()) {
      if (ev.type === 'turn/start') {
        openTurn = (ev.data as SessionEventMap['turn/start']).turn
      } else if (ev.type === 'turn/end') {
        openTurn = null
      }
    }
    if (openTurn !== null) {
      // 1. 纯追加补齐未闭合轮次，理由标记为 interrupted 以便与正常完成区分
      session.append('turn/end', {
        turn: openTurn,
        reason: 'interrupted',
        detail: '进程重启时自动修复未关闭的轮次',
      })
      // 2. 追加生命周期界碑，告知下游插件忽略崩溃前的残缺中间态（如未闭合压缩锁）
      session.append('session/end-seed', {})
    }
  }
}

// ===================== 5. 挂载为 Stage 1 插件（SessionService） =====================

/**
 * 面向 Stage 1 MiniCordis 插件微内核的会话生命周期管理服务。
 * 统一负责活动会话注册表、可选的磁盘持久化绑定、事件总线广播及作用域销毁回收。
 */
export class SessionService {
  private readonly active = new Map<string, Session>()
  private readonly store?: JsonlSessionStore
  private readonly ctx: MiniContext

  constructor(ctx: MiniContext, store?: JsonlSessionStore) {
    this.ctx = ctx
    this.store = store
  }

  /**
   * 创建并注册一个新的活动会话；禁止重复创建同名 ID。
   */
  create(id: string, meta?: SessionMeta): Session {
    if (this.active.has(id)) {
      throw new Error(`Session "${id}" 已存在`)
    }
    const session = new Session(id, meta)
    this.register(session)
    return session
  }

  /**
   * 将已有会话实例登记到服务中：
   * 1. 写入活动表；
   * 2. 若配置了持久化存储，则自动 `attach` 到 JSONL 文件；
   * 3. 将会话内部事件转发为插件总线上的 `session/event`；
   * 4. 通过 `ctx.effect()` 注册销毁钩子，确保上下文 dispose 时解绑所有监听器并释放引用。
   */
  register(session: Session): void {
    this.active.set(session.id, session)
    const unsubStore = this.store?.attach(session)
    const unsubEmit = session.subscribe((ev) => {
      this.ctx.emit('session/event', session, ev)
    })
    this.ctx.emit('session/created', session)
    // 作用域销毁时自动清理订阅、移除注册表项并通知下游插件
    this.ctx.effect(() => {
      unsubStore?.()
      unsubEmit()
      this.active.delete(session.id)
      this.ctx.emit('session/disposed', session)
    })
  }

  /** 按 ID 查询当前活跃会话，不存在时返回 `undefined` */
  get(id: string): Session | undefined {
    return this.active.get(id)
  }

  /** 返回当前所有活跃会话的列表快照 */
  list(): Session[] {
    return [...this.active.values()]
  }
}

/**
 * 工厂函数：把会话服务（及可选的 JSONL 存储）封装为 Stage 1 插件定义。
 *
 * @param persistDir 可选的持久化目录；省略时仅在内存中运行
 * @returns 可直接传入 `ctx.plugin(...)` 的插件定义
 */
export function createSessionPlugin(persistDir?: string): PluginDefinition {
  return {
    name: 'session-service',
    apply(ctx) {
      const store = persistDir ? new JsonlSessionStore(persistDir) : undefined
      const service = new SessionService(ctx, store)
      // 向插件容器提供 `sessions` 服务，供后续 AgentLoop/工具/检索插件依赖注入
      ctx.provide('sessions', service)
      if (store) {
        ctx.provide('sessionStore', store)
      }
    },
  }
}
