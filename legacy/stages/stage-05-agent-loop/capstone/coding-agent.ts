/**
 * 阶段 5 完整独立项目：Mini-Claude-Code（全功能 CLI 编程助手核心装配器）
 *
 * 100% 通过插件方式拼装阶段 1 ～ 阶段 5 全部能力：
 * - Stage 1: MiniCordis 插件微内核（装配、作用域隔离、事件总线）
 * - Stage 2: Session 事件溯源与可选 JSONL 持久化
 * - Stage 3: LlmRuntime 流式协议 + Retry 中间件 + Mock/DeepSeek 双适配器
 * - Stage 4: ToolRegistry + SpillPolicy + ApprovalPolicy + WorkspaceTools（含 Read-Before-Edit & 单调守卫）
 * - Stage 5: SystemPromptService（KV Cache 友好布局）+ AgentLoopService（Turn/Step/Inbox/Cancel）
 */

import * as path from 'node:path'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSessionPlugin, type SessionService } from '../../stage-02-session-log/capstone/session-engine.ts'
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
import { createAgentLoopPlugin, type AgentHandle, type AgentLoopService } from './agent-loop.ts'
import { createSystemPromptPlugin, type SystemPromptService } from './system-prompt.ts'

/**
 * `createMiniClaudeCode()` 装配器的配置选项。
 * 不传 `apiKey` 时自动进入离线 Mock 剧本模式，传入 `apiKey` 时直连 OpenAI 兼容端点（默认 DeepSeek）。
 */
export interface MiniClaudeCodeOptions {
  /** 允许工作区工具访问的根目录，会被规范化为绝对路径 */
  readonly workspaceRoot: string
  /** 可选 Session JSONL 持久化目录；未传时仅在内存运行 */
  readonly persistDir?: string
  /** 可选 Spill 超长工具输出落盘目录；默认放在工作区下的 `.mini-dsh-spills` */
  readonly spillDir?: string
  /** 可选真实模型 API Key（如 `process.env.DEEPSEEK_API_KEY`） */
  readonly apiKey?: string
  /** 可选自定义兼容网关 Base URL */
  readonly baseUrl?: string
  /** 可选模型名；在线模式默认 `deepseek-reasoner`，离线模式默认 `mock-coder-v1` */
  readonly model?: string
  /** 可选高风险工具（如 `ws_edit`）审批回调；未传时默认按会话自动放行以便自动化运行 */
  readonly approvalHandler?: ApprovalPromptHandler
  /** 可选自定义离线剧本函数，便于编写特定场景的测试或演示 */
  readonly customMockResponder?: (req: LlmRequest, callIndex: number) => MockScriptedTurn
}

/**
 * 装配完成后对外暴露的应用门面对象，聚合核心服务引用与会话 Agent 创建入口。
 */
export interface MiniClaudeCodeApp {
  /** 根插件上下文，可用于挂载额外扩展或订阅 `agent/assistant-stream`、`tools/result` 等事件 */
  readonly ctx: MiniContext
  /** 当前启用的模型服务商标识（`'mock'` 或 `'deepseek'`） */
  readonly provider: string
  /** 当前启用的模型名称 */
  readonly model: string
  /** 会话管理服务 */
  readonly sessions: SessionService
  /** 受守卫工具注册表服务 */
  readonly tools: ToolRegistry
  /** KV-Cache 友好提示词组装服务 */
  readonly systemPrompt: SystemPromptService
  /** 智能体循环托管服务 */
  readonly agents: AgentLoopService
  /** 创建一个绑定当前工作区与模型路由的编程助手 Agent 句柄 */
  createSessionAgent(sessionId?: string): Promise<AgentHandle>
  /** 优雅销毁所有活跃 Agent 并释放根上下文资源 */
  dispose(): Promise<void>
}

/**
 * 离线多步自主编程剧本：
 * 根据请求历史中已有的 `tool-result` 数量与内容状态机式推进，
 * 自动完成 “列目录 -> 读源码 -> 发现 Bug 并调用 ws_edit 修复 -> 输出总结” 完整 4 步 ReAct 闭环！
 */
function defaultCodingMockResponder(req: LlmRequest): MockScriptedTurn {
  // 1. 统计历史中已返回的 tool-result 数量，并取出最新一条结果文本用于决定下一步动作
  const toolResults = req.messages.filter((m) => m.role === 'tool-result')
  const count = toolResults.length
  const lastResultText =
    count > 0 ? (toolResults.at(-1)!.content[0] as { text?: string })?.text ?? '' : ''

  // 2. 第 1 步（尚未调过工具）：先列出工作区目录了解文件结构
  if (count === 0) {
    return {
      reasoning: '先列出工作区文件，了解项目结构。',
      toolCalls: [{ id: 'cc_1', name: 'ws_list', arguments: { path: '.' } }],
      chunkDelayMs: 4,
    }
  }
  // 3. 第 2 步（已看到目录）：遵循 Read-Before-Edit 铁律先读取 math.ts 源码
  if (count === 1) {
    return {
      reasoning: '看到目录中有 math.ts，遵循 Read-Before-Edit 铁律，先读取 math.ts 的内容。',
      toolCalls: [{ id: 'cc_2', name: 'ws_read', arguments: { path: 'math.ts', maxLines: 50 } }],
      chunkDelayMs: 4,
    }
  }
  // 4. 第 3 步（已读源码且发现减法 Bug）：精准调用 ws_edit 将 `a - b` 修复为 `a + b`
  if (count === 2 && lastResultText.includes('a - b')) {
    return {
      reasoning: '发现 Bug：add(a, b) 函数错误地写成了 `return a - b`，现在调用 ws_edit 精准修复！',
      toolCalls: [
        {
          id: 'cc_3',
          name: 'ws_edit',
          arguments: { path: 'math.ts', findText: 'return a - b', replaceText: 'return a + b' },
        },
      ],
      chunkDelayMs: 4,
    }
  }
  // 5. 第 4 步（编辑已完成并拿到结果）：不再发起工具调用，输出最终总结以自然关闭 Turn
  return {
    reasoning: '所有修改已通过工具完成并拿到 Diff 结果，可以向用户总结。',
    text: `已完成代码排查与修复！最新工具结果：\n${lastResultText}`,
    chunkDelayMs: 4,
  }
}

