---
layout: home

hero:
  name: "从零构建生产级 AI Agent"
  text: "以 DeepSeek Harness 为蓝本（9 阶段深度开源书）"
  tagline: "纯 TypeScript 从零讲透 LLM 底层、KV Cache 经济学、Cordis 微内核、事件溯源、安全工具流水线、Skills/MCP/PTC 与 Agent Teams · 每阶段配完整独立大作业项目与自动化测试"
  actions:
    - theme: brand
      text: 🧭 从阶段 0 零基础开始
      link: /stages/stage-00/01-how-llm-works
    - theme: alt
      text: 🗺️ 查看 9 阶段总大纲
      link: /guide/roadmap
    - theme: alt
      text: 📖 DSH 源码对照图谱
      link: /guide/dsh-source-map

features:
  - icon: 🔬
    title: 第一性原理，零基础真能学会
    details: 不跳过任何底层细节！从 Token、Prefill/Decode、SSE 字节流切包、KV Cache 前缀命中一直拆解到多智能体协作，拒绝浮于表面的“调包教程”。
  - icon: 🏗️
    title: 每阶段都是完整可交付的独立项目
    details: 告别玩具 Demo！阶段 0 做出带成本分析仪表的 DeepSeek 终端助手；阶段 1 做出支持依赖诊断、限流与配置热重载的插件宿主引擎。
  - icon: ⚡
    title: 紧扣 2026 最新 Agent 工程范式
    details: 覆盖原生推理模型、Prefix Caching 经济学、Context Engineering、Spill 大输出溢写、Agent Skills、MCP、PTC 程序化工具调用与 Agent Teams。
  - icon: 🧪
    title: 零 API Key 离线可跑 + 全量测试验收
    details: 内置高保真离线流式模拟器与全套 Vitest 单元测试；配置 DEEPSEEK_API_KEY 即可一键直连真实 DeepSeek API 实战体验。
---

## 🗺️ 全书 9 阶段（0～8）全景架构图

![9 阶段 2026 生产级 AI Agent 全景架构图](/images/overview-architecture.svg)

## 📚 当前连载进度总览

| 阶段 | 主题 | 状态 | 本阶段完整独立大作业项目 |
| :---: | :--- | :---: | :--- |
| **[阶段 0](/stages/stage-00/01-how-llm-works)** | **LLM 底层与上下文经济学**（5 讲） | ✅ 已深度精写 | `dsh-chat-cli`：流式终端助手 + KV-Cache 成本分析器 + Markdown 导出 |
| **[阶段 1](/stages/stage-01/01-why-everything-is-a-plugin)** | **万物皆插件 · Cordis 微内核**（5 讲） | ✅ 已深度精写 | `mini-cordis-engine`：可热插拔自动化宿主引擎（命令总线+审计+限流+热重载） |
| **[阶段 2](/stages/stage-02/01-event-sourcing-and-append-only)** | **事件溯源会话日志**（5 讲） | ✅ 已深度精写 | `Session TimeMachine`：JSONL 时光机会话库 + 迁移 + Web 回放器 |
| **[阶段 3](/stages/stage-03/01-stream-chunk-protocol)** | **多模型流式网关与弹性**（5 讲） | ✅ 已深度精写 | `Mini LLM Gateway`：OpenAI SSE 代理网关 + 熔断/Failover + 观测台 |
| **[阶段 4](/stages/stage-04/01-tool-schema-and-validation)** | **受守卫工具流水线与 Spill**（5 讲） | ✅ 已深度精写 | `Guarded Workspace Runner`：审批弹窗 + 单调守卫 + 并发调度 + Spill 溢写 |
| **[阶段 5](/stages/stage-05/01-context-engineering-and-prompt-assembly)** | **Context Engineering 与 ReAct 循环**（5 讲） | ✅ 已深度精写 | `Mini-Claude-Code`：全功能 CLI 编程助手与实时 `steer` 纠偏 |
| **[阶段 6](/stages/stage-06/01-agent-skills-progressive-disclosure)** | **前沿生态：Skills / MCP / PTC**（5 讲） | ✅ 已深度精写 | `DSH-Ext Workbench`：渐进式技能 + Stdio MCP + PTC 隔离沙箱 |
| **[阶段 7](/stages/stage-07/01-tool-pairing-compaction-and-overflow-recovery)** | **长时自主：Goal 与 Agent Teams**（5 讲） | ✅ 已深度精写 | `Mini Agent Team`：双触发压缩 + Goal 续跑 + 共享 DAG 协作小队 |
| **[阶段 8](/stages/stage-08/01-profile-bundle-and-host-assembly)** | **全栈 Studio 与 Agent Evals**（5 讲） | ✅ 已深度精写 | `Mini-DSH Studio`：实时 SSE Web UI + 统一 CLI + 轨迹评测榜单 |

> 查看每阶段 5 讲完整章节目录与对应 `deepseek-harness` 源码映射，请前往 **[9 阶段百万字连载总路线图](/guide/roadmap)**。
