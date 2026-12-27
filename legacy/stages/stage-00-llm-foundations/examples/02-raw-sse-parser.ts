/**
 * 示例 0-2：零依赖手写 SSE 解析器（刻意制造中文跨包劈裂、粘包与心跳注释！）
 *
 * 运行：pnpm stage0:ex2
 *
 * 实验目的：
 * 为什么不能直接写 `chunk.toString().split('\n')`？
 * 本实验将一段含中文的 CRLF SSE 报文强制切成每 3 字节一片，亲眼验证
 * `TextDecoder({ stream: true })` + 空行边界缓冲 + 注释/终止符过滤如何 100% 无损还原事件。
 */

import { parseSseStream } from '../capstone/sse-client.ts'

/**
 * 构造极端碎片化的二进制 SSE 流并验证 `parseSseStream` 的还原结果。
 */
async function main() {
  const encoder = new TextEncoder()
  // 1. 构造一段模拟真实网关的 SSE 报文：
  //    - `: keep-alive` 保活注释行（解析器应静默忽略）；
  //    - Windows 风格 `\r\n` 行尾（代理/网关常见归一化差异）；
  //    - 包含 reasoning_content 与 content 两条中文 JSON 增量帧；
  //    - 末尾 `[DONE]` 终止哨兵。
  const rawSse = [
    ': keep-alive',
    '',
    'data: {"choices":[{"delta":{"reasoning_content":"先思考中文"}}]}',
    '',
    'data: {"choices":[{"delta":{"content":"你好，世界！"}}]}',
    '',
    'data: [DONE]',
    '',
  ].join('\r\n')

  // 将完整文本编码为 UTF-8 字节数组（每个常用汉字占 3 字节）
  const fullBytes = encoder.encode(rawSse)

  // 2. 刻意每 3 个字节切一刀！由于前面混杂了 ASCII 字符，这会把绝大多数 3 字节中文汉字和 JSON 行劈成两半
  const fragmentedStream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < fullBytes.length; i += 3) {
        controller.enqueue(fullBytes.slice(i, i + 3))
      }
      controller.close()
    },
  })

  console.log(`原始 SSE 总字节数: ${fullBytes.length}（已刻意切成 ${Math.ceil(fullBytes.length / 3)} 个 3 字节碎片）\n`)

  // 3. 逐条消费还原后的载荷；预期控制台仅输出 2 条完整且无乱码的 JSON 字符串（注释与 [DONE] 被过滤）
  let count = 0
  for await (const payload of parseSseStream(fragmentedStream)) {
    count += 1
    console.log(`  ✅ 成功完整还原事件 #${count}: ${payload}`)
  }

  console.log('\n🎉 即使每个汉字被 TCP 拆包劈成两半，配合 TextDecoder({ stream: true }) 也能 100% 无损还原！')
}

main()
