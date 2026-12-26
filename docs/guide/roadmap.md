# 9 阶段百万字连载总路线图

本教程是一部面向**零基础接触 LLM / AI Agent 开发者**（纯现代 TypeScript 路线）的深度工程开源书，直接以 DeepSeek 官方开源项目 [`deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) 为真实蓝本。

为了保证**真正的教材深度、绝不靠注水凑字数**，全书共规划 **9 个阶段（阶段 0 ～ 阶段 8）共 45 篇深度正文章节 + 9 个完整独立可运行大作业项目**，按「总骨架定型 → 分卷逐章精写」的节奏持续推进。

---

## 阶段 0：LLM 底层原理与上下文经济学（✅ 已深度精写）

> **独立大作业项目**：`dsh-chat-cli`（`stages/stage-00-llm-foundations/`）—— 零依赖原生 `fetch` + SSE 流式终端助手 + KV-Cache 前缀命中成本分析器 + Markdown 审阅报告导出。

| 章节 | 标题 | 状态 | 核心收获 |
| :---: | :--- | :---: | :--- |
| 0.1 | [Token、自回归、采样与推理模型](/stages/stage-00/01-how-llm-works) | ✅ | 彻底破除 LLM 黑盒，理解 BPE、上下文窗口与 `deepseek-reasoner` 思考链 |
| 0.2 | [原生 HTTP、SSE 字节流与优雅取消](/stages/stage-00/02-http-sse-and-streaming) | ✅ | 手写抗 TCP 拆包与 UTF-8 跨 chunk 截断的 SSE 解析器与 `AbortSignal` 取消 |
| 0.3 | [KV Cache、Prefix Caching 与成本经济学](/stages/stage-00/03-kv-cache-and-context-economics) | ✅ | 算清 Prefill/Decode 账单，避开击穿缓存的 5 大致命反模式 |
| 0.4 | [JSON Schema 与 Function Calling](/stages/stage-00/04-structured-output-and-function-calling) | ✅ | 掌握原生两轮 HTTP 工具往返协议与 `tool_call_id` 强配对铁律 |
| 0.5 | [大作业实战：从零手敲 `dsh-chat-cli`](/stages/stage-00/05-capstone-dsh-chat-cli) | ✅ | 从空目录 6 步构建可交互、可测算缓存成本、可导出报告的完整终端产品 |

---

## 阶段 1：万物皆插件——亲手造 Cordis 微内核（✅ 已深度精写）

> **独立大作业项目**：`mini-cordis-engine`（`stages/stage-01-plugin-kernel/`）—— 支持乱序依赖激活、循环依赖诊断、命令总线 Seam、令牌桶限流中间件、JSON 配置热重载（HMR）与交互式管理控制台的宿主引擎。

| 章节 | 标题 | 状态 | 核心收获 |
| :---: | :--- | :---: | :--- |
| 1.1 | [为什么 `dsh` 选择“万物皆插件”](/stages/stage-01/01-why-everything-is-a-plugin) | ✅ | 从 300 行泥潭脚本演化到微内核，读懂 Profile/Bundle/Overlay 分层组装 |
| 1.2 | [Context IoC、inject 与能力 Seam](/stages/stage-01/02-context-ioc-and-capability-seams) | ✅ | 实现 Proxy 服务容器、拓扑激活、循环依赖检测与能力 Seam 三角模型 |
| 1.3 | [五种事件分发模式与 Waterfall](/stages/stage-01/03-five-event-dispatch-modes) | ✅ | 吃透 `emit`/`waterfall`/`parallel`/`serial`/`bail` 与 4 大洋葱中间件技巧 |
| 1.4 | [作用域树、可逆副作用与 HMR 热重载](/stages/stage-01/04-scope-tree-effects-and-hmr) | ✅ | 掌握 DFS+LIFO 销毁数学保证与零内存泄漏配置热重载 |
| 1.5 | [大作业实战：MiniCordis 自动化宿主引擎](/stages/stage-01/05-capstone-plugin-host-engine) | ✅ | 分 6 步搭建包含 5 大插件与交互控制台的完整微内核宿主 |

---

## 阶段 2：事件溯源会话日志（✅ 已深度精写）

> **独立大作业项目**：`Session TimeMachine`（`stages/stage-02-session-log/`）—— 不可变事件日志引擎、JSONL 崩溃修复、`v0→v1` 排他无损迁移、跨会话检索与本地暗黑主题 Web 回放器。

| 章节 | 标题 | 状态 | 核心收获 |
| :---: | :--- | :---: | :--- |
| 2.1 | [事件溯源与“模型可见即已记录”](/stages/stage-02/01-event-sourcing-and-append-only) | ✅ | 理解 `SessionEventMap`、连续 `seq` 与 JSON 无损深冻结 |
| 2.2 | [Surface 无损遮蔽与双视图投影](/stages/stage-02/02-surface-vs-transcript) | ✅ | 掌握位置跨度 `replace`、`deriveMessages()` 与 `transcript()` 分离 |
| 2.3 | [JSONL 落盘、崩溃修复与 `v0→v1` 迁移](/stages/stage-02/03-jsonl-persistence-and-crash-recovery) | ✅ | 实现 O(1) 追加、中断轮次修复与 `flag: 'wx'` 排他版本迁移 |
| 2.4 | [Fork 界碑与跨会话全文检索](/stages/stage-02/04-session-fork-and-search) | ✅ | 掌握 `session/end-seed` 界碑与带 `onSurface` 标记的全文搜索 |
| 2.5 | [大作业实战：`Session TimeMachine`](/stages/stage-02/05-capstone-session-timemachine) | ✅ | 零省略构建完整时光机会话库、交互控制台与 Web 回放器 |

---

## 阶段 3：多模型流式网关与弹性架构（✅ 已深度精写）

> **独立大作业项目**：`Mini LLM Gateway`（`stages/stage-03-llm-streaming/`）—— 兼容 OpenAI SSE 协议的本地多模型 AI 网关，含退避重试、三态熔断器、主备 Failover、预算硬护栏与实时 Web 观测台。

| 章节 | 标题 | 状态 | 核心收获 |
| :---: | :--- | :---: | :--- |
| 3.1 | [封闭联合 `StreamChunk` 与交错分块](/stages/stage-03/01-stream-chunk-protocol) | ✅ | 统一多厂商流式协议、`index` 关联与 `LlmFailure` 错误模型 |
| 3.2 | [`StreamAssembler` 与取消前缀保全](/stages/stage-03/02-stream-assembler-and-interruption) | ✅ | 实现异常收敛与中断保留 `text`/`reasoning`、丢弃残缺 `tool-call` |
| 3.3 | [Waterfall 重试、三态熔断与 Failover](/stages/stage-03/03-waterfall-retry-and-circuit-breaker) | ✅ | 打造 `CLOSED/OPEN/HALF_OPEN` 状态机与主备无缝切流 |
| 3.4 | [双适配器 Seam 与实时预算护栏](/stages/stage-03/04-multi-provider-adapter-and-quota) | ✅ | 掌握 Mock/DeepSeek 双适配器与 `prepend: true` 硬预算熔断 |
| 3.5 | [大作业实战：`Mini LLM Gateway`](/stages/stage-03/05-capstone-mini-llm-gateway) | ✅ | 零省略构建本地 HTTP OpenAI 兼容网关与实时 Web 观测台 |

---

## 阶段 4：受守卫工具流水线与 Spill（✅ 已深度精写）

> **独立大作业项目**：`Guarded Workspace Runner`（`stages/stage-04-tool-pipeline/`）—— 集成了 6 步受守卫流水线、`y/a/n` 三态交互审批、单调安全守卫、并行安全池/独占屏障、Spill 大输出自动溢写与 Read-Before-Edit 防线的本地工具运行时。

| 章节 | 标题 | 状态 | 核心收获 |
| :---: | :--- | :---: | :--- |
| 4.1 | [声明式 Tool Schema DSL、严格参数校验与白名单投影](/stages/stage-04/01-tool-schema-and-validation) | ✅ | 防止宿主内部字段泄漏给模型，守住强类型参数入口 |
| 4.2 | [六步受守卫执行流水线：Waterfall 策略、交互审批与单调安全守卫](/stages/stage-04/02-six-stage-guarded-pipeline) | ✅ | 吃透 fail-closed 审批与不可绕过的单调安全底线 |
| 4.3 | [并行安全池、独占屏障与严格模型顺序提交](/stages/stage-04/03-parallel-pool-and-exclusive-barrier) | ✅ | 连续只读并发提速，写操作独占串行，日志按模型原序对齐 |
| 4.4 | [2026 上下文减负利器：Spill 大输出溢写与 Read-Before-Edit 防线](/stages/stage-04/04-spill-storage-and-fs-guards) | ✅ | 拒绝粗暴截断，零丢失按行回读与 `path.sep` 目录越界防护 |
| 4.5 | [大作业实战：从零构建『Guarded Workspace Runner』](/stages/stage-04/05-capstone-guarded-workspace-runner) | ✅ | 零省略组装 7 个源文件与 5 组 Vitest 安全验收测试 |

---

## 阶段 5：Context Engineering 与 ReAct 智能体循环（✅ 已深度精写）

> **独立大作业项目**：`Mini-Claude-Code`（`stages/stage-05-agent-loop/`）—— 纯插件装配 Stage 1～5 全部能力的 CLI 编程助手，支持实时双色流、三态审批、`/steer` 纠偏、`/prompt` 内省与自主定位修复真实代码 Bug。

| 章节 | 标题 | 状态 | 核心收获 |
| :---: | :--- | :---: | :--- |
| 5.1 | [Context Engineering：静态 `PromptSection`、动态 `PromptContext` 与作用域覆盖](/stages/stage-05/01-context-engineering-and-prompt-assembly) | ✅ | 分离静态系统头与动态 `<runtime-context>`，保护 KV Cache |
| 5.2 | [异步收件箱状态机：`followup`、`steer` 与 `inject` 三种投递语义](/stages/stage-05/02-inbox-state-machine) | ✅ | 掌握 `nextTurn`/`nextStep` 双队列与中途纠偏唤醒规则 |
| 5.3 | [Turn 与 Step 双层状态机：完整拆解 ReAct 自主驱动循环](/stages/stage-05/03-turn-step-react-lifecycle) | ✅ | 从纯函数派生历史到工具结果回灌的完整多步驱动器 |
| 5.4 | [优雅取消、`agent/request-finish` 原地重试与 `turn-stopping` 自动续跑](/stages/stage-05/04-cancellation-and-turn-stopping) | ✅ | 掌握中断前缀保全、开放步骤原地重试与终局续跑检查点 |
| 5.5 | [大作业实战：从零构建『Mini-Claude-Code』](/stages/stage-05/05-capstone-mini-claude-code) | ✅ | 零省略完成 6 个核心源文件与自主修复 `math.ts` 端到端闭环 |

---

## 阶段 6：2026 前沿能力生态 · Skills / MCP / PTC（✅ 已深度精写）

> **独立大作业项目**：`DSH-Ext Workbench`（`stages/stage-06-skills-mcp-ptc/`）—— 纯插件接入 Agent Skills 渐进式披露、零依赖 MCP JSON-RPC 2.0 桥接（含真实 stdio 子进程）与 `node:vm` PTC 隔离沙箱。

| 章节 | 标题 | 状态 | 核心收获 |
| :---: | :--- | :---: | :--- |
| 6.1 | [Agent Skills 渐进式披露：分层优先级、`SKILL.md` 与 `ctx.skills`](/stages/stage-06/01-agent-skills-progressive-disclosure) | ✅ | Scope + Rank 优先级、kebab-case 校验与紧凑目录保护 KV Cache |
| 6.2 | [MCP（Model Context Protocol）协议原理与零依赖 Stdio 桥接器](/stages/stage-06/02-mcp-protocol-and-stdio-bridge) | ✅ | 手写三步握手、并发 `id` 关联与 `ctx.effect()` 断连注销 |
| 6.3 | [PTC（Programmatic Tool Calling）：用代码一次性编排 N 次工具调用](/stages/stage-06/03-ptc-programmatic-tool-calling) | ✅ | 无原型 `node:vm`、跨 Realm 无损 JSON 校验与双层超时控制 |
| 6.4 | [能力组合与安全边界：绝不让 Skills / MCP / PTC 击穿 Stage 4 防线](/stages/stage-06/04-sandbox-boundaries-and-capability-composition) | ✅ | 所有扩展统一回流 `ctx.tools.executeBatch()` 单一咽喉 |
| 6.5 | [大作业实战：从零构建『DSH-Ext Workbench』](/stages/stage-06/05-capstone-dsh-ext-workbench) | ✅ | 零省略组装 8 个核心源文件与 5 组 Vitest 自动化测试 |

---

## 阶段 7：长时自主与多智能体 · Compaction / Goal / Subagents / Teams（✅ 已深度精写）

> **独立大作业项目**：`Mini Agent Team`（`stages/stage-07-teams-and-goals/`）—— 双触发配对平衡压缩、事件溯源 `Goal` CAS 续跑、最小权限子代理命名树与无环共享 DAG 任务板协作小队。

| 章节 | 标题 | 状态 | 核心收获 |
| :---: | :--- | :---: | :--- |
| 7.1 | [长时会话生存术：工具配对平衡压缩与 `CONTEXT_OVERFLOW` 原地恢复](/stages/stage-07/01-tool-pairing-compaction-and-overflow-recovery) | ✅ | 先剪枝后摘要、配对平衡切割与 `request-finish` 急救重试 |
| 7.2 | [同会话长期目标（Goal）：事件溯源状态机、`revision` CAS 与自主续跑](/stages/stage-07/02-goal-event-sourcing-and-turn-stopping) | ✅ | `declare module` 扩展事件、乐观锁 CAS 与 `maxGoalRounds` 刹车 |
| 7.3 | [子代理生命周期树：命名路径、`maxDepth` 防套娃与最小权限隔离](/stages/stage-07/03-subagent-tree-and-least-privilege) | ✅ | 树形命名、作用域裁剪、点对点消息与先子后父清理 |
| 7.4 | [Agent Teams：无环共享 DAG 任务板、CAS 认领与提示性写入范围](/stages/stage-07/04-agent-teams-dag-and-write-scopes) | ✅ | DFS 循环依赖检测、`deleted` 墓碑与 `writeScopeWarnings` 提示 |
| 7.5 | [大作业实战：从零构建『Mini Agent Team』](/stages/stage-07/05-capstone-mini-agent-team) | ✅ | 零省略完成 8 个源文件与三人小队自动修复 `calc.ts` 闭环 |

---

## 阶段 8：终极毕业设计 · Mini-DSH Studio 全栈 Web UI & Agent Evals（✅ 已深度精写）

> **终极毕业项目**：`Mini-DSH Studio`（`stages/stage-08-studio-and-evals/`）—— 16 插件统一宿主同时驱动 CLI 与暗黑 Web Studio，配备实时 `Session-Follow` SSE 推流与确定性 `Agent Evals` 轨迹回归榜单。

| 章节 | 标题 | 状态 | 核心收获 |
| :---: | :--- | :---: | :--- |
| 8.1 | [Profile / Bundle 纯插件化总装：让 CLI 与 Web 共用同一宿主](/stages/stage-08/01-profile-bundle-and-host-assembly) | ✅ | 统一 `StudioHost`、`profile` 分离与挂起审批队列抽象 |
| 8.2 | [`Session-Follow` 实时推流协议：持久事件、瞬态帧与断线无损追帧](/stages/stage-08/02-session-follow-and-live-streaming) | ✅ | 区分 `baseline`/`event`/`live-chunk` 与 `?afterSeq=N` 补帧 |
| 8.3 | [纯函数对话节点投影与暗黑 Web Studio 交互界面](/stages/stage-08/03-conversation-projection-and-studio-ui) | ✅ | `toolIndexByCallId` 双态折叠、思考链折叠与防 XSS 渲染 |
| 8.4 | [2026 工程闭环：Agent Evals 自动化轨迹评测与回归门禁](/stages/stage-08/04-agent-evals-and-trajectory-regression) | ✅ | 隔离沙箱硬断言、安全拦截校验与 Markdown 回归报告 |
| 8.5 | [终极毕业设计：从零构建『Mini-DSH Studio』](/stages/stage-08/05-capstone-mini-dsh-studio) | ✅ | 零省略交付 7 个源文件、常驻 Web UI 与统一 `mini-dsh` CLI |

---

## 每篇深度章节的统一编写标准

每一篇已精写章节严格包含以下 7 个模块：
1. **学习目标与痛点引入**：为什么非学这一章不可？不学它会在生产环境撞上什么灾难？
2. **第一性原理图解**：配自定义 SVG 架构图或 ASCII 时序图，彻底看透底层运行机制。
3. **反面踩坑案例对比**：直接写出新手最容易犯的错误代码 vs 正确工程解法。
4. **完整零省略源码**：所有示例与大作业源文件均通过 `pnpm docs:sync-code` 自动从真实通过测试的 `.ts` 文件无损同步到标准 Markdown 代码块中，**严禁 `// ...` 省略**，跟着教程从空白目录逐文件敲即可 100% 复现全部功能！
5. **官方源码对照解读**：直接定位到 `reference/deepseek-harness/` 的真实模块与设计权衡。
6. **动手实验与思考题**：边运行边验证，给出带引导的自测思考题。
7. **2026 前沿拓展实验室**：链接当下最新的 Agent 工程趋势，提供进阶探索挑战。
