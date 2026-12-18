// tpd.mjs — WorkBuddy 每日 token 配额（6004 / CraftRateTPDLimit）跟踪。
//
// ── 为什么要单独一个模块 ──────────────────────────────────────────
// 6004 不是积分不足，也不是请求太快。官方 CodeBuddy bundle 里的错误码枚举写得很清楚：
//
//   6000 CraftRateLimit      通用限流
//   6001 CraftRateTPSLimit   Tokens Per Second
//   6002 CraftRateTPMLimit   Tokens Per Minute
//   6003 CraftRateTPHLimit   Tokens Per Hour
//   6004 CraftRateTPDLimit   Tokens Per Day   ← 就是它
//   6005 CraftRateRPSLimit   Requests Per Second
//   6006 CraftRateRPMLimit   Requests Per Minute
//   6007 CraftRateRPHLimit   Requests Per Hour
//   6008 CraftRateRPDLimit   Requests Per Day
//   14001 UsageLimitExceeded 积分/额度用完（这个才是「余额用完」）
//
// 所以 6004 = **按 token 的日配额**，跟积分余额是两个独立的闸。
// 这也解释了为什么 hy4-preview 在夜里 credit=0（免费）时照样撞 6004——
// 免费的是积分，token 配额照算。
//
// ── 实测天花板（从历史 429 反推，含 cache hit 的 token）────────────────
//   deepseek-v4.1-flash   ≈ 2.0 亿 token / 日
//   step-5-preview        ≈ 1.0 亿
//   hy4-preview           ≈ 0.5 亿
//   minimax-m3.1-flash    ≈ 2.1 亿
//
// 口径是 **prompt + completion 的全部 token（cache 命中也算）**。
// 依据：撞线时 miss 只有 0.05 亿却撞了，而 total 稳定在 2.01 亿；
//      若按 miss 算，step-5 撞线时 miss 才 0.13 亿，解释不了别的模型 2 亿才撞。
//
// ── 关键：DSH 每次请求都重发全量历史 ───────────────────────────────
// 你这边 agent 会话的平均 prompt 是 **26~35 万 token / 次**，
// 所以 2 亿的天花板 ≈ 只够 600 次请求。一个长会话跑几十轮就到了。
// 这才是「总是超频」的真正原因——不是频率高，是每次带的上下文太重。

import fs from 'node:fs'
import path from 'node:path'

// 实测天花板（token / 日）。未列出的模型用 DEFAULT_CAP。
export const CAPS = {
  'deepseek-v4.1-flash': 200e6,
  'deepseek-v4-pro': 200e6,
  'step-5-preview': 100e6,
  'hy4-preview': 50e6,
  'hy4-preview-x': 50e6,
  'minimax-m3.1-flash': 210e6,
  'glm-5.3': 100e6,
  'glm-5.3-flash': 100e6,
  'kimi-k3-1': 100e6,
}
const DEFAULT_CAP = 100e6

// ── 上限测算（2026-12-17）────────────────────────────────────────────
// 一次 6004 撞线 = 该模型真实日配额的一次观测：撞线那一刻滚动 24h 的
// token 用量。插件里的「测算」按钮把这些观测写成 tpd-calibration.json，
// 这里读它，capOf 就会用实测上限替换估算值（热加载，不用重启桥）。
let calCache = { file: null, mtimeMs: -1, data: null }
export function readCalibration(here) {
  const f = path.join(here, 'tpd-calibration.json')
  try {
    const st = fs.statSync(f)
    if (calCache.file === f && calCache.mtimeMs === st.mtimeMs) return calCache.data
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''))
    const data = j && typeof j === 'object' && j.models ? j : null
    calCache = { file: f, mtimeMs: st.mtimeMs, data }
    return data
  } catch { return null }
}

export function capOf(model, cal) {
  const measured = Number(cal?.models?.[model]?.cap)
  if (Number.isFinite(measured) && measured > 0) return measured
  return CAPS[model] ?? DEFAULT_CAP
}

/** measured=由撞线观测得出；known=早先实测的静态表；estimate=没有证据的保守估算 */
export function capSourceOf(model, cal) {
  if (Number(cal?.models?.[model]?.cap) > 0) return 'measured'
  return CAPS[model] ? 'known' : 'estimate'
}

const DAY_MS = 24 * 3600 * 1000

/**
 * 一个账号的 TPD 状态。
 *
 * 用「滚动 24 小时」而不是「自然日」来估算，因为实测重置钟点不固定
 * （同一个模型出现过 8 种不同的 reset 时刻），说明它不是北京 0 点切，
 * 而是从某个锚点起每 24 小时滚一次。滚动窗口更保守、更安全。
 */
