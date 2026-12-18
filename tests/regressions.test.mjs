import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { buildBill } from '../lib/bill.mjs'
import { withTokenRefreshLock } from '../lib/token-lock.mjs'
import { createBudget } from '../lib/bridge/budget.mjs'
import { fetchBalance as hostFetchBalance } from '../lib/wb.mjs'
import { fetchBalance as bridgeFetchBalance } from '../lib/bridge/wb-metrics.mjs'
import {
  installProvider, updateProviderBaseURLs, isManagedProvider, OWNER_HEADER, OWNER_VALUE,
} from '../lib/dsh-setup.mjs'

function tempDir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)) }
function withTemp(prefix, fn) {
  const dir = tempDir(prefix)
  return Promise.resolve().then(() => fn(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }))
}

test('bill: chunk-split line, same-size overwrite, truncate+rewrite and future rows', () => withTemp('wbb-bill-reg-', async (tmp) => {
  const data = path.join(tmp, 'data'); fs.mkdirSync(data)
  const file = path.join(data, 'usage.jsonl')
  const cache = path.join(tmp, 'billing-index.json')
  const now = Date.parse('2026-12-17T04:00:00.000Z')
  const row = (o = {}) => JSON.stringify({ ts: '2026-12-17T01:00:00.000Z', model: 'alpha', credit: 1, ...o }) + '\n'
  const build = () => buildBill({ dataDir: data, cacheFile: cache, now })

  // One >1MB JSON line crosses the stream's 1MB chunk boundary.
  const big = JSON.stringify({ ts: '2026-12-17T01:00:00.000Z', model: 'alpha', credit: 2, pad: 'x'.repeat(1024 * 1024 + 77) }) + '\n'
  fs.writeFileSync(file, big)
  let b = await build()
  assert.equal(b.totals.all, 2)
  assert.equal(b.totals.requests, 1)
  fs.appendFileSync(file, row({ model: 'beta', credit: 3 }))
  b = await build()
  assert.equal(b.totals.all, 5)

  // Rewrite to a different payload of exactly the same byte length; size-only cache would skip it.
  const a = '{"ts":"2026-12-17T01:00:00.000Z","model":"alpha","credit":1}\n'
  const bSame = '{"ts":"2026-12-17T01:00:00.000Z","model":"bravo","credit":9}\n'
  assert.equal(Buffer.byteLength(a), Buffer.byteLength(bSame))
  fs.writeFileSync(file, a)
  b = await build()
  assert.equal(b.totals.all, 1)
  fs.writeFileSync(file, bSame)
  b = await build()
  assert.equal(b.totals.all, 9)
  assert.deepEqual(b.models.map((m) => m.id), ['bravo'])

  // Truncate and rewrite to a file larger than the previous offset but with a different beginning.
  fs.writeFileSync(file, a + a)
  b = await build()
  assert.equal(b.totals.all, 2)
  const rewritten = [row({ model: 'gamma', credit: 4 }), row({ model: 'delta', credit: 5 }), row({ model: 'gamma', credit: 6 }), row({ model: 'delta', credit: 7 })].join('')
  assert.ok(Buffer.byteLength(rewritten) > JSON.parse(fs.readFileSync(cache, 'utf8')).files.main.offset)
  fs.writeFileSync(file, rewritten)
  b = await build()
  assert.equal(b.totals.all, 22)
  assert.ok(!b.models.some((m) => m.id === 'alpha'))

  // Future-dated rows are not part of the rolling d7/d30 windows.
  fs.writeFileSync(file, row({ ts: '2026-12-27T01:00:00.000Z', model: 'future', credit: 50 }))
  b = await build()
  assert.equal(b.totals.all, 50)
  assert.equal(b.totals.d7, 0)
  assert.equal(b.totals.d30, 0)
  assert.equal(JSON.parse(fs.readFileSync(cache, 'utf8')).version, 5)

  // The same-size rewrite deliberately happens in the MIDDLE of a >128KB file so the old
  // head-64KB/tail-64KB fingerprints are identical. Full-prefix SHA-256 must still catch it.
  const pad = 'z'.repeat(90 * 1024)
  const first = JSON.stringify({ ts: '2026-12-17T01:00:00.000Z', model: 'alpha', credit: 1, pad }) + '\n'
  const middle = '{"ts":"2026-12-17T01:00:00.000Z","model":"middle","credit":2}\n'
  const tail = '{"ts":"2026-12-17T01:00:00.000Z","model":"omega","credit":3}\n'
  fs.writeFileSync(file, first + middle + tail + pad + '\n')
  b = await build()
  assert.equal(b.totals.all, 6)
  const midway = first + '{"ts":"2026-12-17T01:00:00.000Z","model":"change","credit":7}\n' + tail + pad + '\n'
  const oldBuf = fs.readFileSync(file)
  const newBuf = Buffer.from(midway)
  assert.equal(newBuf.length, oldBuf.length)
  assert.ok(oldBuf.subarray(0, 64 * 1024).equals(newBuf.subarray(0, 64 * 1024)))
  assert.ok(oldBuf.subarray(-64 * 1024).equals(newBuf.subarray(-64 * 1024)))
  fs.writeFileSync(file, midway)
  b = await build()
  assert.equal(b.totals.all, 11)
  assert.ok(b.models.some((m) => m.id === 'change' && m.total === 7))
  assert.ok(!b.models.some((m) => m.id === 'middle'))
}))

