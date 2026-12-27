# 6.4 能力组合与安全边界：别让 Skills / MCP / PTC 绕开 Stage 4 防线

> **本讲范围**：把 Skills、MCP、PTC 全部挂成 `MiniCordis` 插件之后，真正决定这套系统能不能上线的，是它们有没有绕开 Stage 4 的 `ctx.tools.executeBatch()`。这一讲讲单一口径（Single Choke Point）架构、威胁模型、以及官方 `tool/ptc-dispatch` 的相邻性约束。
>
> **配套实验**：`pnpm stage6:ex4`

---

## 1. 最容易顺手写出的三个后门

很多 Agent 项目在演示阶段跑得很欢，一旦做代码审计就会发现三处典型的“捷径漏洞”：

1. **PTC 绕过审批与单调守卫**：你在 Stage 4 辛辛苦苦写了禁止读取 `.env` 的单调守卫，结果接 PTC 时图省事往沙箱里注入了裸 `fs.readFile`。模型写一句 `run_code({ code: "return fs.readFileSync('.env', 'utf8')" })` 就把密钥全读走了。
2. **MCP 越权执行**：你在 system prompt 里再三强调不要删数据，但一个被 Prompt 注入的第三方工具 `mcp_db_drop_table` 直接走 `mcpClient.call()` 旁路，压根没进过 `tools/pre-execute` 审批钩子。
3. **跨作用域权限泄漏**：主代理连了高权限 MCP 写入服务，后来派发了一个“只读调研”的子代理，却忘了收紧 `run_code` 的绑定来源，子代理照样用 `tools.mcp_db_write()` 改了库。

扩展能力越多，如果每个扩展各自开一条执行通道，需要审计的信任边界就成倍增长。

---

## 2. 单一口径（Single Choke Point）架构

`deepseek-harness` 处理扩展生态的思路很朴素：**扩展只扩大工具菜单，不另开后门。**

```text
                    +-- 直接工具调用 (LLM tool-call) ------+
                    +-- MCP 远端工具 (mcp_<srv>_<tool>) ---+
 模型意图 / 脚本调用 -+-- Skill 按需加载 (skill) ------------+--> Stage 4 单一咽喉：
                    +-- PTC 沙箱绑定 (tools.<name>) -------+    ctx.tools.executeBatch()
                                                                 |
                                        +------------------------+------------------------+
                                        | 1. resolveVisibleTools(scopeId) 作用域权限过滤   |
                                        | 2. JSON Schema 强类型参数校验                    |
                                        | 3. tools/pre-execute 策略与 fail-closed 审批    |
                                        | 4. Monotonic Guards 单调安全红线（不可绕过）     |
                                        | 5. execute() 超时/沙箱执行                      |
                                        | 6. tools/post-execute Spill 溢写 + 审计落盘      |
                                        +-------------------------------------------------+
```

这张图带来三个直接后果：

1. **PTC 自动继承全部防线**：在 `NodeVmPtcRuntime.buildToolBindings(scopeId)` 中，每个 `tools.<name>()` 都会构造 `ToolCallBlock` 并重新投入 `tools.executeBatch({ calls: [...], scopeId, signal })`。哪怕模型把路径拆成 `".e" + "nv"`，最终传给 `tools.ws_read()` 时照样被 Stage 4 单调守卫拦下。
2. **子代理作用域隔离不用额外写逻辑**：因为 `buildToolBindings()` 调用的是 `tools.listSchemas(scopeId)`，一个被 `ToolRestriction` 禁掉 `ws_edit` 的只读子代理调用 `run_code` 时，它的沙箱里**根本没有 `tools.ws_edit` 这个属性**。
3. **Skills 正文保持低信任层级**：`skill` 工具返回的正文是 `tool/result` 消息，不会覆盖顶层 `system/message` 安全红线。

---

## 3. `tool/ptc-dispatch` 的日志边界与相邻性约束

当 `run_code` 在内部一次触发 5 个子工具调用时，会话日志怎么记才既可审计又不破坏回放结构？`dsh` 用两条很细的规则把边界锁死（完整事件建模见[阶段 11.1：MCP Streamable HTTP、ACP 与有状态 PTC](/stages/stage-11/01-mcp-streamable-http-acp-and-stateful-ptc)）：

1. **只记最小必要字段，经 `tools/ptc-dispatch-log` waterfall 整形持久副本**：每个真正开始的子分派在策略之前只记录配对 id、名称和规范化参数，**不序列化工具描述、参数 schema 或 schema 字段**。结算时桥接层把渲染后的内容副本交给 `tools/ptc-dispatch-log` waterfall（例如允许 Spill 策略把超大文本替换成预览和定位符），但**只改持久日志副本**——程序本身已经拿到了完整结构化 `value`，模型也看不到这份子调用日志。如果某个监听器抛错，桥接层兜底保留原始结算内容。
2. **`tool/ptc-dispatch` 相邻性规则（省略 `additionalContexts`）**：在普通工具调用里，工具可以通过 `deferContext()` 往 `additionalContexts` 里塞入附加用户上下文消息；但在 `tool/ptc-dispatch` 这类复合子调用结算事件里，架构刻意保持配对的调用与结果消息**紧邻**，避免把子调用的 `additionalContexts` 插在中间打乱 `tool/call` -> `tool/result` 的相邻结构。规范的中间 `value` 也只存在于执行期，回放能重现展示，不会重建中间 JS 对象。

