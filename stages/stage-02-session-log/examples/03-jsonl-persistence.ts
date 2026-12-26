/**
 * 示例 2-3：JSONL 持久化与进程崩溃恢复
 *
 * 运行：pnpm stage2:ex3
 *
 * 模拟 Agent 在第 1 轮刚写入用户消息后进程突然崩溃（没有写 turn/end），
 * 重启后 JsonlSessionStore.open() 自动检测未闭合轮次并补齐 `turn/end (interrupted)` 与 `session/end-seed`！
 */

import * as os from 'node:os'
import * as path from 'node:path'
import * as fs from 'node:fs'
import { JsonlSessionStore, Session } from '../capstone/session-engine.ts'

// 1. 创建独立临时目录并初始化 JSONL 存储仓库
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-dsh-stage2-'))
const store = new JsonlSessionStore(tmpDir)

// 2. 创建会话并绑定到磁盘文件（crash-demo.v1.jsonl），此后每次 append 都会同步追加一行 JSONL
console.log('1) 创建会话并绑定 JSONL 落盘:', tmpDir)
const s1 = new Session('crash-demo')
const detach = store.attach(s1)

// 3. 写入第 1 轮开始与用户消息后，刻意不写 turn/end 就解除绑定，模拟进程突然崩溃/断电
s1.append('turn/start', { turn: 1 })
s1.append('user/message', {
  turn: 1,
  step: 1,
  message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '帮我分析一下代码...' }] },
})
detach()

// 4. 模拟重启恢复：store.open() 会扫描未闭合的 turn/start，
//    预期输出末尾自动多出 seq=2 turn/end (reason: "interrupted") 和 seq=3 session/end-seed
console.log('2) 模拟进程重启，重新打开会话并自动修复崩溃尾部...')
const recovered = store.open('crash-demo')
for (const ev of recovered.events()) {
  console.log(`  seq=${ev.seq} type=${ev.type}`, JSON.stringify(ev.data))
}

// 5. 清理本次实验产生的临时目录
fs.rmSync(tmpDir, { recursive: true, force: true })
