# 1.1 为什么 DeepSeek Harness 选择「万物皆插件」：从单文件脚本到零特权微内核

> **前情衔接与新生直觉**：在阶段 0 里，我们已经用原生 `fetch` 和 SSE 跑通了能聊天的 `dsh-chat-cli`。但一旦想同时加审批、重试、计费和多种界面，所有代码就会像塞满杂物的厨房一样缠成一团。这一阶段我们要造的“插件微内核”，就像一块**带安全插槽的排插**：每个功能都是独立插拔的电器，拔掉时自动断电清理，不会拖垮整套系统。如果对其中的事件循环、闭包和 `Disposer` 自动回收还不熟，可以先翻一下 [新生起步 4：事件循环、闭包与崩溃一致性](/guide/freshman-camp/04-event-loop-closures-and-crash-safety)。

大多数人在写完第一个能跑的 AI Agent 原型之后，都会经历同一段失控过程。

第一周，一个 80 行的 `SimpleAgent` 类干净利落：维护一个 `messages` 数组，调一次模型 API，判断有没有 `tool_calls`，循环执行工具，返回结果。代码一眼看到底，改哪里都快。

```ts
// 第 1 周：80 行以内，所有逻辑都在同一个类里
class SimpleAgent {
  async run(userInput: string) {
    this.messages.push({ role: 'user', content: userInput })
    const res = await callDeepSeek(this.messages, this.tools)
    if (res.toolCalls.length > 0) {
      for (const tc of res.toolCalls) {
        const result = await this.executeTool(tc)
        this.messages.push({ role: 'tool', tool_call_id: tc.id, content: result })
      }
      return this.run(...)
    }
    return res.text
  }
}
```

但只要这个原型要给真实用户用超过一个月，需求就会沿完全不同的维度叠加：

- 第二周：要接 Anthropic 和本地模型，不能写死 DeepSeek。于是 `callDeepSeek` 里多出 `switch (provider)`。
- 第三周：安全评审要求危险命令必须人工审批，`.env` 一律禁止读取。于是 `executeTool` 里多出几十行硬编码判断。
- 第四周：线上频繁遇到 429 限流，需要指数退避重试、Token 计费统计和审计日志。于是 `run()` 外层又包了三层 `try/catch`。
- 第五周：同一套引擎要同时跑在 CLI、Web UI、桌面端和只读子代理里。于是 `console.log` 和 `readline` 被拆成一串回调函数往下传。

到第六周，这个文件通常已经长到两三千行。改一行重试逻辑可能误伤取消状态机；想给工具并发写个单元测试，却不得不先 mock 网络、日志、审批和文件系统；想在某个子会话里禁用写入工具，发现它早已写死在主类的数组里。问题不在于某位工程师写得差，而在于所有正交关注点都挤进了同一个特权核心。

---

## 1. 四种常见扩展架构的坦诚对比

在引入插件微内核之前，值得把业界常用的四种方案摆在一起，看清各自能解决什么、解决不了什么：

| 架构模式 | 典型做法 | 优势 | 在 Agent 宿主里的局限 |
| :--- | :--- | :--- | :--- |
| OOP 继承 / 策略模式 | `class SafeAgent extends RetryingAgent` | 上手门槛低，IDE 跳转直观 | 特性组合很快爆炸：同时要安全、重试、日志、只读子代理时，继承层次难以维护 |
| 普通 `EventEmitter` | `emitter.on('tool', fn)` | 广播通知解耦简单 | 无法拦截参数或短路返回；没有依赖顺序控制；忘记 `off()` 会直接泄漏监听器 |
| 请求中间件（Express / Koa） | `app.use(async (ctx, next) => ...)` | 非常适合单条调用流水线 | 只解决「拦截」，不负责共享服务注册、声明式依赖等待、作用域隔离与热卸载 |
| Cordis 插件微内核 | `Context` + `inject` + 5 种事件模式 + 作用域树可逆副作用 | 把依赖注入、洋葱拦截、类型化事件总线和作用域自动回收统一到同一模型 | 入门心智成本更高；一旦写错模块导出或跳过真实 Loader 做测试，排查难度也会上升 |

最后一行提到的缺点是真实的。后文 **1.2 节**会完整复盘官方 `deepseek-harness`（下文简称 `dsh`）的 **Postmortem 0001**：一个通过了 178 个单元测试、行覆盖率 100% 的 ACP 服务，仅仅因为多了一行 `export default apply` 和一次跨兄弟 fiber 的直接属性读取，在 Zed 编辑器连接的瞬间就崩溃了。引入框架从来不是免费午餐，你必须在理解它的真实加载路径和运行时拓扑之后，才能安全地享受它带来的解耦收益。

