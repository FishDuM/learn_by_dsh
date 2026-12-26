---
layout: home

hero:
  name: "从零精通 LLM 与 Agent"
  text: "大一新生也能独立手搓完整 DeepSeek Harness (dsh)"
  tagline: "五部曲平滑进阶：从终端/进程/网络/事件循环起步，掌握 TypeScript 与 DeepSeek-V3/R1/V3.2 原理、预训练、SFT/LoRA/DPO 与 GRPO 强化学习，逐层构建 12 个生产级 Agent 子系统，最终总装完整 my-dsh 并写出全栈第三方插件。"
  actions:
    - theme: brand
      text: 零基础？从新生起步室开始
      link: /guide/freshman-camp/01-terminal-files-and-processes
    - theme: alt
      text: 直达大模型原理与 GRPO
      link: /llm-mastery/01-transformer-attention-mla-moe-dsa
    - theme: alt
      text: 查看五部曲总路线
      link: /guide/roadmap

features:
  - title: 第一二部：真正从大一新生起步
    details: 4 篇计算机地基（进程/管道/HTTP/SSE/加密/Git/事件循环/原子写）+ 4 篇 TypeScript 实战前置课，零假设坡度平缓。
  - title: 第三部：权威 DeepSeek 论文与可跑实验
    details: 紧扣 DeepSeek-V2/V3/R1/NSA/V3.2 论文，用纯 TS 亲手跑通 MLA、MoE、BPE、FP8 分块量化、MTP、LoRA、DPO 与 GRPO/RLVR。
  - title: 第四部：12 个生产级 dsh 核心子系统
    details: 插件微内核、gzip 压缩代际、Wire 2PC 水位、Seatbelt/bwrap 沙箱、TS LSP、Git Worktree、MCP HTTP、ACP、Cron 与 Typert RPC 全实装。
  - title: 第五部：终极总装与插件扩展实战
    details: 阶段 12 将 30 个核心服务焊进单一 MiniContext 宿主，零 API Key 即可跑通浏览器到磁盘的活链路，并零改内核开发全栈插件。
---

## 全书五部曲全景架构图

![五部曲完整学习与架构总览图](/images/overview-architecture.svg)

## 五部曲学习路线清单

| 部分 | 主题与目录 | 核心交付与练习 |
| :---: | :--- | :--- |
| **[第一部](/guide/freshman-camp/01-terminal-files-and-processes)** | 新生起步室（4 篇） | 终端、进程管道、HTTP/SSE/HMAC、Git、`my-dsh` 骨架、事件循环与原子写 |
| **[第二部](/guide/ts-primer/01-modern-js-and-ts-basics)** | TypeScript 实战前置课（4 篇） | 语法基础、类型系统、异步流生成器、真实代码翻译表 |
| **[第三部](/llm-mastery/01-transformer-attention-mla-moe-dsa)** | 大模型原理、训练、微调与 RL（5 篇） | `stages/llm-training-lab/` + 1 套 `starter/`（含 6 项 TDD 测试） |
| **[第四部](/stages/stage-00/01-how-llm-works)** | 12 个 `dsh` 核心子系统（阶段 0～11，60 篇） | 12 套独立可运行系统 + 12 套 `starter/` TDD 练习 |
| **[第五部](/stages/stage-12/01-unified-twelve-layer-assembly)** | 终极总装与插件扩展实战（阶段 12，5 篇） | 30 个服务统一宿主 `pnpm dsh` + 全栈第三方代码审查插件 |

完整分卷规划见 [五部曲总路线图](/guide/roadmap) 与 [模块与源码图谱](/guide/dsh-source-map)。
