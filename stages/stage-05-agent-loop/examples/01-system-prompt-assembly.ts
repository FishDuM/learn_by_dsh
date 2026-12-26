/**
 * 示例 5-1：KV Cache 友好的系统提示词组装 (SystemPrompt Sections vs Runtime Context)
 *
 * 运行：pnpm stage5:ex1
 *
 * 实验目标与预期输出：
 * - `section()` 按 `order` 排序拼接，构成稳定的 System Prompt 前缀（高频命中大模型 KV Cache）
 * - 子作用域注册同名 `section` 可精准覆盖父级人设，同时自动继承未重名的全局安全规则
 * - `context()` 承载可能变化的动态信息，被独立打包为 `<runtime-context>` 而绝不污染 System Prompt！
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { createSystemPromptPlugin, type SystemPromptService } from '../capstone/system-prompt.ts'

// 1. 初始化根上下文并挂载 SystemPrompt 插件（未显式传 scopeCtx 时默认注册到 'root' 全局可见）
const ctx = new MiniContext('root')
ctx.plugin(createSystemPromptPlugin())
const sp = ctx.getService<SystemPromptService>('systemPrompt')

// 2. 注册静态段落：order=100 的 persona 永远排在 order=200 的 safety 之前，确保前缀顺序稳定
sp.section({ name: 'persona', order: 100, text: '你是 Mini-DSH，运行在 {{provider}}/{{model}} 上。' })
sp.section({ name: 'safety', order: 200, text: '修改任何文件前，必须先读取确认内容。' })

// 3. 注册动态运行时上下文：cwd 等可能变动的信息单独归入 context()，保护开头的 KV Cache 前缀
sp.context({ name: 'workspace', order: 100, text: '当前工作目录: {{cwd}}' })

// 4. 创建子代理作用域并仅覆盖同名 `persona` 段落（safety 安全准则与 workspace 上下文自动继承保留）
const reviewerScope = ctx.scope('code-reviewer')
sp.section({ name: 'persona', order: 100, text: '你是严格的代码审查子代理，只允许提出改进建议。' }, reviewerScope)

// 5. 分别组装主 Agent 与子 Agent 的提示词，并对比相同变量字典下的输出差异
const rootPrompt = sp.assemble({ scopeId: 'root', variables: { provider: 'deepseek', model: 'deepseek-chat', cwd: '/app' } })
const subPrompt = sp.assemble({ scopeId: reviewerScope.scopeId, variables: { provider: 'deepseek', model: 'deepseek-chat', cwd: '/app' } })

// 6. 观察结果：
//    - 主 Agent 的 `systemText` 包含全局 persona + safety，`runtimeContextText` 独立包裹 `<runtime-context>`
//    - 子 Agent 的 `systemText` 中 `persona` 已被替换为代码审查人设，但全局 `safety` 依然生效
console.log('=== 主 Agent 组装结果 ===')
console.log(rootPrompt.systemText)
console.log('\n--- 动态上下文（独立发送，不污染 System Prompt）---')
console.log(rootPrompt.runtimeContextText)

console.log('\n=== 子 Agent 组装结果（同名 persona 被覆盖）===')
console.log(subPrompt.systemText)

// 7. 释放根上下文，自动清理所有作用域下通过 effect() 登记的段落与上下文
ctx.dispose()
