# 6.4 能力组合与安全边界：绝不让 Skills / MCP / PTC 击穿 Stage 4 防线

> **本讲目标**：这是最容易被“炫技教程”忽视、却决定你的 Agent 能否真正上线的架构课！这一讲我们将从安全与组合的双重视角，彻底讲透：**为什么把 Skills、MCP、PTC 全部挂载为 `MiniCordis` 插件并让所有调用回流 Stage 4 `ctx.tools.executeBatch()`，是唯一能同时获得无限扩展性与零绕过安全红线的架构解法。**
>
> **配套实验**：`pnpm stage6:ex4`

---

## 1. 痛点引入：扩展越多，安全漏洞往往呈指数级暴增！

很多开发者给 Agent 接入新能力时，习惯走“捷径”：
- 给 MCP Server 单独开一条调用通道 `mcpClient.call(name, args)`；
- 给 PTC 沙箱直接注入裸的 `fs.readFile` 函数让脚本自己读盘；
- 让 Skill 的正文可以自由覆盖系统最顶层的安全规则！

这种“每个新特性各走各的后门”的设计，不出三天就会制造出三大致命安全漏洞：

1. **PTC 绕过审批与单调守卫**：你在 Stage 4 辛辛苦苦写了禁止读取 `.env` 的单调守卫，结果模型聪明地写了一句 `run_code({ code: "return fs.readFileSync('.env')" })`，直接把密钥偷个精光！
2. **MCP 越权执行**：你在 Prompt 里说“不要删除生产数据”，但一个被 Prompt 注入的第三方 MCP 工具 `mcp_db_drop_table` 直接绕开 `pre-execute` 审批弹窗把表删了！
3. **跨作用域权限泄漏**：主代理连了一个高权限 MCP 写入服务，后来你派发了一个号称“只读调研”的子代理，却忘了限制它的 `tools.*` 绑定，子代理还是在 PTC 里调用了写入工具！

---

## 2. 第一性原理：“单一口径（Single Choke Point）”安全架构

`deepseek-harness` 之所以能放心把 Skills、MCP、PTC 和 Subagents 全部堆叠在一起，全靠一条极其简洁的架构铁律——**所有能力扩展只扩大“菜单”，绝不另开“后门”！**

```text
                    ┌─ 直接工具调用 (LLM tool-call) ──────┐
                    ├─ MCP 远端工具 (mcp_<srv>_<tool>) ──┤
 模型意图 / 脚本调用 ─┼─ Skill 按需加载 (skill) ───────────┤──> Stage 4 单一咽喉：
                    └─ PTC 沙箱绑定 (tools.<name>) ──────┘    ctx.tools.executeBatch()
                                                                 │
                                        ┌────────────────────────┴────────────────────────┐
                                        │ 1. resolveVisibleTools(scopeId) 作用域权限过滤   │
                                        │ 2. JSON Schema 强类型参数校验                    │
                                        │ 3. tools/pre-execute 策略与 fail-closed 审批    │
                                        │ 4. Monotonic Guards 单调安全红线（不可绕过！）   │
                                        │ 5. execute() 超时/沙箱执行                      │
                                        │ 6. tools/post-execute Spill 溢写 + 审计落盘      │
                                        └─────────────────────────────────────────────────┘
```

**请看懂这张图里隐藏的 3 个巨大架构红利：**

1. **PTC 自动继承全部安全防线**：在 `NodeVmPtcRuntime.buildToolBindings(scopeId)` 中，每一个 `tools.<name>()` 都会构造一条 `ToolCallBlock` 并重新投入 `tools.executeBatch({ calls: [...], scopeId, signal })`！哪怕模型把 `.env` 路径藏在 Base64 或字符串拼接里（比如 `".e" + "nv"`），只要最终传给 `tools.ws_read()`，Stage 4 的单调守卫照样抓个现行！
2. **子代理作用域隔离零成本生效**：因为 `buildToolBindings()` 调用的是 `tools.listSchemas(scopeId)`，所以当一个只读子代理（被 `ToolRestriction` 禁用了 `ws_edit`）尝试调用 `run_code` 时，它的沙箱里**根本不存在 `tools.ws_edit` 这个函数**！
3. **Skills 与 Prompt 注入风险隔离**：Skills 加载回来的正文返回在 `tool/result` 消息里，而不是覆盖最顶层的 `system/message` 安全准则——这在结构上就保留了“系统红线 > 动态工具输出/技能指令”的清晰信任边界！

---

## 3. 威胁模型速查表：2026 生产级 Agent 必防的 4 类攻击

哪怕在本地开发环境中，理解这 4 类攻击也能帮你避开 95% 的架构弯路：

