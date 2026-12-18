/**
 * dsh-workbuddy-bridge — Host 侧（自包含版）
 *
 * 一个 DSH 插件里完成 WorkBuddy 桥的全流程，换一台电脑从零可用：
 *
 *   · 账号    设备授权登录（浏览器打开链接）→ 令牌存到插件自己的数据目录
 *   · 模型    拉上游实时目录 → 选 → 写进桥
 *   · DSH     自动把 workbuddy provider 配进 llm-pi-ai（configEditor，不手改 YAML）
 *   · 桥      插件自带 server.mjs（lib/bridge），自己 spawn、探活、重启
 *   · 开关    6 个功能开关（写 features.json，桥启动时读）
 *
 * 数据目录：$DSH_HOME/workbuddy-bridge/
 *   bridge.json     插件设置（开关 / 自选模型 / providerReady）
 *   bridge.log      桥输出
 *   bridge.pid      桥进程
 *   data/           交给桥 server.mjs 的 WB_DATA_DIR
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  loadSettings, saveSettings, syncBridgeInputs, dataDir, pluginDir,
  listLabels, readToken, writeToken, deleteToken, validLabel, DEFAULT_FEATURES, normalizeMainProviderId,
} from './lib/store.mjs'
import {
  beginAuth, pollAuth, refreshAccessToken, fetchBalance, fetchCatalog, dailyCheckin, jwtPayload,
} from './lib/wb.mjs'
import {
  bridgePort, bridgeBase, bridgeGet, probe, ensureBridge, restartBridge, stopBridge, tailLog, spawnBridge, ensurePort, isVerifiedOwnBridge,
} from './lib/bridge-proc.mjs'
import { installProvider, inspectProvider, buildModelEntry, KEY_ENV, removeProvider, providerDefaultName, updateProviderBaseURLs } from './lib/dsh-setup.mjs'
import { capOf, capSourceOf, readCalibration } from './lib/bridge/tpd.mjs'
import { buildBill } from './lib/bill.mjs'
import { bridgeKey } from './lib/bridge-key.mjs'
import { withTokenRefreshLock } from './lib/token-lock.mjs'

export const name = 'dsh-workbuddy-bridge-console'

const API = '/api/dsh-workbuddy-bridge'

/** 被同源门卫拒绝时把请求头记一行（排障用：到底是 Origin 缺失还是不匹配）。 */
function logForbidden(req) {
  try {
    const h = req.headers || {}
    // 不把 URL 查询串 / Referer 的查询串写盘：state、token 之类可能就藏在里面。
    let referer = null
    if (h.referer) {
      try { const u = new URL(String(h.referer)); referer = u.origin + u.pathname } catch { referer = '[invalid]' }
    }
    const line = JSON.stringify({
      t: new Date().toISOString(), method: req.method, url: String(req.url || '').split('?')[0].slice(0, 120),
      host: h.host ?? null, origin: h.origin ?? null, site: h['sec-fetch-site'] ?? null, mode: h['sec-fetch-mode'] ?? null,
      referer: referer ? referer.slice(0, 120) : null, localPort: req.socket?.localPort ?? null,
    })
    fs.appendFileSync(path.join(pluginDir(), 'api-forbidden.log'), line + '\n')
  } catch {}
}

/** 账号标签 → DSH provider id：main 用 settings.providerId（默认 workbuddy），其它用 workbuddy-<label>。 */
function providerIdFor(label, settings = loadSettings()) {
  // main 的自定义 providerId 不能占用 workbuddy-<label> 命名空间（store 读写时已归一化，
  // 这里再兜一层，防止调用方传进未归一化的 settings 对象导致与某账号 provider 重名）。
  return label === 'main' ? normalizeMainProviderId(settings.providerId) : `workbuddy-${label}`
}
/** 账号标签 → 桥上的路径前缀（baseURL 尾巴）：main 是 /v1，其它是 /<label>/v1。 */
function accountBaseURL(label, settings = loadSettings()) {
  const b = bridgeBase()
  return label === 'main' ? `${b}/v1` : `${b}/${label}/v1`
}

/**
 * 每次启动桥之前调用：确保端口可用（默认 18777 被别的程序占了就自动顺延并写回 bridge.json），
 * 端口变了就顺手把 DSH 里所有 workbuddy provider 的 baseURL 改到新端口。
 */
async function ensurePortSynced(ctx) {
  const before = bridgePort()
  let r
  try { r = await ensurePort() } catch { return { port: before, changed: false } }
  // 不只比 r.changed：端口可能是上一次运行里已经存好、但当时 URL 没写进去（或者写失败被吞了）。
  // 每次都核对 DSH 里 workbuddy 家族的 baseURL 是否指向当前端口；没有差异时 updateProviderBaseURLs 不会调 editor.edit。
  let urls = null
  try { urls = await updateProviderBaseURLs(ctx, r.port, loadSettings().providerId) } catch {}
  return { ...r, urlsUpdated: urls?.ok ? urls.updated : null }
}

/**
 * 首次登录成功后自动选的默认模型：只推荐一个 DeepSeek（deepseek-v4.1-flash）。
 * 登录时先拉实时目录，取目录里还在的那一个；目录里没有它就找目录里其他 deepseek* 的
 * 第一个；再没有就取目录第一个可用模型；拉目录失败用下面这份硬编码兜底。
 */
const AUTO_MODEL_IDS = ['deepseek-v4.1-flash']
const FALLBACK_MODELS = [
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', contextWindow: 1000000, maxTokens: 128000, image: true, efforts: ['low', 'high', 'max'] },
]
function pickAutoModels(cat) {
  const usable = (Array.isArray(cat) ? cat : []).filter((m) => m && m.id && Number(m.contextWindow) > 0)
  let pick = usable.find((m) => AUTO_MODEL_IDS.includes(m.id))
  if (!pick) pick = usable.find((m) => /^deepseek/i.test(String(m.id)))
  if (!pick) pick = usable[0]
  return pick ? [toProviderModel(pick)] : []
}