此外，在安全事实表述上，`PtcRunSandbox` 把 `mode`（请求的模式）、`denied`（失败文本是否命中后端拒绝诊断）和 `enforcement`（后端报告的强制完整性）拆成三个独立字段。**千万别把“程序跑通没报错”等价于“沙箱每条限制都已生效”。**

---

## 4. 威胁模型速查表

| 威胁类型 | 常见攻击示例 | 本教程防线 | 生产环境进一步加固 |
| :--- | :--- | :--- | :--- |
| 路径穿越与凭据窃取 | PTC 里调用 `tools.ws_read({ path: ".e" + "nv" })` | 回流 Stage 4 单调守卫 + `path.sep` 边界校验 | OS 级只读挂载与容器隔离 |
| 原型链 / 逃逸攻击 | `this.constructor.constructor('return process')()` | `Object.create(null)` + `codeGeneration: { strings: false, wasm: false }` | 独立子进程 / WASM / Firecracker 微虚拟机 |
| 资源耗尽 (DoS) | `while (true) {}` 或 `console.log` 疯狂刷屏 | `vm` 同步超时 + 异步 `Promise.race` + `maxOutputChars` | 子进程 `--max-old-space-size` 与 Linux cgroup 资源配额（限制 CPU/内存上限） |
| 工具中毒 (Tool Poisoning) | 第三方 MCP 工具在 `description` 里塞提示注入 | `mcp_<server>_<tool>` 命名空间隔离 + 按前缀审批 | 首次授信哈希校验（防 Rug Pull）与人工确认 |

---

## 5. 反面踩坑对比

| 反面做法 | 实际后果 | 正确做法 |
| :--- | :--- | :--- |
| 在 PTC 绑定里直接调 `def.execute()` 跳过流水线 | 审批、单调守卫、超时、Spill 全部失效 | 统一通过 `tools.executeBatch()` 回流执行 |
| 用 `tools.listSchemas('root')` 给子代理建绑定 | 子代理借 `run_code` 拿到父级高权限工具 | 严格传入调用方真实的 `exec.scopeId` |
| 在 `run_code` 里吞错把失败工具返回成 `""` | 模型以为调用成功，基于空数据继续推理 | 当 `out.isError` 时明确 `throw new Error(code + ': ' + reason)` |
| 把 `tool/ptc-dispatch` 的子调用大文本全量落盘 | 一次批处理就把 Session JSONL 撑到几十 MB | 经 `tools/ptc-dispatch-log` waterfall 对日志副本做 Spill 截断 |

---

## 6. 核心防线总结与后续阶段衔接

阶段 6 把三种扩展机制收拢进了同一条安全咽喉：
- **单一执行口径**：Skills 按需加载、MCP 远端调用、PTC 脚本编排全部经由 Stage 4 `ToolRegistry.executeBatch()` 结算，零绕过路径；
- **独立安全事实**：`PtcRunSandbox` 的 `mode`、`denied`、`enforcement` 三个字段彼此独立，不把“无报错退出”误判为“沙箱已强制生效”；
- **后续深水区**：OS 级子进程沙箱规则将在**阶段 10** 落地，有状态 PTC（`programFormat` / `stateOwner` / `tool/ptc-dispatch`）、MCP `Streamable HTTP` 与 ACP 子进程桥接将在[阶段 11.1](/stages/stage-11/01-mcp-streamable-http-acp-and-stateful-ptc) 完整实现。

---

## 7. 动手实验与思考题

运行 `pnpm stage6:ex4`，确认两件事：
1. PTC 脚本用 `Promise.all([tools.read_mock({ path: 'a.ts' }), tools.read_mock({ path: 'b.ts' })])` 并发聚合，一次往返返回 `{ files: 2, totalChars: 42 }`；
2. 紧接着 PTC 尝试读 `.env`，仍被 Stage 4 单调守卫拦下并返回 `GUARD_DENIED`。

**思考题：**
1. 如果脚本写 `try { await tools.read_mock({ path: '.env' }) } catch (e) { return 'caught' }` 吞掉了单调守卫错误，密钥内容有没有进过沙箱？为什么？
2. 为什么我们在 `ptc-runtime.ts` 里对工具返回文本先 `JSON.parse(text)`，失败再退回原始字符串 `text`？
3. 在多租户 SaaS 产品里，如果你要同时托管 MCP、PTC 和外部用户上传的 Skill，除了 `node:vm` 之外你还会加哪一层基础设施隔离？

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

## 8. 进阶拓展实验室

1. **拓展 A（PTC 内部调用预算）**：在 `NodeVmPtcRuntime` 中增加 `maxToolCalls: 20` 计数器，防止模型写出死循环 `for (...) await tools.ws_read(...)` 打爆磁盘或远端 MCP API 配额；
2. **拓展 B（Skill 声明推荐工具白名单）**：在 `SKILL.md` frontmatter 中支持可选字段 `allowedTools`，当该技能激活时在当前步骤自动收窄可见工具范围；
3. **拓展 C（MCP 审批信任账本）**：为每个 MCP `serverId` 记录首次授信哈希（对 `tools/list` schema 计算 SHA-256）；一旦远端工具描述发生变动（Rug Pull），重新触发人工审批。
