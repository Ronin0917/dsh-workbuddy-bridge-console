// Interactive client behaviour tests: real mutable useState/useRef hooks, real event handlers,
// fake fetch responses. This drives the same state transitions as clicking the buttons, rather
// than asserting that some source text merely exists. No browser/DOM dependency is required.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const SRC = fs.readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')

const model = { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', contextWindow: 1000000, maxTokens: 128000, image: true, offers: [] }
const billData = {
  ok: true, today: '2026-12-19', firstDate: '2026-12-01',
  totals: { all: 0, requests: 0, today: 0, d7: 0, d30: 0 },
  models: [], accounts: [], daily: [], dailyByAccount: [], monthly: [], hourlyToday: [], hourlyAll: [], dailyHourly: [],
}
function statusFixture(patch = {}) {
  return {
    ok: true,
    bridge: { running: true, port: 18777, models: [model.id] },
    features: { tokenGuard: true, sanitize: true, sseNormalize: true, budget: true, tpd: true, checkin: true },
    featureDefs: [], models: [model], providerId: 'workbuddy',
    accounts: [
      { label: 'main', exists: true, daysLeft: 20, nickname: 'A', usage: { requests: 1, credit: 1 }, tpd: [], models: [model.id] },
      { label: 'b', exists: true, daysLeft: 5, nickname: 'B', usage: { requests: 2, credit: 2 }, tpd: [], models: [model.id] },
    ],
    dsh: { editorAvailable: true, provider: { available: true, configured: true, providerId: 'workbuddy', modelCount: 1, baseURL: 'http://127.0.0.1:18777/v1' } },
    autoStart: true, dataDir: 'X:/tmp/data', bridgeLog: '',
    ...patch,
  }
}

const textOf = (node) => {
  if (node == null || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node.type === 'style') return ''
  if (typeof node === 'object') return textOf(node.children)
  return ''
}
function expand(node) {
  if (node == null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') return expand(node.type({ ...(node.props || {}), children: node.children }))
  return { ...node, children: node.children ? expand(node.children) : node.children }
}
function buttons(node, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const x of node) buttons(x, out); return out }
  if (node.type === 'button') out.push(node)
  if (node.children) buttons(node.children, out)
  return out
}
function button(node, label) {
  const found = buttons(node).find((b) => textOf(b).trim() === label)
  assert.ok(found, `button ${JSON.stringify(label)} not found in ${buttons(node).map((b) => textOf(b).trim()).join(' | ')}`)
  return found
}
const tick = () => new Promise((resolve) => setImmediate(resolve))
async function settle(n = 5) { for (let i = 0; i < n; i++) await tick() }

/** Build one Panel instance with persistent hooks and an injectable fake fetch. */
function mount({ status, bill = billData, fetchImpl, overrides = {} }) {
  let loaded = null
  const React = {
    createElement(type, props, ...children) { return { type, props: props || {}, children } },
    useState(init) {
      const i = hookIdx++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      const set = (v) => { states[i] = typeof v === 'function' ? v(states[i]) : v }
      return [states[i], set]
    },
    useRef(init) { const i = refIdx++; if (!(i in refs)) refs[i] = { current: init }; return refs[i] },
    useCallback(fn) { return fn }, useMemo(fn) { return fn() }, useEffect() {},
  }
  let hookIdx = 0, refIdx = 0
  const states = [status, '', '', '', 'accounts', null, null, null, null, 'main', {}, null, bill, '', null, '', 'main']
  for (const [i, v] of Object.entries(overrides)) states[Number(i)] = v
  const refs = []
  const calls = []
  let currentFetch = fetchImpl
  const sandbox = {
    window: { __ModuleLoader__: { load: (o) => { loaded = o } } },
    console,
    fetch: (...a) => { calls.push({ url: String(a[0]), opts: a[1] || {} }); return currentFetch(...a) },
    AbortController,
    setTimeout: (fn, ms, ...a) => { const t = setTimeout(fn, ms, ...a); t.unref?.(); return t },
    clearTimeout,
    setInterval: () => 1,
    clearInterval() {},
  }
  vm.createContext(sandbox)
  vm.runInContext(SRC, sandbox)
  if (!loaded) throw new Error('client.js did not register a module')
  const mod = loaded.factory((name) => name === 'react' ? React : {})
  const regs = []
  mod.apply({ slots: { inject: (_name, fn) => fn(), register: (spec, comp) => regs.push({ spec, comp }) } })
  const mainReg = regs.find((r) => r.spec.name === 'main')
  assert.ok(mainReg, 'main slot registration missing')
  return {
    states, refs, calls,
    setFetch(fn) { currentFetch = fn },
    render() { hookIdx = 0; refIdx = 0; return expand(mainReg.comp()) },
  }
}

