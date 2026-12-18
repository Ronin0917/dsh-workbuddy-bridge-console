// lib/store.mjs — 插件自己的持久化：账号令牌、设置、桥数据目录。
//
// 目录约定（全部相对 $DSH_HOME，跨机器通用）：
//   $DSH_HOME/workbuddy-bridge/
//     bridge.json          ← 插件设置（功能开关 / 自选模型 / provider 名）
//     data/                ← 交给桥 server.mjs 的数据目录（WB_DATA_DIR）
//       token.json         ← 主账号令牌
//       tokens/<label>.token.json
//       accounts.json
//       accounts/<label>/  ← 每账号的 usage / 状态
//       features.json      ← 桥启动时读的功能开关 + 模型清单
//     sessions/            ← 设备授权进行中的 state（短命）
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const LABEL_RE = /^[a-zA-Z0-9_-]{1,24}$/

export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}
export function pluginDir() {
  return path.join(dshHome(), 'workbuddy-bridge')
}
export function dataDir() {
  const d = path.join(pluginDir(), 'data')
  fs.mkdirSync(d, { recursive: true })
  return d
}
export function settingsFile() {
  return path.join(pluginDir(), 'bridge.json')
}

export const DEFAULT_FEATURES = { tokenGuard: true, sanitize: true, sseNormalize: true, budget: true, tpd: true, checkin: true }

/**
 * main 账号可以自定义 providerId（例如 myworkbuddy），但不能占用其它账号的
 * `workbuddy-<label>` 命名空间。否则主账号与 b/c/... 会指向同一个 provider，
 * 后保存的一方直接覆盖前一方。默认的 `workbuddy` 本身是允许的。
 */
export function isAllowedMainProviderId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 64 && id === id.trim() && !/^workbuddy-/i.test(id)
}
export function normalizeMainProviderId(id) {
  return isAllowedMainProviderId(id) ? id : 'workbuddy'
}

function portFrom(v) {
  const n = Number(v)
  return Number.isInteger(n) && n > 1024 && n < 65536 ? n : null
}

export function loadSettings() {
  let raw = {}
  try { raw = JSON.parse(fs.readFileSync(settingsFile(), 'utf8').replace(/^\uFEFF/, '')) } catch {}
  return {
    features: { ...DEFAULT_FEATURES, ...(raw?.features ?? {}) },
    models: Array.isArray(raw?.models) ? raw.models : null,
    modelsByAccount: raw?.modelsByAccount && typeof raw.modelsByAccount === 'object' ? raw.modelsByAccount : {},
    providerId: normalizeMainProviderId(raw?.providerId),
    providerReady: raw?.providerReady === true,
    autoStart: raw?.autoStart !== false, // 默认：打开 DSH 自动起桥
    port: portFrom(raw?.port),
  }
}
export function saveSettings(s) {
  const out = {
    features: { ...DEFAULT_FEATURES, ...(s?.features ?? {}) },
    models: Array.isArray(s?.models) && s.models.length ? s.models : null,
    modelsByAccount: s?.modelsByAccount && typeof s.modelsByAccount === 'object' ? s.modelsByAccount : {},
    providerId: normalizeMainProviderId(s?.providerId),
    providerReady: s?.providerReady === true,
    autoStart: s?.autoStart !== false,
    ...(portFrom(s?.port) ? { port: portFrom(s?.port) } : {}),
  }
  const f = settingsFile()
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f + '.tmp', JSON.stringify(out, null, 2), 'utf8')
  fs.renameSync(f + '.tmp', f)
  return out
}

/** 把开关和模型清单同步进桥的数据目录（桥启动时读）。 */
export function syncBridgeInputs(settings) {
  const s = settings ?? loadSettings()
  const d = dataDir()
  const f = path.join(d, 'features.json')
  let cur = {}
  try { cur = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')) } catch {}
  const next = { ...cur, ...s.features }
  if (s.models) next.models = s.models
  else delete next.models
  fs.writeFileSync(f, JSON.stringify(next, null, 2), 'utf8')
  return next
}

// ───────────────────────── 账号 ─────────────────────────

export function tokenFileFor(label) {
  if (!validLabel(label)) throw new Error('账号标签非法')
  return label === 'main' ? path.join(dataDir(), 'token.json') : path.join(dataDir(), 'tokens', `${label}.token.json`)
}

export function listLabels() {
  const labels = []
  if (fs.existsSync(path.join(dataDir(), 'token.json'))) labels.push('main')
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir(), 'accounts.json'), 'utf8').replace(/^\uFEFF/, ''))
    for (const k of Object.keys(raw.accounts ?? {})) if (!labels.includes(k)) labels.push(k)
  } catch {}
  // 也认 tokens 目录里存在但没登记的
  try {
    for (const f of fs.readdirSync(path.join(dataDir(), 'tokens'))) {
      if (!f.endsWith('.token.json')) continue
      const label = f.slice(0, -'.token.json'.length)
      if (LABEL_RE.test(label) && !labels.includes(label)) labels.push(label)
    }
  } catch {}
  return labels
}

export function readToken(label) {
  if (!validLabel(label)) return null
  try {
    return JSON.parse(fs.readFileSync(tokenFileFor(label), 'utf8').replace(/^\uFEFF/, ''))
  } catch { return null }
}

export function writeToken(label, token) {
  if (!validLabel(label)) throw new Error('账号标签非法')
  const f = tokenFileFor(label)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f + '.tmp', JSON.stringify(token, null, 2), { mode: 0o600 })
  fs.renameSync(f + '.tmp', f)
  if (label !== 'main') registerLabel(label)
  return f
}

export function deleteToken(label) {
  if (!validLabel(label)) throw new Error('账号标签非法')
  try { fs.unlinkSync(tokenFileFor(label)) } catch {}
  if (label !== 'main') unregisterLabel(label)
}

export function registerLabel(label) {
  if (!validLabel(label)) throw new Error('账号标签非法')
  const f = path.join(dataDir(), 'accounts.json')
  let cfg = { accounts: {} }
  try { cfg = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')) } catch {}
  if (!cfg.accounts || typeof cfg.accounts !== 'object') cfg.accounts = {}
  cfg.accounts[label] = `tokens/${label}.token.json`
  fs.writeFileSync(f, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
}
export function unregisterLabel(label) {
  if (!validLabel(label)) throw new Error('账号标签非法')
  const f = path.join(dataDir(), 'accounts.json')
  try {
    const cfg = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''))
    if (cfg.accounts) delete cfg.accounts[label]
    fs.writeFileSync(f, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
  } catch {}
}

export function validLabel(label) {
  return typeof label === 'string' && LABEL_RE.test(label)
}

export { LABEL_RE }
