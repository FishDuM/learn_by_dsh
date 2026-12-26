# 阶段 5：提示词组装与 ReAct 智能体循环（Agent Loop）

> 详细图文教程请阅读：`docs/stages/stage-05-agent-loop.md`

## 本阶段目标

把前四个阶段拼装成真正会“自主思考 -> 调用工具 -> 观察结果 -> 循环迭代”的 AI Agent 核心驱动器，同时学会 DeepSeek Harness 的 KV Cache 保护设计与 `followup`/`steer`/`inject`/`cancel` 状态机。

## 运行示例代码

```bash
pnpm stage5:ex1   # KV Cache 友好的系统提示词段落与动态上下文组装
pnpm stage5:ex2   # 收件箱语义对比：followup / steer / inject
pnpm stage5:ex3   # 极简 ReAct 多步循环演示
```

## 大作业任务：实现 `SystemPromptService` + `AgentLoopService`

参考实现位于 `capstone/system-prompt.ts` 与 `capstone/agent-loop.ts`，演示入口位于 `capstone/demo.ts`。

### 验收标准

- [ ] `SystemPromptService` 支持按 `order` 排序、`{{var}}` 插值、子作用域覆盖，并将动态上下文与静态 System Prompt 分离
- [ ] `MiniAgent` 支持 `followup()`、`steer()`、`inject()`、`cancel()`、`whenIdle()`
- [ ] 完整实现 `turn/start -> pre-step -> step/start -> llm/stream -> request-finish -> tool batch -> step/end -> turn-stopping -> turn/end`
- [ ] 取消流式输出时以 `interrupted: true` 保留已送达文本前缀
- [ ] 运行 `pnpm stage5:capstone` 和 `pnpm test stages/stage-05-agent-loop` 全部通过
