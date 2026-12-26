# 阶段 8：终极毕业设计（Mini-DSH Studio 全栈 Web UI & Agent Evals）

> 详细图文教程请阅读：`docs/stages/stage-08/01-profile-bundle-and-host-assembly.md`

本阶段完整独立大作业项目：**`Mini-DSH Studio`** —— 将阶段 1～7 全部能力纯插件化总装到同一个 `StudioHost` 宿主中，同时驱动交互式 CLI 与零依赖 Web Studio（实时 SSE `Session-Follow`、思考链折叠、审批弹窗、Fork），并配套确定性 **`Agent Evals`** 轨迹回归评测套件！

```bash
pnpm stage8:ex1       # Profile/Bundle 纯插件化总装演示
pnpm stage8:ex2       # Session-Follow SSE 推流与 afterSeq 断线补帧
pnpm stage8:ex3       # ConversationProjector 持久事件与 live-chunk 合并
pnpm stage8:ex4       # Agent Evals 自动化评测与 Markdown 报告
pnpm stage8:capstone  # 全栈 Web Studio + 4 用例 Evals 回归演示
pnpm stage8:web       # 启动常驻 Web Studio (http://127.0.0.1:4310)
pnpm mini-dsh         # 启动统一 mini-dsh CLI 终端
pnpm test stages/stage-08-studio-and-evals
```