/** 某账号当前应使用的模型清单：优先该账号的 modelsByAccount，其次沿用该账号 provider 里已有的，再退回全局。 */
function modelsForAccount(ctx, settings, label) {
  const own = settings.modelsByAccount?.[label]
  if (Array.isArray(own) && own.length) return own
  const pool = settings.models ?? []
  const cur = inspectProvider(ctx, providerIdFor(label, settings))
  const ids = Array.isArray(cur.models) ? cur.models : []
  const mapped = ids.map((id) => pool.find((m) => m.id === id)).filter(Boolean)
  return mapped.length ? mapped : pool
}

/**
 * 登录成功后的「一条龙」：没选过模型就先自动选好默认的 DeepSeek 模型 → 给这个账号写 DSH provider → 确保桥在跑（并把新账号路由加载进来）。
 * 让新用户只需要「登录」这一步，不必再手工点 拉目录 / 一键接入 DSH / 启动桥。
 */
async function autoConnectAccount(ctx, label) {
  const out = { providerAdded: null, providerError: null, modelsAuto: false, models: [], bridge: null }
  try { await ensurePortSynced(ctx) } catch {}
  let settings = loadSettings()
  // 账号可能有自己的模型清单（modelsByAccount）。重新登录 / 自动接入时优先用它，
  // 不能用全局 settings.models 把别的账号刚选好的 provider 覆盖掉。
  let models = modelsForAccount(ctx, settings, label)
  if (!Array.isArray(models) || !models.length) {
    let picked = []
    try {
      const cat = await withToken(label, (t) => fetchCatalog(t))
      picked = pickAutoModels(cat)
    } catch {}
    if (!picked.length) picked = FALLBACK_MODELS.map(toProviderModel)
    models = picked
    // 只在该标签没有私有清单、全局也还没有默认清单时，顺手把全局默认补上。
    if (!Array.isArray(settings.models) || !settings.models.length) settings.models = picked
    saveSettings(settings)
    syncBridgeInputs(settings)
    out.modelsAuto = true
  }
  out.models = models.map((m) => m.id)
  try {
    const pid = providerIdFor(label, settings)
    const r = await installProvider(ctx, {
      providerId: pid,
      models: models.map(toProviderModel),
      baseURL: accountBaseURL(label, settings),
      displayName: providerDefaultName(pid),
      bridgeKey: bridgeKey(),
    })
    if (r.ok) {
      out.providerAdded = pid
      settings = loadSettings()
      settings.modelsByAccount = { ...(settings.modelsByAccount ?? {}), [label]: models }
      settings.providerReady = true
      saveSettings(settings)
    } else out.providerError = r.reason ?? '未知'
  } catch (e) { out.providerError = String(e?.message ?? e) }
  try {
    if (loadSettings().autoStart) {
      const h = await probe()
      // 已经有一座桥在跑 → 重启它：桥的账号路由是启动时从 accounts.json 读的，新账号要重启才挂上
      out.bridge = h ? await restartBridge() : await ensureBridge()
    }
  } catch {}
  return out
}

// 账单索引的并发串行化：/bill 可能被多处同时打开（页面 + 刷新），
// buildBill 会增量读 usage.jsonl，串行避免同一 offset 被读两次。
let billQueue = Promise.resolve()
function getBill() {
  const p = billQueue.then(() => buildBill({
    dataDir: dataDir(),
    cacheFile: path.join(pluginDir(), 'billing-index.json'),
  }))
  billQueue = p.catch(() => {})
  return p
}
const FEATURE_DEFS = [
  { id: 'sanitize', label: '渠道校验改写', desc: '改写会触发 11128/11129 的内容；关掉 = 原样转发，上游会拒' },
  { id: 'sseNormalize', label: '流式修复', desc: '修复上游 tool_calls 流里的非法分片；关掉 = DSH 解析崩溃' },
  { id: 'tokenGuard', label: '令牌到期提醒', desc: '令牌快到期 / 续期失败时弹窗' },
  { id: 'checkin', label: '每日自动签到', desc: '每天自动领 WorkBuddy 免费积分' },
  { id: 'budget', label: '积分预警', desc: '花太多 / 余额低时提醒' },
  { id: 'tpd', label: '每日配额跟踪', desc: '跟踪每个模型 6004 日配额' },
]

// 进行中的设备授权（state → 元数据），按插件实例保存
const pending = new Map()

