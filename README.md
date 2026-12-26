# 从大一新生到精通 LLM 与 Agent：从零手写完整 DeepSeek Harness (`dsh`)

一套面向计算机新生的**五部曲**纯 TypeScript 工程实战书：零 GPU、零 API Key、零外部黑盒框架依赖。从终端、`PID/PGID` 和 HTTP/SSE 起步，深入 DeepSeek-V2/V3/R1/NSA/V3.2 大模型原理、预训练、微调与 GRPO 强化学习，逐层构建 12 个生产级 `dsh` 子系统，最终在阶段 12 总装出一台完整活链路 `my-dsh` 并亲手开发零改内核的全栈第三方插件。

## 五部曲结构

1. **第一部：新生起步室**（`docs/guide/freshman-camp/`）— 4 篇计算机底层地基（进程与管道、HTTP/SSE/加密、工作区/Git/排错、事件循环与崩溃原子写）。
2. **第二部：TypeScript 实战前置课**（`docs/guide/ts-primer/`）— 4 篇只教本书高频写法的前置课。
3. **第三部：大模型原理、训练、微调与强化学习**（`docs/llm-mastery/` + `stages/llm-training-lab/`）— 纯 TS 跑通 Attention/MLA/MoE/DSA、BPE/FP8/MTP、SFT/LoRA/DPO、PPO/GRPO/RLVR 与 R1 蒸馏。
4. **第四部：从零手写 12 个 `dsh` 核心子系统**（`docs/stages/stage-00..11/` + `stages/stage-00..11/`）— 插件微内核、事件溯源与压缩代际、流式网关、守卫工具链、ReAct 循环、Skills/MCP/PTC/ACP、压缩/Goal/Teams、OS 沙箱/终端/LSP/Worktree、Cron/Webhook 与 Typert RPC。
5. **第五部：终极总装与插件扩展实战**（`docs/stages/stage-12/` + `stages/stage-12-unified-dsh-and-extensions/`）— 30 个核心服务统一装入单一 `MiniContext` 宿主，跑通活链路 Web Studio，并实现横跨 6 大扩展点的第三方代码审查插件。

## 快速开始

```bash
pnpm install
pnpm typecheck && pnpm test

# 跑通大模型原理与 RL 数值实验室
pnpm llm:capstone

# 跑通阶段 12 完整总装 dsh（含 Stage 10 工具、gzip 持久化、代码审查插件）
pnpm stage12:capstone

# 打印配置树或启动带代码审查插件的 Web Studio
pnpm dsh --profile web --dump-config
pnpm dsh --web --with-review-plugin

# 本地阅读在线图文书站
pnpm docs:dev
```

### 可选：接入真实 DeepSeek API Key

```bash
DEEPSEEK_API_KEY=sk-你的密钥 pnpm dsh --prompt "帮我检查当前目录的 TypeScript 代码"
```

## 练习方式：`starter/` 红绿 TDD

14 个代码模块（`llm-training-lab` 与 `stage-00`～`stage-12`）均配有完整类型与 `TODO` 提示的 `starter/` 骨架：

```bash
pnpm test:starter stages/llm-training-lab/starter
pnpm test:starter stages/stage-12-unified-dsh-and-extensions/starter
```

## License

MIT
