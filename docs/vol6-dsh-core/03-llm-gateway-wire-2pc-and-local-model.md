# 03 LLM 网关、Wire Extensions 2PC 与本地模型接入

在 Agent 系统里，大模型服务从来不是一个“调用必成功、格式永远一致、延迟恒定”的纯函数。生产环境中同时存在多种截然不同的后端：云端 OpenAI/DeepSeek 兼容接口、带推理思考链（reasoning content）的专属端点、需要额外握手协议的 Wire Extensions 通道，以及跑在本机 GPU 或 CPU 上的 `llm-from-scratch` 自研推理服务。它们各自有不同的流式分片格式、不同的错误码、不同的上下文缓存计费口径，以及随时可能出现的抖动、限流与用户中途取消。

`@my-dsh/llm` 的职责，是在上层 ReAct 循环与底层异构模型之间立起一道稳定、可观测、可计量的网关屏障。它通过统一的 `StreamChunk` 协议抹平厂商差异，用 `StreamAssembler` 守住“取消时保留已输出前缀”的体验底线，借助熔断器/重试/故障转移扛住上游抖动，用两阶段提交（2PC）水位线治理 DeepSeek Wire Extensions 的持久化状态，并用 `TokenMeter` 与 AES-256-GCM `CredentialStore` 管好账单与凭据。

---

## 统一 `StreamChunk` 协议与 `StreamAssembler` 取消前缀保留

如果让上层工具调度器和前端组件直接解析各家不同的 SSE（Server-Sent Events）原始 JSON，只需接进第三家模型供应商，代码就会退化成一堆难以维护的 `if (provider === ...)` 分支。`@my-dsh/llm` 将所有模型输出归一化为紧凑的判别联合类型 `StreamChunk`：

- `text.delta`：常规可见文本增量；
- `reasoning.delta`：深度思考/推理链文本增量（与正文通道严格分离，避免污染最终回答或误入工具参数）；
- `tool_call.delta`：流式工具调用分片（包含 `index`、`id`、`name` 与不断拼接的 JSON `argumentsFragment`）；
- `usage`：权威 token 用量统计（含输入、输出、缓存命中读取与缓存写入）；
- `finish`：正常结束原因（`stop`、`tool_calls`、`length`、`content_filter`）。

在用户按 `Esc` 或点击“停止生成”的那一瞬间，最糟糕的实现是直接把正在组装的半成品消息丢弃，或者让 UI 显示了一半而会话日志里却空无一物。`StreamAssembler` 专门为此维护了一台状态机：**只要流已经吐出了哪怕一个可见字符或一段有效的思考前缀，取消操作（`abort`）就会把流收敛为 `cancelled` 终态，并完整保留已经收到的前缀文本（`partialText` / `partialReasoning`），同时严格丢弃尚未闭合的半截 `tool_call` 参数**。

为什么对“文本前缀”和“半截工具调用”要区别对待？答案在于安全性与因果一致性：已经展示给用户的半句分析文本是既成事实，丢弃会让对话上下文莫名断裂，也浪费了已经计费的 token；但一个只收到 `{"path": "/etc/hos` 的半截工具参数既无法解析也绝不能触发执行，更不能以 `tool_use` 块的形式写入会话历史——否则下一轮请求 LLM API 时，服务商会因为“存在未配对的 `tool_call_id`”而直接返回 400 错误，把整条会话锁死。

