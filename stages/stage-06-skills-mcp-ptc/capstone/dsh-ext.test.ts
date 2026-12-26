/**
 * 阶段 6 大作业集成测试套件：
 * 覆盖 Agent Skills 渐进式披露、MCP Loopback/Stdio 协议与生命周期清理、
 * PTC 沙箱超时/边界校验/单调守卫回流，以及 DSH-Ext Workbench 端到端协作。
 *
 * 每个用例均遵循 Arrange（构造隔离环境）/ Act（执行核心行为）/ Assert（验证不变式）结构，
 * 所有涉及磁盘的用例都在系统临时目录中运行，并在 `finally` 中彻底清理。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createToolRegistryPlugin, defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createSystemPromptPlugin } from '../../stage-05-agent-loop/capstone/system-prompt.ts'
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
  parseSkillFrontmatter,
  type SkillRegistry,
} from './skills-registry.ts'
import { createDshExtWorkbench } from './workbench.ts'

describe('Stage 6 Capstone: DSH-Ext Workbench (Skills + MCP + PTC)', () => {
  it('SkillRegistry 严格遵守 rank 优先级、frontmatter 解析与渐进式披露', async () => {
    // Arrange：构造临时 `.dsh/skills/code-review/SKILL.md`（rank=100）与内存内置技能（rank=600）
    // 验证的不变式：高优先级来源覆盖低优先级、frontmatter 布尔解析正确、模型目录绝不泄露正文与 human-only 技能
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-test-'))
    try {
      const projSkillDir = path.join(tmp, '.dsh', 'skills', 'code-review')
      fs.mkdirSync(projSkillDir, { recursive: true })
      fs.writeFileSync(
        path.join(projSkillDir, 'SKILL.md'),
        [
          '---',
          'name: code-review',
          'description: 项目级高优先级代码审查',
          'modelInvocable: true',
          '---',
          'SECRET_BODY_FROM_PROJECT_OVERRIDE',
        ].join('\n'),
        'utf8',
      )

      // Act & Assert 1：直接验证 frontmatter 中 `false` 字面量转为 boolean 且正文完整保留
      // （若仍为字符串 `"false"`，后续 `meta.modelInvocable !== false` 判断会失效，导致人类专属技能误泄露给模型！）
      const parsed = parseSkillFrontmatter('---\nname: demo\nmodelInvocable: false\n---\nHello Body')
      expect(parsed.meta.modelInvocable).toBe(false)
      expect(parsed.body).toBe('Hello Body')

      // Arrange：挂载工具注册表、提示词与 Skills 插件，并同时注册低优先级 bundled 与项目级 fs 提供方
      const ctx = new MiniContext('root')
      ctx.plugin(createToolRegistryPlugin())
      ctx.plugin(createSystemPromptPlugin())
      ctx.plugin(createSkillsPlugin())

      const skills = ctx.getService<SkillRegistry>('skills')
      const bundled = new InMemorySkillProvider('bundled')
      bundled.add({ name: 'code-review', description: '内置低优先级审查', body: 'BUNDLED_BODY', rank: 600 })
      bundled.add({
        name: 'human-only',
        description: '仅人类可见技能',
        body: 'HUMAN_BODY',
        invocation: { modelInvocable: false, userInvocable: true },
      })
      skills.registerProvider(bundled)
      skills.registerProvider(new FileSystemSkillProvider('fs', defaultSkillRoots(tmp)))

      // Act & Assert 2：`project-dsh(100)` 应覆盖 `bundled(600)` 的同名技能
      // 确保团队项目级 SOP 始终优先于框架随包内置的默认 SOP
      const list = await skills.list()
      const cr = list.find((s) => s.name === 'code-review')
      expect(cr?.source).toBe('project-dsh')
      expect(cr?.description).toBe('项目级高优先级代码审查')

      // Act & Assert 3：渐进式披露目录绝不含正文与 `modelInvocable: false` 技能
      // 这是控制首轮 System Prompt Token 成本与防止误调人类命令的关键安全边界
      const catalog = await skills.renderModelCatalog('root')
      expect(catalog).toContain('code-review')
      expect(catalog).not.toContain('SECRET_BODY_FROM_PROJECT_OVERRIDE')
      expect(catalog).not.toContain('human-only')

      // Act & Assert 4：按需调用 `load()` 才返回胜出提供方的完整正文
      // 同时隐式验证 `load()` 使用的仍是合并裁决后的胜出者而非低优先级 `bundled`
      const loaded = await skills.load('code-review')
      expect(loaded?.body).toBe('SECRET_BODY_FROM_PROJECT_OVERRIDE')
      ctx.dispose()
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('MCP Loopback 传输层自动发现工具并在 disconnect 后通过 effect 清理', async () => {
    // Arrange：挂载工具流水线与 MCP 桥接插件
    // 验证的不变式：连接后远端工具自动以 `mcp_<serverId>_<name>` 暴露；断连后 `ctx.effect()` 彻底注销
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createMcpPlugin())

    const mcp = ctx.getService<McpClientManager>('mcp')
    const tools = ctx.getService<ToolRegistry>('tools')

    // Act 1：通过内存直连传输层完成 initialize + tools/list 发现
    const info = await mcp.connect('mem', new LoopbackMcpTransport(createSampleMcpHandler()))
    // Assert 1：远端 `math_stats` 已带命名空间前缀注册进 `ctx.tools`
    expect(info.toolNames).toContain('mcp_mem_math_stats')

    // Act 2：经由 Stage 4 `executeBatch()` 调用远端工具
    // 验证桥接后的远端工具与本地工具走同一条 JSON Schema 校验与执行管线
    const res = await tools.executeBatch({
      calls: [{ type: 'tool-call', id: 'm1', name: 'mcp_mem_math_stats', arguments: '{"numbers":[10,20,30]}' }],
    })
    // Assert 2：返回正确的聚合均值
    expect(res.results[0]?.isError).toBe(false)
    expect((res.results[0]?.content[0] as { text: string }).text).toContain('"avg":20')

    // Act 3 & Assert 3：断开连接后工具注册表中不再残留已失效的远端工具
    // 防止模型继续看到并调用已经断线的“幽灵工具”
    await mcp.disconnect('mem')
    expect(tools.listSchemas('root').map((t) => t.name)).not.toContain('mcp_mem_math_stats')
    ctx.dispose()
  })

  it('MCP Stdio 真实子进程完成 JSON-RPC 握手与工具调用', async () => {
    // Arrange：准备宿主上下文与真实独立 `sample-mcp-server.ts` 脚本路径
    // 验证的不变式：`StdioMcpTransport` 能通过 `spawn(process.execPath, [tsxCliPath, ...])` 正常握手并跨调用保持子进程状态
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createMcpPlugin())

    const mcp = ctx.getService<McpClientManager>('mcp')
    const tools = ctx.getService<ToolRegistry>('tools')
    const serverScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'sample-mcp-server.ts')
    await mcp.connect('stdio', new StdioMcpTransport(serverScript))

    // Act 1：先向远端子进程 KV 存储写入一条记录
    // 这一步走的是完整的stdin NDJSON -> 子进程 JSON.parse -> callTool -> stdout NDJSON 往返
    const setRes = await tools.executeBatch({
      calls: [{ type: 'tool-call', id: 's1', name: 'mcp_stdio_kv_set', arguments: '{"key":"lang","value":"ts"}' }],
    })
    expect(setRes.results[0]?.isError).toBe(false)

    // Act 2 & Assert 2：随后读取同一键，证实子进程内存状态跨 JSON-RPC 请求持久化
    // 同时验证了 `pending` Map 在连续请求下的递增 `id` 关联正确无串台
    const getRes = await tools.executeBatch({
      calls: [{ type: 'tool-call', id: 's2', name: 'mcp_stdio_kv_get', arguments: '{"key":"lang"}' }],
    })
    expect((getRes.results[0]?.content[0] as { text: string }).text).toContain('"value":"ts"')

    // Cleanup：关闭所有子进程连接，防止测试进程挂起或泄漏孤儿进程
    await mcp.disconnectAll()
    ctx.dispose()
  })

  it('PTC 沙箱强制执行超时控制、无损 JSON 边界与 Stage 4 单调守卫', async () => {
    // Arrange：注册测试工具 `read_secret` 并挂载禁止读取 `.env` 的单调守卫
    // 验证的不变式：error 作为数据字段返回而非 throw；函数返回值被 boundary 拦截；绑定回流触发 GUARD_DENIED；正常跨 Realm 对象通过校验
    const ctx = new MiniContext('root')
    ctx.plugin(createToolRegistryPlugin())
    ctx.plugin(createPtcRuntimePlugin({ defaultTimeoutMs: 120 }))

    const tools = ctx.getService<ToolRegistry>('tools')
    tools.register(
      defineTool<{ path: string }>({
        name: 'read_secret',
        description: '读取文件',
        parameters: { path: { type: 'string', required: true } },
        async execute(args) {
          return `CONTENT:${args.path}`
        },
      }),
    )
    tools.addGuard((env) =>
      String(env.arguments.path).includes('.env')
        ? { action: 'deny', reason: '禁止读取密钥' }
        : { action: 'abstain' },
    )

    const ptc = ctx.getService<NodeVmPtcRuntime>('ptcRuntime')

    // Act & Assert 1：同步死循环超时 -> `result.error.kind === 'timeout'`（不 throw）
    // 第一层超时由 `node:vm` 的 `runInContext({ timeout })` 强制中断 V8 字节码执行
    const timeoutRes = await ptc.run({ program: 'while (true) {}', timeoutMs: 80 })
    expect(timeoutRes.error?.kind).toBe('timeout')

    // Act & Assert 2：非无损 JSON 返回值（函数）-> `boundary` 错误
    // 防止沙箱对象携带闭包引用穿透到宿主进程，破坏序列化契约与隔离性
    const boundaryRes = await ptc.run({ program: 'return { fn: () => 1 };' })
    expect(boundaryRes.error?.kind).toBe('boundary')

    // Act & Assert 3：绑定回流 Stage 4：读取 `.env` 被单调守卫拒绝，在沙箱外表现为 `runtime` 错误且含 `GUARD_DENIED`
    // 证明即便模型改写代码尝试间接调用 `tools.*`，安全红线依然 100% 生效
    const guardRes = await ptc.run({ program: 'return await tools.read_secret({ path: ".env" });' })
    expect(guardRes.error?.kind).toBe('runtime')
    expect(guardRes.error?.message).toContain('GUARD_DENIED')

    // Act & Assert 4：正常脚本捕获 `stdout` 并通过跨 Realm 纯对象校验返回结果
    // 回归保护：如果 `validateLosslessJson()` 忘了处理跨 Realm 的 Object.prototype，这里的 `{ d }` 会误报失败
    const okRes = await ptc.run({
      program: 'console.log("hi"); const d = await tools.read_secret({ path: "ok.txt" }); return { d };',
    })
    expect(okRes.error).toBeUndefined()
    expect(okRes.value).toEqual({ d: 'CONTENT:ok.txt' })
    expect(okRes.output.map((o) => o.text).join('')).toContain('hi')
    ctx.dispose()
  })

  it('DSH-Ext Workbench 端到端集成：Skills 渐进加载 + PTC 编排 MCP Loopback 工具', async () => {
    // Arrange：构造包含 2 个 `.ts` 文件的临时工作区，以 loopback 模式装配工作台
    // 验证的不变式：完整 ReAct 回合串联 Skills -> PTC -> 本地工具 -> MCP 工具，且副作用真实落盘到 MCP KV
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-wb-test-'))
    fs.writeFileSync(path.join(sandbox, 'a.ts'), 'export const a = 1;\n', 'utf8')
    fs.writeFileSync(path.join(sandbox, 'b.ts'), 'export const b = 2;\n', 'utf8')
    const app = await createDshExtWorkbench({ workspaceRoot: sandbox, mcpMode: 'loopback' })
    try {
      // Act：发起用户任务并等待 Agent 空闲
      const handle = await app.createAgent('wb-test')
      handle.agent.followup('执行工作区审计')
      await handle.agent.whenIdle()

      // Assert 1：事件日志完整记录了工具调用与结果溯源
      // 无论工具由模型直接调用还是在 PTC 沙箱内部间接调用，事件溯源都保持完整无盲区
      const types = handle.agent.session.events().map((e) => e.type)
      expect(types).toContain('tool/call')
      expect(types).toContain('tool/result')

      // Assert 2：最终答复包含准确的聚合统计字段与文件数 2
      // 证明模型只接收了精简聚合摘要 JSON，而未把原始文件列表逐轮搬运
      const lastMsg = handle.agent.session.deriveMessages().at(-1)
      const textBlock = lastMsg?.content.find((b) => b.type === 'text') as { text: string } | undefined
      expect(textBlock?.text).toContain('fileCount')
      expect(textBlock?.text).toContain('2')

      // Assert 3：回查 MCP KV 确认审计计数 `"2"` 确实跨工具写入成功
      // 证明 PTC 沙箱中的 `tools.mcp_demo_kv_set()` 真实驱动了 MCP 服务端的状态变更
      const kvRes = await app.tools.executeBatch({
        calls: [{ type: 'tool-call', id: 'check', name: 'mcp_demo_kv_get', arguments: '{"key":"last_audit_count"}' }],
      })
      expect((kvRes.results[0]?.content[0] as { text: string }).text).toContain('"value":"2"')
    } finally {
      await app.dispose()
      fs.rmSync(sandbox, { recursive: true, force: true })
    }
  })
})
