# 全书五部曲总路线图：从大一新生到精通 LLM 与 Agent

全书由 **五大部分** 构成，总共包含 **4 篇新生起步课 + 4 篇 TypeScript 前置课 + 5 篇大模型原理/训练/微调/RL 精讲 + 13 个递进工程阶段（65 篇正文）+ 14 套 `starter/` 红绿 TDD 练习 + 14 个独立可运行项目**。每一部分都严格接住上一部分留下的问题，坡度平缓、环环相扣。

## 第一部：新生起步室（计算机零基础地基）

- **[1. 终端、文件系统与操作系统进程](/guide/freshman-camp/01-terminal-files-and-processes)**：终端常用命令、`PID/PGID`、环境变量、三根标准管道、退出码与沙箱直觉。
- **[2. 网络、HTTP、SSE 流式响应与加密常识](/guide/freshman-camp/02-network-http-sse-and-crypto)**：JSON/JSONL、端口 `0`、HTTP 状态码、SSE/NDJSON/RPC、UTF-8 跨包不乱码、SHA-256 与 HMAC `timingSafeEqual`。
- **[3. 搭建 `my-dsh` 工作区、Git 生存与看懂报错](/guide/freshman-camp/03-workspace-git-and-debugging)**：从空目录配置 `tsconfig.json`、双轨 Vitest、Git 快照与 `git worktree` 直觉、10 秒读懂报错。
- **[4. 事件循环、闭包回收与崩溃一致性](/guide/freshman-camp/04-event-loop-closures-and-crash-safety)**：单线程事件循环、`AbortSignal`、`Disposer` 清理函数与 `temp → fsync → rename` 原子写。

## 第二部：TypeScript 实战前置课（只学真正用得到的三成）

- **[TS 前置 1 ～ 4](/guide/ts-primer/01-modern-js-and-ts-basics)**：语法基础、可辨识联合与泛型、异步生成器与 Node 模块、真实 `dsh` 代码翻译表。

## 第三部：大模型原理、训练、微调与强化学习（`stages/llm-training-lab/`）

- **[1. Transformer 注意力、MLA、DeepSeekMoE 与 DSA](/llm-mastery/01-transformer-attention-mla-moe-dsa)**：基于 DeepSeek-V2/V3/NSA/V3.2 论文，亲手实现 Q/K/V 注意力、MLA 低秩压缩、Lightning Indexer 与无辅助损失 MoE 负载均衡。
- **[2. 预训练：BPE 分词、FP8 分块量化、DualPipe 与 MTP](/llm-mastery/02-pretraining-bpe-fp8-dualpipe-mtp)**：手写可逆 BPE、交叉熵/困惑度、MTP 多词元预测、FP8 分块量化误差对比与 Chinchilla 算力估算。
- **[3. 后训练：SFT、LoRA、QLoRA 与 DPO 偏好对齐](/llm-mastery/03-posttraining-sft-lora-dpo)**：助手掩码 SFT、冻结 `W₀` 的低秩 LoRA 更新、QLoRA 显存优化与成对 DPO 偏好优化。
- **[4. 强化学习：PPO、GRPO、RLVR、DeepSeek-R1 与 Agentic RL](/llm-mastery/04-rl-ppo-grpo-rlvr-r1-and-agentic-rl)**：去掉 Critic 的 GRPO、可验证奖励 RLVR、R1 四阶段流水线、知识蒸馏与 V3.2 工具调用思考。
- **[5. 大作业：LLM Training Lab](/llm-mastery/05-capstone-llm-training-lab)**：四合一数值实验室 + 6 个 `starter/` TDD 练习 + 无缝桥接阶段 0。

## 第四部：从零手写完整 `dsh` 核心子系统（阶段 0 ～ 阶段 11）

### 核心内核（阶段 0 ～ 阶段 5）

