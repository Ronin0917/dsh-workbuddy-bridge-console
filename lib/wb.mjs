// lib/wb.mjs — WorkBuddy / CodeBuddy 账号层的 HTTP 客户端。
//
// 设备授权登录（不碰桌面版登录态）、令牌刷新、余额/签到、模型目录；全部只用 fetch。
// 参考：@workbuddy 的 CLI 设备授权接口（2026 实测）：
//   POST /v2/plugin/auth/state?platform=cli     -> { state, authUrl }
//   GET  /v2/plugin/auth/token?state=<state>    -> 登录完成前 code 11217
//   POST /v2/plugin/auth/token/refresh          -> 换 accessToken（refreshToken 轮换）
//   GET  /v3/config                             -> 模型目录
//   POST /v2/billing/meter/get-user-resource    -> 积分余额
//   POST /v2/billing/meter/daily-checkin        -> 每日签到
import crypto from 'node:crypto'

const BASE = 'https://copilot.tencent.com'
const BILLING = 'https://www.codebuddy.cn'
const DOMAIN = 'www.codebuddy.cn'
const CLI_VERSION = '2.168.2'
const UA = `CLI/${CLI_VERSION} CodeBuddy/${CLI_VERSION}`
const UA_BILLING = 'CLI/2.63.2 CodeBuddy/2.63.2'

const NO_AUTH = {
  'X-No-Authorization': 'true',
  'X-No-User-Id': 'true',
  'X-No-Enterprise-Id': 'true',
  'X-No-Department-Info': 'true',
  'X-Domain': DOMAIN,
  'X-Product': 'SaaS',
  'User-Agent': UA,
}

async function api(pathname, { method = 'GET', body, headers } = {}) {
  const r = await fetch(BASE + pathname, {
    method,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...NO_AUTH, ...(headers ?? {}) },
    body: body === undefined ? undefined : JSON.stringify(body ?? {}),
  })
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: r.status, json, text }
}

export function jwtPayload(token) {
  try {
    const p = String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    return JSON.parse(Buffer.from(p, 'base64').toString('utf8'))
  } catch { return {} }
}

/** 发起设备授权。返回 { state, authUrl }。 */
export async function beginAuth(platform = 'cli') {
  const r = await api(`/v2/plugin/auth/state?platform=${encodeURIComponent(platform)}`, { method: 'POST', body: {} })
  if (r.status !== 200 || !r.json?.data?.state) {
    throw new Error(`WorkBuddy 设备授权失败：HTTP ${r.status} ${String(r.text).slice(0, 200)}`)
  }
  return { state: r.json.data.state, authUrl: r.json.data.authUrl }
}

/** 轮询一次授权结果：{ done: true, data } | { pending: true } | { error }。 */
export async function pollAuth(state) {
  const r = await api(`/v2/plugin/auth/token?state=${encodeURIComponent(state)}`)
  const code = r.json?.code
  if (r.status === 200 && code === 0 && r.json?.data?.accessToken) return { done: true, data: r.json.data }
  if (code === 11217) return { pending: true }
  return { done: false, error: `HTTP ${r.status} code=${code} ${r.json?.msg ?? String(r.text).slice(0, 160)}` }
}

/** 用 refreshToken 换新令牌（refresh 会轮换，旧的作废）。 */
export async function refreshAccessToken(token) {
  const r = await api('/v2/plugin/auth/token/refresh', {
    method: 'POST',
    body: {},
    headers: {
      'X-Requested-With': 'XMLHttpRequest',
      'X-Auth-Refresh-Source': 'plugin',
      'X-Refresh-Token': token.refreshToken,
      Authorization: `Bearer ${token.accessToken}`,
      'X-User-Id': token.userId ?? '',
    },
  })
  if (r.status !== 200) throw new Error(`刷新令牌失败：HTTP ${r.status} ${String(r.text).slice(0, 200)}`)
  const d = r.json?.data ?? r.json
  if (!d?.accessToken) throw new Error('刷新返回里没有 accessToken')
  const payload = jwtPayload(d.accessToken)
  const out = {
    accessToken: d.accessToken,
    refreshToken: d.refreshToken ?? token.refreshToken,
    userId: d.userId ?? token.userId ?? payload.sub ?? '',
    expiresAt: d.expiresIn ? Date.now() + d.expiresIn * 1000 : (payload.exp ? payload.exp * 1000 : Date.now() + 28 * 86400000),
    label: token.label,
    loginAt: token.loginAt,
    refreshedAt: new Date().toISOString(),
  }
  return out
}

