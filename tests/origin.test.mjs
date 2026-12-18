import test from 'node:test'
import assert from 'node:assert/strict'
import { _internal } from '../index.js'

function request({ method = 'GET', origin, host = '127.0.0.1:8642', site = 'same-origin', port = 8642 } = {}) {
  return { method, headers: { host, origin, 'sec-fetch-site': site }, socket: { localPort: port } }
}

test('same-origin browser requests are accepted', () => {
  assert.equal(_internal.isTrusted(request()), true)
  assert.equal(_internal.isTrusted(request({ origin: 'http://127.0.0.1:8642' })), true)
})

test('cross-site, wrong-port and non-HTTP origins are rejected', () => {
  assert.equal(_internal.isTrusted(request({ origin: 'http://127.0.0.1:9999' })), false)
  assert.equal(_internal.isTrusted(request({ origin: 'https://evil.example' })), false)
  assert.equal(_internal.isTrusted(request({ origin: 'ftp://127.0.0.1:8642' })), false)
  assert.equal(_internal.isTrusted(request({ origin: 'http://127.0.0.1:8642', site: 'cross-site' })), false)
})

test('mutating requests from the DSH desktop page (no Origin, loopback Host) are accepted', () => {
  // DSH 0.3.x 桌面端 fetch 会剥掉 Origin / Sec-Fetch-*：实测 POST 只有 host + mode=cors
  assert.equal(_internal.isTrusted(request({ method: 'POST' })), true)
  assert.equal(_internal.isTrusted(request({ method: 'POST', site: undefined })), true)
  assert.equal(_internal.isTrusted(request({ method: 'POST', origin: 'http://127.0.0.1:8642' })), true)
})

test('missing Origin does not bypass host/port/cross-site checks', () => {
  assert.equal(_internal.isTrusted(request({ method: 'POST', host: 'evil.example:8642' })), false)
  assert.equal(_internal.isTrusted(request({ method: 'POST', site: 'cross-site' })), false)
  assert.equal(_internal.isTrusted(request({ method: 'POST', host: '127.0.0.1:9999' })), false)
  assert.equal(_internal.isTrusted(request({ method: 'POST', origin: 'null' })), false)
})
