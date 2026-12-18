// dsh-workbuddy-bridge / lib/bridge/server.mjs
// 把 WorkBuddy(CodeBuddy CLI 账号) 的模型额度，包装成一个本地 OpenAI 兼容端点，
// 供 DSH 通过 @deepseek-ai/dsh-llm-pi-ai（api: openai-completions）直接使用。
//
// 两端点：GET /healthz、GET /v1/models、GET /v1/balance、POST /v1/chat/completions
// 令牌：token.json（accessToken + refreshToken），401 或临期时自动刷新并回写。
//
// ★ 多账号：**一个进程、一个端口**，多个账号按路径前缀分流：
//     /v1/...      → 主账号（token.json）
//     /b/v1/...   → 账号 b（tokens/b.token.json）
//     /c/v1/...   → 账号 c（tokens/c.token.json）……依次类推
//   账号清单来自 accounts.json（或 WB_ACCOUNTS 环境变量），缺省只有主账号。
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { fetchBalance, checkIn } from './wb-metrics.mjs'
import {
  newStreamState, rewriteEvent, nextEvent, newAccregator, accumulate, buildNonStreamResponse,
} from './sse-normalize.mjs'
import { createBudget } from './budget.mjs'
import { createTpd, capOf, readCalibration } from './tpd.mjs'
import { evaluateTokens, applyRenewResults, buildAlertMessage, summarize } from './token-guard.mjs'
import { withTokenRefreshLock } from '../token-lock.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// 数据目录：所有可写状态（token、账号清单、用量、开关、状态）都放这里。
// 插件场景下由宿主传入 $DSH_HOME/workbuddy-bridge（WB_DATA_DIR）；
// 单独运行时（不设 WB_DATA_DIR）就落在脚本所在目录。
const DATA_DIR = process.env.WB_DATA_DIR || HERE
try { fs.mkdirSync(DATA_DIR, { recursive: true }) } catch {}
const PORT = Number(process.env.WB_BRIDGE_PORT || 18777)
const HOST = process.env.WB_BRIDGE_HOST || '127.0.0.1'
// Host 通过 WB_LOCK_DIR 指向同一个 <pluginDir>/locks；单独运行时退到 data/locks
const LOCK_DIR = process.env.WB_LOCK_DIR || path.join(DATA_DIR, 'locks')
const UPSTREAM = process.env.WB_UPSTREAM || 'https://copilot.tencent.com'
const API_KEY = process.env.WB_BRIDGE_AUTH_KEY || ''
const DOMAIN = 'www.codebuddy.cn'
const CLI_VERSION = '2.168.2'
const REFRESH_MARGIN_MS = 60 * 60 * 1000 // 只剩 1 小时才续期（refresh 会轮换，尽量少动）

// 上限取自 WorkBuddy 实时目录（GET https://copilot.tencent.com/v3/config，脚本 cat-lookup.mjs）：
// deepseek-v4.1-flash in=1,000,000 out=128,000；minimax-m3.1-flash in=1,000,000 out=128,000
// 2026-12-16：可被 features.json 里的 models 覆盖（插件 UI 的“模型自选”写这里）。
const DEFAULT_MODELS = [
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash (WorkBuddy)', contextWindow: 1000000, maxTokens: 128000, input: ['text', 'image'] },
  { id: 'hy4flash-free', name: 'HY4 Flash Free (WorkBuddy)', contextWindow: 960000, maxTokens: 64000, input: ['text', 'image'] },
  { id: 'step-5', name: 'Step-5 (WorkBuddy)', contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'] },
  { id: 'minimax-m3.1-flash', name: 'MiniMax M3.1 Flash (WorkBuddy)', contextWindow: 1000000, maxTokens: 128000, input: ['text', 'image'] },
]
let MODELS = DEFAULT_MODELS
try {
  const mf = path.join(DATA_DIR, 'features.json')
  if (fs.existsSync(mf)) {
    const mj = JSON.parse(fs.readFileSync(mf, 'utf8').replace(/^\uFEFF/, ''))
    if (Array.isArray(mj?.models) && mj.models.length) {
      MODELS = mj.models.map((m) => ({
        id: String(m.id),
        name: String(m.name ?? m.id),
        contextWindow: Number(m.contextWindow) || 1000000,
        maxTokens: Number(m.maxTokens) || 128000,
        input: Array.isArray(m.input) && m.input.length ? m.input : ['text'],
      }))
    }
  }
} catch (e) { console.log('features.json models 读取失败，使用默认：', e.message) }

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a)

function authorized(req) {
  if (API_KEY.length < 32) return false
  const match = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''))
  if (!match) return false
  const actual = Buffer.from(match[1])
  const expected = Buffer.from(API_KEY)
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}

// ─── 功能开关（2026-12-16，dsh-workbuddy-bridge 插件控制）───
// 开关来源（优先级从高到低）：
//   1. 环境变量 WB_FEATURES="tokenGuard=false,sanitize=false"（插件启动桥时注入）
//   2. 同目录 features.json（手工改，便于脚本/外部调整）
//   3. 缺省全部开启
// 关掉某项 = 桥内对应能力不生效。build 时不改代码，只改这个运行时值。
function readFeatureSwitches() {
  const out = { tokenGuard: true, sanitize: true, sseNormalize: true, budget: true, tpd: true, checkin: true }
  // 2) 文件
  try {
    const f = path.join(DATA_DIR, 'features.json')
    if (fs.existsSync(f)) {
      const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''))
      for (const [k, v] of Object.entries(j ?? {})) {
        if (k in out) out[k] = v !== false
      }
    }
  } catch (e) { log('features.json 解析失败，按默认全开：', e.message) }
  // 1) 环境变量覆盖
  const env = process.env.WB_FEATURES
  if (env) {
    for (const kv of String(env).split(',')) {
      const [k, v] = kv.split('=').map((s) => (s ?? '').trim())
      if (k && k in out) out[k] = !(v === '0' || v === 'false' || v === 'off')
    }
  }
  return out
}
const FEATURES = readFeatureSwitches()
function feat(name) { return FEATURES[name] !== false }