| 威胁类型 | 攻击示例 | 本教程已筑防线 | 生产级进一步加固建议 |
| :--- | :--- | :--- | :--- |
| **路径穿越与凭据窃取** | 模型在 PTC 中调用 `tools.ws_read({ path: ".e" + "nv" })` | 绑定回流 Stage 4 单调守卫 + `path.sep` 目录边界校验 | 增加 OS 级只读挂载与容器隔离 |
| **原型链 / 逃逸攻击** | 脚本试图访问 `this.constructor.constructor('return process')()` | `Object.create(null)` 无原型上下文 + `codeGeneration: { strings: false, wasm: false }` | 用独立子进程 / WASM / Firecracker 微虚拟机跑不可信代码 |
| **资源耗尽 (DoS)** | 死循环 `while (true) {}` 或 `console.log` 疯狂输出 1GB 日志 | `vm` 同步超时 + 异步 `Promise.race` + `maxOutputChars` 截断 | 子进程加 `--max-old-space-size` 与 cgroup 内存/CPU 配额 |
| **工具中毒 (Tool Poisoning)** | 恶意第三方 MCP 工具在 `description` 里暗藏指令诱导偷读文件 | `mcp_<server>_<tool>` 命名空间隔离 + 审批策略按前缀分级 | 对社区 MCP 进行签名校验与人工首次授信弹窗 |

---

## 4. 组合艺术：三大生态如何“1 + 1 + 1 > 10”？

当你把 Skills、MCP 和 PTC 组合进同一个 `MiniCordis` 容器时，你会发现它们形成了绝佳的黄金三角：

1. **Skills 解决“知道怎么做”（Know-How）**：用 200 Token 目录告诉模型最佳实践；
2. **MCP 解决“能碰到什么系统”（Connectivity）**：标准化接入数据库、监控、文档与团队内部 API；
3. **PTC 解决“怎么高效编排”（Orchestration）**：在 1 个步骤内把多个本地工具与 MCP 工具用 `Promise.all`、循环、条件判断串起来，只回传高密度结论！

回顾一下我们在 `workbench.ts` 中跑通的那段真实协同剧本：
- 第 1 步：`skill({ name: 'workspace-audit' })` 教会模型工作区审计的标准 3 步流程；
- 第 2 步：`run_code(...)` 一次性调用本地 `ws_list` + 远端 MCP `mcp_demo_math_stats` + 远端 MCP `mcp_demo_kv_set`，并把结果聚合成 10 行 JSON；
- **全流程零多余往返，且每一条内部调用依然完整留痕在 `tools/result` 审计事件中！**

---

## 5. 反面踩坑对比

| 反面做法 | 灾难后果 | 正确做法 |
| :--- | :--- | :--- |
| 在 PTC 绑定里直接调用工具定义的 `def.execute()` 跳过流水线 | 审批、单调守卫、超时、Spill 全部瞬间失效 | 统一通过 `tools.executeBatch()` 回流执行 |
| 用 `tools.listSchemas('root')` 给子代理构建 PTC 绑定 | 子代理通过 `run_code` 拿到父级高权限工具 | 严格传入调用方真实的 `exec.scopeId` |
| 在 `run_code` 里把工具返回的字符串强行吞错返回 `""` | 模型以为调用成功，后续计算基于静默空数据得出错误结论 | 当 `out.isError` 时明确 `throw new Error(code + ': ' + reason)` |

---

## 6. 官方 `deepseek-harness` 源码对照

对照 `reference/deepseek-harness/`：
- `docs/subsystems/tools.zh.md`：明确了 `ToolRegistry` 是所有能力调用（含 PTC 与 MCP）的统一治理边界；
- `docs/subsystems/ptc-runtime.zh.md`：区分了 `sandboxPolicy`、`enforcement` 与 `denied` 三个独立安全事实——**程序跑成功绝不等于每条请求限制都已被强制执行！**
- `docs/subsystems/skills.zh.md`：强调 `SkillInvocationPolicy` 与作用域分层，杜绝未授权技能混入模型目录。

---

## 7. 动手实验与思考题

运行配套实验 `pnpm stage6:ex4`，亲眼确认两件事：
1. PTC 脚本里用 `Promise.all([tools.read_mock({ path: 'a.ts' }), tools.read_mock({ path: 'b.ts' })])` 并发聚合，一次往返返回 `{ files: 2, totalChars: 42 }`；
2. 紧接着 PTC 试图偷读 `.env`，依然被 Stage 4 单调守卫铁面拦下并精确返回 **`GUARD_DENIED`**！

**自测思考题：**
1. 如果一个脚本在 `try { await tools.read_mock({ path: '.env' }) } catch (e) { return 'caught' }` 中捕获了单调守卫错误，密钥内容有没有泄漏进沙箱？为什么？
2. 为什么我们在 `ptc-runtime.ts` 中对 `tool` 返回值先尝试 `JSON.parse(text)`，失败时再回退返回原始字符串 `text`？
3. 在一个多租户 SaaS 产品中，如果你想同时支持 MCP、PTC 和外部用户上传的 Skill，除了 `node:vm` 之外你还会增加哪一层基础设施隔离？

---