test('token refresh lock serializes one account across concurrent callers', () => withTemp('wbb-lock-reg-', async (tmp) => {
  let active = 0, maxActive = 0
  const order = []
  const work = (n) => withTokenRefreshLock(tmp, 'acct', async () => {
    active++; maxActive = Math.max(maxActive, active)
    order.push('begin' + n)
    await new Promise((r) => setTimeout(r, 25))
    order.push('end' + n)
    active--
  })
  await Promise.all([work(1), work(2), work(3)])
  assert.equal(maxActive, 1)
  assert.equal(order.length, 6)
  assert.deepEqual(fs.readdirSync(tmp).filter((f) => f.endsWith('.lock')), [])
}))

test('token lock: OS mutex serializes independent processes; an ancient stale lock file cannot split it', () => withTemp('wbb-lock-proc-', async (tmp) => {
  // Old implementation judged staleness by mtime and unlinked the lock file; two waiters could
  // both reclaim and delete each other's fresh lock. The OS mutex must ignore this poison file.
  const stale = path.join(tmp, 'refresh-acct.lock')
  fs.writeFileSync(stale, JSON.stringify({ pid: 99999999, id: 'stale-old', at: 1 }))
  fs.utimesSync(stale, new Date(0), new Date(0))
  const logFile = path.join(tmp, 'order.log')
  const helper = fileURLToPath(new URL('./helpers/token-lock-child.mjs', import.meta.url))
  const runChild = (n) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [helper, tmp, 'acct', String(n), logFile, '140'], { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    child.stderr.on('data', (c) => { err += c })
    child.once('error', reject)
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`child ${n} exit ${code}: ${err}`)))
  })
  await Promise.all([1, 2, 3, 4].map(runChild))
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n')
  assert.equal(lines.length, 8)
  let active = 0, max = 0
  for (const line of lines) {
    if (line.startsWith('BEGIN ')) { active++; max = Math.max(max, active) }
    else if (line.startsWith('END ')) active--
    assert.ok(active >= 0 && active <= 1, `overlap in cross-process lock: ${lines.join(' | ')}`)
  }
  assert.equal(max, 1)
  assert.equal(active, 0)
  assert.ok(fs.existsSync(stale), 'new OS mutex is not a file lock and must not need to delete the old file')
}))

