import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { pluginDir } from './store.mjs'

const KEY_FILE = 'bridge.key'

/** 本机桥密钥只保存在 DSH_HOME，不进入插件包或 Git。 */
export function bridgeKey() {
  const file = path.join(pluginDir(), KEY_FILE)
  try {
    const existing = fs.readFileSync(file, 'utf8').trim()
    if (/^[a-f0-9]{64}$/.test(existing)) return existing
  } catch {}
  const key = crypto.randomBytes(32).toString('hex')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file + '.tmp', key + '\n', { mode: 0o600 })
  fs.renameSync(file + '.tmp', file)
  return key
}

export function authorized(header, expected = bridgeKey()) {
  const value = typeof header === 'string' ? header : ''
  const match = /^Bearer\s+(.+)$/i.exec(value)
  if (!match || !expected) return false
  const actual = Buffer.from(match[1])
  const wanted = Buffer.from(expected)
  return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted)
}
