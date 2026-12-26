# 零基础入门与环境准备

欢迎来到 **Learn Agent with DSH**！这是一套面向 **对 LLM / AI Agent 零基础的开发者** 编写的 2026 深度实战开源书，全程使用现代 **TypeScript**（与 DeepSeek 官方开源项目 [`deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness) 100% 同源）。

## 本书的 3 个核心承诺

1. **真正的零基础友好（从阶段 0 开始）**：不假设你懂 Token、BPE、SSE、KV Cache 或 Function Calling——我们先亲手拆开 HTTP 报文、做出带成本分析仪表的流式终端助手 `dsh-chat-cli`，再一步步搭建微内核、记忆引擎、工具流水线与多智能体系统。
2. **每个阶段都是完整独立的实战项目**：告别“50 行玩具脚本”，每一阶段都有清晰的目录结构、可交互产品入口、端到端演示和自动化验收测试。
3. **零 API Key 离线可全跑通**：所有示例代码、大作业与 Vitest 单元测试均内置高保真离线流式模拟器；填入 `DEEPSEEK_API_KEY` 即可一键直连真实 DeepSeek 大模型！

---

## 第一步：检查环境并一键验收

你只需要 **Node.js 20+** 与 **pnpm**：

```bash
# 1. 检查版本
node -v    # 推荐 v20.0.0 或更高
pnpm -v    # 推荐 v10 / v12+

# 2. 安装依赖
pnpm install

# 3. 运行严格类型检查 + 全部 9 套 / 44 个自动化单元测试
pnpm typecheck && pnpm test
```

看到 `9 passed (9)` 与 `44 passed (44)` 即代表环境 100% 就绪！

---

## 第二步：拉取官方 `deepseek-harness` 源码对照阅读（强烈推荐）

本仓库提供一键浅克隆脚本，会把官方源码拉取到 `reference/deepseek-harness/`（已在 `.gitignore` 中排除，不会影响你的 Git 提交）：

```bash
bash scripts/fetch-dsh.sh
```

> [!TIP]
> 若所在网络需要代理访问 GitHub，请前置代理环境变量：
> `https_proxy=http://127.0.0.1:7890 bash scripts/fetch-dsh.sh`

---

## 第三步：本地打开在线图文书站

```bash
pnpm docs:dev
```

打开浏览器访问 `http://localhost:5173`，即可享受支持中文全文搜索、暗黑模式与完整章节侧边栏的沉浸式阅读体验。

---

## 第四步（可选）：配置真实 DeepSeek API Key

```bash
cp .env.example .env
# 填入你的 DEEPSEEK_API_KEY（严禁把真实 Key 提交到 GitHub！）
```

运行时传入环境变量即可无缝从离线模拟器切换到真实 DeepSeek：

```bash
DEEPSEEK_API_KEY=sk-你的密钥 pnpm stage0:cli
```

---

## 推荐学习节奏

1. 先浏览 **[9 阶段百万字连载总路线图](/guide/roadmap)** 建立全景视野；
2. 正式从 **[0.1 Token、自回归、采样与推理模型](/stages/stage-00/01-how-llm-works)** 逐讲阅读，每讲边读边跑对应 `pnpm stageX:exN`；
3. 学完一个阶段后，动手复现或升级该阶段的独立大作业项目并跑通 `pnpm test` 验收！
