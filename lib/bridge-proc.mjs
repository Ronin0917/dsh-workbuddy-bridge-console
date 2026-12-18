// lib/bridge-proc.mjs — 管桥进程：起/停/重启 + 健康探测 + 日志。
//
// 桥跑在哪：**不是 DSH 进程内**（server.mjs 是独立 node 程序，有自己的崩溃半径）。
// 但它也**不依赖用户预装的 run-loop.cmd**：插件自己 spawn 一个，挂了再拉起，
// 并把 pid 记在 pid 文件里。DSH 重启后插件会重新接管（发现端口有活桥就复用）。
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { pluginDir, dataDir, loadSettings, saveSettings } from './store.mjs'
import { bridgeKey } from './bridge-key.mjs'

export const DEFAULT_PORT = 18777

function envPort() {
  const n = Number(process.env.WB_BRIDGE_PORT)
  return Number.isInteger(n) && n > 1024 && n < 65536 ? n : null
}

/** 当前生效的桥端口：环境变量 > bridge.json 里存的自选端口 > 默认 18777。 */
export function bridgePort() {
  return envPort() || loadSettings().port || DEFAULT_PORT
}
export function bridgeBase() {
  return `http://127.0.0.1:${bridgePort()}`
}

/** 这个端口现在能不能 bind（没人占）。 */
export function isPortFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.once('error', () => resolve(false))
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)))
  })
}

/** 从 start 向后找一个空闲端口；找不到就用系统随机空闲端口。 */
export async function pickFreePort(start = DEFAULT_PORT, tries = 60) {
  for (let p = start; p < start + tries && p < 65536; p++) {
    if (await isPortFree(p)) return p
  }
  return await new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
}

/**
 * 选好本次要用的端口并存进 bridge.json。
 *  · 设了 WB_BRIDGE_PORT → 照用（测试/手动指定；被占也不改）
 *  · bridge.json 里已有 port、端口空闲或上面跑的就是自己的桥 → 沿用
 *  · 第一次用，或者存的端口被别的程序占了 → 从 18777 起找空闲端口，存下来
 * 返回 { port, changed, from, source }。
 */
export async function ensurePort() {
  const e = envPort()
  if (e) return { port: e, changed: false, from: null, source: 'env' }
  const s = loadSettings()
  if (s.port) {
    if (await isPortFree(s.port)) return { port: s.port, changed: false, from: s.port, source: 'saved' }
    const h = await probe()
    // 只有自称标记不够：还必须是本插件目录拉起的那个进程，才允许沿用其端口。
    // 同 runtime 的另一份安装 / 旧测试桥 / 仿冒 healthz 一律不接管，顺延到新的空闲端口。
    if (isVerifiedOwnBridge(h)) return { port: s.port, changed: false, from: s.port, source: 'saved' }
    const p = await pickFreePort(s.port + 1)
    saveSettings({ ...s, port: p })
    return { port: p, changed: true, from: s.port, source: 'auto' }
  }
  // 旧版 bridge.json 没有 port：默认端口空着 → 用它；默认端口上已经是自己的桥 → 沿用；
  // 被别的程序占着 → 顺延找一个空闲端口。
  if (await isPortFree(DEFAULT_PORT)) {
    saveSettings({ ...s, port: DEFAULT_PORT })
    return { port: DEFAULT_PORT, changed: true, from: null, source: 'auto' }
  }
  const h = await probe()
  if (isVerifiedOwnBridge(h)) {
    saveSettings({ ...s, port: DEFAULT_PORT })
    return { port: DEFAULT_PORT, changed: true, from: null, source: 'adopt' }
  }
  const p = await pickFreePort(DEFAULT_PORT + 1)
  saveSettings({ ...s, port: p })
  return { port: p, changed: true, from: null, source: 'auto' }
}
export function bridgeLogFile() {
  return path.join(pluginDir(), 'bridge.log')
}
function pidFile() {
  return path.join(pluginDir(), 'bridge.pid')
}
function serverScript() {
  // ⚠ 不能取 URL.pathname：Windows 上是 /C:/... 且百分号编码（中文目录直接 ENOENT）。
  return fileURLToPath(new URL('./bridge/server.mjs', import.meta.url))
}
/** 桥运行时用的 node：优先带 Electron 的 DSH 自带（跨平台），否则当前进程。 */
function nodeExe() {
  return process.execPath
}

