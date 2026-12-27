# 阶段 6：2026 前沿能力生态（Skills + MCP + PTC）

> 详细图文教程请阅读：`docs/stages/stage-06/01-agent-skills-progressive-disclosure.md`

本阶段完整独立大作业项目：**`DSH-Ext Workbench`** —— 在阶段 1～5 底座之上，以纯插件方式接入 **Agent Skills 渐进式披露**、**零依赖 MCP JSON-RPC 2.0 桥接器** 与 **`node:vm` PTC 程序化工具调用沙箱**。

```bash
pnpm stage6:ex1       # Skills frontmatter 解析、优先级与渐进式披露
pnpm stage6:ex2       # 真实 stdio MCP 子进程 JSON-RPC 2.0 握手与调用
pnpm stage6:ex3       # node:vm PTC 沙箱、输出捕获、超时与无损 JSON 边界
pnpm stage6:ex4       # PTC 工具绑定回流 Stage 4 单调安全守卫
pnpm stage6:capstone  # DSH-Ext Workbench 全链路端到端演示
pnpm stage6:cli       # 启动交互式扩展工作台终端
pnpm test stages/stage-06-skills-mcp-ptc
```