export function createTpd(here, acct) {
  const stateFile = path.join(acct.dir, 'tpd-state.json')

  // 进程内保留最近 24h 的按模型累计（环形，最多 24*60 分钟粒度）
  // 结构：{ model: [[minuteMs, tokens], ...] }
  let buckets = {}
  // 被上游 6004 拦下过的模型 → { resetAt, at }
  let blocked = {}
  // 撞线观测台账：{ model, at, used, resetAt }。blocked 到期会被 prune 掉，
  // hits 永久留着（最多 500 条），供「测算」更新上限。
  let hits = []

  let raw = null
  try {
    // 注意：PowerShell 的 Set-Content -Encoding UTF8 会写 BOM（EF BB BF），
    // 而 JSON.parse 遇到 BOM 直接抛 "Unexpected token"。手工编辑过状态文件时
    // 就会踩到，所以这里统一剥掉再解析。
    raw = JSON.parse(fs.readFileSync(stateFile, 'utf8').replace(/^\uFEFF/, ''))
    if (raw?.buckets) buckets = raw.buckets
    if (raw?.blocked) blocked = raw.blocked
    if (Array.isArray(raw?.hits)) hits = raw.hits.slice()
  } catch {}

  const sumUsedAt = (model, at = Date.now()) => {
    const cut = at - DAY_MS
    return (buckets[model] ?? []).filter(([t]) => t > cut && t <= at).reduce((s, [, v]) => s + v, 0)
  }

  // 旧状态没有 hits：把现存 blocked 里的撞线记录补进 hits。必须在 prune 之前做，
  // 因为 blocked 过期会被删掉，那时就再也算不出当时用了多少 token。
  let migrated = false
  for (const [model, b] of Object.entries(blocked)) {
    if (!b || !Number.isFinite(b.at)) continue
    if (hits.some((h) => h && h.model === model && h.at === b.at)) continue
    hits.push({ model, at: b.at, used: sumUsedAt(model, b.at), resetAt: b.resetAt ?? null })
    migrated = true
  }

  let lastSave = 0
  const save = (force = false) => {
    const now = Date.now()
    if (!force && now - lastSave < 5000) return
    lastSave = now
    try {
      fs.mkdirSync(acct.dir, { recursive: true })
      fs.writeFileSync(stateFile, JSON.stringify({ buckets, blocked, hits }))
    } catch {}
  }
  if (migrated) save(true)

  const prune = (now) => {
    const cut = now - DAY_MS
    for (const m of Object.keys(buckets)) {
      const arr = buckets[m].filter(([t]) => t > cut)
      if (arr.length) buckets[m] = arr
      else delete buckets[m]
    }
    for (const m of Object.keys(blocked)) {
      const r = blocked[m]?.resetAt
      if (r) {
        const rt = new Date(r.replace(' ', 'T') + '+08:00').getTime()
        if (Number.isFinite(rt) && rt < now) delete blocked[m]
      } else if (now - (blocked[m]?.at ?? 0) > DAY_MS) delete blocked[m]
    }
  }

  return {
    /** 记一次真实请求。token 口径 = prompt + completion（含 cache hit） */
    add(row) {
      const now = Date.now()
      const tok = (row.p || 0) + (row.c || 0)
      if (!tok) return
      const min = Math.floor(now / 60000) * 60000
      const arr = buckets[row.model] ?? (buckets[row.model] = [])
      const last = arr[arr.length - 1]
      if (last && last[0] === min) last[1] += tok
      else arr.push([min, tok])
      prune(now)
      save()
    },

    /** 上游回了 6004 → 记住这个模型被封到什么时候 */
    markBlocked(model, resetAt) {
      const at = Date.now()
      const used = sumUsedAt(model, at)
      blocked[model] = { at, resetAt: resetAt ?? null }
      // 同一 resetAt 的多次 6004 只记一次；若总量更大则更新它
      const dup = hits.find((h) => h && h.model === model && ((resetAt && h.resetAt === resetAt) || Math.abs(h.at - at) < 600000))
      if (!dup) hits.push({ model, at, used, resetAt: resetAt ?? null })
      else if (used > dup.used) dup.used = used
      if (hits.length > 500) hits = hits.slice(-500)
      save(true)
    },

    /** 撞线观测台账（供插件「测算」读取） */
    hits() { return hits.map((h) => ({ ...h })) },

    /** 该模型当前是否处于 6004 冷却中 */
    blockedUntil(model) {
      const b = blocked[model]
      if (!b) return null
      if (b.resetAt) {
        const rt = new Date(b.resetAt.replace(' ', 'T') + '+08:00').getTime()
        if (Number.isFinite(rt) && rt > Date.now()) return b.resetAt
        delete blocked[model]
        return null
      }
      return b.resetAt ?? '未知'
    },

    /** 某模型最近 24h 用了多少 token */
    used24h(model) {
      const cut = Date.now() - DAY_MS
      return (buckets[model] ?? []).filter(([t]) => t > cut).reduce((s, [, v]) => s + v, 0)
    },

    /** 汇总：每个模型的用量 / 天花板 / 占用比 */
    snapshot() {
      prune(Date.now())
      const cal = readCalibration(here)
      const models = new Set([...Object.keys(buckets), ...Object.keys(blocked)])
      const out = []
      for (const m of models) {
        const used = this.used24h(m)
        const cap = capOf(m, cal)
        out.push({
          model: m,
          used,
          cap,
          percent: cap ? Math.round((used / cap) * 100) : null,
          blockedUntil: this.blockedUntil(m),
          capSource: capSourceOf(m, cal),
        })
      }
      return out.sort((a, b) => (b.percent ?? 0) - (a.percent ?? 0))
    },
  }
}
