# 1.1 从 300 行脚本到失控巨兽：为什么 DeepSeek Harness 选择“万物皆插件”

> **本讲目标**：真正从架构演化的角度理解：**为什么**像 DeepSeek Harness (`dsh`) 这样的现代 Agent 框架不采用传统的“一个大类 `class Agent` + 一堆 `if/else` 配置开关”，而要不惜引入微内核 `Cordis` 坚持 **Everything is a Plugin（万物皆插件）**？读完本讲，你会看懂 `dsh` 的 Profile / Bundle / Overlay 分层组装哲学。

---

## 1. 一个真实发生在每个 Agent 开发者身上的演化灾难

假设你在阶段 0 做完 `dsh-chat-cli` 后信心满满，决定给它加上工具调用、日志、限流、安全和插件扩展，于是写出了第一版 `Agent`：

```ts
// 第 1 周：清爽的 80 行，运行完美！
// 看似简单，但模型调用、工具执行、对话循环全部耦合在同一个类里
class SimpleAgent {
  async run(userInput: string) {
    // 1. 直接把用户输入压入实例私有历史数组
    this.messages.push({ role: 'user', content: userInput })
    // 2. 硬编码调用 DeepSeek，无法在不改本类的前提下替换模型适配器
    const res = await callDeepSeek(this.messages, this.tools)
    // 3. 若模型请求调用工具，则在循环内直接执行并递归继续下一轮对话
    if (res.toolCalls.length > 0) {
      for (const tc of res.toolCalls) {
        const result = await this.executeTool(tc)
        this.messages.push({ role: 'tool', tool_call_id: tc.id, content: result })
      }
      return this.run(...)
    }
    // 4. 没有工具调用时直接返回最终文本回复
    return res.text
  }
}
```

看起来很美对不对？但只要你的产品活过 **第 1 个月**，新需求就会像雪片一样砸过来：
- **第 2 周**：用户说“我要切 Anthropic / 本地 Ollama，不要写死 DeepSeek”。→ 你在 `callDeepSeek` 里加了 `switch (provider)`。
- **第 3 周**：安全同事说“所有危险命令执行前必须弹窗审批，而且 `.env` 永远不准读”。→ 你在 `executeTool` 里塞了 50 行 `if (name === 'read_file' && path.includes('.env'))`。
- **第 4 周**：运维同事说“API 偶尔报 429 限流，要加指数退避重试 + Token 统计 + 审计日志”。→ 你在 `run()` 外层又包了 3 层 `try/catch`。
- **第 5 周**：产品经理说“我要同时在 CLI 和浏览器 Web UI 运行，而且要能派发一个只读子代理！”→ 你把 `console.log` 和 `readline` 全拆出来传回调……

**第 6 周，这个文件涨到了 2,800 行。**
- 改一行重试逻辑，不小心弄坏了取消状态机；
- 想写个单元测试测“工具并发”，却必须先 mock 整个网络层、日志层、审批层和文件系统；
- 想在某个子会话里临时关闭“写入工具”，却发现它早就写死在主类数组里了。

这就是软件工程里最臭名昭著的 **“巨型 God Class（上帝类）诅咒”**。

---

## 2. 横向对比 4 种常见扩展架构

在决定怎么解耦之前，我们把业界常见的 4 种架构摆在桌面上冷静对比：

| 架构模式 | 核心做法 | 优点 | 致命短板（在 Agent 场景下） |
| :--- | :--- | :--- | :--- |
| **1. OOP 继承 / 策略模式** | `class SafeAgent extends RetryingAgent` | 上手简单 | 特性组合爆炸（既要安全又要重试还要日志怎么办？） |
| **2. 普通 EventEmitter** | `emitter.on('tool', fn)` | 解耦了广播通知 | 无法拦截修改参数或短路返回；没有依赖顺序控制；**极易忘记 `off()` 造成内存泄漏！** |
| **3. Express/Koa 中间件** | `app.use(async (ctx, next) => ...)` | 非常适合处理单条请求流水线 | 只能解决“拦截”，解决不了“提供共享服务、声明依赖等待、作用域隔离与热卸载” |
| **4. Cordis 插件微内核** | **`Context` 容器 + `inject` 依赖 + 5 种事件（含 `waterfall`）+ 作用域树可逆副作用** | **同时统一了 IoC 容器、洋葱中间件、作用域隔离与热插拔（HMR）！** | 入门需要多理解几个概念（正是本阶段要带你彻底攻克的！） |

> [!TIP]
> **一句话记住 Cordis 微内核的价值**：
> 它并不是什么玄学，它只是把软件工程里最好用的 4 件武器——**依赖注入、洋葱中间件、类型化事件总线、RAII 作用域自动回收**——融合成了一套极简的编程模型！

---

## 3. 深入拆解 `deepseek-harness` 的“零特权内核”哲学

