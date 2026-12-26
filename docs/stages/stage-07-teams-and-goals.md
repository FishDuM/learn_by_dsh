# 阶段 7：长时自主与多智能体协作（Compaction + Goal + Subagents + Agent Teams）

> [!TIP]
> **阶段 7 已全面升级为 5 讲书本级深度分卷 + 完整独立项目 `Mini Agent Team`（双触发工具配对安全压缩 + 事件溯源 Goal CAS 续跑 + 最小权限子代理命名树 + 无环 DAG 共享任务板）！**

请按顺序阅读全新精写正文：

1. **[7.1 长时会话生存术：工具配对平衡压缩与 `CONTEXT_OVERFLOW` 原地恢复](/stages/stage-07/01-tool-pairing-compaction-and-overflow-recovery)**
2. **[7.2 同会话长期目标（Goal）：事件溯源状态机、`revision` CAS 与自主续跑](/stages/stage-07/02-goal-event-sourcing-and-turn-stopping)**
3. **[7.3 子代理生命周期树：命名路径、`maxDepth` 防套娃与最小权限隔离](/stages/stage-07/03-subagent-tree-and-least-privilege)**
4. **[7.4 Agent Teams：无环共享 DAG 任务板、CAS 认领与提示性写入范围](/stages/stage-07/04-agent-teams-dag-and-write-scopes)**
5. **[7.5 阶段 7 大作业实战：从零构建『Mini Agent Team』](/stages/stage-07/05-capstone-mini-agent-team)**

## 快速运行

```bash
pnpm stage7:ex1       # 工具配对平衡与旧工具结果剪枝实验
pnpm stage7:ex2       # Goal CAS 乐观锁与 turn-stopping 续跑
pnpm stage7:ex3       # 子代理命名树、maxDepth 与 ToolRestriction
pnpm stage7:ex4       # Agent Teams DAG 环检测与 writeScopes 重叠提示
pnpm stage7:capstone  # 三人研发小队修复 calc.ts 全链路演示
pnpm stage7:cli       # 启动交互式团队管理控制台
pnpm test stages/stage-07-teams-and-goals
```
