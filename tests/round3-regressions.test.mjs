import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { withTokenRefreshLock } from '../lib/token-lock.mjs'
import { removeProvider, OWNER_HEADER, OWNER_VALUE } from '../lib/dsh-setup.mjs'

function withTemp(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  return Promise.resolve().then(() => fn(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }))
}

const managed = (suffix = 'B') => ({
  displayName: `WorkBuddy-${suffix}`, api: 'openai-completions', apiKeyEnv: 'WORKBUDDY_BRIDGE_KEY',
  headers: { [OWNER_HEADER]: OWNER_VALUE }, baseURL: `http://127.0.0.1:18777/${suffix.toLowerCase()}/v1`,
  models: [{ id: 'deepseek-v4.1-flash', name: `DeepSeek（WorkBuddy-${suffix}）` }],
})
const foreign = {
  displayName: 'Another owner', api: 'openai-completions', apiKeyEnv: 'ANOTHER_KEY',
  baseURL: 'https://another.example/v1', models: [{ id: 'other-model', name: 'Other' }],
}
function removalCtx(state, { raceSwap = false } = {}) {
  return {
    get(k) {
      if (k !== 'configEditor') return undefined
      return {
        configuration: () => [
          { entry: { options: { id: 'llm-pi-ai' } }, override: { providers: state.providers }, inherited: {} },
          { entry: { options: { id: 'subagent-model-selection-settings' } }, override: { allowedModels: state.allowedModels }, inherited: {} },
          { entry: { options: { id: 'agent-default-model' } }, override: { provider: state.defaultProvider, model: 'deepseek-v4.1-flash' }, inherited: {} },
        ],
        async edit(entry, change) {
          state.edits.push(entry.options.id)
          if (entry.options.id === 'llm-pi-ai') {
            // Simulate another actor replacing the same-name provider between the pre-check and the edit callback.
            if (raceSwap) state.providers['workbuddy-b'] = foreign
            const next = change({ providers: { ...state.providers } })
            state.providers = next.providers
          } else if (entry.options.id === 'subagent-model-selection-settings') {
            const next = change({ allowedModels: state.allowedModels })
            state.allowedModels = next.allowedModels
          } else if (entry.options.id === 'agent-default-model') {
            const next = change({ provider: state.defaultProvider, model: 'deepseek-v4.1-flash' })
            state.defaultProvider = next.provider
          }
        },
      }
    },
  }
}

test('removeProvider: foreign provider is retained AND its allowedModels/default references are not touched', async () => {
  const state = {
    providers: { 'workbuddy-b': foreign, workbuddy: managed('A') },
    allowedModels: [{ provider: 'workbuddy-b', model: 'other-model' }, { provider: 'workbuddy', model: 'deepseek-v4.1-flash' }],
    defaultProvider: 'workbuddy-b', edits: [],
  }
  const r = await removeProvider(removalCtx(state), 'workbuddy-b')
  assert.equal(r.ok, true)
  assert.equal(r.removedProvider, false)
  assert.ok(r.warnings.some((w) => /不是本插件创建的/.test(w)), JSON.stringify(r.warnings))
  assert.equal(state.providers['workbuddy-b'], foreign)
  assert.equal(state.allowedModels.length, 2)
  assert.equal(state.allowedModels[0].provider, 'workbuddy-b')
  assert.equal(state.defaultProvider, 'workbuddy-b')
  assert.deepEqual(state.edits, [], 'ownership refusal must skip all edits including references')
})