// ───────────────────────── 工具 ─────────────────────────
function sendJson(res, code, obj) {
  const s = JSON.stringify(obj)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(s)
}
const MAX_CONTROL_BODY = 1024 * 1024
function readJson(req, maxBytes = MAX_CONTROL_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let settled = false
    req.on('data', (c) => {
      if (settled) return
      total += c.length
      if (total > maxBytes) {
        settled = true
        chunks.length = 0
        try { req.resume() } catch {}
        const e = new Error('请求体过大'); e.statusCode = 413; reject(e); return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch (e) { e.statusCode = 400; reject(e) }
    })
    req.on('error', reject)
  })
}
function isTrusted(req) {
  const h = req.headers || {}
  if (String(h['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') return false
  const origin = h.origin
  const host = String(h.host || '').toLowerCase()
  const port = String(req.socket?.localPort || '')
  const allowed = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
  if (!origin) {
    // DSH 0.3.x 桌面端的 fetch 不发 Origin / Sec-Fetch-*（实测 1.5.1：POST 的 origin 无、site 无、mode=cors），
    // 为了不打断桌面端只能放行「无 Origin + Host 是本机回环且端口对得上」。
    // 注意：这不是身份证明，只是挡普通浏览器跨站网页的 CSRF 缓解（跨站 POST 会带 Origin 或 Sec-Fetch-Site）。
    // 不要把 DSH 端口暴露到公网/局域网，也不要在本机运行不可信页面。
    try {
      const u = new URL('http://' + host)
      const samePort = !port || u.port === port || (u.port === '' && ['80', '443'].includes(port))
      return allowed.has(u.hostname.toLowerCase()) && samePort
    } catch { return false }
  }
  if (origin === 'null') return false
  try {
    const u = new URL(origin)
    const sameHost = allowed.has(u.hostname.toLowerCase()) && host === u.host.toLowerCase()
    const samePort = !port || u.port === port || (u.port === '' && ['80', '443'].includes(port))
    return sameHost && samePort && ['https:', 'http:'].includes(u.protocol)
  } catch { return false }
}

/**
 * 用主账号令牌（或指定 label）调一次「需要登录」的操作；临期先自动 refresh。
 * refreshToken 会轮换：按账号加 Host 内 + 跨进程（与桥共用）锁，拿锁后重新读盘，
 * 别的请求/桥已刷新过就直接用新令牌，绝不重复消费旧 refreshToken。
 */
async function withToken(label, fn) {
  if (!validLabel(label)) throw new Error('账号标签非法')
  let t = readToken(label)
  if (!t?.accessToken) throw new Error(`账号 ${label} 还没有令牌（先登录）`)
  const needsRefresh = (x) => !!(x?.accessToken && x.refreshToken && x.expiresAt && x.expiresAt - Date.now() < 60_000)
  if (needsRefresh(t)) {
    t = await withTokenRefreshLock(path.join(pluginDir(), 'locks'), label, async () => {
      const cur = readToken(label)
      if (!cur?.accessToken) throw new Error(`账号 ${label} 还没有令牌（先登录）`)
      if (!needsRefresh(cur)) return cur // 等锁期间另一个请求/桥已经刷新好了
      let fresh
      try {
        fresh = await refreshAccessToken(cur)
      } catch (e) {
        // 不再悄悄退回旧令牌继续打上游：刷新失败就明确报错，避免反复消耗旋转后的 refreshToken。
        throw new Error(`账号 ${label} 刷新令牌失败：${String(e?.message ?? e)}`)
      }
      writeToken(label, fresh)
      return fresh
    })
  }
  return fn(t)
}

function tokenInfo(label) {
  const t = readToken(label)
  if (!t) return { label, exists: false }
  const payload = jwtPayload(t.accessToken || '')
  return {
    label,
    exists: true,
    userId: t.userId || payload.sub || null,
    nickname: payload.nickname || null,
    expiresAt: t.expiresAt || null,
    daysLeft: t.expiresAt ? Math.round(((t.expiresAt - Date.now()) / 86400000) * 10) / 10 : null,
    hasRefresh: !!t.refreshToken,
  }
}

function accountUsage(label) {
  const dir = label === 'main' ? dataDir() : path.join(dataDir(), 'accounts', label)
  try {
    const uf = path.join(dir, 'usage.jsonl')
    const st = fs.statSync(uf)
    const from = Math.max(0, st.size - 4 * 1024 * 1024)
    const fd = fs.openSync(uf, 'r')
    const buf = Buffer.alloc(st.size - from)
    fs.readSync(fd, buf, 0, buf.length, from)
    fs.closeSync(fd)
    const since = Date.now() - 24 * 3600 * 1000
    const stats = { requests: 0, credit: 0, input: 0, output: 0, cacheHit: 0 }
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line) continue
      let r
      try { r = JSON.parse(line) } catch { continue }
      if (!r.ts || Date.parse(r.ts) < since) continue
      stats.requests++
      stats.credit += Number(r.credit) || 0
      stats.input += Number(r.p) || 0
      stats.output += Number(r.c) || 0
      stats.cacheHit += Number(r.hit) || 0
    }
    stats.credit = Math.round(stats.credit * 100) / 100
    return stats
  } catch { return null }
}

/** 读桥的 /v1/tpd：每个模型滚动 24h 已用 / 上限 / 占比 / 冷却到几点。 */
async function tpdFor(label) {
  const p = label === 'main' ? '/v1/tpd' : `/${label}/v1/tpd`
  const r = await bridgeGet(p, 3500)
  if (!r.ok || !r.json?.ok) return null
  return Array.isArray(r.json.models) ? r.json.models : []
}

/** 完整读桥的 /v1/tpd（含撞线台账 hits 与已生效的上限校准）。 */
async function tpdPayload(label) {
  const p = label === 'main' ? '/v1/tpd' : `/${label}/v1/tpd`
  const r = await bridgeGet(p, 3500)
  if (!r.ok || !r.json?.ok) return null
  return r.json
}

/** 已删除的账号：保留历史账单，但 UI 要标成「已删除的账号」。 */
function deletedAccounts() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dataDir(), 'deleted-accounts.json'), 'utf8').replace(/^\uFEFF/, ''))
    return j && typeof j.accounts === 'object' ? j.accounts : {}
  } catch { return {} }
}
function writeDeletedAccounts(map) {
  const f = path.join(dataDir(), 'deleted-accounts.json')
  fs.writeFileSync(f + '.tmp', JSON.stringify({ accounts: map }, null, 2), 'utf8')
  fs.renameSync(f + '.tmp', f)
}
function markDeleted(label, meta = {}) {
  const m = deletedAccounts()
  m[label] = { deletedAt: new Date().toISOString(), ...meta }
  writeDeletedAccounts(m)
}
function clearDeleted(label) {
  const m = deletedAccounts()
  if (label in m) { delete m[label]; writeDeletedAccounts(m) }
}

/**
 * 已删除的标签被重新登录时：把旧账号目录改名为不可再被登录占用的归档键
 * （例如 b~deleted~<stamp>），并把删除标记迁到归档键上。这样旧历史仍标为
 * 「已删除的账号」，新登录的同名账号使用全新的 accounts/<label>/usage.jsonl。
 */
