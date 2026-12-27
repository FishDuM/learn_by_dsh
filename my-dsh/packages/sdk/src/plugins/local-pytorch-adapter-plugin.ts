/**
 * 零内核改动全栈插件 3：本地 PyTorch 推理适配器热插拔插件（`local-pytorch-adapter-plugin`）。
 *
 * 将指向 `llm-from-scratch` 本地 SSE 服务（`http://127.0.0.1:<port>/v1/chat/completions`）的
 * `OpenAICompatibleAdapter` 热替换进平台 `GatewayHolder`；
 * 在插件作用域销毁时自动恢复之前的网关，确保零残留。
 */

import type { Context, PluginDefinition } from '../../../core/src/index.ts'
import {
  LlmGateway,
  OpenAICompatibleAdapter,
  type DeepSeekWireExtensionRegistry,
} from '../../../llm/src/index.ts'
import type { GatewayHolder } from '../platform.ts'

export const LOCAL_PYTORCH_PLUGIN_NAME = 'local-pytorch-adapter-plugin'

export interface LocalPytorchAdapterPluginOptions {
  /** 本地 `llm-from-scratch` 服务端口，默认 `8000`。 */
  readonly port?: number
  /** 可选覆盖模型名称，默认 `'llm-from-scratch-local'`。 */
  readonly model?: string
  /** 可选 API Key（本地服务通常留空）。 */
  readonly apiKey?: string
  /** 可选适配器名称。 */
  readonly adapterName?: string
  /** 可选自定义 `fetch` 实现（便于离线测试验证 SSE 协议解析）。 */
  readonly fetchImpl?: typeof fetch
  /** 可选协议扩展头注册表。 */
  readonly extensionRegistry?: DeepSeekWireExtensionRegistry
}

/**
 * 构造本地 PyTorch SSE 服务热插拔插件。
 */
export function createLocalPytorchAdapterPlugin(
  options: LocalPytorchAdapterPluginOptions = {},
): PluginDefinition {
  const port = options.port ?? 8000
  const model = options.model ?? 'llm-from-scratch-local'
  const adapterName = options.adapterName ?? `local-pytorch:${port}`
  const endpointUrl = `http://127.0.0.1:${port}/v1/chat/completions`

  return {
    name: LOCAL_PYTORCH_PLUGIN_NAME,
    inject: ['gatewayHolder'],
    apply(ctx: Context) {
      const gatewayHolder = ctx.get<GatewayHolder>('gatewayHolder')!

      const adapter = new OpenAICompatibleAdapter({
        name: adapterName,
        baseUrl: endpointUrl,
        apiKey: options.apiKey,
        fetchImpl: options.fetchImpl,
        extensionRegistry: options.extensionRegistry,
      })

      const gateway = new LlmGateway({
        providers: [adapter],
        retryPolicy: {
          maxAttempts: 1,
          baseDelayMs: 0,
          maxDelayMs: 0,
        },
      })

      const restoreGateway = gatewayHolder.swap(gateway, adapterName, model)

      ctx.scope.onDispose(() => {
        restoreGateway()
      })
    },
  }
}
