import { defineConfig } from 'vitepress'

export default defineConfig({
  lang: 'zh-CN',
  title: '从零精通 LLM 与 Agent',
  description: '大一新生也能独立手搓完整 DeepSeek Harness (dsh)：五部曲零门槛 TypeScript 实战工程书',
  base: process.env.DOCS_BASE ?? '/',
  cleanUrls: true,
  lastUpdated: true,

  head: [
    ['meta', { name: 'theme-color', content: '#0f6e66' }],
    ['meta', { name: 'viewport', content: 'width=device-width, initial-scale=1.0, viewport-fit=cover' }],
  ],

  themeConfig: {
    siteTitle: 'LLM & DSH 工程书',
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
      { text: '新生起步', link: '/guide/freshman-camp/01-terminal-files-and-processes' },
      { text: 'TS 前置', link: '/guide/ts-primer/01-modern-js-and-ts-basics' },
      { text: '大模型与 RL', link: '/llm-mastery/01-transformer-attention-mla-moe-dsa' },
      {
        text: 'DSH 13 阶段',
        items: [
          { text: '阶段 0：LLM 底层与上下文成本', link: '/stages/stage-00/01-how-llm-works' },
          { text: '阶段 1：插件微内核与 Cordis', link: '/stages/stage-01/01-why-everything-is-a-plugin' },
          { text: '阶段 2：事件溯源会话日志', link: '/stages/stage-02/01-event-sourcing-and-append-only' },
          { text: '阶段 3：流式协议与多模型网关', link: '/stages/stage-03/01-stream-chunk-protocol' },
          { text: '阶段 4：工具流水线与安全边界', link: '/stages/stage-04/01-tool-schema-and-validation' },
          { text: '阶段 5：上下文组装与 ReAct 循环', link: '/stages/stage-05/01-context-engineering-and-prompt-assembly' },
          { text: '阶段 6：Skills、MCP 与 PTC 沙箱', link: '/stages/stage-06/01-agent-skills-progressive-disclosure' },
          { text: '阶段 7：压缩、Goal 与 Agent Teams', link: '/stages/stage-07/01-tool-pairing-compaction-and-overflow-recovery' },
          { text: '阶段 8：Web Studio 与 Evals', link: '/stages/stage-08/01-profile-bundle-and-host-assembly' },
          { text: '阶段 9：配置树、压缩代际与协议扩展', link: '/stages/stage-09/01-declarative-yaml-profile-and-hmr' },
          { text: '阶段 10：OS 沙箱、PTY、LSP 与 Worktree', link: '/stages/stage-10/01-subprocess-seam-and-os-sandbox' },
          { text: '阶段 11：全协议、Typert RPC 与多端平台', link: '/stages/stage-11/01-mcp-streamable-http-acp-and-stateful-ptc' },
          { text: '阶段 12：终极总装与插件扩展实战', link: '/stages/stage-12/01-unified-twelve-layer-assembly' },
        ],
      },
      { text: '总路线', link: '/guide/roadmap' },
    ],

    sidebar: [
      {
        text: '第一部：新生起步室',
        collapsed: false,
        items: [
          { text: '环境准备与阅读方法', link: '/guide/getting-started' },
          { text: '1. 终端、文件系统与操作系统进程', link: '/guide/freshman-camp/01-terminal-files-and-processes' },
          { text: '2. 网络、HTTP、SSE 与加密常识', link: '/guide/freshman-camp/02-network-http-sse-and-crypto' },
          { text: '3. 工作区、Git 与看懂报错', link: '/guide/freshman-camp/03-workspace-git-and-debugging' },
          { text: '4. 事件循环、闭包与崩溃一致性', link: '/guide/freshman-camp/04-event-loop-closures-and-crash-safety' },
          { text: '五部曲总路线图', link: '/guide/roadmap' },
          { text: '模块与源码图谱', link: '/guide/dsh-source-map' },
          { text: '常见问题排查 (FAQ)', link: '/guide/faq' },
        ],
      },
      {
        text: '第二部：TypeScript 实战前置课',
        collapsed: false,
        items: [
          { text: '1. 现代 JS 与 TS 基础语法', link: '/guide/ts-primer/01-modern-js-and-ts-basics' },
          { text: '2. 读懂 Agent 架构的类型系统', link: '/guide/ts-primer/02-type-system-for-agent-architecture' },
          { text: '3. 异步、流式生成器与 Node 模块', link: '/guide/ts-primer/03-async-streams-and-node-runtime' },
          { text: '4. 真实代码翻译表与 tsconfig', link: '/guide/ts-primer/04-reading-mini-dsh-cheatsheet' },
        ],
      },
      {
        text: '第三部：大模型原理、训练与强化学习',
        collapsed: false,
        items: [
          { text: '1. Transformer、MLA、MoE 与 DSA', link: '/llm-mastery/01-transformer-attention-mla-moe-dsa' },
          { text: '2. 预训练：BPE、FP8、DualPipe 与 MTP', link: '/llm-mastery/02-pretraining-bpe-fp8-dualpipe-mtp' },
          { text: '3. 后训练：SFT、LoRA、QLoRA 与 DPO', link: '/llm-mastery/03-posttraining-sft-lora-dpo' },
          { text: '4. 强化学习：PPO、GRPO、RLVR 与 R1', link: '/llm-mastery/04-rl-ppo-grpo-rlvr-r1-and-agentic-rl' },
          { text: '5. 大作业：LLM Training Lab', link: '/llm-mastery/05-capstone-llm-training-lab' },
        ],
      },
      {
        text: '第四部 · 阶段 0：LLM 底层与上下文成本',
        collapsed: true,
        items: [
          { text: '0.1 Token、自回归与推理模型', link: '/stages/stage-00/01-how-llm-works' },
          { text: '0.2 原生 HTTP、SSE 字节流与取消', link: '/stages/stage-00/02-http-sse-and-streaming' },
          { text: '0.3 KV Cache、前缀缓存与成本', link: '/stages/stage-00/03-kv-cache-and-context-economics' },
          { text: '0.4 JSON Schema 与 Function Calling', link: '/stages/stage-00/04-structured-output-and-function-calling' },
          { text: '0.5 大作业：dsh-chat-cli', link: '/stages/stage-00/05-capstone-dsh-chat-cli' },
        ],
      },
      {
        text: '第四部 · 阶段 1：插件微内核与 Cordis',
        collapsed: true,
        items: [
          { text: '1.1 为什么 dsh 选择插件架构', link: '/stages/stage-01/01-why-everything-is-a-plugin' },
          { text: '1.2 Context IoC、inject 与能力 Seam', link: '/stages/stage-01/02-context-ioc-and-capability-seams' },
          { text: '1.3 五种事件分发模式与 Waterfall', link: '/stages/stage-01/03-five-event-dispatch-modes' },
          { text: '1.4 作用域树、副作用回收与 HMR', link: '/stages/stage-01/04-scope-tree-effects-and-hmr' },
          { text: '1.5 大作业：MiniCordis 宿主引擎', link: '/stages/stage-01/05-capstone-plugin-host-engine' },
        ],
      },
      {
        text: '第四部 · 阶段 2：事件溯源会话日志',
        collapsed: true,
        items: [
          { text: '2.1 事件溯源与「模型可见即已记录」', link: '/stages/stage-02/01-event-sourcing-and-append-only' },
          { text: '2.2 Surface 遮蔽与双视图投影', link: '/stages/stage-02/02-surface-vs-transcript' },
          { text: '2.3 JSONL 落盘、崩溃修复与迁移', link: '/stages/stage-02/03-jsonl-persistence-and-crash-recovery' },
          { text: '2.4 Fork 界碑与跨会话检索', link: '/stages/stage-02/04-session-fork-and-search' },
          { text: '2.5 大作业：Session TimeMachine', link: '/stages/stage-02/05-capstone-session-timemachine' },
        ],
      },
      {
        text: '第四部 · 阶段 3：流式协议与多模型网关',
        collapsed: true,
        items: [
          { text: '3.1 封闭联合 StreamChunk 与交错分块', link: '/stages/stage-03/01-stream-chunk-protocol' },
          { text: '3.2 StreamAssembler 与取消前缀保全', link: '/stages/stage-03/02-stream-assembler-and-interruption' },
          { text: '3.3 Waterfall 重试、熔断与 Failover', link: '/stages/stage-03/03-waterfall-retry-and-circuit-breaker' },
          { text: '3.4 双适配器 Seam 与预算护栏', link: '/stages/stage-03/04-multi-provider-adapter-and-quota' },
          { text: '3.5 大作业：Mini LLM Gateway', link: '/stages/stage-03/05-capstone-mini-llm-gateway' },
        ],
      },
      {
        text: '第四部 · 阶段 4：工具流水线与安全边界',
        collapsed: true,
        items: [
          { text: '4.1 Tool Schema DSL 与白名单投影', link: '/stages/stage-04/01-tool-schema-and-validation' },
          { text: '4.2 六步流水线、审批与单调守卫', link: '/stages/stage-04/02-six-stage-guarded-pipeline' },
          { text: '4.3 并发安全池与独占屏障', link: '/stages/stage-04/03-parallel-pool-and-exclusive-barrier' },
          { text: '4.4 Spill 溢写与 Read-Before-Edit', link: '/stages/stage-04/04-spill-storage-and-fs-guards' },
          { text: '4.5 大作业：Guarded Workspace Runner', link: '/stages/stage-04/05-capstone-guarded-workspace-runner' },
        ],
      },
      {
        text: '第四部 · 阶段 5：上下文组装与 ReAct 循环',
        collapsed: true,
        items: [
          { text: '5.1 静态段落与动态上下文分离', link: '/stages/stage-05/01-context-engineering-and-prompt-assembly' },
          { text: '5.2 收件箱：followup / steer / inject', link: '/stages/stage-05/02-inbox-state-machine' },
          { text: '5.3 Turn / Step 双层 ReAct 循环', link: '/stages/stage-05/03-turn-step-react-lifecycle' },
          { text: '5.4 取消前缀保全与原地重试', link: '/stages/stage-05/04-cancellation-and-turn-stopping' },
          { text: '5.5 大作业：Mini-Claude-Code', link: '/stages/stage-05/05-capstone-mini-claude-code' },
        ],
      },
      {
        text: '第四部 · 阶段 6：Skills、MCP 与 PTC 沙箱',
        collapsed: true,
        items: [
          { text: '6.1 Agent Skills 渐进式披露', link: '/stages/stage-06/01-agent-skills-progressive-disclosure' },
          { text: '6.2 MCP JSON-RPC 2.0 与 Stdio 桥接', link: '/stages/stage-06/02-mcp-protocol-and-stdio-bridge' },
          { text: '6.3 PTC 程序化工具调用与沙箱', link: '/stages/stage-06/03-ptc-programmatic-tool-calling' },
          { text: '6.4 能力组合与安全边界', link: '/stages/stage-06/04-sandbox-boundaries-and-capability-composition' },
          { text: '6.5 大作业：DSH-Ext Workbench', link: '/stages/stage-06/05-capstone-dsh-ext-workbench' },
        ],
      },
      {
        text: '第四部 · 阶段 7：压缩、Goal 与 Agent Teams',
        collapsed: true,
        items: [
          { text: '7.1 配对平衡压缩与溢出恢复', link: '/stages/stage-07/01-tool-pairing-compaction-and-overflow-recovery' },
          { text: '7.2 Goal 事件溯源与 CAS 续跑', link: '/stages/stage-07/02-goal-event-sourcing-and-turn-stopping' },
          { text: '7.3 子代理命名树与最小权限', link: '/stages/stage-07/03-subagent-tree-and-least-privilege' },
          { text: '7.4 Agent Teams 无环 DAG 任务板', link: '/stages/stage-07/04-agent-teams-dag-and-write-scopes' },
          { text: '7.5 大作业：Mini Agent Team', link: '/stages/stage-07/05-capstone-mini-agent-team' },
        ],
      },
      {
        text: '第四部 · 阶段 8：Web Studio 与 Evals',
        collapsed: true,
        items: [
          { text: '8.1 Profile/Bundle 统一宿主总装', link: '/stages/stage-08/01-profile-bundle-and-host-assembly' },
          { text: '8.2 Session-Follow SSE 推流与补帧', link: '/stages/stage-08/02-session-follow-and-live-streaming' },
          { text: '8.3 对话节点投影与 Web Studio', link: '/stages/stage-08/03-conversation-projection-and-studio-ui' },
          { text: '8.4 Agent Evals 轨迹回归门禁', link: '/stages/stage-08/04-agent-evals-and-trajectory-regression' },
          { text: '8.5 大作业：Mini-DSH Studio', link: '/stages/stage-08/05-capstone-mini-dsh-studio' },
        ],
      },
      {
        text: '第四部 · 阶段 9：配置树、压缩代际与协议扩展',
        collapsed: true,
        items: [
          { text: '9.1 YAML 配置树、Profile 与 HMR', link: '/stages/stage-09/01-declarative-yaml-profile-and-hmr' },
          { text: '9.2 压缩代际与 SessionHandle 锁', link: '/stages/stage-09/02-compressed-generations-and-handles' },
          { text: '9.3 会话投影注册表与冷读缓存', link: '/stages/stage-09/03-session-projections-and-cache' },
          { text: '9.4 DeepSeek 协议扩展与 2PC 水位', link: '/stages/stage-09/04-deepseek-wire-extensions-and-replay' },
          { text: '9.5 大作业：DSH Production Kernel', link: '/stages/stage-09/05-capstone-dsh-production-kernel' },
        ],
      },
      {
        text: '第四部 · 阶段 10：OS 沙箱、PTY、LSP 与 Worktree',
        collapsed: true,
        items: [
          { text: '10.1 子进程 Seam 与 OS 进程沙箱', link: '/stages/stage-10/01-subprocess-seam-and-os-sandbox' },
          { text: '10.2 Shell、持久终端与后台任务', link: '/stages/stage-10/02-shell-persistent-terminals-and-jobs' },
          { text: '10.3 TypeScript LSP 与内容寻址附件', link: '/stages/stage-10/03-lsp-diagnostics-and-attachments' },
          { text: '10.4 Git Worktree 与 Plan 模式', link: '/stages/stage-10/04-git-worktrees-and-plan-mode' },
          { text: '10.5 大作业：DSH Local Runtime', link: '/stages/stage-10/05-capstone-dsh-local-runtime' },
        ],
      },
      {
        text: '第四部 · 阶段 11：全协议、Typert RPC 与多端平台',
        collapsed: true,
        items: [
          { text: '11.1 有状态 PTC、MCP HTTP 与 ACP', link: '/stages/stage-11/01-mcp-streamable-http-acp-and-stateful-ptc' },
          { text: '11.2 宿主级 Schedule 与 Webhook', link: '/stages/stage-11/02-schedule-cron-and-webhook-runtime' },
          { text: '11.3 Typert RPC 网关与阅读状态', link: '/stages/stage-11/03-typert-rpc-gateway-and-read-state' },
          { text: '11.4 ui-slots、双视图、Desktop 与 SDK', link: '/stages/stage-11/04-ui-slots-desktop-ipc-and-sdk' },
          { text: '11.5 大作业：完整 DSH 平台模块', link: '/stages/stage-11/05-capstone-complete-dsh-platform' },
        ],
      },
      {
        text: '第五部：终极总装与插件扩展实战',
        collapsed: false,
        items: [
          { text: '12.1 12 层统一宿主总装', link: '/stages/stage-12/01-unified-twelve-layer-assembly' },
          { text: '12.2 端到端请求全链路追踪', link: '/stages/stage-12/02-end-to-end-request-lifecycle-trace' },
          { text: '12.3 扩展点与插件契约全景', link: '/stages/stage-12/03-extension-points-and-plugin-contracts' },
          { text: '12.4 实战：全栈第三方代码审查插件', link: '/stages/stage-12/04-building-fullstack-third-party-plugin' },
          { text: '12.5 毕业设计：完整 Unified DSH', link: '/stages/stage-12/05-capstone-complete-unified-dsh' },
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
      message: 'MIT 开源 · 从大一新生到精通 LLM 与 Agent',
      copyright: 'Learn LLM & Agent with DSH',
    },
  },
})