```ts
export type StreamChunk =
  | { type: 'text.delta'; text: string }
  | { type: 'reasoning.delta'; text: string }
  | { type: 'tool_call.delta'; index: number; id?: string; name?: string; argsDelta: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number; cachedInputTokens?: number }
  | { type: 'finish'; reason: 'stop' | 'tool_calls' | 'length' | 'content_filter' }

export interface AssembledMessage {
  text: string
  reasoning: string
  toolCalls: Array<{ id: string; name: string; arguments: string }>
  status: 'complete' | 'cancelled'
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number }
}

export class StreamAssembler {
  private text = ''
  private reasoning = ''
  private readonly calls = new Map<number, { id: string; name: string; arguments: string }>()
  private usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }

  push(chunk: StreamChunk): void {
    switch (chunk.type) {
      case 'text.delta':
        this.text += chunk.text
        break
      case 'reasoning.delta':
        this.reasoning += chunk.text
        break
      case 'tool_call.delta': {
        const entry = this.calls.get(chunk.index) ?? { id: '', name: '', arguments: '' }
        if (chunk.id) entry.id = chunk.id
        if (chunk.name) entry.name = chunk.name
        entry.arguments += chunk.argsDelta
        this.calls.set(chunk.index, entry)
        break
      }
      case 'usage':
        this.usage = {
          inputTokens: chunk.inputTokens,
          outputTokens: chunk.outputTokens,
          cachedInputTokens: chunk.cachedInputTokens ?? 0,
        }
        break
      case 'finish':
        break
    }
  }

  finalize(cancelled: boolean): AssembledMessage {
    const completeCalls: Array<{ id: string; name: string; arguments: string }> = []
    if (!cancelled) {
      const sorted = [...this.calls.entries()].sort((a, b) => a[0] - b[0])
      for (const [, call] of sorted) {
        if (call.id && call.name) {
          completeCalls.push({ ...call })
        }
      }
    }
    return {
      text: this.text,
      reasoning: this.reasoning,
      toolCalls: completeCalls,
      status: cancelled ? 'cancelled' : 'complete',
      usage: { ...this.usage },
    }
  }
}
```

这套“前缀保留、半截工具调用丢弃”的语义，保证了会话历史在任意时刻中断后，下一轮依然能干净地继续追问“接着刚才继续”，而不会陷入无法恢复的协议报错。

---

## 熔断器、退避重试与多后端故障转移

面对外部 API 的 `429 Too Many Requests`、`503 Service Unavailable` 或短暂网络抖动，网关需要两套互补的弹性机制：针对偶发毛刺的**指数退避重试（Exponential Backoff with Jitter）**，以及针对持续故障的**熔断器（Circuit Breaker）与故障转移（Failover）**。

![LLM 网关熔断器状态机、退避重试与本地模型适配](/images/v6-llm-gateway-circuit.svg)

在实现流式重试时，有一条极易踩坑的铁律：**只能在收到首个有效分片（First Token / First Chunk）之前进行透明重试**。一旦流已经向用户输出了半句话，上游突然断开连接时，网关绝对不能悄悄换一个模型从头重生成并把新文本拼接到旧文本后面，否则最终结果会变成语法混乱的“双头拼贴”。此时应该如实向上层报告中途中断错误，由上层决定是保留前缀还是提示用户手动续写。

熔断器采用经典三态机控制对某个上游端点的流量：

- **Closed（闭合）**：正常放行请求，记录滑动窗口内的失败率或连续失败次数。对于 `400 Bad Request` 或 `401 Unauthorized` 这类**调用方自身错误**，绝不能计入上游健康度失败计数，否则一条参数非法的提示词就能把整个健康集群熔断。
- **Open（断开）**：当连续瞬时故障（如 5xx、连接重置、超时）达到阈值（例如 5 次），熔断器立即跳闸进入 Open 状态，在冷却窗口（例如 30 秒）内快速失败并自动路由到备选后端（Failover），避免大量并发请求堆死在已经挂掉的节点上。
- **Half-Open（半开）**：冷却期满后，仅放行 1 个探测请求（probe）打向原主节点。若探测成功，重置计数并切回 Closed；若再次失败，立刻重新跳回 Open 并重置冷却计时。

---

## 接入本地 `llm-from-scratch` SSE 适配器

在本书第 3~5 卷中，我们从零预训练、微调并用 RL 强化了本地模型，并通过兼容 OpenAI 协议的 SSE 服务暴露出推理端点。`@my-dsh/llm` 的设计目标之一，就是让自研本地模型与云端旗舰模型在架构上是**完全平权的 Provider**，不需要在上层 Agent 代码里写任何特殊分支。