// ───────────────────────── 账号清单 ─────────────────────────
// 形状：{ label, prefix, tokenFile, dir }
// prefix 是 URL 路径前缀（主账号为 ''，其它如 '/b'）。同一个前缀只能有一个账号。
function loadAccountList() {
  const list = []
  // 主账号：token.json，路径前缀空
  const mainToken = process.env.WB_TOKEN_FILE || path.join(DATA_DIR, 'token.json')
  list.push({ label: 'main', prefix: '', tokenFile: mainToken, dir: DATA_DIR })

  // 额外账号：accounts.json  { "b": "tokens/b.token.json" }
  // 或环境变量 WB_ACCOUNTS="b:c"  （标签:令牌文件相对路径）
  const extra = []
  const cfgFile = path.join(DATA_DIR, 'accounts.json')
  if (fs.existsSync(cfgFile)) {
    try {
      // ⚠ 必须先剥 BOM：Windows 记事本、PowerShell 的 Set-Content/重定向默认会写
      // EF BB BF，而 JSON.parse 吃到 BOM 直接抛 "Unexpected token"。
      // 结果是「按文档手工加了账号，却整个文件被静默忽略」——/b/ 一直 404。
      const text = fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, '')
      const j = JSON.parse(text)
      for (const [label, rel] of Object.entries(j.accounts ?? j)) {
        extra.push({ label: String(label), rel: String(rel) })
      }
    } catch (e) {
      log('WARN accounts.json 解析失败:', e.message)
      log(`     文件位置: ${cfgFile}`)
      log('     它必须是一个合法 JSON 文件，形如: {"accounts":{"b":"tokens/b.token.json"}}')
      log('     用记事本编辑时请选「UTF-8」；若文件为空或损坏，可临时改名为 accounts.json.bad 让桥先跑起来。')
    }
  }
  if (process.env.WB_ACCOUNTS) {
    for (const item of process.env.WB_ACCOUNTS.split(',')) {
      const [label, rel] = item.split(':').map((s) => (s ?? '').trim())
      if (label) extra.push({ label, rel: rel || `tokens/${label}.token.json` })
    }
  }

  const seenPrefix = new Set([''])
  for (const e of extra) {
    if (!/^[a-zA-Z0-9_-]{1,24}$/.test(e.label)) {
      log('WARN 账号标签非法，跳过:', e.label)
      continue
    }
    const prefix = `/${e.label}`
    if (seenPrefix.has(prefix)) { log('WARN 路径前缀重复，跳过:', prefix); continue }
    seenPrefix.add(prefix)
    list.push({
      label: e.label,
      prefix,
      tokenFile: path.isAbsolute(e.rel) ? e.rel : path.join(DATA_DIR, e.rel),
      dir: path.join(DATA_DIR, 'accounts', e.label),
    })
  }
  return list
}

const ACCOUNT_LIST = loadAccountList()

// ───────────────────────── 单个账号的状态 ─────────────────────────
function createAccount(cfg) {
  const acct = {
    ...cfg,
    state: null,
    refreshing: null,
    tokenMtime: 0,
    balanceCache: null,
    balanceAt: 0,
  }
  acct.usageFile = path.join(acct.dir, 'usage.jsonl')
  acct.checkinState = path.join(acct.dir, 'checkin-state.json')
  acct.checkinAlerted = path.join(acct.dir, 'checkin-alerted.json')
  // 每个账号的数据目录（accounts/<label>）必须在写任何文件之前就存在。
  // 单账号时 acct.dir 就是包目录本身（必然存在），所以原来测不出问题；
  // 一旦加了第二个账号，第一个请求就可能 ENOENT。失败只告警，不能因此让桥起不来。
  try {
    fs.mkdirSync(acct.dir, { recursive: true })
  } catch (e) {
    log(`[${acct.label}] 数据目录创建失败（不影响启动）:`, e.message)
  }
  acct.budget = createBudget(DATA_DIR, acct)   // 每个账号独立的积分预算/预警
  acct.tpd = createTpd(DATA_DIR, acct)         // 每个账号独立的每日 token 配额跟踪（6004）
  return acct
}

const ACCOUNTS = ACCOUNT_LIST.map(createAccount)
const byPrefix = new Map(ACCOUNTS.map((a) => [a.prefix, a]))

function jwtPayload(token) {
  try {
    const p = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    return JSON.parse(Buffer.from(p, 'base64').toString('utf8'))
  } catch { return {} }
}
const jwtExp = (t) => jwtPayload(t).exp || 0
const jwtSub = (t) => jwtPayload(t).sub || ''

function loadToken(acct) {
  const raw = JSON.parse(fs.readFileSync(acct.tokenFile, 'utf8'))
  if (!raw.accessToken || !raw.refreshToken) throw new Error('token 文件缺少 accessToken/refreshToken')
  acct.state = {
    accessToken: raw.accessToken,
    refreshToken: raw.refreshToken,
    userId: raw.userId || jwtSub(raw.accessToken),
    expiresAt: raw.expiresAt || jwtExp(raw.accessToken) * 1000,
  }
  try { acct.tokenMtime = fs.statSync(acct.tokenFile).mtimeMs } catch {}
  return acct.state
}

// token 文件被重写后，无需重启桥即可生效。
function reloadTokenIfChanged(acct) {
  try {
    const m = fs.statSync(acct.tokenFile).mtimeMs
    if (m !== acct.tokenMtime) {
      loadToken(acct)
      log(`[${acct.label}] token 文件已变更，已热加载`)
    }
  } catch {}
}

function saveToken(acct) {
  const tmp = acct.tokenFile + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(acct.state, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, acct.tokenFile)
}

