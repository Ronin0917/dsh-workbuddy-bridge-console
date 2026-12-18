// Host regression: /accounts/balance-all must not claim ok:true when every account failed.
// Uses an isolated DSH_HOME, a random loopback port and a mocked upstream; no real account
// credentials or network requests are involved.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import { fileURLToPath } from 'node:url'

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer()
  s.once('error', reject)
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
})

test('Host balance-all: all accounts failed -> ok:false with per-account results; at least one success -> ok:true', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbb-host-balance-'))
  const savedHome = process.env.DSH_HOME
  const savedPort = process.env.WB_BRIDGE_PORT
  const realFetch = globalThis.fetch
  let upstreamMode = 'fail-all'
  let srv = null
  const disposers = []
  try {
    process.env.DSH_HOME = tmp
    // Deliberately never use production 18777 in a test: bridge-proc can stop a port occupant.
    process.env.WB_BRIDGE_PORT = String(await freePort())
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url)
      if (u.startsWith('http://127.0.0.1:')) return realFetch(url, opts)
      if (u.includes('/v2/billing/meter/get-user-resource')) {
        const auth = String((opts.headers || {}).Authorization || '')
        if (upstreamMode === 'fail-all') return new Response('denied by fake upstream', { status: 403 })
        if (upstreamMode === 'partial' && auth.includes('tok-b')) return new Response('b denied', { status: 403 })
        const body = {
          code: 0,
          data: {
            Response: {
              Data: {
                Accounts: [
                  { PackageName: 'host-test-package', CycleCapacitySize: 100, CycleCapacityRemain: 35, CycleEndTime: '2030-01-01 00:00:00' },
                ],
              },
            },
          },
        }
        return new Response(JSON.stringify(body), { status: 200 })
      }
      throw new Error('unexpected upstream fetch in test: ' + u)
    }

    const store = await import('../lib/store.mjs')
    store.saveSettings({ ...store.loadSettings(), autoStart: false })
    for (const label of ['main', 'b']) {
      store.writeToken(label, {
        accessToken: `tok-${label}`, refreshToken: `ref-${label}`, userId: `uid-${label}`,
        expiresAt: Date.now() + 10 * 86400000,
      })
    }

    const mod = await import('../index.js')
    const routes = []
    const ctx = {
      webServer: { register(route) { routes.push(route); return () => {} } },
      get(name) { return name === 'webServer' ? ctx.webServer : undefined },
      effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') disposers.push(cleanup); return cleanup },
      inject(_deps, cb) { cb(ctx) },
    }
    mod.apply(ctx)
    assert.equal(routes.length, 1)
    assert.equal(routes[0].path, '/api/dsh-workbuddy-bridge')

    srv = http.createServer((req, res) => routes[0].handler(req, res))
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${srv.address().port}`
    const post = async (p) => {
      const r = await realFetch(origin + '/api/dsh-workbuddy-bridge' + p, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: '{}',
      })
      return { status: r.status, json: await r.json() }
    }

    const failed = await post('/accounts/balance-all')
    assert.equal(failed.status, 200)
    assert.equal(failed.json.ok, false, 'zero successful accounts must not be reported as ok:true')
    assert.match(failed.json.error, /全部账号余额查询失败/)
    assert.equal(failed.json.results.length, 2)
    assert.ok(failed.json.results.every((r) => r.ok === false && /403/.test(r.error || '')), JSON.stringify(failed.json.results))
    assert.deepEqual(failed.json.summary, { total: 2, ok: 0, failed: 2 })

    upstreamMode = 'partial'
    const partial = await post('/accounts/balance-all')
    assert.equal(partial.json.ok, true, 'one successful account keeps the partial-success response usable')
    assert.deepEqual(partial.json.summary, { total: 2, ok: 1, failed: 1 })
    const a = partial.json.results.find((r) => r.label === 'main')
    const b = partial.json.results.find((r) => r.label === 'b')
    assert.equal(a.ok, true)
    assert.equal(a.balance.remain, 35)
    assert.equal(a.balance.size, 100)
    assert.equal(a.balance.percent, 35)
    assert.equal(b.ok, false)
    assert.match(b.error, /403/)
  } finally {
    if (srv) await new Promise((resolve) => srv.close(resolve))
    for (const cleanup of disposers.reverse()) {
      try { cleanup() } catch {}
    }
    globalThis.fetch = realFetch
    if (savedHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = savedHome
    if (savedPort === undefined) delete process.env.WB_BRIDGE_PORT; else process.env.WB_BRIDGE_PORT = savedPort
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
})