test('removeProvider: re-checks ownership INSIDE edit callback and aborts if provider was swapped in between', async () => {
  const state = {
    providers: { 'workbuddy-b': managed('B'), workbuddy: managed('A') },
    allowedModels: [{ provider: 'workbuddy-b', model: 'deepseek-v4.1-flash' }, { provider: 'workbuddy', model: 'deepseek-v4.1-flash' }],
    defaultProvider: 'workbuddy-b', edits: [],
  }
  const r = await removeProvider(removalCtx(state, { raceSwap: true }), 'workbuddy-b')
  assert.equal(r.ok, true)
  assert.equal(r.removedProvider, false, 'must not report removed when callback refused')
  assert.ok(r.warnings.some((w) => /已不属于本插件|未移除/.test(w)), JSON.stringify(r.warnings))
  assert.equal(state.providers['workbuddy-b'], foreign)
  assert.equal(state.allowedModels.length, 2, 'refusal must not clear the foreign provider allow-list entries')
  assert.equal(state.defaultProvider, 'workbuddy-b', 'refusal must not move default away from foreign provider')
  assert.deepEqual(state.edits, ['llm-pi-ai'], 'only the refused provider edit attempt; no reference edits')
})

test('removeProvider: genuinely managed provider is still removed with its references and default fallback', async () => {
  const state = {
    providers: { 'workbuddy-b': managed('B'), workbuddy: managed('A') },
    allowedModels: [{ provider: 'workbuddy-b', model: 'deepseek-v4.1-flash' }, { provider: 'workbuddy', model: 'deepseek-v4.1-flash' }],
    defaultProvider: 'workbuddy-b', edits: [],
  }
  const r = await removeProvider(removalCtx(state), 'workbuddy-b')
  assert.equal(r.ok, true)
  assert.equal(r.removedProvider, true)
  assert.equal(state.providers['workbuddy-b'], undefined)
  assert.equal(state.allowedModels.some((m) => m.provider === 'workbuddy-b'), false)
  assert.equal(state.allowedModels.some((m) => m.provider === 'workbuddy'), true)
  assert.equal(state.defaultProvider, 'workbuddy')
  assert.equal(r.defaultModelReset, 'workbuddy/deepseek-v4.1-flash')
})

test('main providerId cannot occupy workbuddy-<label> namespace in storage or at use time', () => withTemp('wbb-pid-name-', async (tmp) => {
  const prevHome = process.env.DSH_HOME
  const prevPort = process.env.WB_BRIDGE_PORT
  process.env.DSH_HOME = tmp
  delete process.env.WB_BRIDGE_PORT
  try {
    const store = await import('../lib/store.mjs')
    assert.equal(store.isAllowedMainProviderId('workbuddy'), true)
    for (const bad of ['workbuddy-b', 'WORKBUDDY-B', 'workbuddy-', 'workbuddy-foo-bar', 'workbuddy-b_c', '', '  x  ']) {
      assert.equal(store.isAllowedMainProviderId(bad), false, JSON.stringify(bad))
      store.saveSettings({ ...store.loadSettings(), providerId: bad })
      assert.equal(store.loadSettings().providerId, 'workbuddy', `raw ${JSON.stringify(bad)} must normalize to workbuddy`)
      assert.equal(JSON.parse(fs.readFileSync(store.settingsFile(), 'utf8')).providerId, 'workbuddy')
    }
    // A non-reserved custom main id remains supported.
    store.saveSettings({ ...store.loadSettings(), providerId: 'myMain_1' })
    assert.equal(store.loadSettings().providerId, 'myMain_1')

    const { _internal } = await import('../index.js')
    assert.equal(_internal.providerIdFor('main', { providerId: 'workbuddy-b' }), 'workbuddy')
    assert.equal(_internal.providerIdFor('main', { providerId: 'WORKBUDDY-c' }), 'workbuddy')
    assert.equal(_internal.providerIdFor('b', { providerId: 'workbuddy-b' }), 'workbuddy-b')
    assert.equal(_internal.providerIdFor('main', { providerId: 'myMain_1' }), 'myMain_1')
    assert.notEqual(_internal.providerIdFor('main', { providerId: 'workbuddy-b' }), _internal.providerIdFor('b', { providerId: 'workbuddy-b' }))
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome
    if (prevPort === undefined) delete process.env.WB_BRIDGE_PORT; else process.env.WB_BRIDGE_PORT = prevPort
  }
}))

