/**
 * 阶段 7 完整独立项目：Mini Agent Team（长时自主 Goal + 多智能体共享 DAG 任务板协作小队）
 */

import * as path from 'node:path'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSessionPlugin, type Session, type SessionService } from '../../stage-02-session-log/capstone/session-engine.ts'
import {
  createLlmRetryPlugin,
  createLlmRuntimePlugin,
  MockLlmAdapter,
  OpenAICompatibleAdapter,
  type LlmRequest,
  type LlmRuntime,
  type MockScriptedTurn,
} from '../../stage-03-llm-streaming/capstone/llm-runtime.ts'
import { createApprovalPolicyPlugin, type ApprovalPromptHandler } from '../../stage-04-tool-pipeline/capstone/approval-policy.ts'
import { createSpillPolicyPlugin } from '../../stage-04-tool-pipeline/capstone/spill-store.ts'
import { createToolRegistryPlugin, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createWorkspaceToolsPlugin } from '../../stage-04-tool-pipeline/capstone/workspace-tools.ts'
import { createAgentLoopPlugin, type AgentHandle, type AgentLoopService } from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import { createSystemPromptPlugin, type SystemPromptService } from '../../stage-05-agent-loop/capstone/system-prompt.ts'
import { AgentTeamService, createAgentTeamPlugin } from './agent-team.ts'
import { CompactionService, createCompactionPlugin } from './compaction.ts'
import { createGoalPlugin, GoalService } from './goal-engine.ts'
import { createSubagentPlugin, SubagentManager } from './subagent.ts'

/**
 * `MiniAgentTeamApp` 的构造配置项。
 *
 * 未提供 `apiKey` 时默认切换至内置确定性 Mock 适配器，支持离线零成本跑通全部协作流程；
 * 提供 `apiKey` 后则切换至真实的 OpenAI 兼容端点（如 DeepSeek）。
 */
export interface MiniAgentTeamOptions {
  /** 允许团队读写的工作区根目录（所有文件工具与 Spill 缓存都会限制在该目录下） */
  readonly workspaceRoot: string
  /** 可选会话持久化目录；不传则使用纯内存会话日志 */
  readonly persistDir?: string
  /** 预防性自动压缩 Token 阈值（默认 800） */
  readonly tokenThreshold?: number
  /** 真实模型 API 密钥；存在时自动启用 `OpenAICompatibleAdapter` */
  readonly apiKey?: string
  /** 真实模型 API Base URL */
  readonly baseUrl?: string
  /** 目标模型名称（Mock 默认 `mock-team-v1`，真实默认 `deepseek-chat`） */
  readonly model?: string
  /** 危险工具（如 `ws_edit`）的审批回调；未传时演示环境默认按会话放行 */
  readonly approvalHandler?: ApprovalPromptHandler
}

/**
 * 装配完成的 Mini Agent Team 应用门面，聚合阶段 1~7 全部核心服务。
 */
export interface MiniAgentTeamApp {
  /** 装配阶段 1~7 的根插件上下文，负责所有服务注册与级联销毁 */
  readonly ctx: MiniContext
  /** 当前启用的模型提供方标识（`mock` 或 `deepseek`） */
  readonly provider: string
  /** 当前启用的模型名（Mock 默认 `mock-team-v1`） */
  readonly model: string
  /** 阶段 2 不可变事件日志会话服务 */
  readonly sessions: SessionService
  /** 阶段 4 工具注册与作用域级最小权限裁剪服务 */
  readonly tools: ToolRegistry
  /** 阶段 7 工具配对安全压缩与溢出原地恢复服务 */
  readonly compaction: CompactionService
  /** 阶段 7 事件溯源长期目标服务 */
  readonly goals: GoalService
  /** 阶段 7 子代理命名树与最小权限委派管理器 */
  readonly subagents: SubagentManager
  /** 阶段 7 共享无环 DAG 任务板服务 */
  readonly team: AgentTeamService
  /** 阶段 5 智能体循环与生命周期管理服务 */
  readonly agents: AgentLoopService
  /** 创建团队根代理（Lead），并将其会话绑定为共享 DAG 任务板的真相源 */
  createLead(sessionId?: string): Promise<AgentHandle>
  /** 运行标准三人 DAG 协作工作流：只读调研 → 编码修复 → 独立只读审查 */
  runTeamWorkflow(leadSession: Session, leadHandle: AgentHandle): Promise<{
    research: string
    patch: string
    review: string
    tasks: ReturnType<AgentTeamService['projection']>['tasks']
  }>
  /** 先销毁全部活跃 Agent，再卸载根插件上下文 */
  dispose(): Promise<void>
}

