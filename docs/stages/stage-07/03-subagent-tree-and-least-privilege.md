# 7.3 子代理生命周期树：命名路径、`maxDepth` 防套娃与最小权限隔离

> **本讲目标**：彻底掌握多智能体架构的第一块基石——**受控的子代理委派树（Subagent Orchestration）**！这一讲我们将从第一性原理拆解为什么“一个全能单代理”会在复杂任务里迅速注意力崩盘，并亲手打造 `deepseek-harness` 同源的 **父子命名树（`lead/researcher`）、深度护栏（`maxDepth`）、`ToolRestriction` 作用域最小权限裁剪、显式点对点消息路由与先子后父级联清理**。
>
> **配套实验**：`pnpm stage7:ex3`

---

## 1. 痛点引入：让一个 Agent 既查遍全仓库又改代码又做审查，会发生什么？

想象一位软件工程师在同一个窗口里干三件事：
1. 先翻遍 30 个无关文件定位 Bug（塞满 50,000 Token 噪音）；
2. 再自己动手修改代码（容易陷入刚才的搜索惯性思维）；
3. 最后自己审查自己刚写的代码（**自己审自己，天然盲区！**）。

在 AI Agent 工程中，把专项任务拆分给**上下文干净、职责单一、权限最小化**的子代理（Subagent），可以同时收获 3 个巨大工程红利：
1. **上下文隔离（Context Hygiene）**：子代理翻了 20 个文件的脏活累活全部留在子代理自己的 `Session` 里，完成后只把 **10 行高密度结论**带回主代理；
2. **最小权限安全（Least Privilege）**：调研员和审查员**绝对拿不到 `ws_edit` 或 `drop_db` 工具**，哪怕被 Prompt 注入也改不坏任何一行代码；
3. **独立视角防幻觉**：审查子代理看不到编码员的自我辩护，只读最终磁盘源码，往往能一眼挑出隐藏 Bug！

![阶段 7：Subagent 最小权限树 与 Agent Teams 共享 DAG 任务板](/images/stage7-agent-team-dag.svg)

---

## 2. 第一性原理：子代理管理器的 5 条工程保障

在 `stages/stage-07-teams-and-goals/capstone/subagent.ts` 中，一个负责任的生产级 `SubagentManager` 绝不仅仅是 `new MiniAgent()`，它必须守住以下 **5 条生命周期不变式**：

### 2.1 清晰的树形命名路径（`lead` → `lead/researcher`）

根代理默认名为 `lead`，每次 `spawn()` 自动拼接 `${parentName}/${req.name}`。无论未来在终端日志、审计报告还是 Web Studio 拓扑图里，你都能一眼分辨每一条工具调用究竟是谁发起的！

### 2.2 铁面深度限制（`maxDepth`）

如果允许子代理自由再派发子代理而不设上限，一旦某个 Prompt 写得模糊（比如“请把任务再拆分给更小的助手”），系统就会指数级裂变成 `2 → 4 → 8 → 16...` 个失控代理，几秒钟内打爆 API 限流与钱包！

```ts
// 委派深度护栏：严格阻止子代理无限嵌套裂变
const parentDepth = req.parent.session.meta.delegationDepth ?? 0
const childDepth = parentDepth + 1
const maxDepth = req.maxDepth ?? 2
if (childDepth > maxDepth) {
  throw new Error(`超过最大子代理委派深度限制 (childDepth=${childDepth} > maxDepth=${maxDepth})`)
}
```

### 2.3 作用域最小权限隔离（`ToolRestriction`）

还记得阶段 4 提前埋下的伏笔吗？在 `agents.create()` 的 `setup(childCtx)` 回调里，我们只需两行代码就能精准裁剪子代理的工具视图：

```ts
// 将 ToolRestriction 绑定到 childCtx 作用域：物理裁剪可见工具，dispose 时自动回收
if (req.allowedTools || req.deniedTools) {
  tools.restrict(
    childCtx.scopeId,
    { allow: req.allowedTools, deny: req.deniedTools },
    childCtx,
  )
}
```

