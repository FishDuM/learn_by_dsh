# 阶段 5：提示词组装与 ReAct 智能体循环（Agent Loop）

> [!TIP]
> **阶段 5 已全面升级为 5 讲书本级深度分卷 + 完整独立项目 `Mini-Claude-Code`（KV-Cache 友好提示词 + 双队列收件箱 + Turn/Step 引擎 + 自主修复代码 Bug CLI）！**

请按顺序阅读全新精写正文：

1. **[5.1 Context Engineering：静态 `PromptSection`、动态 `PromptContext` 与作用域覆盖](/stages/stage-05/01-context-engineering-and-prompt-assembly)**
2. **[5.2 异步收件箱状态机：`followup`、`steer` 与 `inject` 三种投递语义](/stages/stage-05/02-inbox-state-machine)**
3. **[5.3 Turn 与 Step 双层状态机：完整拆解 ReAct 自主驱动循环](/stages/stage-05/03-turn-step-react-lifecycle)**
4. **[5.4 优雅取消、`agent/request-finish` 原地重试与 `turn-stopping` 自动续跑](/stages/stage-05/04-cancellation-and-turn-stopping)**
5. **[5.5 阶段 5 大作业实战：从零构建『Mini-Claude-Code』](/stages/stage-05/05-capstone-mini-claude-code)**

## 快速运行

```bash
pnpm stage5:ex1       # 静态段落与动态上下文分离组装
pnpm stage5:ex2       # followup / steer / inject 收件箱异步实验
pnpm stage5:ex3       # 极简多步 ReAct 循环
pnpm stage5:ex4       # agent/request-finish 原地重试与取消前缀保全
pnpm stage5:capstone  # 自动定位并修复沙箱 Bug 全链路演示
pnpm stage5:cli       # 启动交互式 Mini-Claude-Code 编程助手
pnpm test stages/stage-05-agent-loop
```