export function bridgeGet(pathname, timeoutMs = 2500) {
  // 1.5.0 起桥的 /v1/* 要 Bearer 密钥（/healthz 是公开探针）：
  // 以前的 bridgeGet 没带 Authorization，导致 /v1/tpd 全 401 → 插件 /status 的限额条全变 0。
  const headers = pathname === '/healthz' ? {} : { authorization: 'Bearer ' + bridgeKey() }
  return new Promise((resolve) => {
    const req = http.get(bridgeBase() + pathname, { timeout: timeoutMs, headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        try { resolve({ ok: true, status: res.statusCode, json: JSON.parse(text) }) }
        catch { resolve({ ok: false, error: `bad json` }) }
      })
    })
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }) })
    req.on('error', (e) => resolve({ ok: false, error: e.code || e.message }))
  })
}

/** 桥是否活着（看 /healthz）。 */
export async function probe() {
  const h = await bridgeGet('/healthz')
  return h.ok ? h.json : null
}

/**
 * /healthz 的 runtime/authRequired 只是「自称」，不能单独当成本插件实例的证明。
 * 接管已有桥之前，必须同时满足：有正整数 pid、该 pid 确实在执行本插件目录的
 * lib/bridge/server.mjs（isOurBridgeProcess 用本机进程命令行核对）。
 * 只给「拒绝接管」用；stopBridge 已有同样的命令行核验才杀进程，不会误杀。
 *
 * 命令行核验在 Windows 要起一次同步 PowerShell CIM（约 0.5 秒），而 watchdog 每 60 秒
 * 会同时经过 ensurePort 与后续探活；因此只缓存「核验通过」的 pid 10 分钟，避免每分钟
 * 阻塞 DSH 宿主线程两次。失败的核验从不缓存；桥重启换了 pid 会重新核验。
 */
const verifiedPidCache = new Map()
const VERIFIED_PID_TTL_MS = 10 * 60_000
export function isVerifiedOwnBridge(h) {
  if (!h || h.runtime !== 'dsh-workbuddy-bridge' || h.authRequired !== true) return false
  const pid = Number(h.pid)
  if (!Number.isInteger(pid) || pid <= 0) return false
  const now = Date.now()
  const cachedAt = verifiedPidCache.get(pid)
  if (Number.isFinite(cachedAt) && now - cachedAt < VERIFIED_PID_TTL_MS) return true
  const ok = isOurBridgeProcess(pid)
  if (ok) verifiedPidCache.set(pid, now)
  else verifiedPidCache.delete(pid)
  return ok
}

/**
 * 拉起桥（不带守护；停止由 stop() 负责）。等到子进程真的 spawn 成功才返回 pid；
 * 启动失败（例如 Electron 路径不对、没有权限）通过 Promise 拒绝返回给调用方，
 * 并始终挂着一个 error 监听，绝不让 ChildProcess 的 error 变成未处理异常打崩 DSH。
 */