- **[阶段 0：LLM 底层与上下文成本](/stages/stage-00/01-how-llm-works)**：`dsh-chat-cli`（Token、SSE 字节流、KV Cache 块对齐、原生 Function Calling）。
- **[阶段 1：插件微内核与 Cordis](/stages/stage-01/01-why-everything-is-a-plugin)**：`mini-cordis-engine`（Context IoC、乱序 `inject`、能力 Seam、5 种事件模式、作用域树与 HMR）。
- **[阶段 2：事件溯源会话日志](/stages/stage-02/01-event-sourcing-and-append-only)**：`Session TimeMachine`（Append-Only、Surface Replace、JSONL 崩溃修复、Fork 与跨会话检索）。
- **[阶段 3：流式协议与多模型网关](/stages/stage-03/01-stream-chunk-protocol)**：`Mini LLM Gateway`（封闭联合 `StreamChunk`、`StreamAssembler`、退避重试、熔断与预算护栏）。
- **[阶段 4：工具流水线与安全边界](/stages/stage-04/01-tool-schema-and-validation)**：`Guarded Workspace Runner`（白名单校验、六步流水线、`y/a/n` 审批、并发安全池、Spill 与 Read-Before-Edit）。
- **[阶段 5：上下文组装与 ReAct 循环](/stages/stage-05/01-context-engineering-and-prompt-assembly)**：`Mini-Claude-Code`（静态/动态提示分离、收件箱状态机、Turn/Step 双层循环与取消保全）。

### 生态、长时自主与 Studio（阶段 6 ～ 阶段 8）

- **[阶段 6：Skills、MCP 与 PTC 沙箱](/stages/stage-06/01-agent-skills-progressive-disclosure)**：`DSH-Ext Workbench`（渐进式 Skills、MCP Stdio 子进程、`node:vm` PTC 隔离沙箱）。
- **[阶段 7：压缩、Goal 与 Agent Teams](/stages/stage-07/01-tool-pairing-compaction-and-overflow-recovery)**：`Mini Agent Team`（配对平衡压缩、Goal CAS 续跑、子代理树与无环 DAG 任务板）。
- **[阶段 8：Web Studio 与 Evals](/stages/stage-08/01-profile-bundle-and-host-assembly)**：`Mini-DSH Studio`（统一宿主原型、`Session-Follow` SSE 推流与轨迹回归评测）。

### 生产内核、OS 运行时与多端平台（阶段 9 ～ 阶段 11）

- **[阶段 9：YAML 配置树、压缩代际与协议扩展](/stages/stage-09/01-declarative-yaml-profile-and-hmr)**：`DSH Production Kernel`（YAML 分层配置、`SessionHandle` 写锁、gzip 代际与迁移链、投影缓存、Wire 2PC 水位）。
- **[阶段 10：OS 沙箱、持久终端、LSP 与 Worktree](/stages/stage-10/01-subprocess-seam-and-os-sandbox)**：`DSH Local Runtime`（`ctx.subprocess`、Seatbelt/bwrap 沙箱、Postmortem 0004 分类器、持久终端、TS LSP、内容寻址附件、`git worktree` 与 `PlanMode`）。
- **[阶段 11：全协议、Typert RPC 与多端平台](/stages/stage-11/01-mcp-streamable-http-acp-and-stateful-ptc)**：`Complete DSH Platform`（有状态 PTC、MCP Streamable HTTP、ACP 桥、Vixie Cron、HMAC Webhook、Typert RPC 网关、`ui-slots` 与独立双视图）。

## 第五部：终极总装与插件扩展实战（阶段 12）

- **[阶段 12：Unified `my-dsh` 总装与全栈插件开发](/stages/stage-12/01-unified-twelve-layer-assembly)**：把 Stage 1～11 共 30 个核心服务焊进**同一个 `MiniContext` 根宿主**，跑通“浏览器/CLI 输入 → AgentLoop → Stage 10 Shell/LSP/Plan → Stage 9 Gzip 落盘 → 独立双视图推送”的完整活链路；并手把手编写零内核改动的第三方代码审查插件 **`createCodeReviewPlugin()`**，一次性打通工具、提示词、投影、插槽、Typert Lookup、斜杠命令与 GitHub Webhook 六大扩展点。
