# 零基础入门与环境准备

欢迎来到 **《从大一新生到精通 LLM 与 Agent：从零手写完整 DeepSeek Harness (`dsh`)》**。

这是一套真正面向零基础读者的 **五部曲** TypeScript 工程实战书：你不需要提前学过后端、操作系统、计算机网络或深度学习。我们会从终端、`PID/PGID`、HTTP/SSE 和空目录 `mkdir my-dsh` 起步，先带你掀开 DeepSeek-V3 / R1 / V3.2 的底层原理与训练/微调/GRPO 强化学习，再手把手造出全部 **12 个核心 `dsh` 子系统**，最后在 **阶段 12** 把它们焊成一台端到端活链路 `my-dsh` 并写出全栈第三方插件。

## 开始前你需要准备什么

1. **Node.js 20+** 与 **pnpm**（推荐 Node 22 LTS 或更高版本）；
2. **Git**（阶段 10 的 `git worktree` 实验会真实调用 `git`）；
3. **任意趁手的编辑器**（推荐 VS Code / Cursor / WebStorm）。

> [!NOTE]
> 全书所有示例代码、大模型数值实验室、13 个独立大作业和 14 套自动化测试都内置离线模拟器或确定性随机种子，**零 API Key 也能 100% 跑通**。当你填入 `DEEPSEEK_API_KEY` 后，即可无缝直连真实 DeepSeek 模型。

## 第一步：安装依赖并验证全部 14 套测试

```bash
# 1. 检查运行时版本
node -v
pnpm -v

# 2. 安装开发依赖（TypeScript / tsx / Vitest / VitePress）
pnpm install

# 3. 跑通严格类型检查 + 全部 14 套验收测试（LLM 实验室 + 阶段 0～12）
pnpm typecheck && pnpm test
```

## 第二步：体验大模型数值实验、`starter/` 练习与终极 `dsh`

```bash
# 跑通大模型原理、BPE/FP8/MTP、SFT/LoRA/DPO、GRPO/RLVR 四合一实验
pnpm llm:capstone

# 运行某阶段的红绿 TDD（测试驱动开发：先跑红灯再填空实现）练习
pnpm test:starter stages/stage-01-plugin-kernel/starter

# 启动阶段 12 的终极总装 dsh，查看多层叠加配置树
pnpm dsh --profile web --dump-config

# 启动阶段 12 端到端全链路演示（含 Stage 10 工具、Gzip 持久化与代码审查插件）
pnpm stage12:capstone
```

## 第三步：本地打开在线图文书站

```bash
pnpm docs:dev
```

打开浏览器访问 `http://localhost:5173`，支持中文全文搜索、浅色暖纸 / 深色护眼双模式与手机端舒适长文阅读。

## 第四步（可选）：接入真实 DeepSeek API Key

```bash
cp .env.example .env
# 在 .env 中填入 DEEPSEEK_API_KEY（切勿把真实 Key 提交到 Git）

DEEPSEEK_API_KEY=sk-你的密钥 pnpm dsh --prompt "帮我检查当前目录的 TypeScript 代码"
```

## 推荐学习顺序（五部曲）

1. **第一部：新生起步室（4 篇）**：从 [终端、文件系统与操作系统进程](/guide/freshman-camp/01-terminal-files-and-processes) 开始，打牢进程、网络、Git 与异步/崩溃安全常识；
2. **第二部：TypeScript 实战前置课（4 篇）**：读完 [现代 JS 与 TS 基础语法](/guide/ts-primer/01-modern-js-and-ts-basics) 到读码翻译表；
3. **第三部：大模型原理、训练、微调与强化学习（5 篇）**：读完 [Transformer、MLA、DeepSeekMoE 与 DSA](/llm-mastery/01-transformer-attention-mla-moe-dsa) 到 [LLM Training Lab 大作业](/llm-mastery/05-capstone-llm-training-lab)；
4. **第四部：从零手写完整 `dsh`（阶段 0 ～ 阶段 11）**：每讲先跑 `pnpm stageX:exN`，每阶段结尾用 `starter/` 红绿练习把核心引擎敲进脑子里；
5. **第五部：终极总装与插件扩展实战（阶段 12）**：在 [12 层统一宿主总装](/stages/stage-12/01-unified-twelve-layer-assembly) 里把整台 `my-dsh` 焊成活车，并亲手写出横跨 6 大扩展点的第三方插件。