因为 `ownerCtx` 绑定在 `childCtx` 上，子代理的可见工具清单立刻收缩为最小子集；并且当子代理任务结束 `handle.dispose()` 时，这条权限规则会**作为可逆副作用自动回收**，绝不残留任何内存垃圾！

### 2.4 双重结果交付语义（`delivery: 'caller' | 'parent'`）

- **`delivery: 'caller'`（同步工具调用型）**：只通过 `Promise<SubagentResult>` 返回给调用方（例如主代理调用了 `delegate_subagent` 工具，把子代理结论作为 `tool/result` 原路返回）；
- **`delivery: 'parent'`（异步汇报型）**：子代理完成后自动向父代理调用 `req.parent.inject(..., 'subagent-result')`，静默投递完整汇报！

### 2.5 先子后父级联清理（Cascade Disposal）

在构造函数里监听 `agent/disposed`：一旦某个父代理被销毁，立即遍历并销毁其名下所有仍存活的子代理，杜绝“父代理走了，子代理还在后台偷跑 API”的幽灵任务！

---

## 3. 显式点对点消息：`messageAgent(sender, targetFullName, text)`

除了单向委派与返回，`SubagentManager` 还提供了团队协作必需的显式点对点通信能力：

```ts
// 点对点消息路由：强制携带真实发送方路径名，并走 inject() 收件箱队列避免打断工具执行
messageAgent(sender: MiniAgent, targetFullName: string, text: string): boolean {
  const target = [...this.records.values()].find((r) => r.fullName === targetFullName)
  // 目标不存在或已销毁时安全返回 false
  if (!target || target.handle.agent.disposed) return false
  const senderName = this.nameOf(sender.id)
  target.handle.agent.inject(`[来自 ${senderName} 的团队消息]\n${text}`, 'subagent-result')
  this.ctx.emit('subagent/message', { from: senderName, to: targetFullName, text })
  return true
}
```

**关键原则（对齐 `dsh`）：**
- 消息里必须**明确携带真实发送方路径名（`senderName`）**，绝不允许匿名伪造消息；
- 复用 `inject()` 进入收件箱队列而不是直接打断目标当前正在执行的工具调用，保证目标代理的状态机永远井然有序！

---

## 4. 反面踩坑对比

| 反面做法 | 灾难后果 | 正确做法（`subagent.ts`） |
| :--- | :--- | :--- |
| 只在子代理 System Prompt 里写“请你不要修改文件” | 一旦遇到幻觉或 Prompt 注入，模型照样调用 `ws_edit` | 用 `tools.restrict(childCtx.scopeId, { allow: [...] })` 从工具菜单物理移除写工具 |
| 允许子代理不设 `maxDepth` 无限派生 | 递归套娃瞬间烧光 Token 配额并耗尽内存 | 强制检查 `childDepth <= maxDepth` |
| 用同一个 `Session` 让父子代理共享写入 | 事件序号交错混乱，工具配对彻底损坏 | 每个子代理拥有独立 `Session`（可选 `inheritParentHistory` 调用 `fork()`） |
| 子代理 `spawn()` 返回后忘记在 `finally` 中 `dispose()` | 作用域、事件监听器与内存持续泄漏 | 在 `try ... finally` 中无条件清理 `records` 与 `handle.dispose()` |

---

## 5. 官方 `deepseek-harness` 源码对照

对照 `reference/deepseek-harness/`：
- `packages/subagent/subagent/src/{manager,names,depth}.ts`：完整定义了子代理树发现、路径名解析、深度限制与本地/外部进程子代理抽象；
- `docs/subsystems/subagent.zh.md`：还区分了 `fresh`（空白上下文）与 `fork`（继承父会话前缀）两种启动模式——对应我们代码里的 `inheritParentHistory?: boolean`！

---

## 6. 动手实验与思考题

