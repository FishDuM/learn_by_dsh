# 阶段 6：2026 前沿能力生态（Skills + MCP + PTC）

> [!TIP]
> **阶段 6 已全面升级为 5 讲书本级深度分卷 + 完整独立项目 `DSH-Ext Workbench`（Agent Skills 渐进式披露 + 零依赖 MCP JSON-RPC stdio 桥接 + `node:vm` PTC 隔离沙箱）！**

请按顺序阅读全新精写正文：

1. **[6.1 Agent Skills 渐进式披露：分层优先级、`SKILL.md` 与 `ctx.skills`](/stages/stage-06/01-agent-skills-progressive-disclosure)**
2. **[6.2 MCP（Model Context Protocol）协议原理与零依赖 Stdio 桥接器](/stages/stage-06/02-mcp-protocol-and-stdio-bridge)**
3. **[6.3 PTC（Programmatic Tool Calling）：用代码一次性编排 N 次工具调用](/stages/stage-06/03-ptc-programmatic-tool-calling)**
4. **[6.4 能力组合与安全边界：绝不让 Skills / MCP / PTC 击穿 Stage 4 防线](/stages/stage-06/04-sandbox-boundaries-and-capability-composition)**
5. **[6.5 阶段 6 大作业实战：从零构建『DSH-Ext Workbench』](/stages/stage-06/05-capstone-dsh-ext-workbench)**

## 快速运行

```bash
pnpm stage6:ex1       # Skills frontmatter、优先级与渐进式披露
pnpm stage6:ex2       # 真实 stdio MCP 子进程 JSON-RPC 2.0 握手
pnpm stage6:ex3       # node:vm PTC 隔离沙箱、超时与无损 JSON 边界
pnpm stage6:ex4       # PTC 工具绑定回流 Stage 4 单调安全守卫
pnpm stage6:capstone  # 全链路生态协同演示
pnpm stage6:cli       # 启动交互式 DSH-Ext Workbench 终端
pnpm test stages/stage-06-skills-mcp-ptc
```
