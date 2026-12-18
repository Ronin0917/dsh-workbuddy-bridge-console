import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbb-bridge-'))
const port = 28992
const key = 'a'.repeat(64)
const child = spawn(process.execPath, ['lib/bridge/server.mjs'], {
  cwd: process.cwd(),
  env: { ...process.env, WB_DATA_DIR: temp, WB_BRIDGE_PORT: String(port), WB_BRIDGE_AUTH_KEY: key },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let output = ''
child.stdout.on('data', (chunk) => { output += chunk })
child.stderr.on('data', (chunk) => { output += chunk })

async function waitForHealth() {
  for (let i = 0; i < 80; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`)
      if (response.ok) return response.json()
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`bridge did not start: ${output}`)
}

test.after(async () => {
  if (child.exitCode === null) {
    child.kill()
    await once(child, 'exit')
  }
  fs.rmSync(temp, { recursive: true, force: true })
})

test('health probe is public and v1 routes require Bearer auth', async () => {
  const health = await waitForHealth()
  assert.equal(health.runtime, 'dsh-workbuddy-bridge')
  assert.equal(health.authRequired, true)
  assert.equal(health.pid, child.pid)
  const denied = await fetch(`http://127.0.0.1:${port}/v1/models`)
  assert.equal(denied.status, 401)
  const wrong = await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { authorization: 'Bearer wrong' } })
  assert.equal(wrong.status, 401)
  const allowed = await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { authorization: `Bearer ${key}` } })
  assert.equal(allowed.status, 200)
  assert.equal((await allowed.json()).object, 'list')
})