运行配套实验 `pnpm stage7:ex3`：全局注册了 `read_doc` 和危险工具 `drop_db`，但派发 `lead/researcher` 时传入 `allowedTools: ['read_doc']`——观察子代理亲口汇报：`子代理可见工具数=1 (read_doc)`，`drop_db` 在它的世界里根本不存在！

**自测思考题：**
1. 如果你把 `inheritParentHistory: true` 传给 `spawn()`，底层会调用阶段 2 的哪个核心方法？它会污染父代理原来的 `Session` 吗？
2. 为什么我们在 `finally` 块里清理子代理记录的同时，还要在构造函数里监听 `agent/disposed`？这两个清理路径分别防什么场景？
3. 如果一个只读子代理（没有 `ws_edit` 权限）被允许使用阶段 6 的 `run_code` (PTC)，它能通过脚本偷调 `tools.ws_edit` 吗？为什么？

---

## 7. 2026 前沿拓展实验室

1. **拓展 A（并发子代理扇出 Fan-out）**：用 `Promise.all([subagents.spawn(moduleA), subagents.spawn(moduleB)])` 同时派发 3 个只读子代理并行分析大型仓库的 3 个目录，再由 Lead 汇总！
2. **拓展 B（子代理预算与超时护栏）**：给 `SubagentSpawnRequest` 增加 `timeoutMs` 与 `maxTokens`，超时自动调用 `child.cancel('subagent-timeout')` 止损！
3. **拓展 C（跨模型异构协作）**：给 `researcher` 分配快速便宜的模型，给 `coder` 和 `reviewer` 分配最强推理模型（如 `deepseek-reasoner`），把成本效益拉满！

---

<!-- BEGIN FULL-SOURCE:stage7-ex3-sub -->

### 完整可运行源码（子代理命名树与最小权限隔离）

#### 示例 7-3：子代理命名树与 ToolRestriction 隔离

完整文件：`stages/stage-07-teams-and-goals/examples/03-subagent-tree-and-restrictions.ts`

```ts
/**
 * 示例 7-3：Subagent 命名树、ToolRestriction 最小权限与 maxDepth 保护
 *
 * 运行：pnpm stage7:ex3
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSessionPlugin } from '../../stage-02-session-log/capstone/session-engine.ts'
import { createLlmRuntimePlugin, MockLlmAdapter, type LlmRuntime } from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createToolRegistryPlugin, defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createAgentLoopPlugin, type AgentLoopService } from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import { createSystemPromptPlugin } from '../../stage-05-agent-loop/capstone/system-prompt.ts'
import { createSubagentPlugin, SubagentManager } from '../capstone/subagent.ts'

/**
 * 实验主流程：注册一个安全只读工具和一个高危写工具，派发携带 `allowedTools` 白名单的子代理，
 * 验证子代理模型请求中仅包含被授权的工具，并且树形路径名为 `lead/researcher`。
 */
async function main(): Promise<void> {
  // 1. 装配基础插件栈并挂载 SubagentManager
  const ctx = new MiniContext('root')
  ctx.plugin(createSessionPlugin())
  ctx.plugin(createLlmRuntimePlugin())
  ctx.plugin(createToolRegistryPlugin())
  ctx.plugin(createSystemPromptPlugin())
  ctx.plugin(createAgentLoopPlugin())
  ctx.plugin(createSubagentPlugin())

  // 2. 在全局注册表中同时登记只读工具 read_doc 与危险工具 drop_db
  const tools = ctx.getService<ToolRegistry>('tools')
  tools.register(defineTool({ name: 'read_doc', description: '只读文档', parameters: {}, isConcurrencySafe: true, async execute() { return 'doc' } }))
  tools.register(defineTool({ name: 'drop_db', description: '危险删库', parameters: {}, async execute() { return 'dropped' } }))

  // 3. 让 Mock 模型直接回显本次请求里实际可见的工具清单，直观验证物理权限裁剪效果
  ctx.getService<LlmRuntime>('llm').registerAdapter(
    new MockLlmAdapter((req) => ({
      text: `子代理可见工具数=${req.tools?.length ?? 0} (${(req.tools ?? []).map((t) => t.name).join(', ')})`,
    })),
  )

  const lead = await ctx.getService<AgentLoopService>('agents').create({ options: { provider: 'mock', model: 'm1' } })
  const subagents = ctx.getService<SubagentManager>('subagents')

  // 4. 派发只读调研子代理：通过 allowedTools=['read_doc'] 从菜单物理移除 drop_db
  //    预期输出：fullName='lead/researcher'，可见工具数=1 (read_doc)
  const res = await subagents.spawn({
    parent: lead.agent,
    name: 'researcher',
    label: '安全调研',
    prompt: '汇报你可见的工具清单',
    allowedTools: ['read_doc'],
    maxDepth: 2,
  })
  console.log('1. 只读子代理结果:', res)

  // 5. 销毁根代理与上下文（子代理自身作用域已在 spawn 的 finally 中先行回收）
  await lead.dispose()
  ctx.dispose()
}

main()
```