export function spawnBridge() {
  const logFile = bridgeLogFile()
  try { fs.mkdirSync(path.dirname(logFile), { recursive: true }) } catch {}
  const out = fs.openSync(logFile, 'a')
  return new Promise((resolve, reject) => {
    let child = null
    let settled = false
    const removeOwnPid = (pid) => {
      if (!Number.isInteger(pid) || pid <= 0) return
      try { if (fs.readFileSync(pidFile(), 'utf8').trim() === String(pid)) fs.unlinkSync(pidFile()) } catch {}
    }
    const onError = (e) => {
      if (!settled) {
        settled = true
        removeOwnPid(child?.pid)
        reject(new Error(`启动桥进程失败：${e?.message ?? e}`))
      } else {
        // spawn 之后的 error 也要消费掉；只记日志，不让宿主进程因未处理的 error 事件退出。
        try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] bridge child error: ${e?.stack || e?.message || e}\n`) } catch {}
        removeOwnPid(child?.pid)
      }
    }
    try {
      child = spawn(nodeExe(), [serverScript()], {
        env: {
          ...process.env,
          WB_BRIDGE_PORT: String(bridgePort()),
          WB_DATA_DIR: dataDir(),
          // Host 与桥进程共用同一把按账号的刷新锁（见 lib/token-lock.mjs）
          WB_LOCK_DIR: path.join(pluginDir(), 'locks'),
          WB_BRIDGE_AUTH_KEY: bridgeKey(),
          // DSH 桌面版是 Electron：用它的 exe 跑 node 脚本必须置这个开关
          ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        },
        stdio: ['ignore', out, out],
        detached: true,
      })
    } catch (e) {
      try { fs.closeSync(out) } catch {}
      onError(e)
      return
    }
    try { fs.closeSync(out) } catch {}
    child.on('error', onError)
    child.once('spawn', () => {
      if (settled || !child.pid) return
      settled = true
      try { fs.writeFileSync(pidFile(), String(child.pid)) } catch {}
      child.unref()
      resolve(child.pid)
    })
  })
}

/** 结束桥：先看 pid 文件；若端口仍被占（例如旧版 run-loop 拉起的桥），杀占端口的那个。 */
export async function stopBridge() {
  let pid = null
  try { pid = Number(fs.readFileSync(pidFile(), 'utf8').trim()) } catch {}
  const current = await probe()
  const own = !!(current && current.runtime === 'dsh-workbuddy-bridge' && current.authRequired === true)
  if (own) {
    // PID 文件会陈旧，PID 也可能被系统复用。优先信 /healthz 自报的 pid（新版桥才有），
    // 并用本机进程命令行核对确实在跑本插件目录的 server.mjs；旧版桥没有 healthz.pid 时
    // 才退回 pid 文件里的进程。核对不过就绝不下杀手，宁可返回「未停止」。
    let target = null
    if (Number.isInteger(current.pid) && current.pid > 0) {
      if (isOurBridgeProcess(current.pid)) target = current.pid
    } else if (pid && isOurBridgeProcess(pid)) {
      target = pid
    }
    if (target) { try { process.kill(target) } catch {} }
  }
  // 等 2 秒；端口还活着只报告，绝不按端口反查并杀陌生进程。
  let still = false
  for (let i = 0; i < 8; i++) {
    await sleep(250)
    still = !!(await probe())
    if (!still) break
  }
  if (still) {
    try { fs.unlinkSync(pidFile()) } catch {}
    return { ok: false, error: '桥未停止，或端口仍被其他进程占用；未终止占用者，请检查后重试' }
  }
  try { fs.unlinkSync(pidFile()) } catch {}
  return { ok: !(await probe()) }
}

/**
 * 本机该 PID 的命令行是否确实在执行本插件的 lib/bridge/server.mjs。
 * Windows 用 PowerShell CIM 取 CommandLine 再按 UTF-8 Base64 带回（避开中文路径的 OEM 乱码）；
 * Linux 读 /proc；macOS 用 ps。任何查询失败都按「不是」处理（安全优先）。
 */
export function isOurBridgeProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  const wanted = serverScript().replace(/\\/g, '/').toLowerCase()
  try {
    let cmd = ''
    if (process.platform === 'win32') {
      const ps = `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if($p -and $p.CommandLine){[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($p.CommandLine))}`
      const b64 = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 8000, windowsHide: true }).trim()
      if (!b64) return false
      cmd = Buffer.from(b64, 'base64').toString('utf8')
    } else if (process.platform === 'linux') {
      cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ')
    } else {
      cmd = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 5000 }).trim()
    }
    return cmd.replace(/\\/g, '/').toLowerCase().includes(wanted)
  } catch { return false }
}

/** 起桥（若没活）+ 等待可用。返回 { ok, already, pid }。 */
export async function ensureBridge() {
  const existing = await probe()
  if (existing) {
    if (!isVerifiedOwnBridge(existing)) {
      return { ok: false, error: '端口上已有服务自称是 WorkBuddy 桥，但 PID/进程命令行核验未通过（不是本插件实例）；未接管，请换一个空闲端口' }
    }
    return { ok: true, already: true, pid: Number(existing.pid) }
  }
  let pid
  try { pid = await spawnBridge() } catch (e) { return { ok: false, error: String(e?.message || e) } }
  for (let i = 0; i < 80; i++) {
    await sleep(250)
    const h = await probe()
    // 刚拉的子进程必须自报刚才那个 pid；避免等待期间端口被别人（或别一份安装）抢先。
    if (h && h.runtime === 'dsh-workbuddy-bridge' && h.authRequired === true && Number(h.pid) === pid) return { ok: true, already: false, pid }
  }
  return { ok: false, error: '20 秒内桥没响应' }
}

export async function restartBridge() {
  const was = await probe()
  if (was) {
    const stopped = await stopBridge()
    if (!stopped.ok) return stopped
  }
  return ensureBridge()
}

export function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }
export function tailLog(lines = 25) {
  try {
    const text = fs.readFileSync(bridgeLogFile(), 'utf8')
    return text.split('\n').slice(-lines).join('\n')
  } catch { return '' }
}