const jsonResponse = (obj) => ({ json: async () => obj })

test('balanceAll handler: a failed all-account query shows error but does NOT stamp the 5-minute throttle; success does', async () => {
  let payload = { ok: false, error: 'upstream down' }
  const h = mount({
    status: statusFixture(),
    fetchImpl: async () => jsonResponse(payload),
  })
  // useRef order inside Panel: pollRef(0), balanceAt(1), catalogSeq(2), catalogAbort(3)
  h.render()
  assert.equal(h.refs[1].current, 0)
  await button(h.render(), '一键查询余额').props.onClick()
  await settle()
  assert.equal(h.refs[1].current, 0, 'failed refresh must leave throttle timestamp untouched')
  assert.match(h.states[3], /一键查询余额失败: upstream down/)
  assert.deepEqual(h.states[10], {}, 'failed refresh does not invent balance data')

  payload = {
    ok: true,
    results: [
      { label: 'main', ok: true, balance: { remain: 1234, size: 2000, percent: 61.7, packages: [] } },
      { label: 'b', ok: false, error: 'temporary error' },
    ],
    summary: { total: 2, ok: 1, failed: 1 },
  }
  await button(h.render(), '一键查询余额').props.onClick()
  await settle()
  assert.ok(h.refs[1].current > 0, 'successful refresh stamps throttle')
  assert.equal(h.states[10].main.remain, 1234)
  assert.equal(h.states[10].b, undefined, 'failed per-account query is not cached as a zero balance')
  assert.equal(h.states[11].results.length, 2)
  assert.match(h.states[3], /余额已刷新：1\/2 个账号/)
})