#### 配套核心模块：subagent.ts

完整文件：`stages/stage-07-teams-and-goals/capstone/subagent.ts`

```ts
/**
 * 阶段 7 大作业模块 3：子代理管理器升级版（ctx.subagents）
 *
 * 对应 dsh 源码：
 * - packages/subagent/subagent/src/{manager,names,depth}.ts
 * - docs/subsystems/subagent.zh.md
 *
 * 完整支持：
 * 1. 父子命名树（`lead/researcher`、`lead/coder`、`lead/reviewer`）；
 * 2. `maxDepth` 深度限制（杜绝无限套娃）；
 * 3. `ToolRestriction` 最小权限隔离（随子代理作用域自动回收）；
 * 4. 显式点对点消息传递 `messageAgent(from, targetName, text)`；
 * 5. `agent/disposed` 先子后父级联清理。
 */

import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import type { AgentHandle, AgentLoopService, MiniAgent } from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import type { SystemPromptService } from '../../stage-05-agent-loop/capstone/system-prompt.ts'

/**
 * 派发一个受控子代理所需的完整请求参数。
 */
export interface SubagentSpawnRequest {
  /** 发起委派的父代理，决定命名树前缀与 delegationDepth 基准 */
  readonly parent: MiniAgent
  /** 子代理局部名称（如 `researcher`），最终路径为 `${parentName}/${name}` */
  readonly name: string
  /** 面向日志与 UI 的任务短标题 */
  readonly label: string
  /** 注入到子代理独立 `systemPrompt` 作用域中的角色人设 */
  readonly persona?: string
  /** 发送给子代理的首条执行指令 */
  readonly prompt: string
  /** 工具白名单（通过阶段 4 `tools.restrict` 物理裁剪） */
  readonly allowedTools?: readonly string[]
  /** 工具黑名单（可与 `allowedTools` 组合收敛最小权限） */
  readonly deniedTools?: readonly string[]
  /** 为 `true` 时使用 `parent.session.fork(childId)` 继承父会话历史前缀 */
  readonly inheritParentHistory?: boolean
  /** 允许的最大委派嵌套深度（默认 2） */
  readonly maxDepth?: number
  /** 结果交付方式：`'caller'` 仅返回值；`'parent'` 额外向父代理收件箱 `inject()` 汇报 */
  readonly delivery?: 'caller' | 'parent'
  /** 子代理单轮最大推理/工具步数上限（默认 8） */
  readonly maxStepsPerTurn?: number
}

/** 子代理执行完毕后返回给调用方的结构化摘要 */
export interface SubagentResult {
  readonly childId: string
  /** 完整树形路径名，例如 `lead/researcher` */
  readonly fullName: string
  readonly label: string
  /** 子代理最后一条助手消息拼接后的纯文本结论 */
  readonly finalText: string
  readonly turns: number
}

/** 活跃子代理在管理器内部的追踪记录 */
interface ChildRecord {
  readonly childId: string
  readonly fullName: string
  readonly parentId: string
  readonly depth: number
  readonly handle: AgentHandle
}

/**
 * 子代理生命周期与协作树管理器（挂载为 `ctx.subagents`）。
 *
 * 负责维护父子命名树、深度保护、作用域级 `ToolRestriction` 隔离、
 * 显式归属的点对点消息投递以及父代理销毁时的级联回收。
 */
export class SubagentManager {
  private readonly ctx: MiniContext
  /** 活跃子代理索引：key 为 `childId` */
  private readonly records = new Map<string, ChildRecord>()
  /** 会话 ID 到可读路径名（如 `lead/coder`）的反向映射 */
  private readonly nameBySessionId = new Map<string, string>()

  constructor(ctx: MiniContext) {
    this.ctx = ctx

    // 先子后父级联清理：一旦某个父代理被销毁，立即回收其名下所有存活子代理，
    // 防止父代理已退出而子代理仍在后台继续调用 LLM 产生幽灵成本
    ctx.on('agent/disposed', (disposedAgent: MiniAgent) => {
      // 先拷贝 values 数组，避免遍历过程中删除 Map 键
      for (const rec of [...this.records.values()]) {
        if (rec.parentId === disposedAgent.id) {
          this.records.delete(rec.childId)
          void rec.handle.dispose()
        }
      }
      this.nameBySessionId.delete(disposedAgent.id)
    })
  }

  /** 查询指定代理的可读树路径名；未登记的根代理默认视为 `'lead'` */
  nameOf(agentId: string): string {
    return this.nameBySessionId.get(agentId) ?? 'lead'
  }

  /** 列出指定父代理当前所有仍存活的直接子代理完整路径名 */
  listChildren(parentId: string): string[] {
    return [...this.records.values()].filter((r) => r.parentId === parentId).map((r) => r.fullName)
  }

  /**
   * 向活跃子代理按树形路径名显式投递点对点消息。
   *
   * 安全与调度语义：
   * - 消息体显式标注真实发送方 `senderName`，绝不允许匿名伪造来源；
   * - 复用目标代理的 `inject()` 进入收件箱队列，不粗暴打断正在执行的工具调用。
   *
   * @returns 找到未销毁的目标代理并成功投递返回 `true`，否则返回 `false`
   */
  messageAgent(sender: MiniAgent, targetFullName: string, text: string): boolean {
    const target = [...this.records.values()].find((r) => r.fullName === targetFullName)
    if (!target || target.handle.agent.disposed) return false
    const senderName = this.nameOf(sender.id)
    target.handle.agent.inject(`[来自 ${senderName} 的团队消息]\n${text}`, 'subagent-result')
    this.ctx.emit('subagent/message', { from: senderName, to: targetFullName, text })
    return true
  }

  /**
   * 派生并运行一个子代理直到空闲，最终返回其总结并在 `finally` 中无条件回收资源。
   *
   * 执行步骤：
   * 1. 检查 `childDepth <= maxDepth`，拦截失控的递归套娃委派；
   * 2. 计算树形路径名 `fullName` 与唯一 `childId`，按需 `fork()` 父会话历史；
   * 3. 在 `setup(childCtx)` 中注入角色人设与作用域级 `tools.restrict()` 最小权限规则；
   * 4. 登记活跃记录后发送 `req.prompt` 并等待 `whenIdle()`；
   * 5. 提取最后一条助手文本，按 `delivery` 模式可选回注父代理；
   * 6. 在 `finally` 中删除追踪记录并调用 `handle.dispose()`，连带自动回收权限规则。
   */
  async spawn(req: SubagentSpawnRequest): Promise<SubagentResult> {
    // 1. 深度护栏：严格阻止超出 maxDepth 的无限裂变
    const parentDepth = req.parent.session.meta.delegationDepth ?? 0
    const childDepth = parentDepth + 1
    const maxDepth = req.maxDepth ?? 2

    if (childDepth > maxDepth) {
      throw new Error(`超过最大子代理委派深度限制 (childDepth=${childDepth} > maxDepth=${maxDepth})`)
    }

    // 2. 拼接父子命名树路径并生成带时间戳后缀的唯一会话 ID
    const parentName = this.nameOf(req.parent.id)
    const fullName = `${parentName}/${req.name}`
    const childId = `${req.parent.id}__${req.name}_${Date.now().toString(36)}`

    const agents = this.ctx.getService<AgentLoopService>('agents')
    const tools = this.ctx.getService<ToolRegistry>('tools')
    const systemPrompt = this.ctx.getService<SystemPromptService>('systemPrompt')

    // 若要求继承父上下文则 fork 一份独立副本，绝不让父子共享写入同一个 Session
    const existingSession = req.inheritParentHistory ? req.parent.session.fork(childId) : undefined

    // 3. 创建隔离的子代理作用域，并在 setup 中完成人设注入与工具权限物理裁剪
    const handle = await agents.create({
      sessionId: childId,
      existingSession,
      meta: {
        cwd: req.parent.session.meta.cwd,
        parentSessionId: req.parent.id,
        delegationDepth: childDepth,
        label: req.label,
      },
      options: {
        ...req.parent.options,
        maxStepsPerTurn: req.maxStepsPerTurn ?? 8,
      },
      setup: (childCtx) => {
        if (req.persona) {
          systemPrompt.section({ name: 'persona', order: 100, text: req.persona }, childCtx)
        }
        // 将 ToolRestriction 绑定在 childCtx 上，dispose 时自动撤销，绝不污染父代理或兄弟代理
        if (req.allowedTools || req.deniedTools) {
          tools.restrict(
            childCtx.scopeId,
            { allow: req.allowedTools, deny: req.deniedTools },
            childCtx,
          )
        }
      },
    })

    // 4. 登记活跃子代理映射并广播 spawn 事件（运行期间可供 messageAgent 路由寻址）
    const record: ChildRecord = { childId, fullName, parentId: req.parent.id, depth: childDepth, handle }
    this.records.set(childId, record)
    this.nameBySessionId.set(childId, fullName)
    this.ctx.emit('subagent/spawned', { childId, fullName, label: req.label, depth: childDepth })

    try {
      // 5. 投递首条任务指令并等待子代理完成全部推理与工具调用循环
      handle.agent.followup(req.prompt)
      await handle.agent.whenIdle()

      // 6. 从子代理派生消息中逆序取出最后一条 assistant 文本作为高密度结论
      const messages = handle.agent.session.deriveMessages()
      const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant')
      const finalText =
        lastAssistant?.content
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text)
          .join('\n') || '(子代理未输出文本)'

      const result: SubagentResult = {
        childId,
        fullName,
        label: req.label,
        finalText,
        turns: handle.agent.session.currentTurnNumber(),
      }

      // 7. 若选择 parent 交付模式且父代理仍存活，把结论静默注入父代理收件箱
      if (req.delivery === 'parent' && !req.parent.disposed) {
        req.parent.inject(`[子代理 ${fullName} 完成任务 "${req.label}"]\n${finalText}`, 'subagent-result')
      }

      this.ctx.emit('subagent/completed', result)
      return result
    } finally {
      // 8. 无论子代理成功还是抛错，都必须清理追踪记录并销毁子作用域，杜绝泄漏
      this.records.delete(childId)
      this.nameBySessionId.delete(childId)
      await handle.dispose()
    }
  }
}

/** 创建阶段 7 子代理管理插件并注册 `ctx.subagents` 服务 */
export function createSubagentPlugin(): PluginDefinition {
  return {
    name: 'subagent-manager',
    inject: ['agents', 'tools', 'systemPrompt'],
    apply(ctx) {
      ctx.provide('subagents', new SubagentManager(ctx))
    },
  }
}
```

<!-- END FULL-SOURCE:stage7-ex3-sub -->
