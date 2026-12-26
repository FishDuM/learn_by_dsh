# 阶段 2：事件溯源会话日志（Session & Surface）

> [!TIP]
> **阶段 2 已全面升级为 5 讲书本级深度分卷 + 完整独立项目 `Session TimeMachine`（含本地 Web 可视化回放器）！**

请按顺序阅读全新精写正文：

1. **[2.1 告别 `messages.push()`：事件溯源与“模型可见即已记录”铁律](/stages/stage-02/01-event-sourcing-and-append-only)**
2. **[2.2 一条日志，两张视图：`SurfaceOp` 无损遮蔽与 `deriveMessages()` 纯函数投影](/stages/stage-02/02-surface-vs-transcript)**
3. **[2.3 JSONL 追加落盘、崩溃尾部修复与 `v0 → v1` 版本无损迁移](/stages/stage-02/03-jsonl-persistence-and-crash-recovery)**
4. **[2.4 平行宇宙：会话分叉（Fork）、`session/end-seed` 界碑与跨会话检索](/stages/stage-02/04-session-fork-and-search)**
5. **[2.5 大作业实战：从零构建『Session TimeMachine 时光机会话库 + Web 回放器』](/stages/stage-02/05-capstone-session-timemachine)**

## 快速运行

```bash
pnpm stage2:ex1       # 仅追加事件日志与纯函数派生历史
pnpm stage2:ex2       # Surface Replace 无损遮蔽
pnpm stage2:ex3       # JSONL 持久化与崩溃自动修复
pnpm stage2:ex4       # 精确 Fork 与 v0->v1 无损迁移
pnpm stage2:capstone  # 全链路演示
pnpm stage2:cli       # 交互式时光机终端
pnpm stage2:web       # 启动本地 Web 可视化回放器
pnpm test stages/stage-02-session-log
```
