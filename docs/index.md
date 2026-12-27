---
layout: home

hero:
  name: "从零手搓大模型与完整 DSH"
  text: "零软件裸机起步，完整打通 PyTorch 大模型训练与全功能 DeepSeek Harness"
  tagline: "八卷双主工程体系：从第一行代码、Python/PyTorch、JS/TS、React、Ink TUI、真实 PTY、Electron 与 Git/OS/网络起步，亲手用 PyTorch 跑通 2026 前沿 Mini-DeepSeek（V4/V4.1-Flash · mHC · Engram · CSA/HCA · LoRA/QLoRA · DPO/SimPO/ORPO · GRPO/Dr.GRPO/DAPO/GSPO · Agentic RL），并构建完整 Monorepo 版 my-dsh（9 大核心包 · 4 次官方事故复盘 · Ink CLI · React Web · Electron · 3 个全栈插件）。"
  actions:
    - theme: brand
      text: 第 0 篇：零软件裸机装机
      link: /guide/00-bare-metal-setup
    - theme: alt
      text: 第 1 篇：5 分钟写出第一个程序
      link: /guide/01-first-program
    - theme: alt
      text: 查看八卷总路线图
      link: /guide/roadmap

features:
  - title: 零基础前置，顺序自然
    details: 把编程启蒙、Python/PyTorch、JS/TS、React、Ink TUI/PTY、Electron、Git、操作系统和网络全部放在前面，硬核原理折叠在进阶框里，主线平缓好读。
  - title: 图解密集 + 完整 MathJax 数学公式
    details: 全书每篇正文至少 2 张纸墨风 SVG 图解（全站 161 张校验通过），并完整启用 MathJax v4 数学公式渲染。
  - title: 2026 前沿 PyTorch 真机训练
    details: 在 Apple Silicon MPS / CUDA / CPU 上真实运行自动微分、Byte-Level BPE、MiniDeepSeekV4（MLA/DSA/CSA/HCA/MoE/mHC/Engram/MTP）、FP8 分块量化、SFT/LoRA/QLoRA、DPO/SimPO/ORPO、GRPO/Dr.GRPO/DAPO/GSPO 与 Agentic RL。
  - title: 工业级 my-dsh Monorepo 与全端应用
    details: 从空目录写出 @my-dsh/{util,ui-labs,core,session,llm,tools,runtime,protocols,sdk} 及 Ink TUI CLI、React + Vite 双视图 Web Studio、Electron 桌面壳、4 次官方 Postmortem 复盘与 3 个零改内核全栈插件。
---

## 全书八卷全景路线图（2026 版）

![2026 全书八卷全景路线图](/images/v2-master-roadmap-2026.svg)

## 八卷完整目录与交付状态

| 卷次 | 核心主题 | 篇数 | 状态 |
| :---: | :--- | :---: | :---: |
| **卷零** | [裸机装机与 5 分钟编程启蒙](/guide/00-bare-metal-setup) | 2 篇 + 路线图 | 已完成 |
| **卷一** | [Python & PyTorch（F01 · 6 篇）](/vol1-languages/f01-python-pytorch/01-variables-numbers-and-strings) · [JS & TS（F02 · 4 篇）](/vol1-languages/f02-js-ts-monorepo/01-js-basics-objects-and-arrays) | 10 篇 | 已完成 |
| **卷二** | [React](/vol2-ui-and-tools/f03-react-web/01-jsx-components-and-state) · [Ink TUI & PTY](/vol2-ui-and-tools/f04-ink-tui-and-pty/01-ansi-codes-and-terminal-basics) · [Electron](/vol2-ui-and-tools/f05-electron-desktop/01-main-renderer-dual-process) · [Git/调试/TDD](/vol2-ui-and-tools/f06-git-debug-tdd/01-git-objects-and-branches) · [OS](/vol1-foundations/m01-os-process-fs/01-shell-paths-and-permissions) · [网络与加密](/vol1-foundations/m02-network-streams-crypto/01-tcp-ports-and-http-anatomy) | 20 篇 | 已完成 |
| **卷三** | [2026 前沿 LLM 真机预训练与 SSE 推理服务](/vol3-llm-pretrain/01-autograd-and-optimizers) | 6 篇 | 已完成 |
| **卷四** | [后训练与高效微调（SFT/LoRA/QLoRA/DPO/SimPO/ORPO/拒绝采样）](/vol4-llm-posttrain/01-chat-template-and-sft) | 4 篇 | 已完成 |
| **卷五** | [2026 RLVR 与 Agentic RL（PPO/GRPO/Dr.GRPO/DAPO/GSPO/R1 蒸馏/ARPO）](/vol5-llm-rl/01-rl-foundations-and-ppo) | 4 篇 | 已完成 |
| **卷六** | [my-dsh 核心包与 4 次官方事故复盘（PM-0001～0004）](/vol6-dsh-core/01-core-ioc-config-and-postmortem-0001) | 6 篇 | 已完成 |
| **卷七** | [Ink CLI · React Web · Electron · SDK/Evals · 3 个全栈插件](/vol7-dsh-apps/01-ink-tui-cli-app) | 5 篇 | 已完成 |

> 历史归档：早期版本完整保存在仓库 `legacy/` 目录。
