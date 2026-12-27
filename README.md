# 从零手搓大模型与完整 DeepSeek Harness (`dsh`) · 2026 实战书

一套从**零软件裸机**出发的 **8 卷双主工程**实战体系（**57 篇正文 + 路线图 · 每篇 >= 2 张 SVG 图解 · MathJax v4 公式渲染 · 全部真机代码与自动化测试**）：

- **工程 A：`llm-from-scratch/`（Python 3.13 + PyTorch 2.16.0 MPS/CUDA/CPU 真训练栈）**
  - 标量自动微分 `Value` 与 `MiniAdamW`、Byte-Level BPE、MinHash 去重与 `memmap` 打包；
  - `MiniDeepSeekV4`（RMSNorm、SwiGLU、RoPE/YaRN、MLA + DSA Lightning Indexer、DeepSeekMoE 无辅助损失动态偏置、**mHC `arXiv:2512.24880`**、**Engram `arXiv:2601.07372`**、MTP）；
  - FP8 E4M3 分块量化、原子 `.pt` Checkpoint、INT8 对称量化、本地 OpenAI 兼容 HTTP SSE 推理服务；
  - Assistant-Only SFT、手写纯 PyTorch `LoRALinear` 与 `merge_and_unload()`、NF4 QLoRA、DPO/SimPO/ORPO、拒绝采样；
  - PPO、GRPO、Dr. GRPO、DAPO（Clip-Higher + Dynamic Sampling）、GSPO、KL 蒸馏与多轮 Agentic RL / ARPO。
- **工程 B：`my-dsh/`（TypeScript + pnpm Monorepo 全功能栈）**
  - **9 个核心包**：`@my-dsh/{util,ui-labs,core,session,llm,tools,runtime,protocols,sdk}`（完整复现官方 **Postmortem 0001～0004** 回归防护）；
  - **3 个多端应用**：**Ink 8 + React CLI (`apps/cli`)**、**React + Vite 双视图 Web Studio (`apps/web`)**、**Electron 桌面端与 `desktop-host` IPC (`apps/desktop`)**；
  - **3 个零改内核全栈插件**：`code-review-plugin`、`settings-migration-plugin`、`local-pytorch-adapter-plugin`。

## 快速验收命令

```bash
# 1. Node / TypeScript 工作区（全部 9 个包 + 3 个应用）
pnpm install
pnpm typecheck
pnpm test
pnpm web:build
pnpm dsh --profile web --dump-config

# 2. Python / PyTorch 虚拟环境（macOS Apple Silicon MPS / CUDA / CPU）
pnpm py:env-check
pnpm py:test

# 3. 本地浏览在线图文书站
pnpm docs:dev
```

## License

MIT