for (const scenario of [
  {
    name: 'managed provider removed',
    dsh: { ok: true, removedProvider: true, removedAllowed: 1, defaultModelReset: 'workbuddy/deepseek-v4.1-flash', warnings: [] },
    includes: ['该账号的 DSH provider 已移除', '令牌已删除', '历史积分统计保留并标为「已删除的账号」'],
    excludes: ['provider 配置已清除', '已保留'],
  },
  {
    name: 'foreign same-name provider retained',
    dsh: { ok: true, removedProvider: false, removedAllowed: 0, defaultModelReset: null, warnings: ['provider workbuddy-b 不是本插件创建的，未移除'] },
    includes: ['DSH 同名 provider 已保留', '不是本插件创建的', '令牌已删除', '历史积分统计保留'],
    excludes: ['provider 配置已清除', '该账号的 DSH provider 已移除'],
  },
  {
    name: 'provider cleanup error',
    dsh: { ok: false, reason: 'disk locked' },
    includes: ['DSH provider 清理失败：disk locked', '令牌已删除', '历史积分统计保留'],
    excludes: ['provider 配置已清除', '已保留'],
  },
]) {
  test(`delete handler (${scenario.name}): toast reflects Host result, removes account + stale balance cache + bulk state`, async () => {
    const status = statusFixture()
    let deleted = false
    let deleteBody = null
    const fetchImpl = async (url, opts = {}) => {
      const pathname = new URL(String(url), 'http://localhost').pathname
      if (pathname.endsWith('/accounts/delete')) {
        deleteBody = JSON.parse(opts.body || '{}')
        deleted = true
        return jsonResponse({ ok: true, label: deleteBody.label, dsh: scenario.dsh })
      }
      if (pathname.endsWith('/status')) {
        const s = statusFixture()
        if (deleted) s.accounts = s.accounts.filter((a) => a.label !== 'b')
        return jsonResponse(s)
      }
      if (pathname.endsWith('/bill')) return jsonResponse(billData)
      throw new Error('unexpected fetch ' + pathname)
    }
    const oldBalance = {
      main: { remain: 100, size: 200, percent: 50, packages: [] },
      b: { remain: 500, size: 3850, percent: 13, packages: [] },
    }
    const h = mount({
      status, fetchImpl,
      // tab=accounts, balance has old b entry, bulk shows a stale previous query.
      overrides: { 4: 'accounts', 10: oldBalance, 11: { kind: 'balance', results: [{ label: 'main', ok: true, balance: oldBalance.main }, { label: 'b', ok: true, balance: oldBalance.b }], summary: { total: 2, ok: 2 } } },
    })
    let tree = h.render()
    assert.ok(textOf(tree).includes('500'), 'initial b balance visible before deletion')
    // Real two-step UI: first "删除" sets delConfirm, rerender reveals "确认删除".
    await button(tree, '删除').props.onClick()
    tree = h.render()
    assert.ok(textOf(tree).includes('确定删除账号 b'), 'confirmation box shown')
    await button(tree, '确认删除').props.onClick()
    await settle()
    tree = h.render()

    assert.equal(deleteBody.label, 'b')
    assert.equal(deleteBody.confirm, true)
    const msg = h.states[3]
    for (const s of scenario.includes) assert.ok(msg.includes(s), `toast should include ${JSON.stringify(s)}; got: ${msg}`)
    for (const s of scenario.excludes) assert.ok(!msg.includes(s), `toast must not include ${JSON.stringify(s)}; got: ${msg}`)
    assert.equal(h.states[0].accounts.some((a) => a.label === 'b'), false, 'account removed from UI data')
    assert.equal(Object.prototype.hasOwnProperty.call(h.states[10], 'b'), false, 'stale b balance cache removed')
    assert.equal(h.states[10].main.remain, 100, 'other account balance kept')
    assert.equal(h.states[11], null, 'stale bulk result cleared')
    assert.ok(!textOf(tree).includes('500'), 'deleted account balance no longer rendered')
    assert.deepEqual(h.calls.map((c) => new URL(c.url, 'http://localhost').pathname).filter((p) => p.endsWith('/status') || p.endsWith('/bill')).length >= 2, true, 'load and bill refresh were triggered')
  })
}

test('model page + setup handler use the configured custom main providerId in rendered text and toast', async () => {
  const status = statusFixture({
    providerId: 'myMain_1',
    dsh: { editorAvailable: true, provider: { available: true, configured: false, providerId: 'myMain_1', modelCount: 0, baseURL: null } },
  })
  let setupCalled = 0
  const h = mount({
    status,
    fetchImpl: async (url) => {
      const pathname = new URL(String(url), 'http://localhost').pathname
      if (pathname.endsWith('/setup')) { setupCalled++; return jsonResponse({ ok: true, providerId: 'myMain_1', models: [model.id], providers: ['myMain_1'] }) }
      throw new Error('unexpected fetch ' + pathname)
    },
    // tab=models, catalog loaded for main, one model picked.
    overrides: { 4: 'models', 5: [{ ...model, rate: 0.11 }], 6: 'main', 7: new Set([model.id]) },
  })
  let text = textOf(h.render())
  assert.ok(text.includes('保存 → 写入 main 的 DSH provider（myMain_1）'), 'models hint shows configured providerId')
  assert.ok(!text.includes('DSH provider（workbuddy）'), 'models hint must not hardcode workbuddy')

  // Switch tab to settings by clicking the real tab button; provider is not configured yet → "把 myMain_1 provider ..."
  await button(h.render(), '设置').props.onClick()
  let settingsText = textOf(h.render())
  assert.ok(settingsText.includes('把 myMain_1 provider 自动配进 DSH'), 'settings hint shows configured providerId')
  await button(h.render(), '一键接入 DSH').props.onClick()
  await settle()
  assert.equal(setupCalled, 1)
  assert.ok(h.states[3].includes('已写入 DSH：myMain_1 provider'), 'setup toast uses response providerId; got ' + h.states[3])
  assert.ok(!h.states[3].includes('已写入 DSH：workbuddy provider'), 'setup toast must not hardcode workbuddy')
  assert.equal(h.states[0].dsh.provider.providerId, 'myMain_1')
})
