/**
 * 阶段 4 大作业模块：支持 allow-once / allow-session / deny 的交互审批策略插件
 *
 * 对应 dsh 源码：packages/interaction/approval/ 与 docs/subsystems/approval.zh.md
 *
 * 核心设计意图：
 * - 将“是否需要询问用户（tools/pre-execute 策略）”与“如何向用户弹窗询问（ctx.approval 服务）”解耦；
 * - 引入 allow-session 会话级记忆缓存，避免每次编辑都重复弹窗引发“审批疲劳（Approval Fatigue）”；
 * - 缓存仅保存在当前插件 apply() 的闭包内，随作用域销毁而自动回收，不会跨会话泄漏授权。
 */

import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { ApprovalService, ToolExecutionEnvelope } from './tool-pipeline.ts'

/**
 * 用户面对审批请求时可做出的三种决策：
 * - `allow-once`：仅放行当前这一次调用，下次仍需再次确认
 * - `allow-session`：在当前插件生命周期（会话）内免除对该工具的重复询问
 * - `deny`：拒绝此次调用，并由流水线把拒绝原因回传给模型
 */
export type ApprovalChoice = 'allow-once' | 'allow-session' | 'deny'

/**
 * 交互审批回调函数签名。
 * @param env 冻结后的工具调用信封，确保 UI 展示的参数与最终执行参数完全一致
 * @param reason 策略插件给出的审批原因说明
 * @returns 用户做出的三态审批选择（支持同步返回或异步 Promise）
 */
export type ApprovalPromptHandler = (
  env: Readonly<ToolExecutionEnvelope>,
  reason: string,
) => Promise<ApprovalChoice> | ApprovalChoice

/**
 * 审批策略插件的配置选项。
 */
export interface ApprovalPolicyOptions {
  /** 需要发起审批的高风险工具名称列表（未传时默认拦截 ws_edit 与 run_shell） */
  readonly riskyTools?: readonly string[]
  /** 审批询问回调函数（CLI 中弹 y/a/n，测试中可注入确定性决策） */
  readonly askHandler: ApprovalPromptHandler
}

/**
 * 创建交互式审批策略插件。
 *
 * 职责与挂载契约：
 * 1. 声明 `inject: ['tools']`，确保在工具注册表就绪后才挂载 `tools/pre-execute` 钩子；
 * 2. 通过 `provides: ['approval']` 注册 `ApprovalService`，供流水线在遇到 `ask` 决策时消费；
 * 3. 非高风险工具或已被 `allow-session` 放行的工具必须调用 `next()`，绝不能直接短路返回 `allow`，
 *    否则会吞掉下游其他插件的安全拦截。
 *
 * @param options 审批策略配置
 * @returns 可交给 `ctx.plugin(...)` 加载的插件定义
 */
export function createApprovalPolicyPlugin(options: ApprovalPolicyOptions): PluginDefinition {
  // 1. 预处理高风险工具集合为 Set，使每次 pre-execute 检查保持 O(1) 查找开销
  const riskySet = new Set(options.riskyTools ?? ['ws_edit', 'run_shell'])

  return {
    name: 'approval-policy',
    inject: ['tools'],
    provides: ['approval'],
    apply(ctx: MiniContext) {
      // 2. 会话级已授权工具集合：闭包私有状态，ctx.dispose() 后自然随引用释放
      const sessionAllowedTools = new Set<string>()

      // 3. 实现 ctx.approval 服务：流水线仅在 pre-execute 返回 ask 时才会调用这里
      const service: ApprovalService = {
        /**
         * 执行一次审批询问，并在必要时把工具加入会话白名单。
         * @param env 冻结的工具调用信封
         * @param reason 触发审批的原因
         * @returns true 表示允许继续进入单调守卫与执行阶段，false 表示拒绝
         */
        async ask(env, reason) {
          // 3.1 二次兜底检查：若同批次已有先发调用写入了 allow-session，直接放行避免重复弹窗
          if (sessionAllowedTools.has(env.name)) {
            return true
          }
          // 3.2 调用宿主注入的交互 handler 获取用户选择
          const choice = await options.askHandler(env, reason)
          // 3.3 仅在 allow-session 时记住工具名，后续同会话调用自动豁免弹窗
          if (choice === 'allow-session') {
            sessionAllowedTools.add(env.name)
            return true
          }
          // 3.4 allow-once 放行本次，deny 返回 false 由流水线生成 APPROVAL_REJECTED
          return choice === 'allow-once'
        },
      }

      // 4. 向当前作用域提供审批服务；若缺少此注册，流水线将按 fail-closed 策略默认拒绝 ask
      ctx.provide('approval', service)

      // 5. 在 tools/pre-execute waterfall 上挂载前置审批拦截规则
      ctx.on(
        'tools/pre-execute',
        (
          env: ToolExecutionEnvelope,
          next: () => unknown,
        ) => {
          // 5.1 仅对高风险且尚未获得会话授权的工具返回 ask 决策
          if (riskySet.has(env.name) && !sessionAllowedTools.has(env.name)) {
            return {
              action: 'ask' as const,
              reason: `高风险工具 "${env.name}" 请求变更状态`,
            }
          }
          // 5.2 非命中场景必须委派 next()，保留下游其他策略插件的拦截与审查能力
          return next()
        },
      )
    },
  }
}