---

## 2. DeepSeek Harness 的「零特权内核」

在 `dsh` 的核心架构里，有一句概括 Cordis 定位的准则：

> 产品的每一部分都是插件，包括模型适配器、工具注册表、会话日志，以及 agent loop（智能体循环）本身，因此每个都可以从配置替换。**不存在需要打补丁的特权内核**：扩展 dsh 的方式是把插件挂载到其他插件旁边，而各项注册都是副作用，会在其插件卸载时撤销。

这句话不是宣传口号，它直接对应三个可验证的工程行为：

1. **切换执行世界，不需要改工具代码。** 想把编程助手从本地磁盘搬到远程 SSH 服务器或 Docker 沙箱，不需要重写 `bash`、`read_file`、`grep`、`edit`。因为这些工具不直接调用 Node 的 `fs` 或 `child_process`，而是消费 `ctx.fs` 和 `ctx.subprocess` 两个服务；替换底层提供方插件，上层工具和 LSP 会一起迁移。
2. **Agent 循环本身也不是不可碰的圣物。** `dsh-agent-loop` 只是向 `ctx.agents` 注册工厂的一个普通插件。如果某个场景需要完全不同的轮次调度逻辑，可以通过配置替换掉它。
3. **多端形态共享同一套插件集合。** CLI、Web UI、Electron 桌面端、TypeScript SDK 和 Python SDK 不需要各自维护一份内核分支，而是用不同的启动层把同一批插件按需组装起来。

---

## 3. Profile、Bundle 与 Overlay：运行中的 `dsh` 是怎么拼出来的

很多人第一次读 `dsh` 源码时会困惑：既然没有特权内核，那 `dsh --profile web` 到底先加载了什么、又允许用户在哪里改配置？

官方把启动组装拆成三层概念（我们将在 **[阶段 9.1 声明式 YAML 配置树、Profile/Bundle 与文件监视热重载](/stages/stage-09/01-declarative-yaml-profile-and-hmr)** 亲手完整实现）：

- **`dsh.profile`（Profile，具名组装）**：存放在 Harness home 下的一个配置目录，在自己的 `package.json` 里用 `dsh.profile` 字段列出它叠放的组合包列表，同时管理自己安装的树外插件，并保存用户本地的 `cordis.patch.yml`。
- **`dsh.bundle`（组合包，可分发配置层）**：在 `package.json` 里用 `dsh.bundle` 指向一个 patch 文件。大多数随附 profile 会在 `dsh-base`（提供模型适配器、工具、持久化、沙箱与审批策略、设置、凭据、遥测、插件管理器）之上再叠放应用模式组合包（例如 `web`、`cli`、`sdk`）。而像 `sdk-minimal` 这样的独立 profile 不依赖 `dsh-base`，自行提供完整的显式配置树。
- **`cordis.patch.yml`（用户 Overlay）**：叠加在组合包之上的最终补丁层。各层按固定顺序作用在一个空的条目列表之上，因此前面组合包插入的任何插件条目，都可以被后面的层覆盖、禁用或替换；最终合并出来的 YAML 也决定了 `dsh-hmr` 是否启用配置热监视。

如果你想知道自己机器上当前启动 `web` profile 时究竟组装出了哪些插件，不需要去翻一堆源码目录，直接运行官方诊断命令即可：

```sh
dsh --profile web --dump-config
```

这条命令打印出来的每一条插件记录，都可以直接用你自己的 `cordis.patch.yml` 覆盖。

---

## 4. 为什么 `vendor/cordis` 被改名为 `@deepseek-ai/cordis`

翻看 `dsh` 的 `package.json` 或代码 import 时，你可能会注意到一个细节：导入语句写的不是 `import { Context } from 'cordis'`，而是 `import { Context } from '@deepseek-ai/cordis'`。

原因很实际：Cordis 及其基础库（`cosmokit`、`schemastery`、`loader`、`include`、`hmr` 等）以源码形式 vendored 在仓库的 `vendor/` 目录下，而每个 harness 包都把框架声明为 `peerDependency`。发布 harness 到 npm registry 时，这一层也必须随之发布；如果继续沿用上游包名 `cordis`、`@cordisjs/plugin-hmr` 等，就等于在公共 registry 上占用别人的包名。

因此仓库用 `scripts/rescope-vendor.ts` 统一做了作用域改名，并在 CI hygiene gate 里跑 `pnpm run rescope-vendor:check` 保证没有漏网之鱼：