/**
 * 以纯插件装配方式构建完整可运行的 `Mini-Claude-Code` 应用实例。
 *
 * 装配顺序说明：
 * 1. 先创建 `root` 上下文并依次挂载 Stage 2～5 的 9 个正交插件；
 * 2. 注册静态 `section()`（保护 KV Cache）与动态 `context()`（尾部快照）；
 * 3. 按是否存在 `apiKey` 自动切换在线 DeepSeek 适配器或离线 Mock 剧本；
 * 4. 返回封装好的服务门面与 `createSessionAgent()` 工厂方法。
 */
export function createMiniClaudeCode(options: MiniClaudeCodeOptions): MiniClaudeCodeApp {
  // 1. 规范化工作区路径与默认 Spill 溢写目录
  const workspaceRoot = path.resolve(options.workspaceRoot)
  const spillDir = options.spillDir ?? path.join(workspaceRoot, '.mini-dsh-spills')

  // 2. 创建根微内核并挂载 Stage 2～5 全部核心插件（万物皆插件，无硬编码业务耦合）
  const ctx = new MiniContext('root')
  ctx.plugin(createSessionPlugin(options.persistDir))
  ctx.plugin(createLlmRuntimePlugin())
  ctx.plugin(createLlmRetryPlugin({ maxRetries: 2, baseDelayMs: 20 }))
  ctx.plugin(createToolRegistryPlugin())
  ctx.plugin(createSpillPolicyPlugin({ spillDir, maxInlineChars: 1500, previewChars: 200 }))
  ctx.plugin(createWorkspaceToolsPlugin(workspaceRoot))
  ctx.plugin(
    createApprovalPolicyPlugin({
      riskyTools: ['ws_edit'],
      askHandler: options.approvalHandler ?? (async () => 'allow-session' as const),
    }),
  )
  ctx.plugin(createSystemPromptPlugin())
  ctx.plugin(createAgentLoopPlugin())

  // 3. 注册提示词：静态规则放 section() 稳住 Prefix Cache；动态环境放 context() 尾部按需追加
  const systemPrompt = ctx.getService<SystemPromptService>('systemPrompt')
  systemPrompt.section({
    name: 'persona',
    order: 100,
    text: '你是 Mini-Claude-Code，一名严谨的 AI 编程助手。修改任何文件前必须先调用 ws_read 读取确认内容，优先使用最小精准编辑（ws_edit）。',
  })
  systemPrompt.section({
    name: 'safety',
    order: 200,
    text: '绝不访问工作区之外的文件或 .env 密钥文件。若遇超长 Spill 输出，请调用 read_spill 按行查阅。',
  })
  systemPrompt.context({
    name: 'runtime-env',
    order: 100,
    text: '工作区: {{cwd}} | 路由: {{provider}}/{{model}}',
  })

  // 4. 解析模型路由并按需挂载在线 OpenAI 兼容适配器或离线多步 Mock 适配器
  const llm = ctx.getService<LlmRuntime>('llm')
  const useRealApi = Boolean(options.apiKey)
  const provider = useRealApi ? 'deepseek' : 'mock'
  const model = options.model ?? (useRealApi ? 'deepseek-reasoner' : 'mock-coder-v1')

  if (useRealApi && options.apiKey) {
    llm.registerAdapter(new OpenAICompatibleAdapter({ provider: 'deepseek', apiKey: options.apiKey, baseUrl: options.baseUrl }))
  } else {
    llm.registerAdapter(new MockLlmAdapter(options.customMockResponder ?? defaultCodingMockResponder, 'mock'))
  }

  // 5. 返回对外应用门面对象，方便 CLI、Demo 与测试统一消费
  const agents = ctx.getService<AgentLoopService>('agents')

  return {
    ctx,
    provider,
    model,
    sessions: ctx.getService<SessionService>('sessions'),
    tools: ctx.getService<ToolRegistry>('tools'),
    systemPrompt,
    agents,
    createSessionAgent(sessionId = 'coder-lead') {
      return agents.create({
        sessionId,
        meta: { cwd: workspaceRoot, label: 'mini-claude-code' },
        options: { provider, model, maxStepsPerTurn: 12, maxParallelToolCalls: 4 },
      })
    },
    async dispose() {
      // 先优雅结束并销毁所有活跃 Agent，再回收根上下文上的全部插件副作用
      await agents.disposeAll()
      ctx.dispose()
    },
  }
}
