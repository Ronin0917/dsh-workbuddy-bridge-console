// wb-metrics.mjs — WorkBuddy 余额与每日签到
// 用法：
//   node wb-metrics.mjs              打印余额（人话）
//   node wb-metrics.mjs --json       余额 JSON
//   node wb-metrics.mjs --checkin    执行每日签到
//
// 多账号：既可以当模块用（传入 account 对象），也可以当脚本跑
// （此时用 WB_TOKEN_FILE 指定令牌，默认 token.json）。
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BASE = 'https://www.codebuddy.cn'
const UA = 'CLI/2.63.2 CodeBuddy/2.63.2'

/**
 * 把「账号」统一成 { tokenFile, dir, label } 三件套。
 * @param acct 账号对象（含 tokenFile/dir/label），或 undefined（脚本模式）
 */
function resolveAcct(acct) {
  if (acct && acct.tokenFile) {
    return {
      tokenFile: acct.tokenFile,
      dir: acct.dir ?? HERE,
      label: acct.label ?? 'main',
      T: JSON.parse(fs.readFileSync(acct.tokenFile, 'utf8')),
    }
  }
  const tokenFile = process.env.WB_TOKEN_FILE || path.join(HERE, 'token.json')
  const label = (process.env.WB_ACCOUNT || 'main').replace(/[^a-zA-Z0-9_-]/g, '') || 'main'
  return {
    tokenFile,
    dir: label === 'main' ? HERE : path.join(HERE, 'accounts', label),
    label,
    T: JSON.parse(fs.readFileSync(tokenFile, 'utf8')),
  }
}

const stable = (p, T) => createHash('sha256').update(`wb2a:${p}:${T.userId}`).digest('hex').slice(0, 36)

export function headers(T) {
  return {
    Authorization: `Bearer ${T.accessToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/plain, */*',
    Origin: 'https://www.workbuddy.cn',
    Referer: 'https://www.workbuddy.cn/profile/growth-center',
    'User-Agent': UA,
    'X-CodeBuddy-Request': '1',
    'Accept-Language': 'zh-CN',
    'X-Domain': 'www.codebuddy.cn',
    'X-User-Id': T.userId,
    'X-No-Enterprise-Id': '1',
    'X-Machine-ID': stable('machine', T),
    'X-Session-ID': stable('session', T),
  }
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

export async function fetchBalance(acct) {
  const { T } = resolveAcct(acct)
  const res = await fetch(`${BASE}/v2/billing/meter/get-user-resource`, {
    method: 'POST',
    headers: headers(T),
    body: '{}',
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`balance HTTP ${res.status}: ${text.slice(0, 200)}`)
  const doc = JSON.parse(text)
  if (doc.code !== 0) throw new Error(`balance code ${doc.code}: ${doc.msg ?? ''}`)
  const accounts = doc?.data?.Response?.Data?.Accounts ?? []
  // 周期容量>0 时，CycleCapacityRemain=0 是「已用完」的有效值，不能回退到静态 CapacityRemain；
  // 只有包根本没有周期容量时才用静态 CapacityRemain。与 Host 的 lib/wb.mjs 保持同一口径。
  const numOrNull = (v) => {
    if (v === null || v === undefined || v === '') return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  const packages = accounts.map((a) => {
    const cycleSize = numOrNull(a.CycleCapacitySize)
    const capSize = numOrNull(a.CapacitySize)
    const cycleRemain = numOrNull(a.CycleCapacityRemain)
    const capRemain = numOrNull(a.CapacityRemain)
    const hasCycle = cycleSize !== null && cycleSize > 0
    const size = hasCycle ? cycleSize : (capSize ?? 0)
    const remain = hasCycle ? (cycleRemain ?? 0) : (capRemain ?? cycleRemain ?? 0)
    return {
      name: a.PackageName ?? '(unnamed)',
      remain: Math.max(0, remain),
      size,
      end: a.CycleEndTime ?? null,
    }
  })
  const totalRemain = packages.reduce((s, p) => s + p.remain, 0)
  const totalSize = packages.reduce((s, p) => s + p.size, 0)
  return {
    remain: totalRemain,
    size: totalSize,
    percent: totalSize > 0 ? Math.round((totalRemain / totalSize) * 1000) / 10 : null,
    packages,
    raw: doc?.data?.Response?.Data ?? null,
  }
}

export async function checkIn(acct) {
  const { T, dir } = resolveAcct(acct)
  const res = await fetch(`${BASE}/v2/billing/meter/daily-checkin`, {
    method: 'POST',
    headers: headers(T),
    body: '{}',
  })
  const text = await res.text()
  let doc = {}
  try { doc = JSON.parse(text) } catch {}
  const msg = String(doc.msg ?? '')
  const status = doc.code === 10001 || /已签到/.test(msg) ? 'already' : doc.code === 0 ? 'claimed' : 'error'
  const line = `${new Date().toISOString()}\t${res.status}\t${status}\t${msg || text.slice(0, 120)}`
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'checkin.log'), line + '\n')
  } catch {}
  return { status, httpStatus: res.status, msg, amount: doc?.data?.credit ?? doc?.data?.amount ?? null }
}

if (process.argv[1] && process.argv[1].endsWith('wb-metrics.mjs')) {
  const acct = resolveAcct(undefined)
  if (process.argv.includes('--checkin')) {
    const r = await checkIn(acct)
    console.log(`checkin: ${r.status} (http ${r.httpStatus}) ${r.msg}${r.amount != null ? ' +' + r.amount : ''}`)
  } else {
    const b = await fetchBalance(acct)
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(b, null, 2))
    } else {
      console.log(`剩余积分：${b.remain}${b.size ? ` / ${b.size}（${b.percent}%）` : ''}`)
      for (const p of b.packages) console.log(`  - ${p.name}: ${p.remain}/${p.size}${p.end ? `  到期 ${p.end}` : ''}`)
    }
  }
}