| 目录 | 上游名 | 发布名 | 角色 |
| :--- | :--- | :--- | :--- |
| `vendor/cordis/` | `cordis` | `@deepseek-ai/cordis` | 框架核心：`Context`、`Service`、`Fiber`、事件 |
| `vendor/schemastery/` | `schemastery` | `@deepseek-ai/schemastery` | 每个插件 `Config` 所依赖的配置 schema |
| `vendor/loader/` | `@cordisjs/plugin-loader` | `@deepseek-ai/cordis-plugin-loader` | `cordis.yml` 装载、插件解析与模块缓存 |
| `vendor/include/` | `@cordisjs/plugin-include` | `@deepseek-ai/cordis-plugin-include` | 配置包含与 patch 叠加 |
| `vendor/hmr/` | `@cordisjs/plugin-hmr` | `@deepseek-ai/cordis-plugin-hmr` | 插件与配置热替换 |

有几样东西是刻意没有改名的：`vendor/` 下的物理目录名不变；Loader 的内建协议前缀 `cordis:include`、`cordis:group` 不变；配置文件家族（`cordis.yml`、`cordis.patch.yml`）不变；像 `Symbol.for('schemastery')` 这样的上游运行时标识符也不变。日常写插件代码时，只需记住两点：import 语句和 `declare module` 类型合并都指向 `@deepseek-ai/cordis`，不要手改引用，同步上游后用脚本重跑即可。

---

## 5. 本阶段我们要亲手造出什么

读懂官方设计最好的方式，是用足够少的代码把核心机制重造一遍，并故意踩一踩关键边界：

1. **微内核 `MiniCordis`**（`stages/stage-01-plugin-kernel/capstone/mini-cordis.ts`）：
   - 共享 `MiniContext` 与 Proxy 服务访问糖；
   - 基于 `inject` 的乱序拓扑激活、`inspectPendingPlugins()` 与 `detectCircularDependencies()`；
   - 五种事件分发模式（`emit` / `waterfall` / `parallel` / `serial` / `bail`）；
   - 父子作用域树 `scope()`、幂等可逆副作用 `effect()` 与 `inspectTree()` 泄漏检查。
2. **宿主引擎 `mini-cordis-engine`**（`stages/stage-01-plugin-kernel/capstone/plugins/`）：
   - `logger-plugin.ts`：结构化审计日志服务（环形缓冲 + 可选 JSONL 落盘）；
   - `command-bus-plugin.ts`：命令总线能力 Seam（通过 `command/execute` waterfall 派发）；
   - `rate-limit-plugin.ts`：令牌桶限流与黑名单短路中间件；
   - `config-watcher-plugin.ts`：JSON 配置驱动的增量热重载引擎；
   - `builtin-commands-plugin.ts` + `host-app.ts`：支持运行中 `/enable`、`/disable`、`/reload` 的交互式控制台。

---

## 6. 动手思考题

1. 回到你在阶段 0 写过的 `dsh-chat-cli`：如果要在**不修改 `DshChatSession.send()`** 的前提下，给所有发往模型的消息增加一段敏感词脱敏逻辑，你会选择在哪一层加扩展点？它应该用什么分发语义？
2. 为什么普通的 `EventEmitter` 在支持插件热插拔的长期运行进程里容易出事故？列出至少两个具体风险。
3. 在 `dsh` 中，如果用户只想禁用 `web` profile 里的某个默认插件，他应该去改 `dsh-base` 的源码，还是改哪一个文件？执行哪条命令可以先看清当前生效的完整配置树？
4. 为什么 `dsh` 把 `vendor/cordis` 重命名为 `@deepseek-ai/cordis` 发布，却没有把 `cordis.patch.yml` 或 `cordis:include` 一起改名？

---

## 7. 前沿与历史对照（拓展阅读）

把不同生态里的「可逆插件容器」放在一起看，会发现它们共享同一个工程母题：

- **VS Code Extension Host**：通过 Activation Events 做按需激活，用 `Disposable` 数组统一回收命令、视图和监听器。
- **Vite / Rollup**：用有序 hook 管道组织转换流程，但在长驻服务隔离与多实例作用域上不如微内核完整。
- **Cordis（`dsh` 底座）**：把「空间隔离（Scope/Fiber 树 + `isolate` realm）」和「时间可逆（副作用回收 + HMR 热替换）」做成了同一套原语。

下一讲：**[1.2 Context IoC、inject、Capability Seam 与 Postmortem 0001 复盘](/stages/stage-01/02-context-ioc-and-capability-seams)**。我们会先从一次真实线上崩溃切入，再逐行剖析 `MiniContext` 的依赖激活状态机。
