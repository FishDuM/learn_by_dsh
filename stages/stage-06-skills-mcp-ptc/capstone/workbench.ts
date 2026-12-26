/**
 * 阶段 6 完整独立项目：DSH-Ext Workbench（Skills + MCP + PTC 扩展工作台装配器）
 *
 * 在 Stage 1 ～ Stage 5 核心底座之上，以纯插件方式叠加 2026 三大前沿能力生态：
 * - Skills (`ctx.skills`)：渐进式披露目录 + `skill({ name })` 按需加载 SKILL.md 正文
 * - MCP (`ctx.mcp`)：JSON-RPC 2.0 桥接远端工具（支持真实 stdio 子进程与 loopback）
 * - PTC (`ctx.ptcRuntime`)：node:vm 无原型隔离沙箱 + `run_code` 程序化批量编排受守卫工具
 *
 * 架构看点：本文件没有修改前 5 个阶段内核的任何一行代码，仅靠 `ctx.plugin(...)` 即可组合出完整扩展生态。
 */

import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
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
import { createAgentLoopPlugin, type AgentHandle, type AgentLoopService } from '../../stage-05-agent-loop/capstone/agent-loop.ts'
import { createSystemPromptPlugin, type SystemPromptService } from '../../stage-05-agent-loop/capstone/system-prompt.ts'
import {
  createMcpPlugin,
  LoopbackMcpTransport,
  StdioMcpTransport,
  type McpClientManager,
} from './mcp-bridge.ts'
import { createPtcRuntimePlugin, type NodeVmPtcRuntime } from './ptc-runtime.ts'
import { createSampleMcpHandler } from './sample-mcp-server.ts'
import {
  createSkillsPlugin,
  defaultSkillRoots,
  FileSystemSkillProvider,
  InMemorySkillProvider,
  type SkillRegistry,
} from './skills-registry.ts'

/**
 * `createDshExtWorkbench` 的工作台装配配置。
 */
export interface DshExtWorkbenchOptions {
  /** Agent 允许访问的工作区根目录（将解析为绝对路径） */
  readonly workspaceRoot: string
  /** MCP 连接模式：`'stdio'`（真实子进程）、`'loopback'`（内存直连）或 `'none'`（不挂载） */
  readonly mcpMode?: 'stdio' | 'loopback' | 'none'
  /** 可选的真实大模型 API Key；留空时自动退化为离线 Mock 剧本适配器 */
  readonly apiKey?: string
  /** 可选的 OpenAI 兼容接口地址 */
  readonly baseUrl?: string
  /** 可选的模型名称覆盖 */
  readonly model?: string
  /** 高风险工具（如 `ws_edit`）的交互式审批回调 */
  readonly approvalHandler?: ApprovalPromptHandler
}

/**
 * 装配完成后的 DSH-Ext Workbench 应用句柄，汇总所有已挂载服务与生命周期释放入口。
 */
export interface DshExtWorkbenchApp {
  readonly ctx: MiniContext
  readonly provider: string
  readonly model: string
  readonly sessions: SessionService
  readonly tools: ToolRegistry
  readonly skills: SkillRegistry
  readonly mcp: McpClientManager
  readonly ptcRuntime: NodeVmPtcRuntime
  readonly systemPrompt: SystemPromptService
  readonly agents: AgentLoopService
  /** 创建一个绑定到本工作台服务的独立 Agent 会话句柄 */
  createAgent(sessionId?: string): Promise<AgentHandle>
  /** 按逆序安全释放全部 Agent、MCP 子进程连接及根上下文资源 */
  dispose(): Promise<void>
}

/**
 * 离线多步生态演示剧本（无真实 API Key 时使用）：
 * - Step 1: 按需调用 `skill({ name: 'workspace-audit' })` 渐进式加载审计 SOP
 * - Step 2: 调用 1 次 `run_code`（PTC）同时编排 `ws_list` + `mcp_demo_math_stats` + `mcp_demo_kv_set`
 * - Step 3: 汇总最终聚合结果回答用户，证明三大生态无缝协作
 */