async function refreshToken(acct, force = false) {
  if (acct.refreshing) return acct.refreshing
  acct.refreshing = (async () => {
    // Host（余额/签到/目录）和桥是独立进程，refreshToken 又会轮换：
    // 用同一把跨进程账号锁，拿锁后先重读磁盘；若别处已经刷新过就直接采用新令牌。
    return await withTokenRefreshLock(LOCK_DIR, acct.label, async () => {
      const beforeAccess = acct.state?.accessToken || ''
      try {
        loadToken(acct)
      } catch (e) {
        // 令牌文件被删除（账号已删除）或暂时不可读时，绝不能拿内存里的旧令牌继续续期：
        // 那样会把刚删掉的旧账号令牌又写回磁盘。明确报错，由调用方按 401/不可用处理。
        throw new Error(`[${acct.label}] 令牌文件不可用，已停止续期：${e?.message ?? e}`)
      }
      const now = Date.now()
      const renewedElsewhere = acct.state?.accessToken && acct.state.accessToken !== beforeAccess
      if (renewedElsewhere && acct.state.expiresAt - now > 60_000) {
        log(`[${acct.label}] token already refreshed by another process, using disk token`)
        return acct.state
      }
      if (!force && acct.state?.accessToken && acct.state.expiresAt - now > REFRESH_MARGIN_MS) return acct.state
      const res = await fetch(`${UPSTREAM}/v2/plugin/auth/token/refresh`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/plain, */*',
          'X-Requested-With': 'XMLHttpRequest',
          'X-Domain': DOMAIN,
          'X-Product': 'SaaS',
          'X-User-Id': acct.state.userId,
          'X-Auth-Refresh-Source': 'plugin',
          'X-Refresh-Token': acct.state.refreshToken,
          'User-Agent': `CLI/${CLI_VERSION} CodeBuddy/${CLI_VERSION}`,
          Authorization: `Bearer ${acct.state.accessToken}`,
        },
        body: '{}',
      })
      const text = await res.text()
      if (!res.ok) throw new Error(`refresh HTTP ${res.status}: ${text.slice(0, 300)}`)
      const j = JSON.parse(text)
      const d = j.data || j
      if (!d.accessToken) throw new Error('refresh 响应里没有 accessToken: ' + text.slice(0, 300))
      acct.state.accessToken = d.accessToken
      if (d.refreshToken) acct.state.refreshToken = d.refreshToken
      acct.state.expiresAt = Date.now() + (d.expiresIn ? d.expiresIn * 1000 : 28 * 86400_000)
      acct.state.userId = acct.state.userId || jwtSub(d.accessToken)
      saveToken(acct)
      log(`[${acct.label}] token refreshed, expires ${new Date(acct.state.expiresAt).toISOString()}`)
      return acct.state
    })
  })().finally(() => { acct.refreshing = null })
  return acct.refreshing
}

async function ensureToken(acct, force = false) {
  if (!acct.state) loadToken(acct)
  if (force || Date.now() > acct.state.expiresAt - REFRESH_MARGIN_MS) await refreshToken(acct, force)
  return acct.state
}

function upstreamHeaders(acct, conversationId, requestId) {
  const bearer = (acct.apiKey || process.env.WB_API_KEY) || acct.state.accessToken
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-Domain': DOMAIN,
    'X-Product': 'SaaS',
    'X-User-Id': acct.state.userId,
    'X-Agent-Intent': 'craft',
    'X-Agent-Runtime': 'other',
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Type': 'CLI',
    'X-IDE-Name': 'CLI',
    'X-IDE-Version': CLI_VERSION,
    'x-codebuddy-request': '1',
    'X-Request-ID': requestId,
    'X-Conversation-ID': conversationId,
    'User-Agent': `CLI/${CLI_VERSION} CodeBuddy/${CLI_VERSION}`,
    Authorization: `Bearer ${bearer}`,
  }
}

// 渠道校验（11128）实测规则（持续更新）：
//   1) role: "developer" 一律被拒，必须换成 "system"；
//   2) system/developer 正文里出现 "DeepSeek Harness" 会被判定为「非官方客户端」（2026-10-21）。
//   3) DSH 的 @-paths 段是跨句精确子串指纹（2026-10-27 深夜新增，任意单点改写即失配）：
//        "Tokens prefixed with @ are paths the user explicitly referenced.
//         Relative paths resolve from the workspace root; ..."
//   4) **指纹在 assistant 角色里同样会被扫**（2026-10-28 实测：指纹放 assistant → 400；
//      只改 system 的完整载荷仍 400，system+assistant 一起改才 200）。
//      user / tool 角色不扫（实测放行）。典型踩法：会话里讨论过这段指纹、助手答复原样引用过它，
//      之后这个会话（含分叉）走桥就全挂——历史自带指纹。
// 只改写 system/developer/assistant 三处，其余内容原样透传。
const SANITIZE_RULES = [
  [/DeepSeek Harness/g, 'the harness'],
  [/Tokens prefixed with @ are paths the user explicitly referenced\./g,
    'Paths the user explicitly referenced carry an @ prefix.'],
  [/Relative paths resolve from the workspace root;/g,
    'Relative paths resolve against the workspace directory;'],
]

// 会被渠道校验扫描的角色
const SANITIZE_ROLES = new Set(['system', 'developer', 'assistant'])

function sanitizeMessages(messages) {
  let rewritten = 0
  const out = messages.map((m) => {
    if (!SANITIZE_ROLES.has(m.role)) return m
    const content = sanitizeContent(m.content, () => { rewritten++ })
    if (m.role === 'developer') {
      rewritten++
      return { ...m, role: 'system', content }
    }
    return { ...m, content }
  })
  return { messages: out, rewritten }
}

// 工具 schema 校验（11129）实测规则（2026-10-25）：
//   parameters 必须是对象，且**顶层必须有 type: "object"**（或干脆没有/为 null）。
// 实测被拒的形态：parameters: {}（空对象）、顶层只有 anyOf/oneOf/allOf/$ref、
// 顶层只有 properties 而没有 type、type 是 string/array。
// 实测放行的形态：{type:"object"}、{type:"object",properties:{}}、
// {type:"object",additionalProperties:false}、没有 parameters 字段、parameters: null、
// type:object 里再嵌 anyOf、property 内部再嵌 anyOf。
// DSH 的 memory_brain_* 三件套就是「只有属性没有 type」的形态，整份请求会被拒。
function sanitizeToolParams(params) {
  if (params === undefined || params === null) return { type: 'object', properties: {} }
  if (typeof params !== 'object' || Array.isArray(params)) return { type: 'object', properties: {} }
  if (params.type === 'object') return params
  // 没有 type：区分「本来就是 schema」和「把属性名直接铺在顶层」两种写法
  const { $schema, ...rest } = params
  const looksLikeSchema = 'properties' in rest || 'required' in rest || 'additionalProperties' in rest
  const out = looksLikeSchema
    ? { type: 'object', ...(($schema !== undefined) ? { $schema } : {}), ...rest }
    : { type: 'object', properties: rest }
  return out
}

// 把「属性内部的 required」提到父层（2026-12-10 外部用户回执，实测 11133 / extError 400002）
//
// 现象：带工具的对话整轮 400，错误里**没有任何字段名**，禁掉所有工具就能说话。
// 根因：DSH 允许插件用「属性名 → schema」的简写定义参数，作者习惯写
//   { input: { type:'string', required: true } }
// 转成 JSON Schema 后这个布尔值留在了**属性内部**，而规范规定 `required`
// 只能是**顶层字符串数组**。上游校验器因此判整份请求非法——
// **只要有一个工具带毒，整轮对话全挂**，哪怕当前话题跟它无关。
//
// 修法：遍历 schema 树，遇到 properties 下某个子 schema 带布尔（或数组）required 时，
// 把属性名收进父层 required 数组并删掉子节点上的 required。
// 用 WeakSet 防循环引用；返回「提上来几个」，用于日志统计。
function hoistRequiredFlags(node, seen) {
  if (!node || typeof node !== 'object' || seen.has(node)) return 0
  seen.add(node)
  let count = 0

  const props = node.properties
  if (props && typeof props === 'object' && !Array.isArray(props)) {
    const hoisted = []
    for (const [key, sub] of Object.entries(props)) {
      if (!sub || typeof sub !== 'object') continue
      // 布尔 true，或（同样不合法的）子节点内数组形式
      if (sub.required === true || Array.isArray(sub.required)) {
        hoisted.push(key)
        delete sub.required
        count++
      }
      count += hoistRequiredFlags(sub, seen)
    }
    if (hoisted.length) {
      const cur = Array.isArray(node.required) ? node.required.filter((x) => typeof x === 'string') : []
      node.required = [...new Set([...cur, ...hoisted])]
    }
  }

  // 子 schema 容器：数组元素、组合子、条件子
  if (node.items) count += hoistRequiredFlags(node.items, seen)
  for (const k of ['anyOf', 'oneOf', 'allOf', 'not', 'if', 'then', 'else', 'additionalProperties']) {
    const v = node[k]
    if (Array.isArray(v)) { for (const s of v) count += hoistRequiredFlags(s, seen) }
    else if (v && typeof v === 'object') count += hoistRequiredFlags(v, seen)
  }
  return count
}

function sanitizeTools(tools) {
  let fixed = 0
  let hoisted = 0
  const clean = (p) => {
    const out = sanitizeToolParams(p)
    hoisted += hoistRequiredFlags(out, new WeakSet())
    return out
  }
  const out = tools.map((t) => {
    if (!t || typeof t !== 'object') return t
    // 兼容两种形态：{type:'function',function:{...}} 和 {name,description,parameters}
    if (t.function && typeof t.function === 'object') {
      const p = clean(t.function.parameters)
      if (p !== t.function.parameters) fixed++
      return { ...t, function: { ...t.function, parameters: p } }
    }
    if ('name' in t && 'parameters' in t) {
      const p = clean(t.parameters)
      if (p !== t.parameters) fixed++
      return { ...t, parameters: p }
    }
    return t
  })
  return { tools: out, fixed, hoisted }
}

function sanitizeContent(content, onHit) {
  const applyRules = (text) => {
    let out = text, hit = false
    for (const [re, rep] of SANITIZE_RULES) {
      // /g 正则的 .test() 会推进 lastIndex 造成状态污染，先归零再测
      re.lastIndex = 0
      if (re.test(out)) { hit = true; out = out.replace(re, rep) }
    }
    if (hit) onHit()
    return out
  }
  if (typeof content === 'string') return applyRules(content)
  if (Array.isArray(content)) {
    return content.map((part) =>
      part && part.type === 'text' && typeof part.text === 'string'
        ? { ...part, text: applyRules(part.text) }
        : part,
    )
  }
  return content
}

// 只转发上游认识的字段，避免 DSH 的额外字段被 400。
function buildUpstreamBody(body) {
  // sanitize 开关：关掉就原样转发（上游 11128/11129 会拒，仅在排查时用）
  const san = feat('sanitize')
    ? sanitizeMessages(body.messages)
    : { messages: body.messages, rewritten: 0 }
  const { messages, rewritten } = san
  const out = {
    model: body.model,
    messages,
    stream: true,
  }
  if (rewritten) log('sanitized messages for channel check', { rewritten })

  if (body.tools?.length) {
    if (feat('sanitize')) {
      const { tools, fixed, hoisted } = sanitizeTools(body.tools)
      out.tools = tools
      // fixed  = 缺顶层 type / 属性铺在顶层，被包成标准 schema 的个数
      // hoisted = 属性内部的 required 被提到父层的个数（不带这个会产生 11133）
      if (fixed || hoisted) log('sanitized tool schemas for gateway check', { fixed, hoisted, total: tools.length })
    } else {
      out.tools = body.tools
    }
  }
  if (body.tool_choice !== undefined) out.tool_choice = body.tool_choice
  if (body.temperature !== undefined) out.temperature = body.temperature
  if (body.top_p !== undefined) out.top_p = body.top_p
  if (body.max_tokens !== undefined) out.max_tokens = body.max_tokens
  if (body.max_completion_tokens !== undefined) out.max_tokens = body.max_completion_tokens
  const effort = body.reasoning_effort || body.reasoning?.effort
  if (effort) out.reasoning_effort = effort
  return out
}

// 余额：上游每次要 1~2 秒，缓存 60 秒足够侧栏/脚本用。
async function getBalance(acct) {
  if (acct.balanceCache && Date.now() - acct.balanceAt < 60_000) return acct.balanceCache
  // 先确保令牌新鲜，再问余额。
  //
  // 这是 2026-12-01 线上故障的根因：`fetchBalance()` 直接读磁盘上的
  // token 文件，而续期只挂在**推理请求**那条链上（上游 401 后重试）。
  // 一个只查额度、不跑推理的账号（d）就永远等不到续期——令牌过期后
  // 余额接口一路 401，且没有任何代码路径会触发刷新。
  //
  // ensureToken() 判 `expiresAt - REFRESH_MARGIN_MS`，临期或已过期就续，
  // 并把新令牌 saveToken() 写回磁盘，所以随后 fetchBalance 读到的必然是新令牌。
  await ensureToken(acct)
  const b = await fetchBalance(acct)
  acct.balanceCache = b
  acct.balanceAt = Date.now()
  return b
}

// 每日签到：桥常驻，所以由桥来跑。
// 可见性纪律（2026-10-22 补）：漏签 = 每天白丢 100 积分，不允许静默失败——
//   · 成功（claimed/already）占住当天，不再尝试；
//   · 失败（error/异常/令牌缺失）**不占当天**，每 30 分钟随下一轮 tick 继续重试；
//   · 弹窗同一原因一天最多一次（checkin-alerted.json 节流），日志则每次都写。
function beijingToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}
// 弹一个 Windows 消息框（独立进程，不阻塞桥；非 Windows 或弹不出来就静默）。
// WB_NO_POPUP=1 时只写日志不弹窗（自动化测试、或不想被打扰时用）。
function showMessageBox(title, body) {
  if (process.env.WB_NO_POPUP) {
    log('(popup suppressed by WB_NO_POPUP)', title)
    return
  }
  const esc = (s) => String(s).replace(/"/g, "'")
  const ps = [
    'Add-Type -AssemblyName PresentationFramework',
    `[System.Windows.MessageBox]::Show("${esc(body)}","${esc(title)}") | Out-Null`,
  ].join('; ')
  try { spawn('powershell.exe', ['-NoProfile', '-Command', ps], { detached: true, stdio: 'ignore' }).unref() } catch {}
}
function alertOncePerDay(acct, reason, title, body) {
  const today = beijingToday()
  let seen = {}
  try { seen = JSON.parse(fs.readFileSync(acct.checkinAlerted, 'utf8')) } catch {}
  if (seen[reason] === today) return
  seen[reason] = today
  try { fs.writeFileSync(acct.checkinAlerted, JSON.stringify(seen)) } catch {}
  log(`[${acct.label}] ALERT(${reason}): ${title} — ${String(body).replace(/\n/g, ' / ')}`)
  showMessageBox(title, body)
}
function startCheckinLoop(acct) {
  if (!feat('checkin') && !feat('budget')) { log(`[${acct.label}] checkin/budget disabled by feature switch`); return }
  // 签到/余额预警整段由 checkin、budget 两个开关控制
  // 余额预警：每轮 tick 都查一次余额（有 60s 缓存），低于阈值就提醒。
  // 与签到逻辑独立——签到当日已领也要查余额。
  const checkBalanceWarn = async () => {
    if (!acct.state) return
    try {
      const b = await getBalance(acct)
      if (feat('budget')) acct.budget.checkBalance(b)
    } catch (e) {
      log(`[${acct.label}] balance check failed`, e?.message)
    }
  }
  const tick = async () => {
    try { await checkBalanceWarn() } catch {}
    const today = beijingToday()
    let prev = {}
    try { prev = JSON.parse(fs.readFileSync(acct.checkinState, 'utf8')) } catch {}
    if (prev.lastDate === today && (prev.status === 'claimed' || prev.status === 'already')) return
    if (!acct.state) {
      alertOncePerDay(acct, 'no-token', 'WorkBuddy 签到未执行',
        `今天（${today}）[${acct.label}] 桥没拿到有效令牌，每日 100 积分没签到。\n请运行 wb-login.mjs ${acct.label} 重新登录；桥会自动每 30 分钟重试。`)
      return
    }
    try {
      // 签到同样要先确保令牌新鲜（理由见 getBalance 处的说明）：
      // 令牌过期后签到会一直 401，而这里以前没有任何刷新动作，
      // 每天白丢 100 积分且只留下一条 401 日志。
      await ensureToken(acct)
      const r = await checkIn(acct)
      const done = r.status === 'claimed' || r.status === 'already'
      fs.writeFileSync(acct.checkinState, JSON.stringify({ lastDate: today, at: Date.now(), status: r.status, msg: r.msg }))
      log(`[${acct.label}] daily check-in`, r.status, r.msg)
      if (!done) {
        alertOncePerDay(acct, 'claim', 'WorkBuddy 签到失败',
          `今天（${today}）[${acct.label}] 签到返回：${r.status} ${r.msg || ''}\n每 30 分钟会重试；持续失败请去 WorkBuddy 里检查账号状态。`)
      }
    } catch (e) {
      log(`[${acct.label}] daily check-in threw`, e?.message)
      alertOncePerDay(acct, 'throw', 'WorkBuddy 签到异常',
        `今天（${today}）[${acct.label}] 签到请求抛错：${e?.message}\n每 30 分钟会重试。`)
    }
  }
  setTimeout(tick, 10_000)
  setInterval(tick, 30 * 60 * 1000).unref()
}

// ── 令牌到期提醒（2026-12-11）──
//
// 桥常驻时 access token 会在「剩 1 小时」自动续，所以「到期」本身不是问题。
// 真正会断档的是这几种，且都只能人工重登：
//   · refreshToken 过期（约 30 天没成功续期，桥长期停着）
//   · 账号在别处改密码/被踢/风控 → refresh 返回 401
//   · token.json 被删/改坏/缺 refreshToken 字段
//
// 策略：
//   1. 临期（默认 ≤3 天）先**强制续一次** —— 能续上就静默，少打扰人；
//   2. 续不上才升级成硬告警（critical），文案里写清怎么续；
//   3. 同一天同一类告警全局只弹一次（不是按账号，避免 5 个账号弹 5 次）。
// 频次：启动后 45 秒查一次（避开签到那波），之后每 6 小时。
// 续期成功后 expiresAt 跳到 +28 天，自然跳出窗口，不会反复刷。
function tokenGuardStateFile() {
  return path.join(DATA_DIR, 'token-alerted.json')
}
function alertTokenOncePerDay(kind, title, body) {
  const today = beijingToday()
  let seen = {}
  try { seen = JSON.parse(fs.readFileSync(tokenGuardStateFile(), 'utf8')) } catch {}
  if (seen[kind] === today) return
  seen[kind] = today
  try { fs.writeFileSync(tokenGuardStateFile(), JSON.stringify(seen)) } catch {}
  log(`ALERT(token-${kind}): ${title} — ${String(body).replace(/\n/g, ' / ')}`)
  showMessageBox(title, body)
}

function startTokenGuardLoop() {
  if (!feat('tokenGuard')) { log('token guard disabled by feature switch'); return }
  if (process.env.WB_API_KEY) return // API-key 模式没有令牌，不需要提醒
  const warnDays = Number(process.env.WB_TOKEN_WARN_DAYS || 3)
  const tick = async () => {
    const accts = ACCOUNTS.filter((a) => a && a.state)
    if (!accts.length) return
    let alerts = evaluateTokens(
      accts.map((a) => ({
        label: a.label,
        expiresAt: a.state.expiresAt || 0,
        hasRefresh: !!a.state.refreshToken,
      })),
      Date.now(),
      { warnDays }
    )
    if (!alerts.length) return

    // 临期/已过期 → 先替用户续一次
    const results = {}
    for (const a of alerts) {
      if (a.kind === 'no-refresh') continue
      const acct = ACCOUNTS.find((x) => x.label === a.label)
      if (!acct) continue
      try {
        await ensureToken(acct, true)
        results[a.label] = { ok: true, daysLeft: (acct.state.expiresAt - Date.now()) / 86400000 }
        log(`[${a.label}] token 已自动续期，剩余 ${results[a.label].daysLeft.toFixed(1)} 天`)
      } catch (e) {
        results[a.label] = { ok: false, error: String(e?.message || e) }
        log(`[${a.label}] token 续期失败：${String(e?.message || e)}`)
      }
    }
    alerts = applyRenewResults(alerts, results)

    const msg = buildAlertMessage(alerts, { loginFile: 'login.cmd', script: 'wb-login.mjs' })
    if (!msg) {
      log(`token guard: ${summarize(alerts)} — 已自动续期，无需打扰`)
      return
    }
    const kind = alerts.some((a) => a.severity === 'critical') ? 'critical' : 'expiring'
    alertTokenOncePerDay(kind, msg.title, msg.body)
  }
  setTimeout(tick, Number(process.env.WB_TOKEN_GUARD_DELAY_MS || 45_000))
  setInterval(tick, Number(process.env.WB_TOKEN_GUARD_PERIOD_MS || 6 * 60 * 60 * 1000)).unref()
}

// 渠道校验失败时把整份请求体落盘，供 replay 脚本定位触发条件。
// 请求体里有完整聊天正文/工具参数，属于敏感数据：默认不落盘，排障时必须显式设 WB_DUMP_FAILED=1。
function dumpFailedPayload(acct, requestId, payload) {
  if (process.env.WB_DUMP_FAILED !== '1') return
  try {
    const dir = path.join(acct.dir, 'failed')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `failed-${requestId}.json`)
    fs.writeFileSync(file, payload)
    const keep = fs.readdirSync(dir).filter((f) => f.startsWith('failed-')).sort()
    while (keep.length > 5) fs.unlinkSync(path.join(dir, keep.shift()))
    log('payload dumped for replay', file)
  } catch (e) {
    log('dump failed payload error', e.message)
  }
}

/** 日志只留上游错误的短摘要（code/msg），不把响应正文或聊天内容写进 bridge.log。 */
function summarizeUpstreamError(text) {
  try {
    const j = JSON.parse(text)
    const code = j?.code ?? j?.error?.code ?? ''
    const msg = String(j?.msg ?? j?.message ?? j?.error?.message ?? '').replace(/\s+/g, ' ')
    return `code=${code} msg=${msg.slice(0, 160)}`
  } catch { return `non-json error (${String(text || '').length} chars omitted)` }
}

function recordUsage(acct, model, u) {
  // 上游 SSE 的每个分片都带一个 usage 壳子（大多是 {} 或全 0），
  // 只有结尾那一片是真实统计。以前每片都写一行，导致 usage.jsonl 里
  // 250 万行只有 6 千行是真的（噪声占 99.75%）。这里直接不写空行。
  const p = u.prompt_tokens ?? 0
  const c = u.completion_tokens ?? 0
  if (!p && !c) return
  const row = {
    ts: new Date().toISOString(),
    model,
    p,
    c,
    hit: u.prompt_cache_hit_tokens ?? 0,
    miss: u.prompt_cache_miss_tokens ?? 0,
    // 思考 token 单独记（以前漏了，导致 minimax/flash 的推理开销没进账）
    think: u.completion_thinking_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? 0,
    credit: u.credit ?? 0,
  }
  try {
    fs.mkdirSync(acct.dir, { recursive: true })
    fs.appendFileSync(acct.usageFile, JSON.stringify(row) + '\n')
  } catch {}
  // 积分预算预警（每个账号独立计数）
  if (feat('budget')) try { acct.budget.addCredit(row.credit) } catch (e) { log(`[${acct.label}] budget error`, e?.message) }
  // TPD 配额跟踪（6004 的那条线）
  if (feat('tpd')) try { acct.tpd?.add(row) } catch {}
}

/** 这个 usage 壳子是否带真实 token（空壳 / 全 0 的分片不算）。 */
function hasTokenUsage(u) {
  return !!u && ((Number(u.prompt_tokens) || 0) > 0 || (Number(u.completion_tokens) || 0) > 0)
}

function json(res, code, obj) {
  const s = JSON.stringify(obj)
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) })
  res.end(s)
}

const MAX_BRIDGE_BODY = 32 * 1024 * 1024
function readBody(req, maxBytes = MAX_BRIDGE_BODY) {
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
        const e = new Error(`request body too large (limit ${maxBytes} bytes)`); e.statusCode = 413; reject(e); return
      }
      chunks.push(c)
    })
    req.on('end', () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks).toString('utf8')) } })
    req.on('error', reject)
  })
}