function archiveDeletedAccountForReuse(label) {
  const m = deletedAccounts()
  if (!(label in m)) return null
  const oldMeta = m[label] || {}
  const oldDir = path.join(dataDir(), 'accounts', label)
  if (fs.existsSync(oldDir)) {
    let archive = `${label}~deleted~${Date.now().toString(36)}`
    while (fs.existsSync(path.join(dataDir(), 'accounts', archive))) archive += 'x'
    fs.renameSync(oldDir, path.join(dataDir(), 'accounts', archive))
    delete m[label]
    m[archive] = { ...oldMeta, originalLabel: label, archivedAt: new Date().toISOString() }
  } else {
    delete m[label]
  }
  writeDeletedAccounts(m)
  return label
}

/** 读一个账号的 tpd-state.json（main 在数据根，其余在 accounts/<label>/）。 */
function readTpdState(label) {
  const dir = label === 'main' ? dataDir() : path.join(dataDir(), 'accounts', label)
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'tpd-state.json'), 'utf8').replace(/^\uFEFF/, '')) } catch { return null }
}

/** data 目录下所有还有 usage.jsonl 的账号（含已删除的）。 */
function allUsageLabels() {
  const out = new Set(listLabels())
  if (fs.existsSync(path.join(dataDir(), 'usage.jsonl'))) out.add('main')
  try {
    for (const d of fs.readdirSync(path.join(dataDir(), 'accounts'), { withFileTypes: true })) {
      if (d.isDirectory() && fs.existsSync(path.join(dataDir(), 'accounts', d.name, 'usage.jsonl'))) out.add(d.name)
    }
  } catch {}
  return [...out]
}

/** accounts/<label>/ 目录下仍有 tpd-state.json 的账号（含已删除账号的残留状态）。 */
function allAccountDirs() {
  const out = []
  try {
    for (const d of fs.readdirSync(path.join(dataDir(), 'accounts'), { withFileTypes: true })) {
      if (d.isDirectory() && fs.existsSync(path.join(dataDir(), 'accounts', d.name, 'tpd-state.json'))) out.push(d.name)
    }
  } catch {}
  return out
}
/** 删账号时顺手清掉 budget.json 里给它的阈值覆盖（有就删，没有就算了）。 */
function forgetBudgetOverride(label) {
  try {
    const f = path.join(dataDir(), 'budget.json')
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''))
    if (j?.accounts && label in j.accounts) { delete j.accounts[label]; fs.writeFileSync(f, JSON.stringify(j, null, 2), 'utf8') }
  } catch {}
}

/** 把一个模型的 TPD 行补全成 UI 要的形状（没有用量也列出已配置模型）。 */
function mergeTpd(models, snap, configured, cal) {
  const out = new Map()
  for (const s of snap ?? []) {
    out.set(s.model, {
      model: s.model, used: s.used, cap: s.cap, percent: s.percent, blockedUntil: s.blockedUntil ?? null,
      capSource: s.capSource ?? capSourceOf(s.model, cal),
    })
  }
  // 自选模型里还没用过的也给一条 0% 的条（用配置里的上下文/输出字段拿不到 id 时回退 capOf）
  for (const id of configured ?? []) {
    if (!out.has(id)) out.set(id, { model: id, used: 0, cap: capOf(id, cal), percent: 0, blockedUntil: null, capSource: capSourceOf(id, cal) })
  }
  return [...out.values()].sort((a, b) => (b.percent ?? 0) - (a.percent ?? 0))
}

/** 当前 DSH 里 workbuddy provider 的模型清单（作为「已配了什么」的真相）。 */
function providerModels(ctx) {
  const info = inspectProvider(ctx)
  return Array.isArray(info.models) ? info.models : []
}

