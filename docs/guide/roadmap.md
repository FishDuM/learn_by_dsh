# 全书八卷总路线图（2026 版）

这套教程把所有前置知识放在最前面，用**两条真实生长的工程主线**把原理和代码落到硬盘上：`llm-from-scratch/`（Python + PyTorch MPS/CUDA/CPU）和 `my-dsh/`（TypeScript + pnpm Monorepo）。

![2026 全书八卷全景路线图](/images/v2-master-roadmap-2026.svg)

---

## 卷零：零软件裸机装机与编程启蒙（已完成）

- [第 0 篇：零软件裸机装机与环境全配置](/guide/00-bare-metal-setup)
- [第 1 篇：5 分钟写出人生第一个程序](/guide/01-first-program)

## 卷一：双语言核心（已完成 · 10 篇）

- **F01 Python 与 PyTorch（6 篇）**：[1.1 变量/数字/字符串](/vol1-languages/f01-python-pytorch/01-variables-numbers-and-strings) · [1.2 条件与循环追踪](/vol1-languages/f01-python-pytorch/02-conditions-and-loops) · [1.3 列表/字典/引用陷阱](/vol1-languages/f01-python-pytorch/03-lists-and-dicts) · [1.4 函数/类/文件/模块](/vol1-languages/f01-python-pytorch/04-functions-and-classes) · [1.5 NumPy 与矩阵乘法](/vol1-languages/f01-python-pytorch/05-numpy-arrays-and-matrices) · [1.6 PyTorch 张量/MPS/自动求导](/vol1-languages/f01-python-pytorch/06-pytorch-tensors-and-autograd)
- **F02 JavaScript 与 TypeScript（4 篇）**：[2.1 对象与数组流水线](/vol1-languages/f02-js-ts-monorepo/01-js-basics-objects-and-arrays) · [2.2 事件循环/Promise/AbortSignal](/vol1-languages/f02-js-ts-monorepo/02-async-event-loop-and-promises) · [2.3 严格类型/判别联合/泛型](/vol1-languages/f02-js-ts-monorepo/03-typescript-types-unions-and-generics) · [2.4 Node 模块与 pnpm Monorepo](/vol1-languages/f02-js-ts-monorepo/04-nodejs-modules-and-pnpm-monorepo)

## 卷二：界面框架与系统工程地基（已完成 · 20 篇）

- **F03 React + Vite（3 篇）**：[3.1 JSX 与状态](/vol2-ui-and-tools/f03-react-web/01-jsx-components-and-state) · [3.2 Hooks 与受控表单](/vol2-ui-and-tools/f03-react-web/02-hooks-effects-and-forms) · [3.3 Vite 与流式 SSE 聊天 UI](/vol2-ui-and-tools/f03-react-web/03-vite-and-streaming-chat-ui)
- **F04 Ink 终端 TUI & 真实 PTY（3 篇）**：[4.1 ANSI 转义码](/vol2-ui-and-tools/f04-ink-tui-and-pty/01-ansi-codes-and-terminal-basics) · [4.2 Ink 组件](/vol2-ui-and-tools/f04-ink-tui-and-pty/02-ink-react-tui-components) · [4.3 PTY 与管道差异](/vol2-ui-and-tools/f04-ink-tui-and-pty/03-pty-vs-pipe-and-interactive-shell)
- **F05 Electron 桌面应用（3 篇）**：[5.1 主/渲染进程与沙箱](/vol2-ui-and-tools/f05-electron-desktop/01-main-renderer-dual-process) · [5.2 Preload 与 IPC](/vol2-ui-and-tools/f05-electron-desktop/02-preload-bridge-and-ipc) · [5.3 desktop-host 与打包](/vol2-ui-and-tools/f05-electron-desktop/03-desktop-host-lifecycle-and-packaging)
- **F06 Git/调试/TDD（3 篇）**：[6.1 Git 对象 DAG](/vol2-ui-and-tools/f06-git-debug-tdd/01-git-objects-and-branches) · [6.2 Worktree 与 Rebase](/vol2-ui-and-tools/f06-git-debug-tdd/02-git-worktree-and-rebase-recovery) · [6.3 调试与红绿 TDD](/vol2-ui-and-tools/f06-git-debug-tdd/03-debugging-and-red-green-tdd)
- **M01 操作系统与文件系统（4 篇）**：[M01.1](/vol1-foundations/m01-os-process-fs/01-shell-paths-and-permissions) · [M01.2](/vol1-foundations/m01-os-process-fs/02-processes-pgid-and-signals) · [M01.3](/vol1-foundations/m01-os-process-fs/03-pipes-fd-and-backpressure) · [M01.4](/vol1-foundations/m01-os-process-fs/04-filesystem-fsync-and-crash-atomicity)
- **M02 网络/字节流/密码学（4 篇）**：[M02.1](/vol1-foundations/m02-network-streams-crypto/01-tcp-ports-and-http-anatomy) · [M02.2](/vol1-foundations/m02-network-streams-crypto/02-utf8-sse-ndjson-and-websocket) · [M02.3](/vol1-foundations/m02-network-streams-crypto/03-tls-hashing-and-hmac-security) · [M02.4 大作业](/vol1-foundations/m02-network-streams-crypto/04-capstone-m01-m02-mini-diag-toolkit)

