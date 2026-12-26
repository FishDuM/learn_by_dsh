# Learn Agent with DSH：从零构建 2026 生产级 AI Agent（9 阶段深度开源书）

[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![VitePress Docs](https://img.shields.io/badge/Docs-VitePress-646CFF?logo=vite&logoColor=white)](docs/index.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> **以 DeepSeek 官方开源项目 [`deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) 为蓝本，纯 TypeScript 自底向上精写的 9 阶段 AI Agent 深度学习书。**
>
> 从 **Token / SSE 字节流 / KV Cache 经济学 / Function Calling** 零基础起步，亲手打造 **Cordis 插件微内核、事件溯源会话日志、多模型流式网关、受守卫工具流水线、Context Engineering、Skills/MCP/PTC、Agent Teams** 直至全栈 **Mini-DSH Studio**！

---

## ✨ 本书特色

- **🔬 第一性原理深度拆解**：拒绝浮于表面的“调包 while 循环”教程！每篇精写章节涵盖底层图解、反面踩坑对比、关键源码逐行剖析、官方 `dsh` 源码对照、思考题与 **2026 前沿拓展实验室**。
- **🏗️ 每阶段都是完整独立项目**：告别玩具 Demo！例如阶段 0 做出带 Prefix Cache 成本分析与 Markdown 导出的 **`dsh-chat-cli`**，阶段 1 做出带依赖诊断、令牌桶限流与配置热重载（HMR）的 **`mini-cordis-engine`**。
- **🧪 零门槛、零 API Key 离线可全跑通**：内置高保真离线流式模拟器与全套 **9 套 / 44 个 Vitest 自动化验收测试**；传入 `DEEPSEEK_API_KEY` 即可一键直连真实 DeepSeek API！
- **🖼️ 图文并茂 + VitePress 在线书站**：内置 **19 张定制高清 SVG 架构/流程图**，并附带 GitHub Actions 自动测试、45 章质量门禁校验与 GitHub Pages 自动发布流水线。

---

## 🗺️ 全书 9 阶段（0～8）全景架构图

![9 阶段 2026 生产级 AI Agent 全景架构图](docs/public/images/overview-architecture.svg)

| 阶段 | 主题 | 状态 | 核心文档入口 | 独立大作业项目 |
| :---: | :--- | :---: | :--- | :--- |
| **0** | **LLM 底层与上下文经济学**（5 讲） | ✅ 已精写 | [0.1 从零看懂 LLM](docs/stages/stage-00/01-how-llm-works.md) | **`dsh-chat-cli`**：原生 SSE 流式终端助手 + KV-Cache 成本分析器 + Markdown 导出 |
| **1** | **万物皆插件 · Cordis 微内核**（5 讲） | ✅ 已精写 | [1.1 为什么万物皆插件](docs/stages/stage-01/01-why-everything-is-a-plugin.md) | **`mini-cordis-engine`**：可热插拔自动化宿主引擎（命令总线+审计+限流+HMR） |
| **2** | **事件溯源会话日志**（5 讲） | ✅ 已精写 | [2.1 事件溯源](docs/stages/stage-02/01-event-sourcing-and-append-only.md) | **`Session TimeMachine`**：JSONL 崩溃修复 + 迁移 + Web 回放器 |
| **3** | **多模型流式网关与弹性**（5 讲） | ✅ 已精写 | [3.1 流式协议](docs/stages/stage-03/01-stream-chunk-protocol.md) | **`Mini LLM Gateway`**：OpenAI SSE 网关 + 熔断/Failover + 观测台 |
| **4** | **受守卫工具流水线与 Spill**（5 讲） | ✅ 已精写 | [4.1 Tool Schema DSL](docs/stages/stage-04/01-tool-schema-and-validation.md) | **`Guarded Workspace Runner`**：审批 + 单调守卫 + 并发屏障 + Spill 溢写 |
| **5** | **Context Engineering 与 ReAct 循环**（5 讲） | ✅ 已精写 | [5.1 Context Engineering](docs/stages/stage-05/01-context-engineering-and-prompt-assembly.md) | **`Mini-Claude-Code`**：CLI 编程助手（自动定位修复 Bug + 实时 `steer` 纠偏） |
| **6** | **前沿生态：Skills / MCP / PTC**（5 讲） | ✅ 已精写 | [6.1 Skills 渐进式披露](docs/stages/stage-06/01-agent-skills-progressive-disclosure.md) | **`DSH-Ext Workbench`**：Skills + 真实 stdio MCP + `node:vm` PTC 沙箱 |
| **7** | **长时自主：Goal 与 Agent Teams**（5 讲） | ✅ 已精写 | [7.1 配对平衡压缩](docs/stages/stage-07/01-tool-pairing-compaction-and-overflow-recovery.md) | **`Mini Agent Team`**：双触发压缩 + Goal CAS 续跑 + 无环 DAG 小队 |
| **8** | **全栈 Studio 与 Agent Evals**（5 讲） | ✅ 已精写 | [8.1 Profile 统一宿主](docs/stages/stage-08/01-profile-bundle-and-host-assembly.md) | **`Mini-DSH Studio`**：实时 SSE Web UI + 统一 CLI + 轨迹评测榜单 |

> 完整 45 讲分卷路线与章节标准，见 [docs/guide/roadmap.md](docs/guide/roadmap.md)。

---

## 🚀 3 分钟快速开始

```bash
# 1. 安装依赖并运行类型检查 + 全部 9 套 / 44 个单元测试
pnpm install
pnpm typecheck && pnpm test

# 2. 本地启动 VitePress 在线图文书站（http://localhost:5173）
pnpm docs:dev

# 3. 体验阶段 0 完整项目：dsh-chat-cli（零 API Key 离线可用！）
pnpm stage0:capstone
pnpm stage0:cli
# 或直连真实 DeepSeek API：
DEEPSEEK_API_KEY=sk-你的密钥 pnpm stage0:cli

# 4. 体验阶段 1 完整项目：mini-cordis-engine 可热插拔宿主引擎
pnpm stage1:capstone
pnpm stage1:cli

# 5. 一键拉取官方 deepseek-harness 源码对照学习（不污染 Git 提交）
bash scripts/fetch-dsh.sh
```

---

## 🌐 一键发布在线文档到 GitHub Pages

推送到你的 GitHub 仓库后，在 **Settings → Pages → Build and deployment → Source** 中选择 **GitHub Actions**，内置的 `.github/workflows/deploy-docs.yml` 即可自动构建并发布你的专属在线文档站点！

## 📄 开源协议

基于 [MIT License](LICENSE) 开源 · 致敬 [DeepSeek Harness (`deepseek-ai/deepseek-harness`)](https://github.com/deepseek-ai/deepseek-harness) 与 [Cordis](https://github.com/cordiverse/cordis)。
