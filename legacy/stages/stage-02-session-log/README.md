# 阶段 2：事件溯源会话日志（Session & Surface）

> 详细图文教程请阅读：`docs/stages/stage-02-session-log.md`

## 本阶段目标

掌握 DeepSeek Harness “模型可见即已记录”的设计哲学，实现仅追加会话日志、纯函数历史派生、Surface 替换遮蔽、会话 Fork 与 JSONL 崩溃恢复。

## 运行示例代码

```bash
pnpm stage2:ex1   # 仅追加事件日志与纯函数派生历史
pnpm stage2:ex2   # Surface Replace：不删日志的无损上下文替换
pnpm stage2:ex3   # JSONL 持久化与崩溃重启自动修复
```

## 大作业任务：实现 `Session` + `JsonlSessionStore`

参考实现位于 `capstone/session-engine.ts`，演示入口位于 `capstone/demo.ts`。

### 验收标准

- [ ] 事件 `seq` 单调递增，payload 经过 JSON 无损校验与深冻结
- [ ] `deriveMessages()` 与 `transcript()` 严格分离（替换只影响模型视图，不丢人类记录）
- [ ] `fork(childId, upToSeq?)` 继承前缀并追加 `session/end-seed` 边界标记
- [ ] `JsonlSessionStore.open()` 能检测未闭合的 `turn/start` 并自动修复为 `interrupted`
- [ ] 运行 `pnpm stage2:capstone` 和 `pnpm test stages/stage-02-session-log` 全部通过