function defaultWorkbenchResponder(req: LlmRequest): MockScriptedTurn {
  const toolResults = req.messages.filter((m) => m.role === 'tool-result')
  // 1. 首轮尚无工具结果：先按渐进式披露原则加载工作区审计技能正文
  if (toolResults.length === 0) {
    return {
      reasoning: '发现可用技能 workspace-audit，按渐进式披露原则先调用 skill 工具加载完整指令。',
      toolCalls: [{ id: 'ext_1', name: 'skill', arguments: { name: 'workspace-audit' } }],
      chunkDelayMs: 4,
    }
  }
  // 2. 第二轮已拿到 SKILL.md 正文：只用 1 次 `run_code` 在沙箱内批量编排本地工具与 MCP 远端工具
  if (toolResults.length === 1) {
    return {
      reasoning: '已加载 SOP！现在用 PTC run_code 在 1 个步骤内批量编排工作区扫描与 MCP 远端统计/存储。',
      toolCalls: [
        {
          id: 'ext_2',
          name: 'run_code',
          arguments: {
            code: [
              'const res = await tools.ws_list({ path: "." });',
              'const files = res.entries.filter((name) => !name.startsWith("."));',
              'const lengths = files.map((name) => name.length);',
              'const stats = await tools.mcp_demo_math_stats({ numbers: lengths });',
              'await tools.mcp_demo_kv_set({ key: "last_audit_count", value: String(files.length) });',
              'console.log("PTC 已完成工作区与 MCP 协同聚合，文件数:", files.length);',
              'return { fileCount: files.length, files, nameLengthStats: stats };',
            ].join('\n'),
          },
        },
      ],
      chunkDelayMs: 4,
    }
  }
  // 3. 第三轮收到 PTC 精简聚合摘要后输出最终答复
  const lastText = (toolResults.at(-1)!.content[0] as { text?: string })?.text ?? ''
  return {
    reasoning: 'Skills、MCP、PTC 全部协同完成，输出精简审计结论。',
    text: `已完成 DSH-Ext 扩展工作台协同审计！聚合结果：\n${lastText}`,
    chunkDelayMs: 4,
  }
}

/**
 * 组装并启动完整的 DSH-Ext Workbench 实例。
 * 遵循严格的插件依赖拓扑顺序：底层内核 -> 会话/LLM -> 工具流水线/安全策略 -> 提示词 -> Skills/MCP/PTC -> Agent 循环。
 */