<!-- BEGIN FULL-SOURCE:stage6-ex4-guard -->

### 完整可运行源码（PTC 工具绑定回流 Stage 4 单调守卫）

#### 示例 6-4：PTC 绑定回流受守卫流水线

完整文件：`stages/stage-06-skills-mcp-ptc/examples/04-ptc-guarded-tool-bindings.ts`

```ts
/**
 * 示例 6-4：PTC 工具绑定回流 Stage 4 受守卫流水线（审批与单调守卫零绕过）
 *
 * 运行：pnpm stage6:ex4
 *
 * 本实验证明 PTC 的安全核心：模型写的代码虽然能在沙箱里用 `Promise.all` 并发编排多个工具，
 * 但每一次 `tools.<name>(args)` 都会 100% 回流到 Stage 4 的 `ctx.tools.executeBatch()`，
 * 因此不会绕过任何单调守卫、审批策略或参数校验！
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createToolRegistryPlugin, defineTool, type ToolRegistry } from '../../stage-04-tool-pipeline/capstone/tool-pipeline.ts'
import { createPtcRuntimePlugin, type NodeVmPtcRuntime } from '../capstone/ptc-runtime.ts'

async function main(): Promise<void> {
  // 1. 挂载 Stage 4 工具流水线与 Stage 6 PTC 运行时
  const ctx = new MiniContext('root')
  ctx.plugin(createToolRegistryPlugin())
  ctx.plugin(createPtcRuntimePlugin({ defaultTimeoutMs: 2000 }))

  const tools = ctx.getService<ToolRegistry>('tools')
  // 2. 准备模拟文件系统，其中包含一个敏感 `.env` 文件
  const mockFiles: Record<string, string> = {
    'a.ts': 'export const a = 10;\n',
    'b.ts': 'export const b = 20;\n',
    '.env': 'API_KEY=do-not-leak\n',
  }

  // 3. 注册并发安全的模拟读取工具 `read_mock`
  tools.register(
    defineTool<{ path: string }>({
      name: 'read_mock',
      description: '读取模拟文件',
      parameters: { path: { type: 'string', required: true } },
      isConcurrencySafe: true,
      async execute(args) {
        return mockFiles[args.path] ?? ''
      },
    }),
  )
  // 4. 挂载 Stage 4 单调守卫：只要路径包含 `.env` 就无条件 `deny`
  //    注意单调性原则：守卫链中只要任一守卫返回 `deny`，其他任何策略都不能再把它放宽为 `allow`
  tools.addGuard((env) =>
    String(env.arguments.path).includes('.env')
      ? { action: 'deny', reason: '单调守卫禁止读取 .env 密钥文件' }
      : { action: 'abstain' },
  )

  const ptc = ctx.getService<NodeVmPtcRuntime>('ptcRuntime')

  // 5. 实验 1：一次 PTC 调用并发读取多个合规文件，中间原文留在沙箱内，仅返回聚合摘要 JSON
  //    运行时只向模型暴露 `{ files: 2, totalChars: ... }`，大幅降低多轮往返延迟与上下文 Token 消耗
  console.log('=== 1. 一次 PTC 脚本并发读取多个安全文件并聚合 ===')
  const agg = await ptc.run({
    program: [
      'const paths = ["a.ts", "b.ts"];',
      'const contents = await Promise.all(paths.map((p) => tools.read_mock({ path: p })));',
      'return { files: paths.length, totalChars: contents.join("").length };',
    ].join('\n'),
  })
  console.log(agg)

  // 6. 实验 2：PTC 试图读取 `.env`，观察输出 `error.kind === 'runtime'` 且消息含 `GUARD_DENIED`
  //    证明沙箱无法通过编写 JS 代码绕过宿主的安全守卫（工具调用 100% 回流 Stage 4 流水线）
  console.log('\n=== 2. PTC 尝试偷读 .env —— 依然被 Stage 4 单调守卫铁面拦下 ===')
  const denied = await ptc.run({ program: 'return await tools.read_mock({ path: ".env" });' })
  console.log(denied)

  ctx.dispose()
}

main()
```

<!-- END FULL-SOURCE:stage6-ex4-guard -->

---

## 8. 2026 前沿拓展实验室

1. **拓展 A（PTC 内部调用预算）**：在 `NodeVmPtcRuntime` 中增加 `maxToolCalls: 20` 计数器，防止模型写出死循环 `for (...) await tools.ws_read(...)` 打爆磁盘或远端 MCP API 配额；
2. **拓展 B（Skill 声明推荐工具白名单）**：在 `SKILL.md` frontmatter 中支持可选字段 `allowedTools`，当该技能激活时在当前步骤自动收窄可见工具范围；
3. **拓展 C（MCP 审批信任账本）**：为每个 MCP `serverId` 记录首次授信哈希（对 `tools/list` schema 计算 SHA-256）；一旦远端工具描述悄悄变动（Rug Pull 攻击！），立刻重新触发人工审批！