/** 用 accessToken 构造「资料/余额」接口的头（带机器指纹，和官方桌面端一致）。 */
function billingHeaders(T) {
  const stable = (p) => crypto.createHash('sha256').update(`wb2a:${p}:${T.userId}`).digest('hex').slice(0, 36)
  return {
    Authorization: `Bearer ${T.accessToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/plain, */*',
    Origin: 'https://www.workbuddy.cn',
    Referer: 'https://www.workbuddy.cn/profile/growth-center',
    'User-Agent': UA_BILLING,
    'X-CodeBuddy-Request': '1',
    'X-Domain': DOMAIN,
    'X-User-Id': T.userId,
    'X-No-Enterprise-Id': '1',
    'X-Machine-ID': stable('machine'),
    'X-Session-ID': stable('session'),
  }
}

export async function fetchBalance(T) {
  const res = await fetch(`${BILLING}/v2/billing/meter/get-user-resource`, { method: 'POST', headers: billingHeaders(T), body: '{}' })
  const text = await res.text()
  if (!res.ok) throw new Error(`余额查询 HTTP ${res.status}: ${text.slice(0, 160)}`)
  const doc = JSON.parse(text)
  if (doc.code !== 0) throw new Error(`余额查询 code ${doc.code}: ${doc.msg ?? ''}`)
  const accounts = doc?.data?.Response?.Data?.Accounts ?? []
  // 周期包的 CycleCapacityRemain=0 表示「本周期已用完」，是有效数字，绝不能当成
  // 缺失而回退到 CapacityRemain（后者是包的静态总容量，不随周期消耗递减）。
  // 例：2026-12-19 B 账号体验包 CycleUsed=500 / CycleRemain=0，但 CapacityRemain 仍为500；
  // 上游 Data.TotalDosage 也仍按静态 CapacityRemain 汇总成500，用它会多显示500 假余额。
  const numOrNull = (v) => {
    if (v === null || v === undefined || v === '') return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  let remain = 0, size = 0
  const packages = accounts.map((a) => {
    const cycleSize = numOrNull(a.CycleCapacitySize)
    const capSize = numOrNull(a.CapacitySize)
    const cycleRemain = numOrNull(a.CycleCapacityRemain)
    const capRemain = numOrNull(a.CapacityRemain)
    // 有正的周期容量就严格采用周期剩余（0 也是有效值）；只有完全没有周期容量时才看静态 CapacityRemain。
    const hasCycle = cycleSize !== null && cycleSize > 0
    const s = hasCycle ? cycleSize : (capSize ?? 0)
    const r = hasCycle ? (cycleRemain ?? 0) : (capRemain ?? cycleRemain ?? 0)
    remain += Math.max(0, r)
    size += s
    return { name: a.PackageName ?? '', remain: Math.max(0, r), size: s, end: a.CycleEndTime ?? null }
  })
  return { remain, size, percent: size > 0 ? Math.round((remain / size) * 1000) / 10 : null, packages }
}

export async function dailyCheckin(T) {
  const res = await fetch(`${BILLING}/v2/billing/meter/daily-checkin`, { method: 'POST', headers: billingHeaders(T), body: '{}' })
  const text = await res.text()
  let doc = {}
  try { doc = JSON.parse(text) } catch {}
  const msg = String(doc.msg ?? '')
  const status = doc.code === 10001 || /已签到/.test(msg) ? 'already' : doc.code === 0 ? 'claimed' : 'error'
  return { status, msg, httpStatus: res.status }
}

/** 拉实时模型目录（需要有效 accessToken）。归一化后的形状给 UI 用。 */
export async function fetchCatalog(T) {
  const r = await fetch(`${BASE}/v3/config`, {
    headers: {
      Accept: 'application/json', 'X-Domain': DOMAIN, 'X-Product': 'SaaS', 'X-User-Id': T.userId,
      'x-codebuddy-request': '1', 'User-Agent': UA, Authorization: `Bearer ${T.accessToken}`,
    },
  })
  const text = await r.text()
  if (!r.ok) throw new Error(`拉取模型目录 HTTP ${r.status}: ${text.slice(0, 160)}`)
  const j = JSON.parse(text)
  const models = j?.data?.models ?? j?.models ?? []
  return models.map((m) => {
    const cap = m.capabilities ?? {}
    const rea = m.reasoning ?? {}
    const rawRate = m.credits ?? m.rate ?? null
    const rateNum = typeof rawRate === 'number' ? rawRate : Number((/([0-9]+(?:\.[0-9]+)?)/.exec(String(rawRate ?? '')) || [])[1] ?? NaN)
    return {
      id: m.id,
      name: m.name ?? m.id,
      contextWindow: Number(m.maxInputTokens ?? cap.maxInputTokens) || 0,
      maxTokens: Number(m.maxOutputTokens ?? cap.maxOutputTokens) || 0,
      image: !!(cap.supportsImages ?? m.supportsImages),
      tools: !!(cap.supportsToolCall ?? m.supportsToolCall),
      efforts: (rea.supportedEfforts ?? []).map(String).filter((e) => e !== 'off'),
      rate: Number.isFinite(rateNum) ? rateNum : null,
    }
  })
}

export const constants = { BASE, BILLING, DOMAIN, CLI_VERSION }
