// lib/bill.mjs — WorkBuddy 积分账单索引
//
// 数据源：data/usage.jsonl（main）与 data/accounts/<label>/usage.jsonl（其他账号）。
// 每行是 bridge 的一次真实计费请求：{ ts, model, p, c, hit, miss, think, credit }。
//
// usage.jsonl 很大（main 约 260 万行 / 268 MB，其中绝大多数是 2026-10 时代遗留的
// credit=0 噪声），所以不能每次请求重扫。这里做一份增量索引：
//   · 每行只取 credit>0 的（账单口径是积分；0 积分的不贡献）
//   · 按北京时间「小时」×「模型」聚合 { credit, n, p, c }
//   · 每个文件记 offset，下次只读新追加的字节
//   · 索引存在插件目录的 billing-index.json（不是给桥读的 data 目录）
//
// buildBill() 返回页面要的形状：模型总计 + 每日/每月/今日每小时的按模型拆分。

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

// v5：桶粒度是「分钟」（YYYY-MM-DDTHH:MM）；每个文件额外保存「已读前缀」的完整
// SHA-256。只校验头尾各 64KB 会漏掉中间区域同大小改写；完整摘要覆盖 [0, offset)
// 的每一个字节，任何改写都会触发整文件重建，不依赖 mtime（可被保留/回拨）。
const VERSION = 5
const BJ_MS = 8 * 3600 * 1000

function r2(n) { return Math.round((Number(n) || 0) * 100) / 100 }

function addLine(buckets, line) {
  if (!line) return
  let r
  try { r = JSON.parse(line) } catch { return }
  const credit = Number(r?.credit) || 0
  if (!(credit > 0)) return // 只统计有积分的请求；0 积分的噪声/免费请求不进账单
  const t = Date.parse(r.ts)
  if (!Number.isFinite(t) || typeof r.model !== 'string' || !r.model) return
  // 把 UTC 时间戳平移到北京时间再切出 YYYY-MM-DDTHH
  const hour = new Date(t + BJ_MS).toISOString().slice(0, 16)
  const hb = buckets[hour] || (buckets[hour] = {})
  const m = hb[r.model] || (hb[r.model] = { credit: 0, n: 0, p: 0, c: 0 })
  m.minAt = m.minAt == null ? t : Math.min(m.minAt, t)
  m.maxAt = m.maxAt == null ? t : Math.max(m.maxAt, t)
  m.credit += credit
  m.n += 1
  m.p += Number(r.p) || 0
  m.c += Number(r.c) || 0
}

/**
 * 已读前缀 [0, end) 的完整 SHA-256。268 MB 的 main usage 约 125 ms（本地实测），
 * 只在打开/刷新账单时做，换来对「中间区域同大小改写」的确定性检测。
 */
async function prefixSignature(file, end) {
  if (!Number.isFinite(end) || end <= 0) return { len: 0, sha256: crypto.createHash('sha256').digest('hex') }
  const hash = crypto.createHash('sha256')
  let got = 0
  const stream = fs.createReadStream(file, { start: 0, end: end - 1, highWaterMark: 1024 * 1024 })
  for await (const chunk of stream) { hash.update(chunk); got += chunk.length }
  if (got !== end) throw new Error(`已读前缀变短（期望 ${end} 字节，实际 ${got}）`)
  return { len: end, sha256: hash.digest('hex') }
}

function sameSignature(a, b) {
  return !!a && !!b && a.len === b.len && a.sha256 === b.sha256
}

/**
 * 从 offset 开始增量扫描一个 usage.jsonl，把新行聚合进 buckets。返回「最后一个完整行之后」的精确字节位置。
 * 用 Buffer 自己找换行：旧实现用 StringDecoder + chunk.length - byteLength(tail) 计算 offset，
 * 跨 chunk 的半行会被重复扣减，落盘 offset 偏小甚至错位。
 */