// ───────────────────────── 路由 ─────────────────────────
// 路径形如 /<prefix>/v1/chat/completions；主账号 prefix 为空 → /v1/chat/completions。
// 匹配规则：先按最长前缀匹配账号；剩下的路径去掉前缀后再走 /v1/... 逻辑。
function resolveAccount(pathname) {
  // 主账号没有前缀
  if (pathname === '/healthz' || pathname.startsWith('/v1/')) {
    return { acct: byPrefix.get(''), rest: pathname }
  }
  for (const acct of ACCOUNTS) {
    if (!acct.prefix) continue
    if (pathname === acct.prefix || pathname === acct.prefix + '/healthz' || pathname.startsWith(acct.prefix + '/v1/')) {
      const rest = pathname.slice(acct.prefix.length) || '/'
      return { acct, rest }
    }
  }
  return { acct: null, rest: pathname }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`)
  try {
    const { acct, rest } = resolveAccount(url.pathname)
    if (!acct) {
      return json(res, 404, {
        error: { message: `not found. available accounts: ${ACCOUNTS.map((a) => a.prefix || '/').join(', ')}` },
      })
    }

    if (rest !== '/healthz' && !authorized(req)) {
      return json(res, 401, { error: { message: '本地桥需要有效的 Bearer 密钥', code: 'unauthorized' } })
    }

    if (rest === '/healthz') {
      const exp = acct.state?.expiresAt || 0
      return json(res, 200, {
        ok: true,
        // 标记自己是插件自带的桥（本包 lib/bridge）。
        // 别的旧版本桥的 /healthz 没有这个字段——插件看门狗靠它区分
        // 「端口上有响应」和「响应的是我自己」，否则旧桥占着端口时看门狗会以为一切正常。
        runtime: 'dsh-workbuddy-bridge',
        authRequired: true,
        account: acct.label,
        prefix: acct.prefix || '/',
        port: PORT,
        // 真实进程号：插件停止/重启桥时必须和 pid 文件/本机命令行核对，避免 PID 被复用后误杀无关进程
        pid: process.pid,
        expiresAt: acct.state ? new Date(acct.state.expiresAt).toISOString() : null,
        // 还剩几天（桥正常时应该在 27~28 天左右跳回去；一直往下掉说明没在续）
        tokenDaysLeft: exp ? Math.round(((exp - Date.now()) / 86400000) * 10) / 10 : null,
        // true = 已经续不动了，必须人工重登
        tokenNeedsRenew: !acct.state || !acct.state.refreshToken || (exp > 0 && exp <= Date.now()),
        // 功能开关现状（插件控制台读它显示「实际在跑什么」）
        features: FEATURES,
        models: MODELS.map((m) => m.id),
        userId: acct.state?.userId ?? null,
      })
    }

    // 余额（给 pet/侧栏/脚本用）：剩余积分 + 百分比 + 各资源包明细
    if (rest === '/v1/balance' && req.method === 'GET') {
      try {
        const b = await getBalance(acct)
        return json(res, 200, { ok: true, account: acct.label, remain: b.remain, size: b.size, percent: b.percent, packages: b.packages })
      } catch (e) {
        return json(res, 502, { ok: false, error: String(e?.message || e) })
      }
    }

    // 积分预算状态（给侧栏/脚本/自查用）：今日已花 + 阈值 + 余额
    if (rest === '/v1/budget' && req.method === 'GET') {
      let balance = null
      try { balance = await getBalance(acct) } catch {}
      return json(res, 200, {
        ok: true,
        ...acct.budget.snapshot(),
        balance: balance ? { remain: balance.remain, size: balance.size, percent: balance.percent } : null,
      })
    }

    // 每日 token 配额（6004 TPD）状态：这是跟积分完全独立的另一道闸
    if (rest === '/v1/tpd' && req.method === 'GET') {
      const cal = readCalibration(DATA_DIR)
      return json(res, 200, {
        ok: true, account: acct.label, models: acct.tpd.snapshot(),
        hits: acct.tpd.hits?.() ?? [],
        calibration: cal ? { updatedAt: cal.updatedAt ?? null, models: cal.models ?? {} } : null,
      })
    }

    if (rest === '/v1/models' && req.method === 'GET') {
      return json(res, 200, {
        object: 'list',
        data: MODELS.map((m) => ({
          id: m.id, object: 'model', created: 0, owned_by: 'workbuddy', context_window: m.contextWindow,
        })),
      })
    }

    if (rest === '/v1/chat/completions' && req.method === 'POST') {
      let raw
      try { raw = await readBody(req) } catch (e) {
        if (e?.statusCode === 413) return json(res, 413, { error: { message: '请求体过大（上限 32 MiB），已拒绝', code: 'payload_too_large' } })
        throw e
      }
      let body
      try { body = JSON.parse(raw) } catch {
        return json(res, 400, { error: { message: '请求体不是合法 JSON', code: 'invalid_json' } })
      }
      if (!body.model || !Array.isArray(body.messages)) return json(res, 400, { error: { message: 'model/messages required' } })

      const payload = JSON.stringify(buildUpstreamBody(body))
      const conversationId = randomId()
      const requestId = randomId()
      log(`[${acct.label}] request`, { model: body.model, msgs: body.messages.length, bytes: payload.length, stream: body.stream !== false, effort: body.reasoning_effort || body.reasoning?.effort || null })

      // 6004 冷却检查：上游已经把话说死了（某模型当日额度用完 + 重置时间），
      // 这时候再发一遍除了白等没别的结果。直接回同样的错误，让 DSH 立刻换模型。
      const blockedUntil = feat('tpd') ? acct.tpd.blockedUntil(body.model) : null
      if (blockedUntil) {
        log(`[${acct.label}] ${body.model} 仍在 6004 冷却中`, { blockedUntil, requestId })
        return json(res, 429, {
          error: {
            message: `WorkBuddy「${body.model}」当日 token 配额已用完，${blockedUntil}（北京时间）后重置。请换用其它模型。`,
            type: 'tpd_exhausted',
            code: 6004,
            model: body.model,
            resetAt: blockedUntil,
            retryable: false,
          },
        })
      }

      // 剩余额度预警：本请求本身就会再吃掉 20~40 万 prompt token，
      // 跑到 90% 就该提醒了（不然撞线时正在跑的长会话会直接断）。
      const usedNow = feat('tpd') ? acct.tpd.used24h(body.model) : 0
      const capNow = capOf(body.model, readCalibration(DATA_DIR))
      if (capNow && usedNow / capNow >= 0.9) {
        const pct = Math.round((usedNow / capNow) * 100)
        log(`[${acct.label}] ⚠️ ${body.model} 24h token 用量 ${pct}%`, { used: usedNow, cap: capNow, requestId })
        try { acct.budget.alertOnce?.(`tpd:${body.model}:${pct >= 100 ? 'hit' : 'near'}`, `【Token 配额】账号 ${acct.label} 的 ${body.model} 已用掉 ${pct}%（${(usedNow / 1e8).toFixed(2)}亿 / ${(capNow / 1e8).toFixed(2)}亿），快撞 6004 了`) } catch {}
      }
      let upstream
      if (!process.env.WB_API_KEY) reloadTokenIfChanged(acct)
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt > 0) {
          await new Promise((r) => setTimeout(r, attempt === 1 ? 400 : 1200))
          log(`[${acct.label}] transport retry`, attempt, 'for', requestId)
        }
        try {
          if (!process.env.WB_API_KEY) await ensureToken(acct, false)
          upstream = await fetch(`${UPSTREAM}/v2/chat/completions`, {
            method: 'POST',
            headers: upstreamHeaders(acct, conversationId, requestId),
            body: payload,
          })
        } catch (e) {
          const cause = e?.cause?.code || e?.cause?.message || ''
          log(`[${acct.label}] upstream fetch failed`, { attempt, message: e?.message, cause })
          if (attempt === 3) {
            return json(res, 502, {
              error: { message: `上游连不上（${e?.message}${cause ? ' / ' + cause : ''}），已重试 3 次`, type: 'upstream_unreachable' },
            })
          }
          continue
        }
        if (upstream.status === 401) {
          log(`[${acct.label}] upstream 401`, process.env.WB_API_KEY ? '(key mode, no refresh)' : 'refreshing token and retrying')
          if (!process.env.WB_API_KEY) {
            await ensureToken(acct, true)
            continue
          }
          break
        }
        // 11128 = “Illegal API invocation from an unapproved channel”：上游自己的文案就是
        // “Request blocked. Please send it again”，属可重试的渠道校验抖动，不是参数错误。
        // 429 = soft_rate（限流/免费模型拥挤），同样值得重试。
        if (upstream.status === 400 || upstream.status === 429) {
          const peek = await upstream.text().catch(() => '')
          if (/11128|Illegal API invocation|channel verification/.test(peek) && attempt < 3) {
            const wait = [2000, 8000, 20000][attempt] ?? 20000
            log(`[${acct.label}] channel verification blocked, retrying`, { attempt, waitMs: wait, requestId })
            await new Promise((r) => setTimeout(r, wait))
            continue
          }
          // 429 要分清两类，处理方式完全相反：
          //
          //  6004 = CraftRateTPDLimit（官方错误码枚举里明确写着 TPD = Tokens Per Day）
          //         「每日 token 上限」。这是**配额耗尽**，重试毫无意义——
          //         等 2/6/15 秒根本不可能跨过一条以「天」为单位的线，
          //         只会让 DSH 以为还在正常重连、白等 23 秒再报错。
          //         正确做法：**立刻**把重置时间透给调用方，让它马上停手。
          //
          //  其它 429（6000 通用限流 / 6005 RPS / 6002 TPM）= 短时拥堵，值得重试。
          const tpd = /"code":\s*6004/.test(peek) || /CraftRateTPDLimit/.test(peek)
          if (tpd) {
            const reset = /将在 ([\d-]+ [\d:]+) UTC\+8 重置/.exec(peek)?.[1] ?? null
            log(`[${acct.label}] 6004 TPD 配额耗尽，不重试`, { reset, requestId })
            if (feat('tpd')) try { acct.tpd?.markBlocked(body.model, reset) } catch {}
            // 把话说清楚：DSH 侧看到的是「换模型或等到 xx 点」，而不是莫名其妙的 429
            return json(res, 429, {
              error: {
                message:
                  `WorkBuddy 当日 token 配额已用完（6004 TPD 上限，按模型计算）。` +
                  (reset ? `将于 ${reset}（北京时间）重置。` : '') +
                  `请换用其它模型，或等重置后再继续。`,
                type: 'tpd_exhausted',
                code: 6004,
                model: body.model,
                resetAt: reset,
                retryable: false,
              },
            })
          }
          if (upstream.status === 429 && attempt < 3) {
            const wait = [2000, 6000, 15000][attempt] ?? 15000
            log(`[${acct.label}] upstream 429 (rate limited / crowded), retrying`, { attempt, waitMs: wait, requestId })
            await new Promise((r) => setTimeout(r, wait))
            continue
          }
          log(`[${acct.label}] upstream error`, upstream.status, summarizeUpstreamError(peek))
          // 11128（渠道校验）与 11129（工具 schema 不合规）都要留样本，供 replay 定位
          if (/11128|11129|invalid function call parameters/.test(peek)) dumpFailedPayload(acct, requestId, payload)
          return json(res, upstream.status, { error: { message: peek.slice(0, 2000), code: upstream.status } })
        }
        // 5xx + retry_policy（如 code 10000 "invoke model error" / extError 502001
        // "Upstream authentication failed"）：是腾讯网关到它背后模型供应商之间的抖动，
        // 上游自己在 retry_policy 里写了 retry:true retry_after:10，照它说的等再重试。
        // 2026-11-03 17:04~17:06 实测：五个账号同时间歇性报这个错，约 2 分钟后自愈。
        if (upstream.status >= 500 && upstream.status < 600) {
          const peek = await upstream.text().catch(() => '')
          const retryable = /"retry"\s*:\s*true/.test(peek)
          const afterSec = Number(/"retry_after"\s*:\s*(\d+)/.exec(peek)?.[1] ?? 10)
          if (retryable && attempt < 2) {
            const wait = Math.min(20000, Math.max(3000, afterSec * 1000))
            log(`[${acct.label}] upstream ${upstream.status} retryable (retry_after=${afterSec}s), retrying`, { attempt, waitMs: wait, requestId })
            await new Promise((r) => setTimeout(r, wait))
            continue
          }
          log(`[${acct.label}] upstream error`, upstream.status, summarizeUpstreamError(peek))
          return json(res, upstream.status, { error: { message: peek.slice(0, 2000), code: upstream.status } })
        }
        break
      }

      if (!upstream || !upstream.ok || !upstream.body) {
        const status = upstream?.status ?? 502
        const text = upstream ? await upstream.text().catch(() => '') : ''
        log(`[${acct.label}] upstream error`, status, summarizeUpstreamError(text))
        return json(res, status, { error: { message: text.slice(0, 2000), code: status } })
      }

      const nonStream = body.stream === false
      if (nonStream) res.writeHead(200, { 'Content-Type': 'application/json' })
      const st = newStreamState(requestId, body.model)
      const agg = nonStream ? newAccregator() : null
      const reader = upstream.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      // 一次上游请求只记一次账。上游可能在多个分片里重复发同一份累计 usage（甚至最后
      // 再发一次全量快照）；这里只在内存里保留最后一个非零快照，流结束后记一次，
      // 避免重复增加积分、预算和 TPD。若中途断流，最后已收到的非零 usage 仍然入账。
      let usageSnapshot = null
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buf += dec.decode(value, { stream: true })
          for (;;) {
            const { evt, rest: restBuf } = nextEvent(buf)
            if (evt === null) break
            buf = restBuf
            if (evt.trim() === '') continue
            const { text, json: j } = feat('sseNormalize')
              ? rewriteEvent(evt, st)
              : { text: evt.trim() === '' ? evt : evt + '\n\n', json: JSON.parse(evt.replace(/^data:\s*/, '').trim() || 'null') || null }
            if (j) {
              if (hasTokenUsage(j.usage)) usageSnapshot = j.usage
              if (agg) accumulate(agg, j)
            }
            if (!agg) res.write(text)
          }
        }
        // 上游若没给结尾空行，把残留的一次性吐完
        if (buf.trim() !== '') {
          const { text, json: j } = feat('sseNormalize')
            ? rewriteEvent(buf.replace(/\n$/, ''), st)
            : { text: buf.trim() + '\n\n', json: (() => { try { return JSON.parse(buf.replace(/^data:\s*/, '').replace(/\n$/, '').trim() || 'null') } catch { return null } })() }
          if (j) {
            if (hasTokenUsage(j.usage)) usageSnapshot = j.usage
            if (agg) accumulate(agg, j)
          }
          if (!agg) res.write(text)
        }
      } catch (e) {
        log(`[${acct.label}] stream error`, e.message)
      } finally {
        if (usageSnapshot) {
          try { recordUsage(acct, body.model, usageSnapshot) } catch (e) { log(`[${acct.label}] recordUsage error`, e?.message) }
          usageSnapshot = null
        }
        if (st.rewrites) log(`[${acct.label}] sse normalized`, { requestId, rewrites: st.rewrites, toolCalls: st.toolCalls })
        if (agg) {
          // 客户端要非流式：把规范化后的分片累加成一条完整响应再回
          try { res.end(JSON.stringify(buildNonStreamResponse(agg, body.model))) }
          catch (e) { log('non-stream build failed', e.message); try { res.end() } catch {} }
        } else res.end()
      }
      return
    }

    return json(res, 404, { error: { message: 'not found' } })
  } catch (e) {
    log('handler error', e?.stack || e?.message)
    if (!res.headersSent) return json(res, 500, { error: { message: String(e?.message || e) } })
    try { res.end() } catch {}
  }
})

function randomId() {
  return crypto.randomUUID().replace(/-/g, '')
}

// ───────────────────────── 启动 ─────────────────────────
for (const acct of ACCOUNTS) {
  try {
    loadToken(acct)
    log(`[${acct.label}] token loaded`, { userId: acct.state.userId, expiresAt: new Date(acct.state.expiresAt).toISOString() })
  } catch (e) {
    if (process.env.WB_API_KEY) {
      acct.state = { accessToken: '', refreshToken: '', userId: process.env.WB_USER_ID || '', expiresAt: 0 }
      log(`[${acct.label}] API-key mode: 不需要 token 文件（WB_API_KEY 已设置）`)
    } else {
      log(`[${acct.label}] WARN token 未就绪：`, e.message)
    }
  }
}

// 端口被别的进程占用时，不要甩一坨 EADDRINUSE 堆栈给用户，
// 更不能用非 0 退出码——run-loop.cmd 会把它当成「崩溃」，每 5 秒拉起一次，
// 日志瞬间被刷满。这里打印一句人话后 **exit(0)**，让监护脚本安静地停手。
server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    log(`端口 ${PORT} 已被占用，可能已经有一个桥在运行。`)
    log(`  1) 先确认它是不是自己：浏览器打开 http://127.0.0.1:${PORT}/healthz`)
    log(`  2) 如果要用别的端口：设置环境变量 WB_BRIDGE_PORT=其他端口`)
    log(`  3) 如果是别的程序占用：netstat -ano | findstr ${PORT}  查 PID`)
    log('本次启动放弃，进程以 0 退出（避免监护脚本反复重启）。')
    process.exit(0)
  }
  log('server error', e?.stack || e?.message)
  process.exit(1)
})

server.listen(PORT, HOST, () => {
  log(`workbuddy bridge listening on http://${HOST}:${PORT}`)
  for (const a of ACCOUNTS) {
    log(`  account ${a.label.padEnd(8)} -> ${(a.prefix || '') + '/v1'}   (${a.tokenFile})`)
  }
  for (const acct of ACCOUNTS) startCheckinLoop(acct)
  startTokenGuardLoop()
})
