import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { ensureBridge, ensurePort, isVerifiedOwnBridge } from '../lib/bridge-proc.mjs'
import { saveSettings, loadSettings } from '../lib/store.mjs'

const MARKERS = { ok: true, runtime: 'dsh-workbuddy-bridge', authRequired: true, account: 'main', prefix: '/', tokenNeedsRenew: false }

async function withIsolatedHome(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbb-adopt-reg-'))
  const oldHome = process.env.DSH_HOME
  const oldPort = process.env.WB_BRIDGE_PORT
  process.env.DSH_HOME = tmp
  delete process.env.WB_BRIDGE_PORT
  try { return await fn(tmp) } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome
    if (oldPort === undefined) delete process.env.WB_BRIDGE_PORT; else process.env.WB_BRIDGE_PORT = oldPort
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
}

async function startLookalike() {
  const hits = []
  const srv = http.createServer((req, res) => {
    hits.push(req.url)
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' })
      // Self-declared same runtime markers, but this pid is the test runner (not this plugin's server.mjs).
      res.end(JSON.stringify({ ...MARKERS, pid: process.pid }))
    } else { res.writeHead(404); res.end('no') }
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  return { srv, port: srv.address().port, hits }
}

test('isVerifiedOwnBridge: healthz self-claims are not enough; pid binding + process command line are required', () => {
  assert.equal(isVerifiedOwnBridge(null), false)
  assert.equal(isVerifiedOwnBridge({ runtime: 'dsh-workbuddy-bridge', authRequired: true }), false, 'missing pid must be rejected')
  assert.equal(isVerifiedOwnBridge({ runtime: 'dsh-workbuddy-bridge', authRequired: true, pid: process.pid }), false, 'a live pid not running this plugin server is rejected')
  assert.equal(isVerifiedOwnBridge({ runtime: 'other', authRequired: true, pid: process.pid }), false)
  assert.equal(isVerifiedOwnBridge({ runtime: 'dsh-workbuddy-bridge', authRequired: false, pid: process.pid }), false)
})

test('ensureBridge refuses to adopt a lookalike /healthz and does not spawn or write a pid', () => withIsolatedHome(async () => {
  const look = await startLookalike()
  try {
    process.env.WB_BRIDGE_PORT = String(look.port)
    const r = await ensureBridge()
    assert.equal(r.ok, false, JSON.stringify(r))
    assert.match(r.error || '', /核验未通过|不是本插件/)
    assert.ok(look.hits.includes('/healthz'))
    const pidFile = path.join(loadSettingsFileDir(), 'bridge.pid')
    assert.equal(fs.existsSync(pidFile), false, 'must not write bridge.pid when refusing adoption')
    // Lookalike is left untouched/alive: we never kill an unverified listener.
    assert.equal(look.srv.listening, true)
  } finally {
    await new Promise((resolve) => look.srv.close(resolve))
    delete process.env.WB_BRIDGE_PORT
  }
}))

function loadSettingsFileDir() {
  return path.join(process.env.DSH_HOME, 'workbuddy-bridge')
}

test('ensurePort moves to a fresh free port when the saved port is occupied by an unverified lookalike', () => withIsolatedHome(async () => {
  const look = await startLookalike()
  try {
    saveSettings({ ...loadSettings(), port: look.port })
    const r = await ensurePort()
    assert.equal(r.changed, true, JSON.stringify(r))
    assert.equal(r.from, look.port, JSON.stringify(r))
    assert.notEqual(r.port, look.port)
    assert.equal(loadSettings().port, r.port)
    assert.ok(look.hits.includes('/healthz'))
    // The occupied port still belongs to the lookalike; moving did not stop or steal it.
    assert.equal(look.srv.listening, true)
  } finally {
    await new Promise((resolve) => look.srv.close(resolve))
  }
}))