function scanAppend(file, offset, buckets) {
  return new Promise((resolve, reject) => {
    let pending = Buffer.alloc(0)
    let consumed = offset
    const stream = fs.createReadStream(file, { start: offset, highWaterMark: 1024 * 1024 })
    stream.on('data', (chunk) => {
      const buf = pending.length ? Buffer.concat([pending, chunk]) : chunk
      const nl = buf.lastIndexOf(0x0a)
      if (nl < 0) { pending = buf; return }
      const complete = buf.subarray(0, nl + 1)
      for (const line of complete.toString('utf8').split('\n')) addLine(buckets, line)
      consumed += complete.length
      pending = Buffer.from(buf.subarray(nl + 1))
    })
    stream.on('end', () => resolve(consumed))
    stream.on('error', reject)
  })
}

function readCache(cacheFile) {
  try {
    const j = JSON.parse(fs.readFileSync(cacheFile, 'utf8').replace(/^\uFEFF/, ''))
    if (j && j.version === VERSION && j.files && typeof j.files === 'object') return j
  } catch {}
  return { version: VERSION, files: {} }
}

function writeCache(cacheFile, cache) {
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true })
    fs.writeFileSync(cacheFile + '.tmp', JSON.stringify(cache), 'utf8')
    fs.renameSync(cacheFile + '.tmp', cacheFile)
  } catch {}
}

/** 找出 data 目录下所有 usage.jsonl（main 在根，其他在 accounts/<label>/）。 */
function usageTargets(dataDir) {
  const out = []
  const main = path.join(dataDir, 'usage.jsonl')
  if (fs.existsSync(main)) out.push({ key: 'main', file: main })
  try {
    for (const d of fs.readdirSync(path.join(dataDir, 'accounts'), { withFileTypes: true })) {
      if (!d.isDirectory()) continue
      const f = path.join(dataDir, 'accounts', d.name, 'usage.jsonl')
      if (fs.existsSync(f)) out.push({ key: d.name, file: f })
    }
  } catch {}
  return out
}

