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
