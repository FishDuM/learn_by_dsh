import { defineConfig } from 'vitepress'

export default defineConfig({
  lang: 'zh-CN',
  title: 'Learn Agent with DSH',
  description: '以 DeepSeek Harness 为蓝本，从零分 9 阶段精写 2026 生产级 AI Agent 工程百科',
  base: process.env.DOCS_BASE ?? '/',
  cleanUrls: true,
  lastUpdated: true,

  themeConfig: {
    siteTitle: 'Mini-DSH 深度学习书',
    search: {
      provider: 'local',
      options: {
        translations: {
          button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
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
      { text: '9 阶段总路线', link: '/guide/roadmap' },
      {
        text: '全部 9 阶段（45 讲已完结）',
        items: [
          { text: '阶段 0：LLM 底层与上下文经济学（5 讲）', link: '/stages/stage-00/01-how-llm-works' },
          { text: '阶段 1：万物皆插件与 Cordis 微内核（5 讲）', link: '/stages/stage-01/01-why-everything-is-a-plugin' },
          { text: '阶段 2：事件溯源会话日志（5 讲）', link: '/stages/stage-02/01-event-sourcing-and-append-only' },
          { text: '阶段 3：多模型流式网关与弹性（5 讲）', link: '/stages/stage-03/01-stream-chunk-protocol' },
          { text: '阶段 4：受守卫的工具流水线与 Spill（5 讲）', link: '/stages/stage-04/01-tool-schema-and-validation' },
          { text: '阶段 5：Context Engineering 与 ReAct（5 讲）', link: '/stages/stage-05/01-context-engineering-and-prompt-assembly' },
          { text: '阶段 6：前沿生态 Skills/MCP/PTC（5 讲）', link: '/stages/stage-06/01-agent-skills-progressive-disclosure' },
          { text: '阶段 7：Goal 续跑与 Agent Teams（5 讲）', link: '/stages/stage-07/01-tool-pairing-compaction-and-overflow-recovery' },
          { text: '阶段 8：Mini-DSH Studio 与 Evals（5 讲）', link: '/stages/stage-08/01-profile-bundle-and-host-assembly' },
        ],
      },
      { text: 'DSH 源码对照', link: '/guide/dsh-source-map' },
    ],

    sidebar: [
      {
        text: '启航指南',
        items: [
          { text: '零基础入门与环境准备', link: '/guide/getting-started' },
          { text: '9 阶段百万字连载总路线图', link: '/guide/roadmap' },
          { text: 'DeepSeek Harness 源码对照图谱', link: '/guide/dsh-source-map' },
          { text: '小白常见问题排查 (FAQ)', link: '/guide/faq' },
        ],
      },
      {
        text: '阶段 0：LLM 底层与上下文经济学 ✅',
        collapsed: true,
        items: [
          { text: '0.1 Token、自回归、采样与推理模型', link: '/stages/stage-00/01-how-llm-works' },
          { text: '0.2 原生 HTTP、SSE 字节流与优雅取消', link: '/stages/stage-00/02-http-sse-and-streaming' },
          { text: '0.3 KV Cache、Prefix Caching 与成本经济学', link: '/stages/stage-00/03-kv-cache-and-context-economics' },
          { text: '0.4 JSON Schema 与 Function Calling', link: '/stages/stage-00/04-structured-output-and-function-calling' },
          { text: '0.5 大作业实战：dsh-chat-cli 完整项目', link: '/stages/stage-00/05-capstone-dsh-chat-cli' },
        ],
      },
      {
        text: '阶段 1：万物皆插件 · Cordis 微内核 ✅',
        collapsed: true,
        items: [
          { text: '1.1 为什么 dsh 选择“万物皆插件”', link: '/stages/stage-01/01-why-everything-is-a-plugin' },
          { text: '1.2 Context IoC、inject 与能力 Seam', link: '/stages/stage-01/02-context-ioc-and-capability-seams' },
          { text: '1.3 五种事件分发模式与 Waterfall', link: '/stages/stage-01/03-five-event-dispatch-modes' },
          { text: '1.4 作用域树、可逆副作用与 HMR 热重载', link: '/stages/stage-01/04-scope-tree-effects-and-hmr' },
          { text: '1.5 大作业实战：MiniCordis 宿主引擎', link: '/stages/stage-01/05-capstone-plugin-host-engine' },
        ],
      },
      {
        text: '阶段 2：事件溯源会话日志 ✅',
        collapsed: true,
        items: [
          { text: '2.1 事件溯源与“模型可见即已记录”', link: '/stages/stage-02/01-event-sourcing-and-append-only' },
          { text: '2.2 Surface 无损遮蔽与双视图投影', link: '/stages/stage-02/02-surface-vs-transcript' },
          { text: '2.3 JSONL 落盘、崩溃修复与 v0→v1 迁移', link: '/stages/stage-02/03-jsonl-persistence-and-crash-recovery' },
          { text: '2.4 Fork 界碑与跨会话全文检索', link: '/stages/stage-02/04-session-fork-and-search' },
          { text: '2.5 大作业实战：Session TimeMachine', link: '/stages/stage-02/05-capstone-session-timemachine' },
        ],
      },
      {
        text: '阶段 3：多模型流式网关与弹性 ✅',
        collapsed: true,
        items: [
          { text: '3.1 封闭联合 StreamChunk 与交错分块', link: '/stages/stage-03/01-stream-chunk-protocol' },
          { text: '3.2 StreamAssembler 与取消前缀保全', link: '/stages/stage-03/02-stream-assembler-and-interruption' },
          { text: '3.3 Waterfall 重试、三态熔断与 Failover', link: '/stages/stage-03/03-waterfall-retry-and-circuit-breaker' },
          { text: '3.4 双适配器 Seam 与实时预算护栏', link: '/stages/stage-03/04-multi-provider-adapter-and-quota' },
          { text: '3.5 大作业实战：Mini LLM Gateway', link: '/stages/stage-03/05-capstone-mini-llm-gateway' },
        ],
      },
      {
        text: '阶段 4：受守卫的工具流水线与 Spill ✅',
        collapsed: true,
        items: [
          { text: '4.1 Tool Schema DSL 与白名单投影', link: '/stages/stage-04/01-tool-schema-and-validation' },
          { text: '4.2 六步受守卫流水线与单调守卫', link: '/stages/stage-04/02-six-stage-guarded-pipeline' },
          { text: '4.3 并行安全池与独占屏障调度', link: '/stages/stage-04/03-parallel-pool-and-exclusive-barrier' },
          { text: '4.4 Spill 溢写与 Read-Before-Edit 防线', link: '/stages/stage-04/04-spill-storage-and-fs-guards' },
          { text: '4.5 大作业实战：Guarded Workspace Runner', link: '/stages/stage-04/05-capstone-guarded-workspace-runner' },
        ],
      },
      {
        text: '阶段 5：Context Engineering 与 ReAct ✅',
        collapsed: true,
        items: [
          { text: '5.1 静态段落与动态上下文分离', link: '/stages/stage-05/01-context-engineering-and-prompt-assembly' },
          { text: '5.2 收件箱状态机：followup/steer/inject', link: '/stages/stage-05/02-inbox-state-machine' },
          { text: '5.3 Turn/Step 双层 ReAct 循环', link: '/stages/stage-05/03-turn-step-react-lifecycle' },
          { text: '5.4 取消前缀保全与 request-finish 重试', link: '/stages/stage-05/04-cancellation-and-turn-stopping' },
          { text: '5.5 大作业实战：Mini-Claude-Code', link: '/stages/stage-05/05-capstone-mini-claude-code' },
        ],
      },
      {
        text: '阶段 6：前沿生态 Skills/MCP/PTC ✅',
        collapsed: false,
        items: [
          { text: '6.1 Agent Skills 渐进式披露', link: '/stages/stage-06/01-agent-skills-progressive-disclosure' },
          { text: '6.2 MCP JSON-RPC 2.0 与 Stdio 桥接', link: '/stages/stage-06/02-mcp-protocol-and-stdio-bridge' },
          { text: '6.3 PTC 程序化工具调用与沙箱', link: '/stages/stage-06/03-ptc-programmatic-tool-calling' },
          { text: '6.4 能力组合与安全边界', link: '/stages/stage-06/04-sandbox-boundaries-and-capability-composition' },
          { text: '6.5 大作业实战：DSH-Ext Workbench', link: '/stages/stage-06/05-capstone-dsh-ext-workbench' },
        ],
      },
      {
        text: '阶段 7：Goal 续跑与 Agent Teams ✅',
        collapsed: false,
        items: [
          { text: '7.1 配对平衡压缩与溢出恢复', link: '/stages/stage-07/01-tool-pairing-compaction-and-overflow-recovery' },
          { text: '7.2 Goal 事件溯源与 CAS 续跑', link: '/stages/stage-07/02-goal-event-sourcing-and-turn-stopping' },
          { text: '7.3 子代理命名树与最小权限', link: '/stages/stage-07/03-subagent-tree-and-least-privilege' },
          { text: '7.4 Agent Teams 无环 DAG 任务板', link: '/stages/stage-07/04-agent-teams-dag-and-write-scopes' },
          { text: '7.5 大作业实战：Mini Agent Team', link: '/stages/stage-07/05-capstone-mini-agent-team' },
        ],
      },
      {
        text: '阶段 8：Mini-DSH Studio 与 Evals ✅',
        collapsed: false,
        items: [
          { text: '8.1 Profile/Bundle 统一宿主总装', link: '/stages/stage-08/01-profile-bundle-and-host-assembly' },
          { text: '8.2 Session-Follow SSE 推流与补帧', link: '/stages/stage-08/02-session-follow-and-live-streaming' },
          { text: '8.3 对话节点投影与 Web Studio', link: '/stages/stage-08/03-conversation-projection-and-studio-ui' },
          { text: '8.4 Agent Evals 轨迹回归门禁', link: '/stages/stage-08/04-agent-evals-and-trajectory-regression' },
          { text: '8.5 终极毕业设计：Mini-DSH Studio', link: '/stages/stage-08/05-capstone-mini-dsh-studio' },
        ],
      },
    ],

    outline: {
      level: [2, 3],
      label: '本页目录',
    },

    docFooter: {
      prev: '上一节',
      next: '下一节',
    },

    footer: {
      message: '基于 MIT 协议开源 · 蓝本源自 DeepSeek Harness (deepseek-ai/deepseek-harness)',
      copyright: 'Copyright © 2026 Learn Agent with DSH',
    },
  },
})
