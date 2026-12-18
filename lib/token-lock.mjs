// lib/token-lock.mjs — 按账号串行化「会轮换 refreshToken 的令牌操作」。
//
// WorkBuddy 的 refresh 是一次性轮换：同一个 refreshToken 被并发使用两次，后到的那次
// 可能直接把账号踢下线。Host（余额/签到/目录）和内置桥（推理/定时刷新/额度查询）
// 是两个独立进程，所以既要进程内排队，也要跨进程互斥。
//
// 跨进程锁不再用「到期就删锁文件」的办法：那种回收方式有 TOCTOU，两个等待者可能同时
// 判定旧锁过期，后一个把前一个刚建好的新锁删掉。现在直接用操作系统持有的命名互斥：
//   · Windows：命名管道（\\.\pipe\...）服务端；同名第二个 listen 得到 EADDRINUSE。
//   · Linux：抽象命名空间 Unix socket（\0 开头，不落盘）。
//   · 其它平台：按 lockDir+label 哈希到一个本机回环 TCP 端口（同样由内核持有）。
// 持有者崩溃时内核会自动释放，所以根本没有需要回收的陈旧锁，也没有 mtime 判过期。
// 锁目录仍由 WB_LOCK_DIR / <pluginDir>/locks 传入，只用于派生稳定的互斥名。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import net from 'node:net'

const held = new Map()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function mutexTarget(lockDir, label) {
  const key = crypto.createHash('sha256').update(`${path.resolve(lockDir)}|${label}`).digest('hex').slice(0, 32)
  if (process.platform === 'win32') return { kind: 'pipe', address: `\\\\.\\pipe\\dsh-workbuddy-token-${key}` }
  if (process.platform === 'linux') return { kind: 'pipe', address: `\0dsh-workbuddy-token-${key}` }
  // 其它平台（如 macOS）：本机 TCP 监听也由内核在进程退出时自动释放，不落任何锁文件。
  const port = 20000 + (parseInt(key.slice(0, 8), 16) % 40000)
  return { kind: 'tcp', port }
}

/**
 * 单次 listen 尝试也必须受截止时间约束。部分平台上同名 Windows 管道的第二次 listen
 * 可能挂起等待（直到持有者关闭才继续），只在外层 catch(EADDRINUSE) 后检查时间不够：
 * 这里用一个定时器给每次尝试设硬上限；超时后如果迟到的 listening 真的成功，立即 close，
 * 绝不留下一个调用方以为没拿到、实际却占着名字的“幽灵锁”。
 */
function listenExclusive(target, timeoutMs) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((sock) => sock.destroy())
    let settled = false
    let timer = null
    const clear = () => { if (timer) { clearTimeout(timer); timer = null } }
    const onError = (e) => {
      if (settled) return // 超时后的 error 只负责被消费，不改变已经拒绝的结果
      settled = true; clear(); server.removeListener('listening', onListening); reject(e)
    }
    const onListening = () => {
      if (settled) { try { server.close() } catch {} ; return }
      settled = true; clear(); resolve(server)
    }
    // 常驻 error 监听：正常持有锁期间以及超时后迟到的 error 都不能变成未处理异常。
    server.on('error', onError)
    server.once('listening', onListening)
    if (Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => {
        if (settled) return
        settled = true; timer = null
        try { server.close() } catch {}
        const e = new Error('listen deadline exceeded')
        e.code = 'ETIMEDOUT'
        reject(e)
      }, Math.max(0, timeoutMs))
    }
    try {
      if (target.kind === 'tcp') server.listen(target.port, '127.0.0.1')
      else server.listen(target.address)
    } catch (e) { onError(e) }
  })
}

function closeExclusive(server) {
  if (!server) return Promise.resolve()
  return new Promise((resolve) => {
    try { server.close(() => resolve()) } catch { resolve() }
  })
}

/** 等本地队列前一位让出；超时返回 false，不把调用方无限挂在队首的 promise 上。 */
function waitForTurn(prev, timeoutMs) {
  if (!prev) return Promise.resolve(true)
  if (timeoutMs <= 0) return Promise.resolve(false)
  return new Promise((resolve) => {
    let done = false
    let timer = null
    const finish = (ok) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      resolve(ok)
    }
    timer = setTimeout(() => finish(false), timeoutMs)
    prev.then(() => finish(true), () => finish(true))
  })
}

/**
 * 同一账号的 fn 串行执行（进程内 Promise 队列 + 操作系统级跨进程互斥）。
 * fn 抛错会原样传给调用方；锁一定会释放；等待超时就报错，绝不抢走仍在运行者的锁。
 */
export async function withTokenRefreshLock(lockDir, label, fn, { timeoutMs = 30000, waitMs = 60 } = {}) {
  fs.mkdirSync(lockDir, { recursive: true })
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0)
  const timeoutError = () => new Error(`等待账号 ${label} 的令牌刷新锁超时`)
  const key = `${path.resolve(lockDir)}|${label}`
  const prev = held.get(key)
  let releaseLocal
  const mine = new Promise((resolve) => { releaseLocal = resolve })
  const chain = (prev ? prev.catch(() => {}) : Promise.resolve()).then(() => mine)
  held.set(key, chain)
  if (prev) {
    // 进程内排队同样是等待锁：前一个持有者很慢时，等待者也必须按 timeoutMs 超时，
    // 不能等前一个结束再拿到锁（否则跨进程的 timeout 检查根本走不到）。
    const gotTurn = await waitForTurn(prev, deadline - Date.now())
    if (!gotTurn) {
      releaseLocal()
      if (held.get(key) === chain) held.delete(key)
      throw timeoutError()
    }
  }

  let server = null
  const target = mutexTarget(lockDir, label)
  try {
    for (;;) {
      const left = deadline - Date.now()
      if (left <= 0) throw timeoutError()
      try {
        // 把剩余时间传给单次 listen 尝试本身：即使底层 listen 挂住，也会准时拒绝。
        server = await listenExclusive(target, left)
        break
      } catch (e) {
        if (e?.code === 'ETIMEDOUT') throw timeoutError()
        if (e?.code !== 'EADDRINUSE') throw new Error(`获取账号 ${label} 的令牌互斥失败：${e?.message ?? e}`)
        const remain = deadline - Date.now()
        if (remain <= 0) throw timeoutError()
        await sleep(Math.min(waitMs + Math.floor(Math.random() * 40), remain))
      }
    }
    return await fn()
  } finally {
    await closeExclusive(server)
    releaseLocal()
    if (held.get(key) === chain) held.delete(key)
  }
}
