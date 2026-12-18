// 测试用子进程：和一个独立的桥进程一样，用同一把跨进程令牌锁保护临界区。
import fs from 'node:fs'
import { withTokenRefreshLock } from '../../lib/token-lock.mjs'

const [lockDir, label, id, logFile, holdMs] = process.argv.slice(2)
await withTokenRefreshLock(lockDir, label, async () => {
  fs.appendFileSync(logFile, `BEGIN ${id}\n`)
  await new Promise((resolve) => setTimeout(resolve, Number(holdMs) || 100))
  fs.appendFileSync(logFile, `END ${id}\n`)
})
