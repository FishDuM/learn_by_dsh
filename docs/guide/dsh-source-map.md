# 全书模块与架构图谱

下表汇总了本书 **大模型实验库 + 13 个工程阶段（0～12）** 的全部核心模块，方便你在阅读、练习与二次扩展时快速定位任意子系统的源码与章节。

| 模块 | 核心实现路径 | 交付的关键能力 | 对应章节入口 |
| :---: | :--- | :--- | :--- |
| **LLM** | `stages/llm-training-lab/capstone/` | `attention-mla-moe`、`pretrain-bpe-fp8`、`posttrain-sft-lora-dpo`、`rl-grpo-rlvr` | [LLM 1](/llm-mastery/01-transformer-attention-mla-moe-dsa) |
| **0** | `stages/stage-00-llm-foundations/capstone/` | `sse-client`、`cost-analyzer`、`session-markdown` | [0.1](/stages/stage-00/01-how-llm-works) |
| **1** | `stages/stage-01-plugin-kernel/capstone/` | `mini-cordis`、命令总线、限流、热重载插件 | [1.1](/stages/stage-01/01-why-everything-is-a-plugin) |
| **2** | `stages/stage-02-session-log/capstone/` | `session-engine`、`format-migration`、`search-index` | [2.1](/stages/stage-02/01-event-sourcing-and-append-only) |
| **3** | `stages/stage-03-llm-streaming/capstone/` | `llm-runtime`、`circuit-breaker`、`quota-meter`、`gateway-server` | [3.1](/stages/stage-03/01-stream-chunk-protocol) |
| **4** | `stages/stage-04-tool-pipeline/capstone/` | `tool-pipeline`、`spill-store`、`approval-policy`、`workspace-tools` | [4.1](/stages/stage-04/01-tool-schema-and-validation) |
| **5** | `stages/stage-05-agent-loop/capstone/` | `system-prompt`、`agent-loop`、`coding-agent` | [5.1](/stages/stage-05/01-context-engineering-and-prompt-assembly) |
| **6** | `stages/stage-06-skills-mcp-ptc/capstone/` | `skills-registry`、`mcp-bridge`、`ptc-runtime`、`workbench` | [6.1](/stages/stage-06/01-agent-skills-progressive-disclosure) |
| **7** | `stages/stage-07-teams-and-goals/capstone/` | `compaction`、`goal-engine`、`subagent`、`agent-team` | [7.1](/stages/stage-07/01-tool-pairing-compaction-and-overflow-recovery) |
| **8** | `stages/stage-08-studio-and-evals/capstone/` | `conversation-projector`、`studio-host`、`studio-server`、`eval-harness` | [8.1](/stages/stage-08/01-profile-bundle-and-host-assembly) |
| **9** | `stages/stage-09-boot-storage-and-wire/capstone/` | `config-loader`、`production-persistence`、`session-projections`、`wire-extensions` | [9.1](/stages/stage-09/01-declarative-yaml-profile-and-hmr) |
| **10** | `stages/stage-10-sandbox-runtime-and-coding-tools/capstone/` | `subprocess-and-sandbox`、`shell-and-terminals`、`lsp-and-attachments`、`worktrees-and-plan` | [10.1](/stages/stage-10/01-subprocess-seam-and-os-sandbox) |
| **11** | `stages/stage-11-protocols-and-multi-surface/capstone/` | `protocols-hub`、`automation-triggers`、`typert-gateway`、`dsh-platform` | [11.1](/stages/stage-11/01-mcp-streamable-http-acp-and-stateful-ptc) |
| **12** | `stages/stage-12-unified-dsh-and-extensions/capstone/` | `unified-runtime`（30 个核心服务总装 + Web Studio）、`plugins/code-review-plugin` | [12.1](/stages/stage-12/01-unified-twelve-layer-assembly) |

## 按横切主题快速查找

- **想查“大模型怎么通过 GRPO 学会深度思考与工具调用”**：先读 [LLM 1 注意力与 MLA/MoE](/llm-mastery/01-transformer-attention-mla-moe-dsa)，再读 [LLM 4 PPO/GRPO/RLVR 与 R1](/llm-mastery/04-rl-ppo-grpo-rlvr-r1-and-agentic-rl)。
- **想查“模型请求是怎么从事件日志还原的”**：先读 [2.2 Surface 遮蔽](/stages/stage-02/02-surface-vs-transcript)，再读 [9.2 压缩代际与 SessionHandle](/stages/stage-09/02-compressed-generations-and-handles) 和 [9.3 会话投影注册表](/stages/stage-09/03-session-projections-and-cache)。
- **想查“安全隔离和防止误判沙箱故障”**：先读 [新生起步 1 进程与管道](/guide/freshman-camp/01-terminal-files-and-processes)，再读 [4.2 六步受守卫流水线](/stages/stage-04/02-six-stage-guarded-pipeline) 和 [10.1 子进程 Seam 与 OS 进程沙箱](/stages/stage-10/01-subprocess-seam-and-os-sandbox)。
- **想查“怎么不改内核一行代码，给 `dsh` 写一个全栈第三方插件”**：直接读 [12.3 扩展点与插件契约](/stages/stage-12/03-extension-points-and-plugin-contracts) 和 [12.4 实战：代码审查插件](/stages/stage-12/04-building-fullstack-third-party-plugin)。