/**
 * 内置确定性多角色 Mock 响应器：根据 system prompt 中的 `ROLE:*` 标记分派剧本。
 *
 * 用于离线演示与端到端测试中真实走完“工具调用 → 文件读写 → 审查验收 → Goal 续跑”全链路，
 * 不产生任何外部网络请求或 Token 费用。
 */
function defaultTeamMockResponder(req: LlmRequest): MockScriptedTurn {
  // 1. 合并系统提示词文本，用 ROLE 标记识别当前调用来自哪一位子代理或 Lead
  const sysText = req.messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content.map((c) => ('text' in c ? c.text : '')).join(''))
    .join('\n')
  const toolResults = req.messages.filter((m) => m.role === 'tool-result')
  const lastToolText =
    toolResults.length > 0 ? (toolResults.at(-1)!.content[0] as { text?: string })?.text ?? '' : ''

  // 2. 角色 1：只读调研员（仅读取 calc.ts 定位 Bug，无任何写入工具）
  if (sysText.includes('ROLE:RESEARCHER')) {
    if (toolResults.length === 0) {
      return {
        reasoning: '先列出目录并查看目标代码。',
        toolCalls: [{ id: 'r1', name: 'ws_read', arguments: { path: 'calc.ts', maxLines: 50 } }],
        chunkDelayMs: 2,
      }
    }
    return {
      text: `调研完成：发现 calc.ts 中 multiply(a, b) 错误写成了 a + b，请编码员修改为 a * b。`,
      chunkDelayMs: 2,
    }
  }

  // 3. 角色 2：编码员（先读取确认现场，再调用 ws_edit 精准替换）
  if (sysText.includes('ROLE:CODER')) {
    if (toolResults.length === 0) {
      return {
        toolCalls: [{ id: 'c1', name: 'ws_read', arguments: { path: 'calc.ts', maxLines: 50 } }],
        chunkDelayMs: 2,
      }
    }
    if (toolResults.length === 1 && lastToolText.includes('a + b')) {
      return {
        toolCalls: [
          {
            id: 'c2',
            name: 'ws_edit',
            arguments: { path: 'calc.ts', findText: 'return a + b', replaceText: 'return a * b' },
          },
        ],
        chunkDelayMs: 2,
      }
    }
    return {
      text: '编码完成：已将 calc.ts 中的 return a + b 修复为 return a * b。',
      chunkDelayMs: 2,
    }
  }

  // 4. 角色 3：只读审查员（完全独立的新会话，只看磁盘最终源码给出验收结论）
  if (sysText.includes('ROLE:REVIEWER')) {
    if (toolResults.length === 0) {
      return {
        toolCalls: [{ id: 'v1', name: 'ws_read', arguments: { path: 'calc.ts', maxLines: 50 } }],
        chunkDelayMs: 2,
      }
    }
    const passed = lastToolText.includes('return a * b')
    return {
      text: passed
        ? '审查通过 ✅：calc.ts 已正确返回 a * b，无回归问题。'
        : '审查未通过 ❌：calc.ts 仍未修复。',
      chunkDelayMs: 2,
    }
  }

  // 5. 角色 0：Lead 主代理（演示接收 Goal 自主续跑注入消息时的响应）
  const userText = req.messages
    .filter((m) => m.role === 'user')
    .map((m) => m.content.map((c) => ('text' in c ? c.text : '')).join(''))
    .join('\n')
  if (userText.includes('Goal 自主续跑')) {
    return {
      text: '收到续跑指令，已确认目标完成。',
      chunkDelayMs: 2,
    }
  }
  return {
    text: 'Mini Agent Team Lead 已就绪，可随时调度 DAG 研发小队！',
    chunkDelayMs: 2,
  }
}