/** 把缓存里的「小时 × 模型」桶汇总成账单页要的数据。 */
function aggregate(files, now, deleted = null) {
  const today = new Date(now + BJ_MS).toISOString().slice(0, 10)
  const midnight = Date.parse(today + 'T00:00:00Z') // 该北京日 00:00 对应的「伪 UTC」毫秒
  const daysAgo = (n) => new Date(midnight - n * 86400000).toISOString().slice(0, 10)
  const daily = new Map() // 'YYYY-MM-DD' -> { total, requests, byModel }
  const monthly = new Map()
  const hourly = Array.from({ length: 24 }, (_, i) => ({ hour: i, total: 0, requests: 0, byModel: {} }))
  const hourHistogram = Array.from({ length: 24 }, (_, i) => ({ hour: i, total: 0, requests: 0, byModel: {} }))
  const models = new Map() // id -> { id, total, requests, today, d7, d30, last }
  const accts = new Map() // account label -> { id, total, requests, today, d7, d30, last }
  // 「日期 × 账号 × 模型」明细（积分/请求数）：前端按任意时间区间/账号/模型切饼图和明细表。
  const acctDaily = new Map() // `${date}|${label}` -> { date, account, total, requests, byModel }

  const getDay = (d) => daily.get(d) || daily.set(d, { date: d, total: 0, requests: 0, byModel: {} }).get(d)
  const getMonth = (m) => monthly.get(m) || monthly.set(m, { month: m, total: 0, requests: 0, byModel: {} }).get(m)

  for (const [label, f] of Object.entries(files)) {
    for (const [hour, hb] of Object.entries(f.buckets || {})) {
      const date = hour.slice(0, 10)
      const hh = Number(hour.slice(11, 13))
      const day = getDay(date)
      const mon = getMonth(date.slice(0, 7))
      for (const [model, v] of Object.entries(hb)) {
        const credit = Number(v?.credit) || 0
        const n = Number(v?.n) || 0
        if (!credit) continue
        const aa = accts.get(label) || accts.set(label, { id: label, total: 0, requests: 0, today: 0, d7: 0, d30: 0, last: null }).get(label)
        day.total += credit; day.requests += n
        day.byModel[model] = (day.byModel[model] || 0) + credit
        {
          const k = date + '|' + label
          const ad = acctDaily.get(k) || acctDaily.set(k, { date, account: label, total: 0, requests: 0, byModel: {} }).get(k)
          ad.total += credit; ad.requests += n
          ad.byModel[model] = (ad.byModel[model] || 0) + credit
        }
        mon.total += credit; mon.requests += n
        mon.byModel[model] = (mon.byModel[model] || 0) + credit
        if (date === today) {
          const hrow = hourly[hh]
          hrow.total += credit; hrow.requests += n
          hrow.byModel[model] = (hrow.byModel[model] || 0) + credit
        }
        // 全时段按小时的累计（所有日期合起来）——看「通常哪个钟点最费」
        {
          const hrow = hourHistogram[hh]
          hrow.total += credit; hrow.requests += n
          hrow.byModel[model] = (hrow.byModel[model] || 0) + credit
        }
        const mm = models.get(model) || models.set(model, { id: model, total: 0, requests: 0, today: 0, d7: 0, d30: 0, last: null }).get(model)
        mm.total += credit; mm.requests += n
        if (date === today) mm.today += credit
        if (date >= daysAgo(6) && date <= today) mm.d7 += credit
        if (date >= daysAgo(29) && date <= today) mm.d30 += credit
        if (!mm.last || date > mm.last) mm.last = date
        aa.total += credit; aa.requests += n
        if (date === today) aa.today += credit
        if (date >= daysAgo(6) && date <= today) aa.d7 += credit
        if (date >= daysAgo(29) && date <= today) aa.d30 += credit
        if (!aa.last || date > aa.last) aa.last = date
      }
    }
  }

  const dailyArr = [...daily.values()].sort((a, b) => (a.date < b.date ? -1 : 1)).map((d) => {
    const by = {}
    for (const [k, v] of Object.entries(d.byModel)) by[k] = r2(v)
    return { date: d.date, total: r2(d.total), requests: d.requests, byModel: by }
  })
  const monthlyArr = [...monthly.values()].sort((a, b) => (a.month < b.month ? -1 : 1)).map((m) => {
    const by = {}
    for (const [k, v] of Object.entries(m.byModel)) by[k] = r2(v)
    return { month: m.month, total: r2(m.total), requests: m.requests, byModel: by }
  })
  const dailyByAccount = [...acctDaily.values()]
    .sort((a, b) => (a.date === b.date ? String(a.account).localeCompare(String(b.account)) : (a.date < b.date ? -1 : 1)))
    .map((x) => {
      const by = {}
      for (const [k, v] of Object.entries(x.byModel)) by[k] = r2(v)
      return { date: x.date, account: x.account, total: r2(x.total), requests: x.requests, byModel: by }
    })
  const hourlyToday = hourly.map((x) => {
    const by = {}
    for (const [k, v] of Object.entries(x.byModel)) by[k] = r2(v)
    return { hour: x.hour, total: r2(x.total), requests: x.requests, byModel: by }
  })
  const hourlyAll = hourHistogram.map((x) => {
    const by = {}
    for (const [k, v] of Object.entries(x.byModel)) by[k] = r2(v)
    return { hour: x.hour, total: r2(x.total), requests: x.requests, byModel: by }
  })

  // 最近 7 天每天的 24 小时分布——「哪个时间段」的窗口
  const dailyHourly = dailyArr.map((d) => ({ date: d.date, hours: Array.from({ length: 24 }, () => 0) }))
  for (const f of Object.values(files)) {
    for (const [hour, hb] of Object.entries(f.buckets || {})) {
      const date = hour.slice(0, 10)
      const i = dailyArr.findIndex((d) => d.date === date)
      if (i < 0) continue
      const hh = Number(hour.slice(11, 13))
      let s = 0
      for (const v of Object.values(hb)) s += Number(v?.credit) || 0
      dailyHourly[i].hours[hh] = Math.round((dailyHourly[i].hours[hh] + s) * 100) / 100
    }
  }

  let all = 0, allReq = 0, todayC = 0, d7 = 0, d30 = 0
  for (const d of dailyArr) { all += d.total; allReq += d.requests; if (d.date === today) todayC = d.total; if (d.date >= daysAgo(6) && d.date <= today) d7 += d.total; if (d.date >= daysAgo(29) && d.date <= today) d30 += d.total }

  const modelArr = [...models.values()].sort((a, b) => b.total - a.total).map((m) => ({
    id: m.id, total: r2(m.total), requests: m.requests, today: r2(m.today), d7: r2(m.d7), d30: r2(m.d30), last: m.last,
  }))
  const accountArr = [...accts.values()].sort((a, b) => b.total - a.total).map((a) => ({
    id: a.id,
    ...(deleted && deleted.has(a.id) ? { deleted: true, deletedAt: deleted.get(a.id) || null } : { deleted: false }),
    total: r2(a.total), requests: a.requests, today: r2(a.today), d7: r2(a.d7), d30: r2(a.d30), last: a.last,
  }))

  return {
    ok: true,
    generatedAt: new Date(now).toISOString(),
    today,
    firstDate: dailyArr.length ? dailyArr[0].date : null,
    totals: { all: r2(all), requests: allReq, today: r2(todayC), d7: r2(d7), d30: r2(d30) },
    models: modelArr,
    accounts: accountArr,
    daily: dailyArr,
    dailyByAccount,
    monthly: monthlyArr,
    hourlyToday,
    hourlyAll,
    dailyHourly,
  }
}