test('token lock timeout is honored while waiting behind an in-process holder; queue recovers afterwards', () => withTemp('wbb-lock-timeout-local-', async (tmp) => {
  let signalHeld, releaseHolder
  const heldSignal = new Promise((r) => { signalHeld = r })
  const gate = new Promise((r) => { releaseHolder = r })
  const holder = withTokenRefreshLock(tmp, 'acct', async () => { signalHeld(); await gate })
  try {
    await heldSignal
    const t0 = Date.now()
    let ran = false, err = null
    try { await withTokenRefreshLock(tmp, 'acct', async () => { ran = true }, { timeoutMs: 100, waitMs: 20 }) } catch (e) { err = e }
    const dt = Date.now() - t0
    assert.ok(err && /超时/.test(err.message), String(err))
    assert.equal(ran, false)
    assert.ok(dt >= 80 && dt < 450, `timeout fired after ${dt}ms`)
  } finally {
    releaseHolder()
    await holder
  }
  const val = await withTokenRefreshLock(tmp, 'acct', async () => 42, { timeoutMs: 1500 })
  assert.equal(val, 42, 'lock queue remains usable after a waiter timed out')
}))

test('token lock timeout is honored for a competing process waiting on the Windows named pipe', () => withTemp('wbb-lock-timeout-proc-', async (tmp) => {
  const helper = fileURLToPath(new URL('./helpers/token-lock-timeout-child.mjs', import.meta.url))
  const lines = (s) => s.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  let markAcquired, failAcquired
  const holderSignal = new Promise((resolve, reject) => { markAcquired = resolve; failAcquired = reject })
  const hChild = spawn(process.execPath, [helper, tmp, 'acct-proc', 'holder', '600', '30000'], { stdio: ['ignore', 'pipe', 'pipe'] })
  let hOut = '', hErr = '', acquired = false
  const hDone = new Promise((resolve, reject) => {
    hChild.stdout.on('data', (c) => {
      hOut += c
      if (!acquired && /"phase":"acquired"/.test(String(c))) { acquired = true; markAcquired() }
    })
    hChild.stderr.on('data', (c) => { hErr += c })
    hChild.once('error', (e) => { failAcquired(e); reject(e) })
    hChild.once('exit', (code) => resolve({ code, out: hOut, lines: lines(hOut) }))
  })
  // If the holder dies before saying acquired, fail rather than awaiting forever.
  hDone.then((h) => { if (!acquired) failAcquired(new Error(`holder exited before acquiring: ${JSON.stringify(h)}`)) }, () => {})
  try {
    await holderSignal
    const t0 = Date.now()
    const w = await new Promise((resolve, reject) => {
      const c = spawn(process.execPath, [helper, tmp, 'acct-proc', 'waiter', '0', '100'], { stdio: ['ignore', 'pipe', 'pipe'] })
      let out = '', err = ''
      c.stdout.on('data', (x) => { out += x })
      c.stderr.on('data', (x) => { err += x })
      c.once('error', reject)
      c.once('exit', (code) => resolve({ code, out, err, lines: lines(out) }))
    })
    const dt = Date.now() - t0
    assert.equal(w.code, 2, JSON.stringify(w))
    const l = w.lines.find((x) => x.mode === 'waiter')
    assert.equal(l.ok, false, JSON.stringify(l))
    assert.ok(/超时/.test(l.error || ''), JSON.stringify(l))
    assert.ok(l.after >= 80 && l.after < 450, `cross-process waiter timed out after ${l.after}ms`)
    assert.ok(dt < 500, `caller returned at ${dt}ms, before holder released at ~600ms`)
  } finally {
    const h = await hDone
    assert.equal(h.code, 0, JSON.stringify(h))
  }
  // No ghost listener from the timed-out waiter may block the next acquisition after holder exits.
  const after = await withTokenRefreshLock(tmp, 'acct-proc', async () => 'free', { timeoutMs: 1000 })
  assert.equal(after, 'free')
}))