export async function createDshExtWorkbench(options: DshExtWorkbenchOptions): Promise<DshExtWorkbenchApp> {
  const workspaceRoot = path.resolve(options.workspaceRoot)
  const ctx = new MiniContext('root')

  // 1. 挂载 Stage 2 ～ Stage 5 核心底座插件
  //    注意拓扑顺序：ToolRegistry 必须在 WorkspaceTools / ApprovalPolicy / Skills / MCP / PTC 之前就绪，
  //    这样后续扩展插件的 `apply(ctx)` 才能通过 `ctx.hasService('tools')` 或 `inject: ['tools']` 自动挂载工具。
  ctx.plugin(createSessionPlugin())
  ctx.plugin(createLlmRuntimePlugin())
  ctx.plugin(createLlmRetryPlugin({ maxRetries: 2, baseDelayMs: 20 }))
  ctx.plugin(createToolRegistryPlugin())
  // 超长工具输出自动溢写至工作区临时目录，防止单个巨型结果炸穿上下文窗口
  ctx.plugin(createSpillPolicyPlugin({ spillDir: path.join(workspaceRoot, '.mini-dsh-spills'), maxInlineChars: 2000 }))
  ctx.plugin(createWorkspaceToolsPlugin(workspaceRoot))
  // 对有文件写入副作用的 `ws_edit` 挂载审批门控（默认允许当前会话连续放行）
  ctx.plugin(
    createApprovalPolicyPlugin({
      riskyTools: ['ws_edit'],
      askHandler: options.approvalHandler ?? (async () => 'allow-session' as const),
    }),
  )
  ctx.plugin(createSystemPromptPlugin())

  // 2. 挂载 Stage 6 三大扩展生态插件（零侵入叠加在原有工具注册表与提示词管线之上）
  //    - createSkillsPlugin: 注册 `ctx.skills` 与 `skill` 工具，并监听 `system-prompt/assemble`
  //    - createMcpPlugin: 注册 `ctx.mcp`，动态发现的远端工具自动进入 `ctx.tools`
  //    - createPtcRuntimePlugin: 注册 `ctx.ptcRuntime` 与 `run_code` 工具（绑定全部非递归可见工具）
  ctx.plugin(createSkillsPlugin())
  ctx.plugin(createMcpPlugin())
  ctx.plugin(createPtcRuntimePlugin({ defaultTimeoutMs: 3000 }))
  ctx.plugin(createAgentLoopPlugin())

  // 3. 注册内置与本地文件系统 Skill 提供方，并显式 `await skills.warmup('root')`
  //    关键陷阱提示：阶段 5 的 `system-prompt/assemble` 钩子是同步的，无法直接 await 磁盘扫描；
  //    因此启动后必须显式等待一次预热，确保首轮 Turn 的同步快照里已经包含最新 `<available-skills>` 目录！
  const skills = ctx.getService<SkillRegistry>('skills')
  const bundled = new InMemorySkillProvider('bundled-workbench')
  bundled.add({
    name: 'workspace-audit',
    description: '审计工作区文件分布并将统计摘要写入 MCP 键值库',
    whenToUse: '用户要求盘点目录、统计结构或生成工作区审计摘要时',
    source: 'bundled',
    rank: 600,
    body: '1. 先调用 `run_code` 枚举目录文件；\n2. 使用 `tools.mcp_demo_math_stats` 聚合指标；\n3. 用 `tools.mcp_demo_kv_set` 持久化本次审计计数。',
  })
  skills.registerProvider(bundled)
  // 本地目录按 `project-dsh(100) < project-agents(200)` 自动覆盖内置 `bundled(600)` 同名技能
  skills.registerProvider(new FileSystemSkillProvider('local-fs', defaultSkillRoots(workspaceRoot)))
  await skills.warmup('root')

  // 4. 按配置模式建立 MCP 连接（默认启动真实独立子进程 Stdio 传输）
  //    - `'stdio'`: 通过独立子进程与 NDJSON 通信，最贴近生产级 MCP Server 隔离模型
  //    - `'loopback'`: 零子进程内存直连，适合高速自动化测试
  const mcp = ctx.getService<McpClientManager>('mcp')
  const mcpMode = options.mcpMode ?? 'stdio'
  if (mcpMode === 'stdio') {
    const serverScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'sample-mcp-server.ts')
    await mcp.connect('demo', new StdioMcpTransport(serverScript))
  } else if (mcpMode === 'loopback') {
    await mcp.connect('demo', new LoopbackMcpTransport(createSampleMcpHandler()))
  }

  // 5. 注入工作台系统角色描述与运行时环境变量模板
  const systemPrompt = ctx.getService<SystemPromptService>('systemPrompt')
  systemPrompt.section({
    name: 'workbench-persona',
    order: 100,
    text: '你是 DSH-Ext Workbench 智能体，擅长按需加载 Agent Skills、调用 MCP 远端工具，并用 run_code (PTC) 高效批量编排多步工具。',
  })
  systemPrompt.context({
    name: 'workbench-env',
    order: 100,
    text: '工作区: {{cwd}} | MCP 模式: {{mcpMode}}',
  })

  // 6. 根据是否提供 API Key 选择真实 OpenAI 兼容适配器或离线 Mock 剧本适配器
  //    使得学习者在没有 Key 的环境下也能完整体验 Skills + MCP + PTC 全链路协同
  const llm = ctx.getService<LlmRuntime>('llm')
  const useRealApi = Boolean(options.apiKey)
  const provider = useRealApi ? 'deepseek' : 'mock'
  const model = options.model ?? (useRealApi ? 'deepseek-chat' : 'mock-ext-v1')

  if (useRealApi && options.apiKey) {
    llm.registerAdapter(new OpenAICompatibleAdapter({ provider: 'deepseek', apiKey: options.apiKey, baseUrl: options.baseUrl }))
  } else {
    llm.registerAdapter(new MockLlmAdapter(defaultWorkbenchResponder, 'mock'))
  }

  const agents = ctx.getService<AgentLoopService>('agents')

  // 7. 返回门面对象，集中暴露工作台各项核心服务与统一释放入口
  return {
    ctx,
    provider,
    model,
    sessions: ctx.getService<SessionService>('sessions'),
    tools: ctx.getService<ToolRegistry>('tools'),
    skills,
    mcp,
    ptcRuntime: ctx.getService<NodeVmPtcRuntime>('ptcRuntime'),
    systemPrompt,
    agents,
    createAgent(sessionId = 'ext-lead') {
      return agents.create({
        sessionId,
        meta: { cwd: workspaceRoot, label: 'dsh-ext-workbench' },
        options: { provider, model, maxStepsPerTurn: 12 },
      })
    },
    async dispose() {
      // 8. 按依赖逆序清理：先销毁上层 Agent，再断开 MCP（回收子进程），最后销毁根上下文
      await agents.disposeAll()
      await mcp.disconnectAll()
      ctx.dispose()
    },
  }
}
