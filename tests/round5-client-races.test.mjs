// Race/effects regression tests for client.js.
//
// Unlike the simpler fake-React harness in round4-ui-behavior.test.mjs, this harness keeps
// mutable hook state, stable useCallback identities, dependency-aware useEffect cleanups and
// a controllable setInterval queue. That lets us actually fire the automatic polling callbacks,
// unmount the component, and resolve overlapping fetches out of order.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const SRC = fs.readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')
const model = { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', contextWindow: 1000000, maxTokens: 128000, image: true, efforts: [] }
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

const jsonResponse = (obj) => ({ json: async () => obj })
const tick = () => new Promise((resolve) => setImmediate(resolve))
async function settle(n = 8) { for (let i = 0; i < n; i++) await tick() }
function deferred() {
  let resolve, reject
  const promise = new Promise((a, b) => { resolve = a; reject = b })
  return { promise, resolve, reject }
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
function depsEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false
  return a.every((v, i) => Object.is(v, b[i]))
}

/**
 * Minimal React-like hooks runtime with real effect dependencies/cleanups and fake timers.
 * State updates are synchronous in memory; tests render again to inspect the committed tree.
 */
function mountLive({ status = statusFixture(), bill = billData, fetchImpl, tab = 'overview', overrides = {} } = {}) {
  let loaded = null
  let mounted = true
  let updateCalls = 0
  let cursor = 0, refCursor = 0, cbCursor = 0, effCursor = 0
  const states = [status, '', '', '', tab, null, null, null, null, 'main', {}, null, bill, '', null, '', 'main']
  for (const [i, v] of Object.entries(overrides)) states[Number(i)] = v
  const refs = [], callbacks = [], effects = []
  let pendingEffects = []
  const timers = new Map()
  let timerId = 0
  const calls = []
  let currentFetch = fetchImpl

  const React = {
    createElement(type, props, ...children) { return { type, props: props || {}, children } },
    useState(init) {
      const i = cursor++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      const set = (v) => {
        updateCalls++
        if (!mounted) return
        states[i] = typeof v === 'function' ? v(states[i]) : v
      }
      return [states[i], set]
    },
    useRef(init) {
      const i = refCursor++
      if (!(i in refs)) refs[i] = { current: init }
      return refs[i]
    },
    useCallback(fn, deps) {
      const i = cbCursor++
      const prev = callbacks[i]
      if (prev && depsEqual(prev.deps, deps)) return prev.fn
      callbacks[i] = { fn, deps }
      return fn
    },
    useEffect(fn, deps) { pendingEffects[effCursor++] = { fn, deps } },
  }
  const sandbox = {
    window: { __ModuleLoader__: { load: (o) => { loaded = o } } },
    console,
    fetch: (...a) => { calls.push({ url: String(a[0]), opts: a[1] || {} }); return currentFetch(...a) },
    AbortController,
    setInterval(fn, ms) {
      const id = ++timerId
      timers.set(id, { id, fn, ms, active: true })
      return id
    },
    clearInterval(id) { const t = timers.get(id); if (t) t.active = false },
    // flash() schedules a 4 s toast expiry; tests never need real wall-clock waits.
    setTimeout() { return ++timerId },
    clearTimeout() {},
  }
  vm.createContext(sandbox)
  vm.runInContext(SRC, sandbox)
  if (!loaded) throw new Error('client.js did not register a module')
  const mod = loaded.factory((name) => name === 'react' ? React : {})
  const regs = []
  mod.apply({ slots: { inject: (_name, fn) => fn(), register: (spec, comp) => regs.push({ spec, comp }) } })
  const mainReg = regs.find((r) => r.spec.name === 'main')
  assert.ok(mainReg, 'main slot registration missing')

  function commitEffects() {
    const next = pendingEffects
    pendingEffects = []
    // Effects run only when their dependency list changes (or on first mount).
    for (let i = 0; i < next.length; i++) {
      const cur = next[i]
      const prev = effects[i]
      if (prev && depsEqual(prev.deps, cur.deps)) continue
      if (prev?.cleanup) prev.cleanup()
      const cleanup = cur.fn()
      effects[i] = { deps: cur.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
    }
  }

  return {
    states, refs, calls, timers,
    get updateCalls() { return updateCalls },
    setFetch(fn) { currentFetch = fn },
    render() {
      assert.equal(mounted, true)
      cursor = 0; refCursor = 0; cbCursor = 0; effCursor = 0
      const raw = mainReg.comp()
      commitEffects()
      return expand(raw)
    },
    activeIntervals(ms) { return [...timers.values()].filter((t) => t.active && (ms == null || t.ms === ms)) },
    unmount() {
      if (!mounted) return
      mounted = false
      for (const slot of effects) if (slot?.cleanup) { slot.cleanup(); slot.cleanup = undefined }
    },
  }
}

test('live effect runtime: status and bill polls start, and overlapping older responses cannot overwrite a newer 刷新', async () => {
  const statusQ = [], billQ = []
  const h = mountLive({
    fetchImpl: (url) => {
      const path = new URL(String(url), 'http://localhost').pathname
      if (path.endsWith('/status')) { const d = deferred(); statusQ.push(d); return d.promise }
      if (path.endsWith('/bill')) { const d = deferred(); billQ.push(d); return d.promise }
      throw new Error('unexpected fetch ' + path)
    },
  })
  let tree = h.render()
  await settle()
  assert.equal(h.activeIntervals(15000).length, 1, 'status poll effect started')
  assert.equal(h.activeIntervals(30000).length, 1, 'bill poll effect started')
  assert.equal(statusQ.length, 1)
  assert.equal(billQ.length, 1)
  const oldStatus = statusQ[0], oldBill = billQ[0]

  const refreshPromise = button(tree, '刷新').props.onClick()
  await settle()
  assert.equal(statusQ.length, 2, 'refresh issues a second status request')
  assert.equal(billQ.length, 2, 'refresh issues a second bill request')
  statusQ[1].resolve(jsonResponse(statusFixture({ bridge: { running: true, port: 29991, models: [model.id] } })))
  billQ[1].resolve(jsonResponse({ ...billData, totals: { ...billData.totals, all: 999 } }))
  await refreshPromise
  await settle()
  assert.equal(h.states[0].bridge.port, 29991)
  assert.equal(h.states[12].totals.all, 999)

  // The first, slower requests now land after the newer refresh. They must be discarded.
  oldStatus.resolve(jsonResponse(statusFixture({ bridge: { running: true, port: 18888, models: [model.id] } })))
  oldBill.resolve(jsonResponse({ ...billData, totals: { ...billData.totals, all: 111 } }))
  await settle(12)
  assert.equal(h.states[0].bridge.port, 29991, 'stale status must not replace the newer snapshot')
  assert.equal(h.states[12].totals.all, 999, 'stale bill must not replace the newer snapshot')
  assert.equal(h.states[1], '', 'superseded responses are not shown as errors')
  assert.equal(h.states[13], '')

  // Unmount must clear the real effect timers. A late callback already queued does nothing.
  const callsBefore = h.calls.length
  h.unmount()
  assert.equal(h.activeIntervals().length, 0, 'all effect intervals cleared on unmount')
  await settle()
  assert.equal(h.calls.length, callsBefore, 'stale timers cannot fetch after unmount')
})

test('login poll generation: an old in-flight poll resolving after 取消+重新登录 cannot clear or toast for the new login', async () => {
  const starts = [], polls = []
  let statusCalls = 0
  const empty = statusFixture({ accounts: [] })
  const h = mountLive({
    status: empty, tab: 'accounts',
    fetchImpl: (url) => {
      const u = new URL(String(url), 'http://localhost')
      if (u.pathname.endsWith('/login/start')) { const d = deferred(); starts.push(d); return d.promise }
      if (u.pathname.endsWith('/login/poll')) { const d = deferred(); polls.push({ d, state: u.searchParams.get('state') }); return d.promise }
      if (u.pathname.endsWith('/status')) { statusCalls++; return jsonResponse(empty) }
      if (u.pathname.endsWith('/bill')) return jsonResponse(billData)
      throw new Error('unexpected fetch ' + u.pathname)
    },
  })
  h.render()
  await settle()

  const p1 = button(h.render(), '登录新账号').props.onClick()
  await settle()
  assert.equal(starts.length, 1)
  starts[0].resolve(jsonResponse({ ok: true, state: 'state-A', authUrl: 'https://example.invalid/a', label: 'main', expiresIn: 600000 }))
  await p1
  await settle()
  let tree = h.render()
  assert.equal(h.states[8]?.state, 'state-A')
  const oldIntervals = h.activeIntervals(3000)
  assert.equal(oldIntervals.length, 1)
  const oldTick = oldIntervals[0].fn()
  await settle()
  assert.equal(polls.length, 1)
  assert.equal(polls[0].state, 'state-A')
  const statusBeforeOldSettles = statusCalls

  // User cancels: generation advances and the poll interval is cleared.
  await button(tree, '取消').props.onClick()
  assert.equal(h.states[8], null)
  assert.equal(h.activeIntervals(3000).length, 0)

  const p2 = button(h.render(), '登录新账号').props.onClick()
  await settle()
  assert.equal(starts.length, 2)
  starts[1].resolve(jsonResponse({ ok: true, state: 'state-B', authUrl: 'https://example.invalid/b', label: 'b', expiresIn: 600000 }))
  await p2
  await settle()
  tree = h.render()
  assert.equal(h.states[8]?.state, 'state-B')
  const newIntervals = h.activeIntervals(3000)
  assert.equal(newIntervals.length, 1)

  // The old poll now reports success for the old account. It must be completely ignored.
  polls[0].d.resolve(jsonResponse({ ok: true, done: true, label: 'main', userId: 'old', modelsAuto: false }))
  await oldTick
  await settle(12)
  assert.equal(h.states[8]?.state, 'state-B', 'old poll must not clear the new login')
  assert.equal(h.activeIntervals(3000).length, 1, 'old interval must not stop the new timer')
  assert.ok(!h.states[3].includes('登录成功'), 'old poll must not show a success toast; got ' + h.states[3])
  assert.equal(statusCalls, statusBeforeOldSettles, 'old poll must not trigger a status reload')
  assert.ok(h.refs[4].current >= 3, 'login generation advanced on start, cancel and the second start')

  // The current generation still works: its own success clears only its own timer and reloads status.
  const newTick = newIntervals[0].fn()
  await settle()
  assert.equal(polls.length, 2)
  assert.equal(polls[1].state, 'state-B')
  polls[1].d.resolve(jsonResponse({
    ok: true, done: true, label: 'b', userId: 'new', modelsAuto: true,
    models: ['deepseek-v4.1-flash'], providerAdded: 'workbuddy-b',
  }))
  await newTick
  await settle(12)
  assert.equal(h.states[8], null, 'current poll success closes the login')
  assert.match(h.states[3], /登录成功：b/)
  assert.equal(h.activeIntervals(3000).length, 0, 'current generation cleared its own timer')
  assert.ok(statusCalls > statusBeforeOldSettles, 'current success reloads status')
})

test('login unmount cleanup: in-flight poll response is ignored without touching timers or causing extra fetches', async () => {
  const starts = [], polls = []
  let statusCalls = 0
  const empty = statusFixture({ accounts: [] })
  const h = mountLive({
    status: empty, tab: 'accounts',
    fetchImpl: (url) => {
      const u = new URL(String(url), 'http://localhost')
      if (u.pathname.endsWith('/login/start')) { const d = deferred(); starts.push(d); return d.promise }
      if (u.pathname.endsWith('/login/poll')) { const d = deferred(); polls.push(d); return d.promise }
      if (u.pathname.endsWith('/status')) { statusCalls++; return jsonResponse(empty) }
      if (u.pathname.endsWith('/bill')) return jsonResponse(billData)
      throw new Error('unexpected fetch ' + u.pathname)
    },
  })
  h.render()
  await settle()
  const p = button(h.render(), '登录新账号').props.onClick()
  await settle()
  starts[0].resolve(jsonResponse({ ok: true, state: 'state-U', authUrl: 'https://example.invalid/u', label: 'main', expiresIn: 600000 }))
  await p
  await settle()
  h.render()
  const timer = h.activeIntervals(3000)[0]
  assert.ok(timer)
  const tickPromise = timer.fn()
  await settle()
  assert.equal(polls.length, 1)
  const statusBefore = statusCalls
  const updatesBefore = h.updateCalls
  h.unmount()
  assert.equal(h.activeIntervals().length, 0, 'unmount cleanup clears all intervals')
  polls[0].resolve(jsonResponse({ ok: true, done: true, label: 'main', userId: 'old', modelsAuto: false }))
  await tickPromise
  await settle(12)
  assert.equal(h.updateCalls, updatesBefore, 'late poll response performs no state update after unmount')
  assert.equal(h.calls.filter((c) => new URL(c.url, 'http://localhost').pathname.endsWith('/status')).length, statusCalls)
  assert.equal(statusCalls, statusBefore, 'late poll success does not trigger status load after unmount')
})

test('balance concurrency: an older all-account result merges into latest state and cannot overwrite a newer single-account balance', async () => {
  const batchQ = [], singleQ = []
  const h = mountLive({
    fetchImpl: (url, opts = {}) => {
      const path = new URL(String(url), 'http://localhost').pathname
      if (path.endsWith('/status')) return jsonResponse(statusFixture())
      if (path.endsWith('/bill')) return jsonResponse(billData)
      if (path.endsWith('/accounts/balance-all')) { const d = deferred(); batchQ.push(d); return d.promise }
      if (path.endsWith('/account/balance')) { const d = deferred(); singleQ.push({ d, body: JSON.parse(opts.body || '{}') }); return d.promise }
      throw new Error('unexpected fetch ' + path)
    },
  })
  let tree = h.render()
  await settle()
  h.refs[1].current = Date.now() // suppress the automatic account-tab refresh for this manual concurrency test
  await button(h.render(), '账号').props.onClick()
  tree = h.render()
  await settle()
  assert.equal(batchQ.length, 0, 'recent successful timestamp throttles automatic balance refresh')
  assert.equal(singleQ.length, 0)

  const singleButtons = buttons(tree).filter((b) => textOf(b).trim() === '查余额')
  assert.equal(singleButtons.length, 2)
  // Start batch first, then start b's single query from the same pre-busy render. Both overlap.
  const pBatch = button(tree, '一键查询余额').props.onClick()
  const pSingle = singleButtons[1].props.onClick()
  await settle()
  assert.equal(batchQ.length, 1)
  assert.equal(singleQ.length, 1)
  assert.deepEqual(singleQ[0].body, { label: 'b' })

  // b's single query resolves first, writing the latest value through the functional updater.
  singleQ[0].d.resolve(jsonResponse({ ok: true, balance: { remain: 222, size: 1000, percent: 22.2, packages: [] } }))
  await pSingle
  await settle()
  assert.equal(h.states[10].b.remain, 222)
  assert.equal(h.states[10].main, undefined)

  // The older batch then resolves. main is merged from fresh state, while b is refused by its newer sequence.
  batchQ[0].resolve(jsonResponse({
    ok: true,
    results: [
      { label: 'main', ok: true, balance: { remain: 111, size: 1000, percent: 11.1, packages: [] } },
      { label: 'b', ok: true, balance: { remain: 999, size: 1000, percent: 99.9, packages: [] } },
    ],
    summary: { total: 2, ok: 2, failed: 0 },
  }))
  await pBatch
  await settle()
  assert.equal(h.states[10].main.remain, 111, 'functional merge keeps the other account result from the batch')
  assert.equal(h.states[10].b.remain, 222, 'older batch must not overwrite the newer b result')
  assert.match(h.states[3], /余额已刷新：2\/2 个账号/)
  assert.ok(h.refs[1].current > 0)
})

test('bulk concurrency: two overlapping balance-all responses — the older one cannot replace the newer bulk rows, toast or timestamp', async () => {
  const batchQ = []
  const h = mountLive({
    fetchImpl: (url) => {
      const path = new URL(String(url), 'http://localhost').pathname
      if (path.endsWith('/status')) return jsonResponse(statusFixture())
      if (path.endsWith('/bill')) return jsonResponse(billData)
      if (path.endsWith('/accounts/balance-all')) { const d = deferred(); batchQ.push(d); return d.promise }
      throw new Error('unexpected fetch ' + path)
    },
  })
  let tree = h.render()
  await settle()
  h.refs[1].current = Date.now()
  await button(h.render(), '账号').props.onClick()
  tree = h.render()
  await settle()
  const click = button(tree, '一键查询余额').props.onClick
  // Two batch requests launched from the same pre-busy render (e.g. rapid duplicate events).
  const pOld = click()
  const pNew = click()
  await settle()
  assert.equal(batchQ.length, 2)

  // The newer batch resolves first with 321 + 222 = 543 credits.
  batchQ[1].resolve(jsonResponse({
    ok: true,
    results: [
      { label: 'main', ok: true, balance: { remain: 321, size: 1000, percent: 32.1, packages: [] } },
      { label: 'b', ok: true, balance: { remain: 222, size: 1000, percent: 22.2, packages: [] } },
    ],
    summary: { total: 2, ok: 2, failed: 0 },
  }))
  await pNew
  await settle()
  const bulkAfterNew = JSON.stringify(h.states[11])
  const toastAfterNew = h.states[3]
  const stampedAfterNew = h.refs[1].current
  assert.equal(h.states[10].main.remain, 321)
  assert.equal(h.states[10].b.remain, 222)
  assert.match(toastAfterNew, /余额已刷新：2\/2 个账号，合计 543\/2000/)
  assert.equal(h.states[11].results.find((x) => x.label === 'main').balance.remain, 321)

  // The older batch lands last with different rows and totals. Every visible side effect must stay from the newer batch.
  batchQ[0].resolve(jsonResponse({
    ok: true,
    results: [
      { label: 'main', ok: true, balance: { remain: 111, size: 1000, percent: 11.1, packages: [] } },
      { label: 'b', ok: true, balance: { remain: 999, size: 1000, percent: 99.9, packages: [] } },
    ],
    summary: { total: 2, ok: 2, failed: 0 },
  }))
  await pOld
  await settle(12)
  assert.equal(JSON.stringify(h.states[11]), bulkAfterNew, 'old batch must not replace the newer bulk rows/summary')
  assert.equal(h.states[11].results.find((x) => x.label === 'main').balance.remain, 321)
  assert.equal(h.states[11].results.find((x) => x.label === 'b').balance.remain, 222)
  assert.equal(h.states[3], toastAfterNew, 'old completion toast must not overwrite the newer toast')
  assert.equal(h.refs[1].current, stampedAfterNew, 'stale batch must not refresh the throttle timestamp')
  assert.equal(h.states[10].main.remain, 321)
  assert.equal(h.states[10].b.remain, 222)
})

test('delete invalidates in-flight balance-all: late rows cannot resurrect the deleted account in bulk display or balances', async () => {
  const batchQ = []
  let deleted = false
  let deleteBody = null
  const h = mountLive({
    fetchImpl: async (url, opts = {}) => {
      const path = new URL(String(url), 'http://localhost').pathname
      if (path.endsWith('/status')) {
        const s = statusFixture()
        if (deleted) s.accounts = s.accounts.filter((a) => a.label !== 'b')
        return jsonResponse(s)
      }
      if (path.endsWith('/bill')) return jsonResponse(billData)
      if (path.endsWith('/accounts/balance-all')) { const d = deferred(); batchQ.push(d); return d.promise }
      if (path.endsWith('/accounts/delete')) {
        deleteBody = JSON.parse(opts.body || '{}')
        deleted = true
        return jsonResponse({
          ok: true, label: deleteBody.label,
          dsh: { ok: true, removedProvider: true, removedAllowed: 1, defaultModelReset: null, warnings: [] },
        })
      }
      throw new Error('unexpected fetch ' + path)
    },
  })
  let tree = h.render()
  await settle()
  h.refs[1].current = Date.now()
  await button(h.render(), '账号').props.onClick()
  tree = h.render()
  await settle()
  const pBatch = button(tree, '一键查询余额').props.onClick()
  await settle()
  assert.equal(batchQ.length, 1)
  const throttleBefore = h.refs[1].current

  // Start deletion while the batch request is still pending, using handlers from the pre-busy render.
  await button(tree, '删除').props.onClick()
  tree = h.render()
  const pDelete = button(tree, '确认删除').props.onClick()
  await pDelete
  await settle(12)
  assert.equal(deleteBody.label, 'b')
  assert.equal(deleteBody.confirm, true)
  assert.equal(deleted, true)
  assert.equal(h.states[0].accounts.some((a) => a.label === 'b'), false)
  assert.equal(h.states[11], null, 'successful delete clears the previous bulk view')
  const toastAfterDelete = h.states[3]
  assert.match(toastAfterDelete, /已删除账号 b/)
  assert.equal(h.refs[1].current, throttleBefore, 'delete itself does not stamp the balance throttle')

  // The old batch response still contains b. Both its bulk rows and balance write must now be rejected.
  batchQ[0].resolve(jsonResponse({
    ok: true,
    results: [
      { label: 'main', ok: true, balance: { remain: 111, size: 1000, percent: 11.1, packages: [] } },
      { label: 'b', ok: true, balance: { remain: 999, size: 1000, percent: 99.9, packages: [] } },
    ],
    summary: { total: 2, ok: 2, failed: 0 },
  }))
  await pBatch
  await settle(12)
  assert.equal(h.states[11], null, 'late bulk response must not re-show the deleted account')
  assert.equal(h.states[3], toastAfterDelete, 'late batch toast must not replace the deletion message')
  assert.equal(h.refs[1].current, throttleBefore, 'invalidated batch must not stamp the throttle timestamp')
  assert.equal(h.states[10].b, undefined, 'late batch must not resurrect the deleted account balance')
  assert.equal(h.states[10].main, undefined, 'fully invalidated batch must not partially update balances')
})

test('all-account balance failure: Host ok:false leaves throttle untouched, shows per-account errors, and tab re-entry retries immediately', async () => {
  const batchQ = []
  const h = mountLive({
    fetchImpl: (url) => {
      const path = new URL(String(url), 'http://localhost').pathname
      if (path.endsWith('/status')) return jsonResponse(statusFixture())
      if (path.endsWith('/bill')) return jsonResponse(billData)
      if (path.endsWith('/accounts/balance-all')) { const d = deferred(); batchQ.push(d); return d.promise }
      throw new Error('unexpected fetch ' + path)
    },
  })
  h.render()
  await settle()
  await button(h.render(), '账号').props.onClick()
  h.render()
  await settle()
  assert.equal(batchQ.length, 1, 'entering accounts tab triggers automatic balance refresh')
  batchQ[0].resolve(jsonResponse({
    ok: false, error: '全部账号余额查询失败：upstream denied',
    results: [
      { label: 'main', ok: false, error: 'HTTP 403' },
      { label: 'b', ok: false, error: 'HTTP 403' },
    ],
    summary: { total: 2, ok: 0, failed: 2 },
  }))
  await settle(12)
  assert.equal(h.refs[1].current, 0, 'failed refresh must not stamp the 5-minute throttle')
  assert.equal(h.states[11]?.results?.length, 2, 'per-account failure rows remain visible')
  assert.match(h.states[3], /一键查询余额失败/)
  assert.deepEqual(h.states[10], {}, 'failure invents no balances')

  // Switch away and back before five minutes. Because the failure did not stamp the throttle,
  // entering the tab again must immediately start a new all-account query.
  await button(h.render(), '概览').props.onClick()
  h.render()
  await settle()
  await button(h.render(), '账号').props.onClick()
  h.render()
  await settle()
  assert.equal(batchQ.length, 2, 'auto refresh retried on tab re-entry despite being under five minutes')
  batchQ[1].resolve(jsonResponse({
    ok: true,
    results: [
      { label: 'main', ok: true, balance: { remain: 321, size: 1000, percent: 32.1, packages: [] } },
      { label: 'b', ok: false, error: 'temporary' },
    ],
    summary: { total: 2, ok: 1, failed: 1 },
  }))
  await settle(12)
  assert.ok(h.refs[1].current > 0, 'at least one successful account stamps the throttle')
  assert.equal(h.states[10].main.remain, 321)
  assert.equal(h.states[10].b, undefined)
  assert.match(h.states[3], /余额已刷新：1\/2 个账号/)
})
