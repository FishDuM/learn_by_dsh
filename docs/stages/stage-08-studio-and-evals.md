# 阶段 8：终极毕业设计（Mini-DSH Studio 全栈 Web UI & Agent Evals）

> [!TIP]
> **阶段 8 已全面升级为 5 讲书本级深度分卷 + 终极毕业独立项目 `Mini-DSH Studio`（16 插件统一宿主 + 暗黑实时 SSE Web UI + 确定性 Agent Evals 轨迹回归计分榜）！**

请按顺序阅读全新精写正文：

1. **[8.1 Profile / Bundle 纯插件化总装：让 CLI 与 Web 共用同一宿主](/stages/stage-08/01-profile-bundle-and-host-assembly)**
2. **[8.2 `Session-Follow` 实时推流协议：持久事件、瞬态帧与断线无损追帧](/stages/stage-08/02-session-follow-and-live-streaming)**
3. **[8.3 纯函数对话节点投影与暗黑 Web Studio 交互界面](/stages/stage-08/03-conversation-projection-and-studio-ui)**
4. **[8.4 2026 工程闭环：Agent Evals 自动化轨迹评测与回归门禁](/stages/stage-08/04-agent-evals-and-trajectory-regression)**
5. **[8.5 终极毕业设计：从零构建『Mini-DSH Studio』（全栈 Web UI & Agent Evals）](/stages/stage-08/05-capstone-mini-dsh-studio)**

## 快速运行

```bash
pnpm stage8:ex1       # Profile/Bundle 纯插件化总装验证
pnpm stage8:ex2       # Session-Follow 与 afterSeq 断线补帧实验
pnpm stage8:ex3       # ConversationProjector 持久事件与 live-chunk 合并
pnpm stage8:ex4       # Agent Evals 轨迹评测与 Markdown 报告
pnpm stage8:capstone  # 全栈 Web Studio + 4 用例 Evals 回归演示
pnpm stage8:web       # 启动常驻 Web Studio (http://127.0.0.1:4310)
pnpm mini-dsh         # 启动统一 mini-dsh CLI 终端
pnpm test stages/stage-08-studio-and-evals
```