// ───────────────────────── 路由 ─────────────────────────
async function handle(ctx, url, req, res) {
  const sub = url.pathname.slice(API.length) || '/'
  const method = req.method
  const editorAvailable = !!ctx.get?.('configEditor')

  // ── 总状态 ──
  if (sub === '/status' && method === 'GET') {
    const settings = loadSettings()
    const h = await probe()
    const provider = inspectProvider(ctx, settings.providerId)
    const labels = listLabels()
    const wantModels = (settings.models ?? []).map((m) => m.id)
    const cal = readCalibration(dataDir())
    const accounts = await Promise.all(labels.map(async (label) => {
      let tpd = null
      if (h) { try { tpd = mergeTpd(wantModels, await tpdFor(label), wantModels, cal) } catch { tpd = null } }
      let ownModels = []
      try { ownModels = inspectProvider(ctx, providerIdFor(label, settings)).models ?? [] } catch {}
      return { ...tokenInfo(label), usage: accountUsage(label), tpd, models: ownModels }
    }))
    const cfg = {
      port: bridgePort(),
      running: !!h,
      ...(h ?? {}),
    }
    return sendJson(res, 200, {
      ok: true,
      version: (() => { try { return JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version } catch { return null } })(),
      bridge: cfg,
      features: settings.features,
      featureDefs: FEATURE_DEFS,
      models: settings.models,
      providerId: settings.providerId,
      accounts,
      dsh: { editorAvailable, provider },
      autoStart: settings.autoStart,
      dataDir: dataDir(),
      calibrationUpdatedAt: cal?.updatedAt ?? null,
      bridgeLog: tailLog(12),
    })
  }

  // ── 账单（积分统计）：读/增量更新 usage.jsonl 索引 ──
  if (sub === '/bill' && method === 'GET') {
    try {
      const bill = await getBill()
      return sendJson(res, 200, bill)
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: String(e?.message || e) })
    }
  }
  // ── 自动启动开关 ──
  if (sub === '/autostart' && method === 'POST') {
    const body = await readJson(req)
    const cur = loadSettings()
    cur.autoStart = body?.enabled !== false
    saveSettings(cur)
    return sendJson(res, 200, { ok: true, autoStart: cur.autoStart })
  }

  // ── 开始登录（设备授权）──
  if (sub === '/login/start' && method === 'POST') {
    const body = await readJson(req)
    const label = String(body?.label ?? 'main').trim()
    if (!validLabel(label)) return sendJson(res, 400, { ok: false, error: '标签只能是字母/数字/下划线/短横线（≤24）' })
    try {
      const { state, authUrl } = await beginAuth('cli')
      const t0 = Date.now()
      pending.set(state, { label, startedAt: t0 })
      // 30 分钟有效
      setTimeout(() => pending.delete(state), 30 * 60_000).unref?.()
      return sendJson(res, 200, { ok: true, state, authUrl, label, expiresIn: 10 * 60_000 })
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: String(e?.message || e) })
    }
  }

  // ── 轮询登录 ──
  if (sub === '/login/poll' && method === 'GET') {
    const state = url.searchParams.get('state') || ''
    const meta = pending.get(state)
    if (!meta) return sendJson(res, 400, { ok: false, error: 'state 无效或已超时，请重新发起登录' })
    try {
      const r = await pollAuth(state)
      if (r.pending) return sendJson(res, 200, { ok: true, pending: true, label: meta.label })
      if (r.error) return sendJson(res, 200, { ok: true, pending: false, error: r.error, label: meta.label })
      const d = r.data
      const payload = jwtPayload(d.accessToken)
      const token = {
        accessToken: d.accessToken,
        refreshToken: d.refreshToken ?? d.offlineToken ?? '',
        userId: d.userId ?? payload.sub ?? '',
        expiresAt: d.expiresIn ? Date.now() + d.expiresIn * 1000 : (payload.exp ? payload.exp * 1000 : Date.now() + 28 * 86400000),
        label: meta.label,
        loginAt: new Date().toISOString(),
      }
      // 写令牌 / 归档旧账号与 refresh 共用同一把按账号跨进程锁：
      // 在途刷新拿到锁后会先发现磁盘已换成新登录令牌，就不会再用旧 refreshToken 续期并把它覆盖回去。
      // 如果这个标签曾经删除过，先把旧账号的历史目录归档，避免新账号数据继承「已删除」标记。
      try {
        await withTokenRefreshLock(path.join(pluginDir(), 'locks'), meta.label, async () => {
          archiveDeletedAccountForReuse(meta.label)
          writeToken(meta.label, token)
        })
      } catch (e) {
        return sendJson(res, 200, { ok: true, pending: false, error: '保存登录令牌失败：' + String(e?.message || e) })
      }
      pending.delete(state)
      // 登录成功 = 一条龙：没选过模型就自动选好默认 DeepSeek 模型 → 写这个账号的 DSH provider → 确保桥在跑并加载新账号路由。
      // 新用户从此只需要「登录」这一步（加第二个账号也只是换个标签再登录一次）。
      let auto = { providerAdded: null, providerError: null, modelsAuto: false, models: [], bridge: null }
      try { auto = await autoConnectAccount(ctx, meta.label) } catch (e) { auto.providerError = String(e?.message ?? e) }
      return sendJson(res, 200, {
        ok: true, pending: false, done: true, label: meta.label,
        ...auto,
        userId: token.userId, expiresAt: token.expiresAt,
        nickname: payload.nickname || null,
      })
    } catch (e) {
      return sendJson(res, 200, { ok: true, pending: true, error: String(e?.message || e) })
    }
  }

  // ── 账号列表 ──
  if (sub === '/accounts' && method === 'GET') {
    return sendJson(res, 200, { ok: true, accounts: listLabels().map((l) => ({ ...tokenInfo(l), usage: accountUsage(l) })) })
  }

  // ── 删除账号 ──
  if (sub === '/accounts/delete' && method === 'POST') {
    const body = await readJson(req)
    const label = String(body?.label ?? '')
    if (label === 'main') return sendJson(res, 400, { ok: false, error: '主账号不能删（把自己的 token.json 清掉即可）' })
    if (!validLabel(label)) return sendJson(res, 400, { ok: false, error: '标签非法' })
    if (body?.confirm !== true) return sendJson(res, 400, { ok: false, error: '需要确认后才能删除账号' })
    const info = tokenInfo(label)
    const providerId = `workbuddy-${label}`
    let dsh = null
    try {
      // 与登录写令牌、Host/桥 refresh 共用同一把按账号锁：删除不能和在途刷新互相穿插，
      // 否则刷新可能在删除后把旧令牌写回来（复活已删账号）。
      await withTokenRefreshLock(path.join(pluginDir(), 'locks'), label, async () => {
        // 1) DSH 配置：provider、子代理 allowedModels、默认模型指向
        try { dsh = await removeProvider(ctx, providerId) } catch (e) { dsh = { ok: false, reason: String(e?.message ?? e) } }
        // 2) 令牌 + accounts.json
        deleteToken(label)
        // 3) 历史统计保留，但标记为「已删除的账号」
        markDeleted(label, { userId: info.userId ?? null, nickname: info.nickname ?? null })
        // 4) budget.json 的账号级阈值覆盖也一并清掉
        forgetBudgetOverride(label)
      })
    } catch (e) { return sendJson(res, 200, { ok: false, error: '删除账号失败：' + String(e?.message || e) }) }
    // 5) 重启桥，让账号路由立即消失（桥启动时从 accounts.json 载入账号）
    try { const h = await probe(); if (h) await restartBridge() } catch {}
    return sendJson(res, 200, { ok: true, label, dsh })
  }

  // ── 测算每日限额：用历史 6004 撞线时的用量更新上限 ──
  if (sub === '/tpd/calibrate' && method === 'POST') {
    try {
      const settings = loadSettings()
      const labels = [...new Set([...listLabels(), ...allUsageLabels(), ...allAccountDirs()])]
      const hits = []
      for (const label of labels) {
        const st = readTpdState(label)
        if (!st) continue
        for (const h of Array.isArray(st.hits) ? st.hits : []) {
          if (h && typeof h.model === 'string' && Number(h.used) > 0) hits.push({ ...h, account: label })
        }
        // 旧状态还没迁移（没启动过新桥）：blocked 里也是撞线证据
        const seen = new Set(hits.filter((x) => x.account === label).map((x) => x.model + '@' + x.at))
        for (const [model, b] of Object.entries(st.blocked ?? {})) {
          if (!b || !Number.isFinite(b.at) || !Number(b.at)) continue
          if (seen.has(model + '@' + b.at)) continue
          hits.push({ model, account: label, at: b.at, used: 0, resetAt: b.resetAt ?? null, fromBlocked: true })
        }
      }
      const byModel = new Map()
      for (const h of hits) {
        if (!(Number(h.used) > 0)) continue
        if (!byModel.has(h.model)) byModel.set(h.model, [])
        byModel.get(h.model).push(h)
      }
      const models = {}
      for (const [model, hs] of byModel) {
        hs.sort((a, b) => Number(b.used) - Number(a.used))
        const best = hs[0]
        models[model] = {
          cap: Number(best.used),
          measuredAt: new Date(Number(best.at)).toISOString(),
          account: best.account,
          resetAt: best.resetAt ?? null,
          hits: hs.length,
        }
      }
      const cal = { updatedAt: new Date().toISOString(), models }
      fs.writeFileSync(path.join(dataDir(), 'tpd-calibration.json') + '.tmp', JSON.stringify(cal, null, 2), 'utf8')
      fs.renameSync(path.join(dataDir(), 'tpd-calibration.json') + '.tmp', path.join(dataDir(), 'tpd-calibration.json'))

      // 报告的模型集合：已选模型 + 配置里的 workbuddy providers 里的模型
      const known = new Set(Object.keys(models))
      for (const m of (settings.models ?? [])) known.add(m.id)
      const prov = inspectProvider(ctx, settings.providerId)
      for (const id of (prov.models ?? [])) known.add(id)
      const measured = []
      const notMeasured = []
      for (const id of known) {
        if (models[id]) measured.push({ model: id, cap: models[id].cap, account: models[id].account, at: models[id].measuredAt, resetAt: models[id].resetAt, hits: models[id].hits })
        else notMeasured.push(id)
      }
      measured.sort((a, b) => b.cap - a.cap)
      return sendJson(res, 200, { ok: true, updatedAt: cal.updatedAt, measured, notMeasured, models })
    } catch (e) { return sendJson(res, 200, { ok: false, error: String(e?.message ?? e) }) }
  }

  // ── 余额 / 签到（单账号）──
  if (sub === '/account/balance' && method === 'POST') {
    const body = await readJson(req)
    const label = String(body?.label ?? 'main')
    if (!validLabel(label)) return sendJson(res, 400, { ok: false, error: '标签非法' })
    try {
      const b = await withToken(label, (t) => fetchBalance(t))
      return sendJson(res, 200, { ok: true, balance: b })
    } catch (e) { return sendJson(res, 200, { ok: false, error: String(e?.message || e) }) }
  }
  if (sub === '/account/checkin' && method === 'POST') {
    const body = await readJson(req)
    const label = String(body?.label ?? 'main')
    if (!validLabel(label)) return sendJson(res, 400, { ok: false, error: '标签非法' })
    try {
      const r = await withToken(label, (t) => dailyCheckin(t))
      return sendJson(res, 200, { ok: true, ...r })
    } catch (e) { return sendJson(res, 200, { ok: false, error: String(e?.message || e) }) }
  }

  // ── 一键：所有账号签到（依次执行，避免并发打上游）──
  if (sub === '/accounts/checkin-all' && method === 'POST') {
    const labels = listLabels()
    if (!labels.length) return sendJson(res, 200, { ok: false, error: '还没有账号，先登录' })
    const results = []
    for (const label of labels) {
      try {
        const r = await withToken(label, (t) => dailyCheckin(t))
        results.push({ label, ok: r.status !== 'error', status: r.status, msg: r.msg, httpStatus: r.httpStatus })
      } catch (e) { results.push({ label, ok: false, error: String(e?.message || e) }) }
    }
    const claimed = results.filter((r) => r.ok && r.status === 'claimed').length
    const already = results.filter((r) => r.ok && r.status === 'already').length
    const failed = results.filter((r) => !r.ok).length
    return sendJson(res, 200, { ok: true, results, summary: { total: labels.length, claimed, already, failed } })
  }

  // ── 一键：所有账号余额（依次执行）──
  if (sub === '/accounts/balance-all' && method === 'POST') {
    const labels = listLabels()
    if (!labels.length) return sendJson(res, 200, { ok: false, error: '还没有账号，先登录' })
    const results = []
    for (const label of labels) {
      try {
        const balance = await withToken(label, (t) => fetchBalance(t))
        results.push({ label, ok: true, balance })
      } catch (e) { results.push({ label, ok: false, error: String(e?.message || e) }) }
    }
    const okCount = results.filter((r) => r.ok).length
    // 0 个账号成功时不能报 ok:true：客户端据此决定是否写入 5 分钟节流时间戳，
    // 否则全失败也会被当成一次成功刷新，自动查询会被无谓地压住 5 分钟。
    const summary = { total: labels.length, ok: okCount, failed: labels.length - okCount }
    if (okCount === 0) {
      const firstError = results.find((r) => !r.ok)?.error || '未知'
      return sendJson(res, 200, { ok: false, error: `全部账号余额查询失败：${firstError}`, results, summary })
    }
    return sendJson(res, 200, { ok: true, results, summary })
  }

  // ── 模型目录（拉上游）──
  if (sub === '/catalog' && method === 'GET') {
    const label = url.searchParams.get('label') || 'main'
    if (!validLabel(label)) return sendJson(res, 400, { ok: false, error: '标签非法' })
    try {
      const models = await withToken(label, (t) => fetchCatalog(t))
      return sendJson(res, 200, { ok: true, label, models })
    } catch (e) { return sendJson(res, 200, { ok: false, error: String(e?.message || e) }) }
  }

  // ── 保存自选模型（写 bridge 的 features.json；可按账号 labels 分别写入各账号的 DSH provider）──
  if (sub === '/models' && method === 'POST') {
    const body = await readJson(req)
    const list = Array.isArray(body?.models) ? body.models : null
    if (!list || !list.length) return sendJson(res, 400, { ok: false, error: '至少选一个模型' })
    let labels = Array.isArray(body?.labels) ? body.labels.filter(validLabel) : []
    if (!labels.length) labels = listLabels().length ? listLabels() : ['main']
    const cur = loadSettings()
    cur.modelsByAccount = { ...(cur.modelsByAccount ?? {}) }
    for (const label of labels) cur.modelsByAccount[label] = list
    // 全局 models 只给「没单独选过的账号 / 新账号」当默认清单：只改 b 的时候不能把 main 的池子也换掉。
    if (labels.includes('main') || !Array.isArray(cur.models) || !cur.models.length) cur.models = list
    saveSettings(cur)
    syncBridgeInputs(cur)
    const installed = []
    const failed = []
    for (const label of labels) {
      try {
        const pid = providerIdFor(label, cur)
        const r = await installProvider(ctx, {
          providerId: pid,
          models: list.map(toProviderModel),
          baseURL: accountBaseURL(label, cur),
          displayName: providerDefaultName(pid),
          bridgeKey: bridgeKey(),
        })
        if (r.ok) installed.push(pid)
        else failed.push({ label, reason: r.reason ?? '未知' })
      } catch (e) { failed.push({ label, reason: String(e?.message ?? e) }) }
    }
    const ok = installed.length > 0 && failed.length === 0
    return sendJson(res, 200, {
      ok, models: cur.models, labels, providers: installed, failed,
      ...(ok ? { note: '已保存并写入所选账号的 DSH 配置' } : { error: failed[0]?.reason ?? '写入所选账号的 DSH 配置失败' }),
    })
  }

  // ── 一键「配进 DSH」（写 provider）──
  if (sub === '/setup' && method === 'POST') {
    if (!editorAvailable) return sendJson(res, 200, { ok: false, error: 'configEditor 不可用，无法自动写入 DSH 配置' })
    await ensurePortSynced(ctx)
    const settings = loadSettings()
    let models = settings.models
    if (!models || !models.length) {
      // 没选过：先拉目录，挑默认几个
      try {
        const cat = await withToken('main', (t) => fetchCatalog(t))
        models = pickAutoModels(cat)
      } catch (e) { return sendJson(res, 200, { ok: false, error: '先登录/需令牌：' + String(e?.message || e) }) }
      if (!models.length) models = FALLBACK_MODELS.map(toProviderModel)
      settings.models = models
      saveSettings(settings)
      syncBridgeInputs(settings)
    }
    // 每个账号一个 provider：main → workbuddy（/v1），其它 label → workbuddy-<label>（/<label>/v1）
    const labels = listLabels().length ? listLabels() : ['main']
    const installed = []
    const failed = []
    const byAccount = { ...(settings.modelsByAccount ?? {}) }
    for (const label of labels) {
      const providerId = providerIdFor(label, settings)
      try {
        const own = modelsForAccount(ctx, settings, label)
        const list = own.length ? own : models
        const r = await installProvider(ctx, {
          providerId,
          models: list.map(toProviderModel),
          baseURL: accountBaseURL(label, settings),
          displayName: providerDefaultName(providerId),
          bridgeKey: bridgeKey(),
        })
        if (r.ok) { installed.push(providerId); byAccount[label] = list }
        else failed.push({ providerId, reason: r.reason ?? r.error ?? '未知' })
      } catch (e) { failed.push({ providerId, reason: String(e?.message ?? e) }) }
    }
    if (installed.length) {
      settings.providerReady = true
      settings.modelsByAccount = byAccount
      saveSettings(settings)
    }
    if (installed.length && failed.length) {
      return sendJson(res, 200, { ok: false, partial: true, error: `部分账号写入失败：${failed[0]?.reason ?? '未知'}`, providerId: settings.providerId, providers: installed, failed, models: models.map((m) => m.id) })
    }
    return sendJson(res, 200, installed.length
      ? { ok: true, providerId: settings.providerId, providers: installed, failed, models: models.map((m) => m.id) }
      : { ok: false, error: failed[0]?.reason ?? '写入 provider 失败', failed })
  }

  // ── 检查 DSH 是否已配好 ──
  if (sub === '/setup' && method === 'GET') {
    return sendJson(res, 200, { ok: true, provider: inspectProvider(ctx, loadSettings().providerId) })
  }

  // ── 功能开关 ──
  if (sub === '/features' && method === 'POST') {
    const body = await readJson(req)
    const cur = loadSettings()
    for (const [k, v] of Object.entries(body ?? {})) if (k in DEFAULT_FEATURES) cur.features[k] = v !== false
    saveSettings(cur)
    syncBridgeInputs(cur)
    return sendJson(res, 200, { ok: true, features: cur.features, note: '已保存；桥重启后生效' })
  }

  // ── 桥控制 ──
  if (sub === '/bridge/start' && method === 'POST') {
    await ensurePortSynced(ctx)
    return sendJson(res, 200, await ensureBridge())
  }
  if (sub === '/bridge/restart' && method === 'POST') {
    await ensurePortSynced(ctx)
    return sendJson(res, 200, await restartBridge())
  }
  if (sub === '/bridge/stop' && method === 'POST') {
    const r = await stopBridge()
    return sendJson(res, 200, r.ok ? { ok: true } : { ok: false, error: r.error || '桥未停止' })
  }

  // ── 测试用：一次真实对话（探活整个链路）──
  if (sub === '/selftest' && method === 'POST') {
    const body = await readJson(req)
    const model = String(body?.model || 'deepseek-v4.1-flash')
    try {
      const r = await fetch(`${bridgeBase()}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + bridgeKey() },
        // max_tokens 给够：16 会被推理模型的思考吃光 → content 为空 → finish_reason=length → 误报自测失败
        body: JSON.stringify({ model, messages: [{ role: 'user', content: '只回复两个字：在线' }], max_tokens: 512, stream: false }),
      })
      const j = await r.json().catch(() => null)
      const m = j?.choices?.[0]?.message ?? {}
      const text = m.content ?? ''
      const reasoning = m.reasoning_content ?? m.reasoning ?? ''
      const finish = j?.choices?.[0]?.finish_reason ?? null
      // 判定标准：上游 200 且模型回答里确实出现「在线」（正文或思考里都算）。
      // 失败时把 HTTP 状态码 + 具体原因带上，别只丢一个「未知」。
      const mentioned = /在线/.test(text) || /在线/.test(reasoning)
      const ok = r.ok && j?.choices?.length > 0 && mentioned
      const why = !r.ok ? `HTTP ${r.status} ${String(j?.error?.message ?? j?.error ?? '').slice(0, 120)}`
        : (!j?.choices?.length ? '上游没返回 choices'
          : (!mentioned ? `模型没回答「在线」（finish=${finish}，text=${JSON.stringify(String(text).slice(0, 40))}，thinking 长度 ${String(reasoning).length}${finish === 'length' ? '，输出被 max_tokens 截断' : ''}）` : ''))
      return sendJson(res, 200, { ok, status: r.status, text: String(text).slice(0, 80), reasoning: String(reasoning).slice(0, 120), finish, why })
    } catch (e) { return sendJson(res, 200, { ok: false, error: String(e?.message || e) }) }
  }

  return sendJson(res, 404, { ok: false, error: 'not found' })
}

/** 把 UI 选的模型 → 写进 pi-ai provider 的 model 条目形状。 */
function toProviderModel(m) {
  return {
    id: m.id,
    name: m.name ?? m.id,
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens, // 之前写成 maxOutput，buildModelEntry 读不到就回退 128000（会把 64k/32k 的模型写错）
    maxOutput: m.maxTokens,
    image: m.image ?? (Array.isArray(m.input) && m.input.includes('image')),
    thinkingLevels: m.efforts ?? Object.keys(m.reasoningEfforts || {}),
  }
}

export function apply(ctx) {
  // 用 ctx.inject 等 webServer 服务就绪再注册。
  // 之前直接 ctx.get('webServer') 在冷启动时可能拿到 undefined → 路由与看门狗全部静默不注册，
  // 设置页就会 fetch /status 得到 404 "not found" 而打不开。
  // DSH 0.3.0 的 webserver 默认 auth=required，本机无 cookie 的 fetch 会 401；
  // 这里 auth:'anonymous' 放行到 handler，handler 内部还有 isTrusted 同源门卫。
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.webServer || webCtx.get?.('webServer')
    if (!webServer) return
    webCtx.effect(() => webServer.register({
      kind: 'prefix',
      path: API,
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!isTrusted(req)) { logForbidden(req); return sendJson(res, 403, { ok: false, error: 'forbidden' }) }
        const url = new URL(req.url, 'http://localhost')
        try {
          return await handle(ctx, url, req, res)
        } catch (e) {
          const code = Number(e?.statusCode) || 500
          return sendJson(res, code, { ok: false, error: code >= 500 ? String(e?.stack || e?.message || e) : String(e?.message || e) })
        }
      },
    }), 'workbuddy-bridge: api')

    // 自动起桥 + 看门狗：DSH 一启动就把桥带起来（零状态用户登录后无需再点）。
    // 由设置里的 autoStart（默认开）控制；关掉后 DSH 启动时不会自动拉桥，只留手动按钮。
    // 没有 token 就跳过（等用户登录成功后由 /login/poll 触发 ensureBridge）。
    // ⚠ 不能只看「/healthz 有响应」：别的旧版本桥同端口也能答 /healthz（没有 runtime/features 字段）。
    //   只有 healthz.runtime === 'dsh-workbuddy-bridge' 才算自己的桥活着，否则接管（杀旧桥再起自己的）。
    webCtx.effect(() => {
      const hasToken = () => {
        try { return fs.existsSync(path.join(dataDir(), 'token.json')) } catch { return false }
      }
      const shot = async () => {
        if (!loadSettings().autoStart) return
        if (!hasToken()) return
        await ensurePortSynced(ctx).catch(() => {})
        const h = await probe().catch(() => null)
        // 不只信 /healthz 自称：还要求自报 pid 对应的进程确实是本插件目录的 server.mjs。
        // 核验不过时 ensurePortSynced 已把端口顺延到空闲处，下面的 restartBridge 会在新端口起自己的桥；
        // 原来的冒名/另一份安装实例不会被接管，也不会被终止。
        if (h && isVerifiedOwnBridge(h)) return
        await restartBridge().catch(() => {})
      }
      shot()
      const timer = setInterval(() => { shot().catch(() => {}) }, 60_000)
      timer.unref?.()
      return () => clearInterval(timer)
    }, 'workbuddy-bridge: bridge watchdog')

    // 禁用/卸载插件时停掉自己拉起的桥进程：否则它会继续占端口、跑签到/令牌守护等定时器。
    webCtx.effect(() => () => {
      stopBridge().catch(() => {})
    }, 'workbuddy-bridge: stop bridge on dispose')
  })
}

export const _internal = { isTrusted, handle, withToken, archiveDeletedAccountForReuse, providerIdFor }
