# 阶段 7：长时自主与多智能体协作（Compaction + Goal + Subagents + Agent Teams）

> 详细图文教程请阅读：`docs/stages/stage-07/01-tool-pairing-compaction-and-overflow-recovery.md`

本阶段完整独立大作业项目：**`Mini Agent Team`** —— 包含双触发工具配对安全压缩、事件溯源 `Goal` CAS 续跑引擎、最小权限子代理命名树与无环 DAG 共享任务板！

```bash
pnpm stage7:ex1       # 工具配对平衡与 CONTEXT_OVERFLOW 原地恢复
pnpm stage7:ex2       # Goal 事件溯源 CAS 乐观锁与自主续跑
pnpm stage7:ex3       # 子代理命名树、maxDepth 与 ToolRestriction
pnpm stage7:ex4       # Agent Teams DAG 环检测与 writeScopes 重叠提示
pnpm stage7:capstone  # 三人研发小队修复 calc.ts 全链路演示
pnpm stage7:cli       # 启动交互式团队管理控制台
pnpm test stages/stage-07-teams-and-goals
```
