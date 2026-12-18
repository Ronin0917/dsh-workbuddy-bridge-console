import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.cwd()
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbb-security-'))
process.env.DSH_HOME = temp
process.env.WB_BRIDGE_PORT = '28991'

const { validLabel, readToken, writeToken } = await import('../lib/store.mjs')
const { bridgeKey, authorized } = await import('../lib/bridge-key.mjs')

test.after(() => fs.rmSync(temp, { recursive: true, force: true }))

test('invalid account labels are rejected at the storage boundary', () => {
  for (const label of ['../x', '..', 'a/b', 'a\\b', '', null]) {
    assert.equal(validLabel(label), false)
    assert.equal(readToken(label), null)
    assert.throws(() => writeToken(label, {}), /标签非法/)
  }
})

test('bridge keys are generated once and compare in constant time', () => {
  const first = bridgeKey()
  assert.match(first, /^[a-f0-9]{64}$/)
  assert.equal(bridgeKey(), first)
  assert.equal(authorized(`Bearer ${first}`, first), true)
  assert.equal(authorized('Bearer wrong', first), false)
  assert.equal(authorized(undefined, first), false)
  assert.equal(authorized(`Bearer ${first}x`, first), false)
})
