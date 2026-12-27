import { defineConfig } from 'vitepress'

export default defineConfig({
  lang: 'zh-CN',
  title: '从零手搓大模型与完整 DSH',
  description: '真正零基础起步：配图详实、公式完整渲染，双主工程从零掌握 Python/PyTorch/TS/React/TUI/Electron、2026 前沿 LLM 训练与完整 DeepSeek Harness',
  base: process.env.DOCS_BASE ?? '/',
  cleanUrls: true,
  lastUpdated: true,

  markdown: {
    math: true,
  },

  head: [
    ['meta', { name: 'theme-color', content: '#0f6e66' }],
    ['meta', { name: 'viewport', content: 'width=device-width, initial-scale=1.0, viewport-fit=cover' }],
  ],

  themeConfig: {
    siteTitle: 'LLM & DSH 2026 实战书',
    search: {
      provider: 'local',
      options: {
        translations: {
          button: { buttonText: '搜索', buttonAriaLabel: '搜索文档' },
          modal: {
            noResultsText: '没有找到相关内容',
            resetButtonTitle: '清除搜索条件',
            footer: { selectText: '选择', navigateText: '切换', closeText: '关闭' },
          },
        },
      },
    },

    nav: [
      { text: '首页', link: '/' },
      { text: '裸机与启蒙', link: '/guide/00-bare-metal-setup' },
      { text: 'Python & TS', link: '/vol1-languages/f01-python-pytorch/01-variables-numbers-and-strings' },
      { text: '前端与系统', link: '/vol2-ui-and-tools/f03-react-web/01-jsx-components-and-state' },
      { text: 'LLM 训练与 RL', link: '/vol3-llm-pretrain/01-autograd-and-optimizers' },
      { text: 'DSH 内核与全端', link: '/vol6-dsh-core/01-core-ioc-config-and-postmortem-0001' },
      { text: '总路线图', link: '/guide/roadmap' },
    ],

    sidebar: [
      {
        text: '卷零：零软件裸机装机与编程启蒙',
        collapsed: false,
        items: [
          { text: '第 0 篇：零软件裸机装机与环境全配置', link: '/guide/00-bare-metal-setup' },
          { text: '第 1 篇：5 分钟写出人生第一个程序', link: '/guide/01-first-program' },
          { text: '全书八卷总路线图', link: '/guide/roadmap' },
        ],
      },
      {
        text: '卷一 · F01：Python 与 PyTorch 零基础',
        collapsed: false,
        items: [
          { text: '1.1 变量、数字与字符串', link: '/vol1-languages/f01-python-pytorch/01-variables-numbers-and-strings' },
          { text: '1.2 条件判断与循环追踪', link: '/vol1-languages/f01-python-pytorch/02-conditions-and-loops' },
          { text: '1.3 列表、字典与引用陷阱', link: '/vol1-languages/f01-python-pytorch/03-lists-and-dicts' },
          { text: '1.4 函数、类、文件读写与模块', link: '/vol1-languages/f01-python-pytorch/04-functions-and-classes' },
          { text: '1.5 NumPy 数组与奶茶店矩阵乘法', link: '/vol1-languages/f01-python-pytorch/05-numpy-arrays-and-matrices' },
          { text: '1.6 PyTorch 张量、MPS 与自动求导', link: '/vol1-languages/f01-python-pytorch/06-pytorch-tensors-and-autograd' },
        ],
      },
      {
        text: '卷一 · F02：JavaScript 与 TypeScript 零基础',
        collapsed: false,
        items: [
          { text: '2.1 JS 对象、数组流水线与防空踩坑', link: '/vol1-languages/f02-js-ts-monorepo/01-js-basics-objects-and-arrays' },
          { text: '2.2 异步事件循环、Promise 与取消信号', link: '/vol1-languages/f02-js-ts-monorepo/02-async-event-loop-and-promises' },
          { text: '2.3 TS 严格类型、判别联合与泛型', link: '/vol1-languages/f02-js-ts-monorepo/03-typescript-types-unions-and-generics' },
          { text: '2.4 Node 模块与 pnpm Monorepo 工作区', link: '/vol1-languages/f02-js-ts-monorepo/04-nodejs-modules-and-pnpm-monorepo' },
        ],
      },
      {
        text: '卷二 · F03：React + Vite 现代前端',
        collapsed: true,
        items: [
          { text: '3.1 JSX、组件树与不可变状态', link: '/vol2-ui-and-tools/f03-react-web/01-jsx-components-and-state' },
          { text: '3.2 Hooks、副作用与受控表单', link: '/vol2-ui-and-tools/f03-react-web/02-hooks-effects-and-forms' },
          { text: '3.3 Vite 与流式 SSE 聊天界面', link: '/vol2-ui-and-tools/f03-react-web/03-vite-and-streaming-chat-ui' },
        ],
      },
      {
        text: '卷二 · F04：Ink 终端 TUI 与真实 PTY',
        collapsed: true,
        items: [
          { text: '4.1 ANSI 转义码与终端字符网格', link: '/vol2-ui-and-tools/f04-ink-tui-and-pty/01-ansi-codes-and-terminal-basics' },
          { text: '4.2 Ink + React 终端界面组件', link: '/vol2-ui-and-tools/f04-ink-tui-and-pty/02-ink-react-tui-components' },
          { text: '4.3 PTY 与管道差异及交互式 Shell', link: '/vol2-ui-and-tools/f04-ink-tui-and-pty/03-pty-vs-pipe-and-interactive-shell' },
        ],
      },
      {
        text: '卷二 · F05：Electron 桌面应用',
        collapsed: true,
        items: [
          { text: '5.1 主进程/渲染进程与沙箱安全', link: '/vol2-ui-and-tools/f05-electron-desktop/01-main-renderer-dual-process' },
          { text: '5.2 Preload 桥接与白名单 IPC', link: '/vol2-ui-and-tools/f05-electron-desktop/02-preload-bridge-and-ipc' },
          { text: '5.3 desktop-host 生命周期与打包', link: '/vol2-ui-and-tools/f05-electron-desktop/03-desktop-host-lifecycle-and-packaging' },
        ],
      },
      {
        text: '卷二 · F06：Git 底层、调试与 TDD',
        collapsed: true,
        items: [
          { text: '6.1 Git 对象 DAG 与分支指针', link: '/vol2-ui-and-tools/f06-git-debug-tdd/01-git-objects-and-branches' },
          { text: '6.2 git worktree 与 rebase 救援', link: '/vol2-ui-and-tools/f06-git-debug-tdd/02-git-worktree-and-rebase-recovery' },
          { text: '6.3 系统化调试与红绿 TDD', link: '/vol2-ui-and-tools/f06-git-debug-tdd/03-debugging-and-red-green-tdd' },
        ],
      },
      {
        text: '卷二 · M01：操作系统、进程与文件系统',
        collapsed: true,
        items: [
          { text: 'M01.1 终端解析、Inode 与安全路径边界', link: '/vol1-foundations/m01-os-process-fs/01-shell-paths-and-permissions' },
          { text: 'M01.2 进程组 PGID、环境清洗与信号阶梯', link: '/vol1-foundations/m01-os-process-fs/02-processes-pgid-and-signals' },
          { text: 'M01.3 管道 FD、64KB 死锁与协议纯净度', link: '/vol1-foundations/m01-os-process-fs/03-pipes-fd-and-backpressure' },
          { text: 'M01.4 页缓存、fsync 与崩溃原子写入', link: '/vol1-foundations/m01-os-process-fs/04-filesystem-fsync-and-crash-atomicity' },
        ],
      },
      {
        text: '卷二 · M02：网络、字节流与密码学直觉',
        collapsed: true,
        items: [
          { text: 'M02.1 TCP 裸套接字与手写 HTTP/1.1 解析', link: '/vol1-foundations/m02-network-streams-crypto/01-tcp-ports-and-http-anatomy' },
          { text: 'M02.2 UTF-8 位级切包、SSE 与 NDJSON', link: '/vol1-foundations/m02-network-streams-crypto/02-utf8-sse-ndjson-and-websocket' },
          { text: 'M02.3 TLS 1.3、SHA-256 与 HMAC 抗时序攻击', link: '/vol1-foundations/m02-network-streams-crypto/03-tls-hashing-and-hmac-security' },
          { text: 'M02.4 大作业：本地 OS 与网络诊断工具包', link: '/vol1-foundations/m02-network-streams-crypto/04-capstone-m01-m02-mini-diag-toolkit' },
        ],
      },
      {
        text: '卷三：2026 前沿 LLM 真机预训练',
        collapsed: true,
        items: [
          { text: '3.1 自动微分引擎与 AdamW 优化器', link: '/vol3-llm-pretrain/01-autograd-and-optimizers' },
          { text: '3.2 Byte-Level BPE 与 memmap 数据管线', link: '/vol3-llm-pretrain/02-bpe-tokenizer-and-data-pipeline' },
          { text: '3.3 MLA、DSA 与 V4 CSA/HCA 稀疏注意力', link: '/vol3-llm-pretrain/03-transformer-mla-and-sparse-attention' },
          { text: '3.4 DeepSeekMoE、mHC、Engram 与 MTP', link: '/vol3-llm-pretrain/04-moe-mhc-engram-and-mtp' },
          { text: '3.5 真机预训练、FP8 分块与 DualPipe', link: '/vol3-llm-pretrain/05-pretraining-fp8-and-dualpipe' },
          { text: '3.6 FlashMLA、INT8 量化与 SSE 推理服务', link: '/vol3-llm-pretrain/06-kv-cache-quantization-and-sse-serving' },
        ],
      },
      {
        text: '卷四：后训练与高效微调',
        collapsed: true,
        items: [
          { text: '4.1 ChatML 模板与 Assistant-Only SFT', link: '/vol4-llm-posttrain/01-chat-template-and-sft' },
          { text: '4.2 手写 LoRA 与 QLoRA NF4 双重量化', link: '/vol4-llm-posttrain/02-lora-from-scratch-and-qlora' },
          { text: '4.3 DPO、SimPO 与 ORPO 偏好对齐', link: '/vol4-llm-posttrain/03-dpo-simpo-and-orpo' },
          { text: '4.4 拒绝采样、合成数据与微调评测', link: '/vol4-llm-posttrain/04-rejection-sampling-and-evals' },
        ],
      },
      {
        text: '卷五：2026 RLVR 与 Agentic RL',
        collapsed: true,
        items: [
          { text: '5.1 RL 基础、REINFORCE、GAE 与 PPO', link: '/vol5-llm-rl/01-rl-foundations-and-ppo' },
          { text: '5.2 GRPO、Dr. GRPO、DAPO 与 GSPO', link: '/vol5-llm-rl/02-grpo-dr-grpo-dapo-and-gspo' },
          { text: '5.3 四阶段推理流水线与知识蒸馏', link: '/vol5-llm-rl/03-r1-pipeline-and-distillation' },
          { text: '5.4 Agentic RL / ARPO 与对接 my-dsh', link: '/vol5-llm-rl/04-agentic-rl-and-dsh-bridge' },
        ],
      },
      {
        text: '卷六：my-dsh 核心包与 4 次事故复盘',
        collapsed: true,
        items: [
          { text: '6.1 Cordis 内核、配置树与 PM-0001', link: '/vol6-dsh-core/01-core-ioc-config-and-postmortem-0001' },
          { text: '6.2 Gzip 会话代际、投影与全文检索', link: '/vol6-dsh-core/02-session-generations-projections-and-search' },
          { text: '6.3 LLM 网关、2PC 水位与自训模型', link: '/vol6-dsh-core/03-llm-gateway-wire-2pc-and-local-model' },
          { text: '6.4 工具流水线、ReAct 与 PM-0002', link: '/vol6-dsh-core/04-guarded-tools-react-loop-and-postmortem-0002' },
          { text: '6.5 沙箱、终端、LSP、Worktree 与 PM-0004', link: '/vol6-dsh-core/05-os-sandbox-pty-lsp-worktree-and-postmortem-0004' },
          { text: '6.6 MCP/ACP/PTC、Cron、PM-0003 与 Typert', link: '/vol6-dsh-core/06-mcp-acp-ptc-cron-browser-and-typert' },
        ],
      },
      {
        text: '卷七：全端产品化、SDK 与全栈插件',
        collapsed: false,
        items: [
          { text: '7.1 Ink + React 交互式终端 CLI', link: '/vol7-dsh-apps/01-ink-tui-cli-app' },
          { text: '7.2 React + Vite 双视图 Web Studio', link: '/vol7-dsh-apps/02-react-vite-dual-view-web-studio' },
          { text: '7.3 Electron 桌面壳与 IPC 宿主', link: '/vol7-dsh-apps/03-electron-desktop-and-ipc-host' },
          { text: '7.4 SDK、Evals 与四次事故总览', link: '/vol7-dsh-apps/04-sdk-evals-and-four-postmortems' },
          { text: '7.5 三个全栈插件与端到端启动', link: '/vol7-dsh-apps/05-three-fullstack-plugins-and-end-to-end-launch' },
        ],
      },
    ],

    outline: {
      level: [2, 3],
      label: '本页目录',
    },

    sidebarMenuLabel: '目录',
    returnToTopLabel: '回到顶部',
    darkModeSwitchLabel: '外观',
    lightModeSwitchTitle: '切换到浅色纸面模式',
    darkModeSwitchTitle: '切换到深色护眼模式',

    docFooter: {
      prev: '上一节',
      next: '下一节',
    },

    footer: {
      message: 'MIT 开源 · 真正零基础起步，直通 2026 前沿大模型与完整 DeepSeek Harness',
      copyright: 'Learn LLM & DSH',
    },
  },
})