## 卷三：2026 前沿 LLM 真机预训练（已完成 · 6 篇）

- [3.1 自动微分引擎与 AdamW](/vol3-llm-pretrain/01-autograd-and-optimizers)
- [3.2 Byte-Level BPE 与 memmap 数据管线](/vol3-llm-pretrain/02-bpe-tokenizer-and-data-pipeline)
- [3.3 MLA、DSA 与 V4/V4.1-Flash CSA/HCA](/vol3-llm-pretrain/03-transformer-mla-and-sparse-attention)
- [3.4 DeepSeekMoE、mHC、Engram 与 MTP](/vol3-llm-pretrain/04-moe-mhc-engram-and-mtp)
- [3.5 真机预训练、FP8 分块与 DualPipe](/vol3-llm-pretrain/05-pretraining-fp8-and-dualpipe)
- [3.6 FlashMLA、INT8 量化与 SSE 推理服务](/vol3-llm-pretrain/06-kv-cache-quantization-and-sse-serving)

## 卷四：后训练与高效微调（已完成 · 4 篇）

- [4.1 ChatML 模板与 Assistant-Only SFT](/vol4-llm-posttrain/01-chat-template-and-sft)
- [4.2 手写 LoRA 与 QLoRA NF4 双重量化](/vol4-llm-posttrain/02-lora-from-scratch-and-qlora)
- [4.3 DPO、SimPO 与 ORPO 偏好对齐](/vol4-llm-posttrain/03-dpo-simpo-and-orpo)
- [4.4 拒绝采样、合成数据与微调评测](/vol4-llm-posttrain/04-rejection-sampling-and-evals)

## 卷五：2026 RLVR 与 Agentic RL（已完成 · 4 篇）

- [5.1 RL 基础、REINFORCE、GAE 与 PPO](/vol5-llm-rl/01-rl-foundations-and-ppo)
- [5.2 GRPO、Dr. GRPO、DAPO 与 GSPO](/vol5-llm-rl/02-grpo-dr-grpo-dapo-and-gspo)
- [5.3 四阶段推理流水线与知识蒸馏](/vol5-llm-rl/03-r1-pipeline-and-distillation)
- [5.4 Agentic RL / ARPO 与对接 my-dsh](/vol5-llm-rl/04-agentic-rl-and-dsh-bridge)

## 卷六：my-dsh 核心包与 4 次事故复盘（已完成 · 6 篇）

- [6.1 Cordis 内核、配置树与 Postmortem 0001](/vol6-dsh-core/01-core-ioc-config-and-postmortem-0001)
- [6.2 Gzip 会话代际、投影与全文检索](/vol6-dsh-core/02-session-generations-projections-and-search)
- [6.3 LLM 网关、2PC 水位与自训模型](/vol6-dsh-core/03-llm-gateway-wire-2pc-and-local-model)
- [6.4 工具流水线、ReAct 与 Postmortem 0002](/vol6-dsh-core/04-guarded-tools-react-loop-and-postmortem-0002)
- [6.5 沙箱、终端、LSP、Worktree 与 Postmortem 0004](/vol6-dsh-core/05-os-sandbox-pty-lsp-worktree-and-postmortem-0004)
- [6.6 MCP/ACP/PTC、Cron、Postmortem 0003 与 Typert](/vol6-dsh-core/06-mcp-acp-ptc-cron-browser-and-typert)

## 卷七：全端产品化、SDK 与全栈插件（已完成 · 5 篇）

- [7.1 Ink + React 交互式终端 CLI](/vol7-dsh-apps/01-ink-tui-cli-app)
- [7.2 React + Vite 双视图 Web Studio](/vol7-dsh-apps/02-react-vite-dual-view-web-studio)
- [7.3 Electron 桌面壳与 IPC 宿主](/vol7-dsh-apps/03-electron-desktop-and-ipc-host)
- [7.4 SDK、Evals 与四次事故总览](/vol7-dsh-apps/04-sdk-evals-and-four-postmortems)
- [7.5 三个全栈插件与端到端启动](/vol7-dsh-apps/05-three-fullstack-plugins-and-end-to-end-launch)