本地 SSE 适配器主要处理三个与云端 API 不同的现实细节：

1. **轻量凭据与自定义地址**：本地 `http://127.0.0.1:8000/v1/chat/completions` 通常不强制校验真实云端 Key，适配器支持 `apiKeyOptional: true` 与显式本地超时放宽（例如 CPU 推理的首字延迟 TTFT 可能是数秒甚至十几秒，不应沿用云端的严苛 5 秒首字超时）。
2. **严格的 SSE 帧缓冲与断行拼接**：HTTP 分块传输（chunked encoding）经常把一行 `data: {"choices":...}` 劈成两半跨 TCP 包到达。适配器必须按 `\n\n` 或 `\n` 维护跨分片行缓冲区，逐行剥离 `data:` 前缀，遇到 `[DONE]` 哨兵时干净收尾。
3. **能力协商（Capability Flags）**：本地小模型可能暂不支持并发 `tool_calls` 或提示词缓存计费。适配器在注册表里如实声明 `capabilities: { tools, reasoning, jsonMode, promptCache }`，网关和 Prompt 装配器会据此自动降级（例如改为单工具或文本约束模式），而不是发出模型根本无法理解的字段。

---

## DeepSeek Wire Extensions 与两阶段提交（2PC）水位线

当 Agent 会话需要与具备持久连接或服务端上下文状态的扩展协议（如 DeepSeek Wire Extensions）交互时，出现了一个经典的分布式一致性难题：**客户端本地的只追加事件日志与远端服务端的 Wire 状态游标如何保持同步？**

如果客户端先把新消息发给远端并推进远端水位线（watermark），但紧接着在本地落盘前进程崩溃，重启后客户端会以为这条消息没发过，重发就会造成远端重复追加；反之，如果先写本地日志再发远端，发一半网络断了，本地以为成功了，远端却缺失这段状态。

`@my-dsh/llm` 用简明的 **2PC（两阶段提交）水位线协议**收口这一风险：

![DeepSeek Wire Extensions 两阶段提交（2PC）与水位线推进](/images/v6-wire-extensions-2pc.svg)

1. **Phase 1 — Prepare（预写与幂等键冻结）**：在发起远程扩展写入前，先生成确定性的 `idempotencyKey`（通常绑定 `sessionId + seq`）与目标水位线 `targetWatermark`，在本地日志追加一条 `wire.pending` 记录并落盘。此时对外部只读视图而言，该变更尚处于“未确认”态。
2. **Phase 2 — Commit / Rollback（确认推进或安全回滚）**：携带 `idempotencyKey` 调用远端 Wire 端点。远端收到相同的 `idempotencyKey` 时保证幂等返回同一确认结果，并返回服务端权威确认的 `committedWatermark`。客户端收到 ACK 后，向本地日志追加 `wire.committed` 事件并推进本地水位线；若确认远端明确拒绝（如校验失败），则追加 `wire.aborted` 事件释放挂起状态。
3. **崩溃恢复对账（Reconciliation）**：重启后如果发现日志尾部存在悬空的 `wire.pending`（没有对应的 `committed` 或 `aborted`），网关先向远端发起一次幂等查询，根据远端是否已受理 `idempotencyKey` 决定补写 `committed` 还是安全重发，彻底杜绝状态分叉。

---

## `TokenMeter` 与 AES-256-GCM `CredentialStore`

网关同时扼守着两个极其敏感的资源：**成本（Token 预算）**与**身份（API 凭据）**。