/**
 * 装配并启动完整的 Mini Agent Team 应用实例。
 *
 * 按依赖层级依次挂载阶段 1~7 的插件：
 * - 阶段 2：Session 事件日志
 * - 阶段 3：LLM 运行时与瞬态网络重试
 * - 阶段 4：工具注册表、Spill 溢出落盘、工作区文件工具与审批策略
 * - 阶段 5：动态系统提示词与 AgentLoop
 * - 阶段 7：高级压缩、Goal 引擎、Subagent 管理器与 Agent Teams 共享 DAG 任务板
 */
export function createMiniAgentTeam(options: MiniAgentTeamOptions): MiniAgentTeamApp {
  const workspaceRoot = path.resolve(options.workspaceRoot)
  const ctx = new MiniContext('root')
  // 保存最近创建的 Lead 根会话引用，供 team_task_* 工具作为共享任务板绑定目标
  let rootSessionRef: Session | undefined

  // 1. 依次注册基础层、工具层、循环层与阶段 7 多智能体协作插件
  //    注意注册顺序：后续插件通过 inject 声明依赖前序服务
  ctx.plugin(createSessionPlugin(options.persistDir))
  ctx.plugin(createLlmRuntimePlugin())
  // 瞬态网络重试只负责 429/5xx 等临时抖动；CONTEXT_OVERFLOW 交由阶段 7 compaction 在步骤内恢复
  ctx.plugin(createLlmRetryPlugin({ maxRetries: 2, baseDelayMs: 20 }))
  ctx.plugin(createToolRegistryPlugin())
  // 大型工具输出自动落盘至 .mini-dsh-spills，防止单次文件读取瞬间撑爆窗口
  ctx.plugin(createSpillPolicyPlugin({ spillDir: path.join(workspaceRoot, '.mini-dsh-spills'), maxInlineChars: 2000 }))
  ctx.plugin(createWorkspaceToolsPlugin(workspaceRoot))
  // 对高危写操作（ws_edit）挂接审批门禁；演示默认按会话放行，生产可替换为人类确认弹窗
  ctx.plugin(
    createApprovalPolicyPlugin({
      riskyTools: ['ws_edit'],
      askHandler: options.approvalHandler ?? (async () => 'allow-session' as const),
    }),
  )
  ctx.plugin(createSystemPromptPlugin())
  ctx.plugin(createAgentLoopPlugin())
  // 预防性压缩阈值与尾部保留节点数，保障长时会话不会静默膨胀
  ctx.plugin(createCompactionPlugin({ tokenThreshold: options.tokenThreshold ?? 800, keepRecentNodes: 2 }))
  // 注册 Goal 事件溯源状态机、turn-stopping 续跑钩子及 goal_* 模型工具
  ctx.plugin(createGoalPlugin())
  // 注册子代理命名树、深度护栏与作用域级联清理管理器
  ctx.plugin(createSubagentPlugin())
  // 将共享 DAG 任务板工具绑定至当前 Lead 根会话引用
  ctx.plugin(createAgentTeamPlugin(() => rootSessionRef))

  // 2. 配置根级系统提示词模板，子代理可通过自身作用域追加专属 persona 段落
  const sp = ctx.getService<SystemPromptService>('systemPrompt')
  sp.section({ name: 'base', order: 100, text: '你是 Mini Agent Team 研发小队的主控 Lead。' })
  sp.context({ name: 'env', order: 100, text: '工作区: {{cwd}}' })

  // 3. 根据是否提供 apiKey 注册真实 OpenAI 兼容适配器或离线 Mock 适配器
  const llm = ctx.getService<LlmRuntime>('llm')
  const useRealApi = Boolean(options.apiKey)
  const provider = useRealApi ? 'deepseek' : 'mock'
  const model = options.model ?? (useRealApi ? 'deepseek-chat' : 'mock-team-v1')

  if (useRealApi && options.apiKey) {
    llm.registerAdapter(new OpenAICompatibleAdapter({ provider: 'deepseek', apiKey: options.apiKey, baseUrl: options.baseUrl }))
  } else {
    llm.registerAdapter(new MockLlmAdapter(defaultTeamMockResponder, 'mock'))
  }

  const agents = ctx.getService<AgentLoopService>('agents')
  const team = ctx.getService<AgentTeamService>('agentTeam')
  const subagents = ctx.getService<SubagentManager>('subagents')

  return {
    ctx,
    provider,
    model,
    sessions: ctx.getService<SessionService>('sessions'),
    tools: ctx.getService<ToolRegistry>('tools'),
    compaction: ctx.getService<CompactionService>('compaction'),
    goals: ctx.getService<GoalService>('goals'),
    subagents,
    team,
    agents,
    async createLead(sessionId = 'team-lead') {
      const handle = await agents.create({
        sessionId,
        meta: { cwd: workspaceRoot, label: 'team-lead' },
        options: { provider, model, maxStepsPerTurn: 10 },
      })
      rootSessionRef = handle.agent.session
      return handle
    },
    async runTeamWorkflow(leadSession, leadHandle) {
      // 1. 在共享 DAG 任务板创建 3 个线性依赖任务（task-1 → task-2 → task-3）
      //    仅编码任务声明 writeScopes: ['calc.ts']，调研与审查均为只读任务
      const t1 = team.createTask(leadSession, {
        subject: '只读调研 calc.ts 定位 Bug',
        blockedBy: [],
        writeScopes: [],
      })
      const t2 = team.createTask(leadSession, {
        subject: '修复 calc.ts 中的 multiply 函数',
        blockedBy: [t1.id],
        writeScopes: ['calc.ts'],
      })
      const t3 = team.createTask(leadSession, {
        subject: '独立只读代码审查 calc.ts',
        blockedBy: [t2.id],
        writeScopes: [],
      })

      // 2. 派发只读调研员认领并完成 task-1（allowedTools 物理屏蔽 ws_edit）
      const c1 = team.claimTask(leadSession, t1.id, t1.revision, { id: 'researcher', name: 'lead/researcher' })
      const r1 = await subagents.spawn({
        parent: leadHandle.agent,
        name: 'researcher',
        label: t1.subject,
        persona: 'ROLE:RESEARCHER 你是只读调研子代理，绝不可修改任何文件。',
        prompt: '请检查 calc.ts 中的 Bug 并汇报。',
        allowedTools: ['ws_list', 'ws_read', 'ws_grep'],
      })
      team.completeTask(leadSession, t1.id, c1.revision)

      // 3. task-1 完成后 task-2 自动变为 ready=true；读取最新 revision 后派发编码员修复
      const t2Now = team.projection(leadSession).tasks.find((t) => t.id === t2.id)!
      const c2 = team.claimTask(leadSession, t2.id, t2Now.revision, { id: 'coder', name: 'lead/coder' })
      const r2 = await subagents.spawn({
        parent: leadHandle.agent,
        name: 'coder',
        label: t2.subject,
        persona: 'ROLE:CODER 你是编码员，请先读取再精准修复。',
        prompt: `调研结论：${r1.finalText}。请修复 calc.ts。`,
        allowedTools: ['ws_list', 'ws_read', 'ws_edit'],
      })
      team.completeTask(leadSession, t2.id, c2.revision)

      // 4. task-2 完成后 task-3 自动变为 ready=true；派发独立只读审查员验收磁盘代码
      const t3Now = team.projection(leadSession).tasks.find((t) => t.id === t3.id)!
      const c3 = team.claimTask(leadSession, t3.id, t3Now.revision, { id: 'reviewer', name: 'lead/reviewer' })
      const r3 = await subagents.spawn({
        parent: leadHandle.agent,
        name: 'reviewer',
        label: t3.subject,
        persona: 'ROLE:REVIEWER 你是独立只读审查员。',
        prompt: '请读取 calc.ts 验证 multiply(a, b) 是否正确。',
        allowedTools: ['ws_read', 'ws_grep'],
      })
      team.completeTask(leadSession, t3.id, c3.revision)

      // 5. 返回三阶段文字汇报与任务板最终投影
      return {
        research: r1.finalText,
        patch: r2.finalText,
        review: r3.finalText,
        tasks: team.projection(leadSession).tasks,
      }
    },
    async dispose() {
      // 先销毁全部 Agent（触发子代理与权限规则回收），再释放根插件上下文
      await agents.disposeAll()
      ctx.dispose()
    },
  }
}
