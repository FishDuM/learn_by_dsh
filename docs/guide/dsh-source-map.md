# DeepSeek Harness (`dsh`) 官方源码对照图谱

本页帮你把 **Mini-DSH 全书 9 个阶段（0～8）** 与 **`reference/deepseek-harness/` 真实官方源码** 一一对齐。当你完成某一阶段的大作业后，强烈建议打开对应的官方源码目录深入对照阅读！

## 核心子系统对照表

| 教程阶段 | Mini-DSH 核心文件 | 官方 `deepseek-harness` 对应源码路径 | 官方中文架构文档 |
| :--- | :--- | :--- | :--- |
| **阶段 0：LLM 底层** | `stages/stage-00-llm-foundations/capstone/{sse-client,cost-analyzer}.ts` | `packages/llm/llm-deepseek/` | `docs/subsystems/llm-streaming.zh.md` |
| **阶段 1：微内核** | `stages/stage-01-plugin-kernel/capstone/mini-cordis.ts` | `vendor/cordis/` | `docs/cordis-primer.zh.md` |
| **阶段 2：会话日志** | `stages/stage-02-session-log/capstone/session-engine.ts` | `packages/core/session/src/{types,session,surface,fork,repair}.ts` | `docs/subsystems/session.zh.md` |
| **阶段 3：LLM 协议** | `stages/stage-03-llm-streaming/capstone/{llm-runtime,circuit-breaker,quota-meter}.ts` | `packages/llm/llm/src/{types,assembler,index}.ts`<br>`packages/llm/llm-retry/` | `docs/subsystems/llm-streaming.zh.md` |
| **阶段 4：工具流水线** | `stages/stage-04-tool-pipeline/capstone/{tool-pipeline,spill-store,approval-policy,workspace-tools}.ts` | `packages/core/tools/src/{schema,pipeline,batch,registry}.ts`<br>`packages/spill/spill/src/types.ts` | `docs/tool-execution-pipeline.zh.md`<br>`docs/subsystems/tools.zh.md`<br>`docs/subsystems/spill.zh.md` |
| **阶段 5：核心循环** | `stages/stage-05-agent-loop/capstone/{system-prompt,agent-loop}.ts` | `packages/core/system-prompt/src/index.ts`<br>`packages/core/agent-loop/src/{agent,inbox,runtime-context}.ts` | `docs/agent-lifecycle.zh.md`<br>`docs/subsystems/core.zh.md` |
| **阶段 6：生态扩展** | `stages/stage-06-skills-mcp-ptc/capstone/{skills-registry,mcp-bridge,ptc-runtime}.ts` | `packages/skill/skill/src/index.ts`<br>`packages/ptc-runtime/ptc-runtime/src/types.ts` | `docs/subsystems/skills.zh.md`<br>`docs/subsystems/ptc-runtime.zh.md` |
| **阶段 7：长时与团队** | `stages/stage-07-teams-and-goals/capstone/{compaction,goal-engine,subagent,agent-team}.ts` | `packages/compaction/compaction-basic/`<br>`packages/goal/goal/`<br>`packages/subagent/subagent/`<br>`packages/team/agent-team/` | `docs/subsystems/compaction.zh.md`<br>`docs/subsystems/goal.zh.md`<br>`docs/subsystems/subagent.zh.md`<br>`docs/subsystems/agent-team.zh.md` |
| **阶段 8：Studio 与评测** | `stages/stage-08-studio-and-evals/capstone/{conversation-projector,studio-host,studio-server,eval-harness}.ts` | `packages/api/session-controller/`<br>`packages/client/ui-conversation/` | `docs/subsystems/web-client.zh.md`<br>`docs/subsystems/conversation.zh.md`<br>`docs/testing.zh.md` |

## 读官方源码的三条“防劝退”建议

`deepseek-harness` 是一个包含 26,000+ 文件的大型 Monorepo（含 Web UI、Electron 桌面端、Python SDK、沙箱原生模块等）。建议遵循以下顺序：

1. **先看 `docs/architecture.zh.md` 与 `docs/agent-lifecycle.zh.md`**：只需 10 分钟就能掌握全盘骨架。
2. **只盯住 `packages/core/` 下的核心包**：`core/scope`、`core/session`、`core/system-prompt`、`core/tools`、`core/agent`、`core/agent-loop`。
3. **理解“抽象 vs 实现”分离**：在 `dsh` 中，任何扩展插件都只依赖抽象 Service Definition，而不直接依赖具体提供方实现，因此整个循环、网关、存储乃至前端视图都可以热替换！