`TokenMeter` 负责把每一次模型调用的消耗转化为精确的结构化账本，而不是粗略地“把字数除以 4 算个大概”。它分别累加四类口径：常规输入 token（`inputTokens`）、缓存命中读取 token（`cachedInputTokens`）、缓存写入 token（`cacheWriteTokens`）以及输出/推理 token（`outputTokens`）。在支持 Prefix Caching 的模型上，命中缓存的输入单价往往只有未命中的十分之一左右，把这几类分开计量，既能算出真实账单，也能直接验证下一章我们要讲的“KV-Cache 对齐提示词装配”到底省了多少钱。当会话或单轮预算触及 `TokenMeter` 配置的软告警线或硬上限时，网关会发出预算事件或拒绝继续发起昂贵请求。

`CredentialStore` 则负责把用户的 API Key 和 OAuth Token 安全地落盘到本地磁盘，杜绝明文 JSON 散落在用户主目录。它基于 Node.js 原生 `node:crypto` 的 **AES-256-GCM（认证加密）**实现：

- **每次加密生成独立的 12 字节随机 IV（nonce）**：绝不复用同一个 IV，保证即使两次加密完全相同的密钥，密文也截然不同；
- **强制验证 GCM 认证标签（Auth Tag）**：解密时如果密文或 `aad`（附加认证数据，通常绑定 `providerId`）哪怕被篡改了 1 个比特，解密也会立即抛错，而不是返回一段损坏的乱码字符串；
- **严格文件权限**：加密后的凭据仓文件默认以 `0o600`（仅当前用户可读写）写入，并通过临时文件原子替换避免半写损坏。

```ts
import crypto from 'node:crypto'

export interface EncryptedBlob {
  iv: string
  tag: string
  ciphertext: string
}

export class CredentialCipher {
  constructor(private readonly key: Buffer) {
    if (key.length !== 32) {
      throw new Error('AES-256-GCM requires a 32-byte key')
    }
  }

  encrypt(plaintext: string, aad: string): EncryptedBlob {
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv)
    cipher.setAAD(Buffer.from(aad, 'utf8'))
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return {
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: encrypted.toString('base64'),
    }
  }

  decrypt(blob: EncryptedBlob, aad: string): string {
    const iv = Buffer.from(blob.iv, 'base64')
    const tag = Buffer.from(blob.tag, 'base64')
    const ciphertext = Buffer.from(blob.ciphertext, 'base64')
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv)
    decipher.setAAD(Buffer.from(aad, 'utf8'))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  }
}
```

把 `providerId` 作为 `aad` 绑进认证标签，还有一个额外的防混淆价值：即使有人把存储文件里 `openai` 槽位的密文复制粘贴到 `anthropic` 槽位下，解密也会因为 `aad` 不匹配而当场拒绝。

---

## 动手练习

1. **验证取消前缀语义**：向 `StreamAssembler` 依次推入两段 `text.delta`（`"正在分析"`、`"配置文件"`）和一段未完成的 `tool_call.delta`（`index: 0, id: "c1", name: "read_file", argsDelta: "{\"path\": \"src/"`）。分别调用 `finalize(false)` 与 `finalize(true)`，断言取消态完整保留了 `"正在分析配置文件"` 且 `toolCalls` 为空数组。
2. **编写熔断器三态测试**：实现一个简单的 `CircuitBreaker(threshold=3, cooldownMs=200)`，模拟连续 3 次 503 错误触发 Open 状态，断言冷却期内新请求直接快速失败；等待 250ms 后放行 1 个成功探测请求，断言熔断器回到 Closed 状态。同时验证 `400 Bad Request` 不会推进失败计数。
3. **测试 `CredentialCipher` 防篡改**：用 `CredentialCipher` 加密一段密钥并绑定 `aad = "deepseek"`，验证使用 `aad = "openai"` 解密、或翻转 `ciphertext` 的任意 1 个字节后，`decrypt` 均会抛出认证失败异常。
4. **思考题**：为什么流式调用一旦吐出了第 1 个可见文本分片，网关就必须关闭自动透明重试？如果此时上游返回网络中断，你会如何在 UI 与会话日志中清晰地向用户表达“已保留前半段输出，请确认是否继续”？