test('provider install fails loudly on credential failure; port sync only rewrites owned providers', () => withTemp('wbb-setup-reg-', async () => {
  const providers = {}
  let edits = 0
  let credImpl = async () => {}
  let credCalls = 0
  const ctx = {
    get(k) {
      if (k === 'credentials') return { set: (...a) => { credCalls++; return credImpl(...a) } }
      if (k === 'configEditor') return {
        configuration: () => [{ override: { providers }, inherited: {}, entry: { options: { id: 'llm-pi-ai' } } }],
        async edit(_entry, change) {
          edits++
          const next = change({ providers: { ...providers } })
          for (const k2 of Object.keys(providers)) delete providers[k2]
          Object.assign(providers, next.providers)
        },
      }
      return undefined
    },
  }
  const model = { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', contextWindow: 1000000, maxTokens: 128000, image: true, efforts: ['low', 'high', 'max'] }
  const base = { providerId: 'workbuddy', models: [model], baseURL: 'http://127.0.0.1:18777/v1', displayName: 'WorkBuddy', bridgeKey: 'k'.repeat(64) }

  credImpl = async () => { throw new Error('disk full') }
  let r = await installProvider(ctx, base)
  assert.equal(r.ok, false)
  assert.match(r.reason, /保存本机桥密钥失败/)
  assert.equal(providers.workbuddy, undefined)
  assert.equal(edits, 0)

  credImpl = async () => {}
  r = await installProvider(ctx, base)
  assert.equal(r.ok, true)
  assert.equal(providers.workbuddy.headers[OWNER_HEADER], OWNER_VALUE)
  assert.equal(isManagedProvider('workbuddy', providers.workbuddy), true)

  providers['workbuddy-custom'] = { displayName: 'My own', api: 'openai-completions', apiKeyEnv: 'MY_KEY', baseURL: 'http://127.0.0.1:18777/custom/v1', models: [{ id: 'mine', name: 'mine' }] }
  providers['workbuddy-b'] = { displayName: 'WorkBuddy-B', api: 'openai-completions', apiKeyEnv: 'WORKBUDDY_BRIDGE_KEY', baseURL: 'http://127.0.0.1:18777/b/v1', models: [{ id: 'm1', name: 'Model（WorkBuddy-B）' }] }
  providers.qwen = { api: 'openai-completions', apiKeyEnv: 'QWEN_KEY', baseURL: 'https://example.test/v1', models: [{ id: 'q', name: 'Q' }] }
  const u = await updateProviderBaseURLs(ctx, 19999)
  assert.equal(u.ok, true)
  assert.equal(u.updated, 2) // managed main + legacy plugin-created b
  assert.equal(providers.workbuddy.baseURL, 'http://127.0.0.1:19999/v1')
  assert.equal(providers['workbuddy-b'].baseURL, 'http://127.0.0.1:19999/b/v1')
  assert.equal(providers['workbuddy-custom'].baseURL, 'http://127.0.0.1:18777/custom/v1')
  assert.equal(providers.qwen.baseURL, 'https://example.test/v1')

  // A user / other plugin owns "workbuddy": installProvider must refuse before any credential write.
  delete providers.workbuddy
  providers.workbuddy = { displayName: 'My own provider', api: 'openai-completions', apiKeyEnv: 'MY_KEY', baseURL: 'https://my.example/v1', models: [{ id: 'mine', name: 'mine' }] }
  const beforeEdits = edits
  const beforeCreds = credCalls
  r = await installProvider(ctx, base)
  assert.equal(r.ok, false)
  assert.match(r.reason, /不是本插件创建的|拒绝覆盖/)
  assert.equal(providers.workbuddy.displayName, 'My own provider')
  assert.equal(edits, beforeEdits)
  assert.equal(credCalls, beforeCreds)

  // A custom main providerId written by this plugin (ownership header) must follow the port too.
  const customProviders = {
    mycustom: {
      displayName: 'WorkBuddy', api: 'openai-completions', apiKeyEnv: 'WORKBUDDY_BRIDGE_KEY',
      headers: { [OWNER_HEADER]: OWNER_VALUE }, baseURL: 'http://127.0.0.1:18777/v1',
      models: [{ id: 'm', name: 'M（WorkBuddy-A）' }],
    },
    'workbuddy-b': {
      displayName: 'WorkBuddy-B', api: 'openai-completions', apiKeyEnv: 'WORKBUDDY_BRIDGE_KEY',
      headers: { [OWNER_HEADER]: OWNER_VALUE }, baseURL: 'http://127.0.0.1:18777/b/v1',
      models: [{ id: 'm', name: 'M（WorkBuddy-B）' }],
    },
  }
  const ctx2 = {
    get(k) {
      if (k !== 'configEditor') return undefined
      return {
        configuration: () => [{ override: { providers: customProviders }, inherited: {}, entry: { options: { id: 'llm-pi-ai' } } }],
        async edit(_entry, change) { const n = change({ providers: { ...customProviders } }); Object.assign(customProviders, n.providers) },
      }
    },
  }
  const cu = await updateProviderBaseURLs(ctx2, 20001, 'mycustom')
  assert.equal(cu.ok, true)
  assert.equal(cu.updated, 2)
  assert.equal(customProviders.mycustom.baseURL, 'http://127.0.0.1:20001/v1')
  assert.equal(customProviders['workbuddy-b'].baseURL, 'http://127.0.0.1:20001/b/v1')
}))

test('budget.json hot reload actually runs on snapshot and addCredit', () => withTemp('wbb-budget-reg-', async (tmp) => {
  const cfgFile = path.join(tmp, 'budget.json')
  fs.writeFileSync(cfgFile, JSON.stringify({ defaults: { dailyWarn: 999, dailyCritical: 2000, balanceWarnPercent: 1, balanceCriticalPercent: 0.5, monthlyQuota: 500 } }))
  fs.utimesSync(cfgFile, new Date(1700000000000), new Date(1700000000000))
  const b = createBudget(tmp, { label: 'acct', dir: path.join(tmp, 'acct') })
  assert.equal(b.snapshot().monthlyQuota, 500)
  b.addCredit(1)
  assert.equal(b.snapshot().spent, 1)
  // Change the config and give it a provably newer mtime; no bridge restart and no extra call.
  fs.writeFileSync(cfgFile, JSON.stringify({ defaults: { dailyWarn: 888, dailyCritical: 2000, balanceWarnPercent: 1, balanceCriticalPercent: 0.5, monthlyQuota: 1000 } }))
  fs.utimesSync(cfgFile, new Date(1700000005000), new Date(1700000005000))
  b.addCredit(1)
  const snap = b.snapshot()
  assert.equal(snap.spent, 2)
  assert.equal(snap.dailyWarn, 888)
  assert.equal(snap.monthlyQuota, 1000)
}))

test('balance parser: a zero cycle remainder is zero, never the static CapacityRemain fallback', () => withTemp('wbb-balance-reg-', async (tmp) => {
  const originalFetch = globalThis.fetch
  const raw = {
    code: 0,
    data: { Response: { Data: {
      TotalDosage: 1137, // upstream static total: 500 + 500 + 37 + 100 (wrong if used as usable)
      Accounts: [
        // exhausted cycle: CycleCapacityRemain=0 is valid; CapacityRemain stays at the static grant 500
        { PackageName: 'exhausted-cycle', CapacitySize: 500, CapacityRemain: 500, CycleCapacitySize: 500, CycleCapacityRemain: 0, CycleCapacityUsed: 500 },
        // partially used cycle
        { PackageName: 'partial-cycle', CapacitySize: 500, CapacityRemain: 500, CycleCapacitySize: 500, CycleCapacityRemain: 55 },
        // promotional cycle fully aligned
        { PackageName: 'promo-cycle', CapacitySize: 100, CapacityRemain: 37, CycleCapacitySize: 100, CycleCapacityRemain: 37 },
        // legacy/non-cycle package: only here is static CapacityRemain the correct source
        { PackageName: 'no-cycle', CapacitySize: 200, CapacityRemain: 123 },
      ],
    } } },
  }
  try {
    globalThis.fetch = async () => new Response(JSON.stringify(raw), { status: 200, headers: { 'content-type': 'application/json' } })
    const token = { accessToken: 'a', refreshToken: 'r', userId: 'u', expiresAt: Date.now() + 3600000 }
    const host = await hostFetchBalance(token)
    assert.equal(host.remain, 0 + 55 + 37 + 123)
    assert.equal(host.size, 500 + 500 + 100 + 200)
    assert.deepEqual(host.packages.map((p) => p.remain), [0, 55, 37, 123])
    assert.equal(host.percent, Math.round((host.remain / host.size) * 1000) / 10)

    const tf = path.join(tmp, 'b.token.json')
    fs.writeFileSync(tf, JSON.stringify(token))
    const bridge = await bridgeFetchBalance({ tokenFile: tf, dir: tmp, label: 'b' })
    assert.equal(bridge.remain, host.remain)
    assert.equal(bridge.size, host.size)
    assert.deepEqual(bridge.packages.map((p) => p.remain), host.packages.map((p) => p.remain))
    // The live B shape from 2026-12-19 specifically: one exhausted trial cycle + 30 exhausted 100-credit packs + one 350-credit pack.
    const bLike = { code: 0, data: { Response: { Data: { Accounts: [
      ...Array.from({ length: 30 }, () => ({ PackageName: '裂变包', CapacitySize: 100, CycleCapacitySize: 100, CapacityRemain: 0, CycleCapacityRemain: 0 })),
      { PackageName: '裂变包', CapacitySize: 350, CycleCapacitySize: 350, CapacityRemain: 0, CycleCapacityRemain: 0 },
      { PackageName: '个人体验版', CapacitySize: 500, CycleCapacitySize: 500, CapacityRemain: 500, CycleCapacityRemain: 0, CycleCapacityUsed: 500 },
    ] } } } }
    globalThis.fetch = async () => new Response(JSON.stringify(bLike), { status: 200, headers: { 'content-type': 'application/json' } })
    const hb = await hostFetchBalance(token)
    const bb = await bridgeFetchBalance({ tokenFile: tf, dir: tmp, label: 'b' })
    assert.equal(hb.remain, 0)
    assert.equal(hb.size, 3850)
    assert.equal(hb.percent, 0)
    assert.equal(bb.remain, 0)
    assert.equal(bb.size, 3850)
  } finally { globalThis.fetch = originalFetch }
}))