/**
 * 读/增量更新账单索引并返回统计结果。
 * @param {{ dataDir: string, cacheFile: string, now?: number }} opts
 */
export async function buildBill({ dataDir, cacheFile, now = Date.now() }) {
  const cache = readCache(cacheFile)
  const targets = usageTargets(dataDir)
  let changed = false
  const seen = new Set()
  for (const t of targets) {
    seen.add(t.key)
    let st
    try { st = fs.statSync(t.file) } catch (e) {
      if (e?.code === 'ENOENT') continue
      throw new Error(`读取账号 ${t.key} 的 usage.jsonl 失败：${e?.message || e}`)
    }
    const cur = cache.files[t.key]
    let offset = 0
    let buckets = {}
    if (cur && Number.isFinite(cur.offset) && cur.offset > 0 && cur.offset <= st.size) {
      let sig = null
      try { sig = await prefixSignature(t.file, cur.offset) } catch { sig = null }
      if (sameSignature(sig, cur.prefix)) {
        // 已读过的每一个字节都没变：只是追加（或在尾部半行后继续写）。文件大小没变就直接复用缓存。
        if (st.size === cur.size) continue
        offset = cur.offset
        buckets = cur.buckets || {}
      }
    }
    // 文件被截断/同大小覆盖/截断后重写：从头重建这个文件的桶。
    if (offset === 0) buckets = {}
    let next = offset
    try {
      next = await scanAppend(t.file, offset, buckets)
    } catch (e) {
      // 不能吞掉读错误后拿空桶当「0 积分」返回：界面会误报统计成功但全部归零。
      throw new Error(`读取账号 ${t.key} 的 usage.jsonl 失败：${e?.message || e}`)
    }
    let after = st
    try { after = fs.statSync(t.file) } catch {}
    let sig = null
    try { sig = await prefixSignature(t.file, next) } catch { sig = null }
    cache.files[t.key] = { offset: next, size: after.size, prefix: sig, buckets }
    changed = true
  }
  // 文件已经不存在的账号（删号）就移出索引
  for (const k of Object.keys(cache.files)) if (!seen.has(k)) { delete cache.files[k]; changed = true }

  if (changed) writeCache(cacheFile, cache)
  const deleted = new Map()
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dataDir, 'deleted-accounts.json'), 'utf8').replace(/^\uFEFF/, ''))
    for (const [label, v] of Object.entries(j?.accounts ?? {})) deleted.set(label, v?.deletedAt ?? null)
  } catch {}
  return aggregate(cache.files, now, deleted)
}

export function _internal() { return { addLine, scanAppend, aggregate } }
