/**
 * 示例 03：Vixie Cron 调度服务与 GitHub HMAC-SHA256 Webhook
 *
 * 演示要点：
 * 1. 演示 `dom` 与 `dow` 同时受限时采用 OR 语义（经典 Vixie Cron）；
 * 2. 演示 `ScheduleService` 的 `expectedUpdatedAt` 乐观并发锁；
 * 3. 启动真实 `GitHubWebhookAdapter`，在 JSON 解析前对原始字节执行常量时间 HMAC 校验并返回 202。
 */

import crypto from 'node:crypto'
import {
  nextCronTime,
  ScheduleService,
  WebhookRuntime,
  GitHubWebhookAdapter,
} from '../capstone/automation-triggers.ts'

async function main() {
  const base = new Date('2026-01-04T00:00:00Z')
  console.log('OR 语义 (0 9 15 * 1, UTC):', nextCronTime('0 9 15 * 1', base, 'UTC').toISOString())
  console.log('时区语义 (0 9 * * *, Asia/Shanghai):', nextCronTime('0 9 * * *', base, 'Asia/Shanghai').toISOString())

  const scheduler = new ScheduleService({ minDeliveryIntervalMs: 1000 })
  const job = scheduler.create({
    name: 'weekly-audit',
    timing: { kind: 'weekly', dayOfWeek: 1, hour: 9, minute: 0, timeZone: 'Asia/Shanghai' },
    target: 'session',
    targetSessionId: 'main',
  })
  console.log('创建调度任务:', job.id, 'nextRunAt:', new Date(job.nextRunAt ?? 0).toISOString())

  const runtime = new WebhookRuntime()
  const disposeRule = runtime.register({
    id: 'print-push',
    provider: 'github',
    event: 'push',
    handler: (delivery) => {
      console.log('收到冻结 Webhook 投递:', delivery.event, 'frozen=', Object.isFrozen(delivery))
    },
  })

  const adapter = new GitHubWebhookAdapter({ secret: 'example-secret', runtime })
  try {
    const { url } = await adapter.start(0)
    const raw = Buffer.from(JSON.stringify({ ref: 'refs/heads/main' }))
    const sig = `sha256=${crypto.createHmac('sha256', 'example-secret').update(raw).digest('hex')}`
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': sig,
      },
      body: raw,
    })
    console.log('GitHub Webhook HTTP 状态码:', res.status)
    await new Promise((r) => setTimeout(r, 30))
  } finally {
    await disposeRule()
    await adapter.close()
    scheduler.dispose()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