打开 `reference/deepseek-harness/docs/architecture.zh.md`，读到最核心的这段话：

> “产品的每一部分都是插件，包括模型适配器、工具注册表、会话日志，以及 agent loop（智能体循环）本身，因此每个都可以从配置替换。**不存在需要打补丁的特权内核**：扩展 dsh 的方式是把插件挂载到其他插件旁边，而各项注册都是副作用，会在其插件卸载时撤销。”

这带来的震撼力有多强？举 3 个 `dsh` 里真实存在的场景：

1. **想把整个编程助手从“本地执行”搬到“远程 SSH 服务器 / Docker 沙箱”？**
   - 你**不需要**改写 `bash`、`read_file`、`grep`、`edit` 这些工具的代码！
   - 只需要替换掉底层挂载的 **`ctx.fs` 和 `ctx.subprocess` 服务提供方插件**，上层所有工具和 LSP 自动就在远程世界里运行起来了！
2. **想让某个会话完全换一种 Agent 驱动循环？**
   - 连 `dsh-agent-loop` 本身都只是在 `ctx.agents` 上注册工厂的一个普通插件，随时可以用另一套循环实现替换！
3. **想同时支持 CLI、Web UI、Electron 桌面端、TypeScript SDK、Python SDK？**
   - 无需维护 5 套分支代码！`dsh` 用 **Profile → Bundle → Overlay (`cordis.patch.yml`)** 三层配置组合同一个插件宇宙：
     - **`dsh-base` 组合包**：提供模型适配器、工具、会话持久化、沙箱审批、遥测等基础底座；
     - **应用模式组合包**：在底座之上按需叠加上 `web`、`cli` 或 `sdk` 交互层；
     - **用户个人 Patch**：在不修改一行框架源码的前提下，在自己的配置文件里覆盖、禁用或新增任何插件！

---

## 4. 一眼看清我们即将亲手建造的阶段 1 完整系统

在本阶段剩下的 4 讲中，我们将一步步升级并亲手打造：

1. **微内核 `MiniCordis`**（`stages/stage-01-plugin-kernel/capstone/mini-cordis.ts`）：
   - 共享 `MiniContext` 与 Proxy 服务访问；
   - `inject` 声明式乱序依赖激活 + `inspectPendingPlugins()` + **`detectCircularDependencies()` 循环依赖诊断**；
   - 5 种事件分发模式（`emit` / `waterfall` / `parallel` / `serial` / `bail`）；
   - 父子作用域树 `scope()` + 可逆副作用 `effect()` + `inspectTree()` 实时可观测。
2. **完整独立项目 `mini-cordis-engine`**（`stages/stage-01-plugin-kernel/capstone/plugins/`）：
   - `logger-plugin.ts`：结构化审计日志服务（环形缓冲 + 可选 JSONL 落盘）；
   - `command-bus-plugin.ts`：命令总线能力 Seam（通过 `command/execute` waterfall 派发）；
   - `rate-limit-plugin.ts`：令牌桶限流 + 敏感黑名单短路安全中间件；
   - `config-watcher-plugin.ts`：仿 `dsh-hmr` 的 JSON 配置驱动动态热重载引擎；
   - `builtin-commands-plugin.ts` + `host-app.ts`：完整交互式宿主控制台，支持运行中实时 `/enable`、`/disable`、`/reload`！

---

## 5. 动手思考题

1. 回到你在阶段 0 做的 `dsh-chat-cli`：如果明天老板要求“所有对话发给 DeepSeek 前必须先经过敏感词脱敏”，而且要做到“一行都不改 `DshChatSession.send()`”，你觉得需要引入什么机制？（提示：想想事件拦截管道！）
2. 为什么普通 `EventEmitter` 在支持热插拔的系统里非常危险？
3. 在 `dsh` 中，“没有特权内核”是什么意思？如果我想看自己机器上当前 `dsh web` 启动时到底拼装了哪些插件，官方命令是什么？（提示：在 `reference/deepseek-harness/docs/architecture.zh.md` 里找 `--dump-config`！）

---

## 6. 2026 前沿拓展实验室

微内核 + 可逆副作用并不是 `dsh` 独创的孤例——它其实站在几代顶级开源工具的肩膀上：
- **VS Code**：Extension Host + Activation Events + `Disposable` 清理链（与 Cordis 的 `effect()` 异曲同工）；
- **Vite / Rollup**：统一插件钩子管道（类似 `waterfall`）；
- **DeepSeek Harness (`Cordis`)**：进一步引入了**时空可组合性（Spatiotemporal Composability）**——不仅在空间上隔离（Scope Tree），还在时间上可逆（Fiber Disposal & HMR）。

下一讲：**[1.2 Context IoC、inject 与「能力 Seam 三角模型」](/stages/stage-01/02-context-ioc-and-capability-seams)**，我们正式开始逐行写下微内核的第一块基石！
