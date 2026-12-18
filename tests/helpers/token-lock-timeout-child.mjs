// 测试用子进程：mode=holder 持有锁 holdMs；mode=waiter 带 timeoutMs 竞争。
// stdout 每行一个 JSON，父进程据 after(ms) 判断 timeout 是否真的在截止时间生效。
import { withTokenRefreshLock } from '../../lib/token-lock.mjs'

const [lockDir, label, mode, holdMs, timeoutMs] = process.argv.slice(2)
const t0 = Date.now()
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n')
try {
  await withTokenRefreshLock(lockDir, label, async () => {
    say({ ok: true, phase: 'acquired', mode, after: Date.now() - t0 })
    await new Promise((resolve) => setTimeout(resolve, Number(holdMs) || 0))
  }, { timeoutMs: Number(timeoutMs) || 30000, waitMs: 20 })
  say({ ok: true, phase: 'done', mode, after: Date.now() - t0 })
} catch (e) {
  say({ ok: false, phase: 'timeout', mode, after: Date.now() - t0, error: String(e?.message || e) })
  process.exitCode = 2
}
