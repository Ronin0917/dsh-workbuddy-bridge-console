import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const src = fs.readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')

test('client: failed one-click balance refresh does not stamp the 5-minute throttle', () => {
  // The early-return condition now covers both Host ok:false and a malformed/empty result.
  // Real behaviour coverage lives in tests/round5-client-races.test.mjs.
  assert.match(src, /if \(!r\.ok \|\| okRows\.length === 0\)/)
  assert.ok(src.indexOf('balanceAt.current = Date.now()') > src.indexOf('if (!r.ok || okRows.length === 0)'))
  // At least one successful account still stamps it once.
  assert.ok((src.match(/balanceAt\.current\s*=\s*Date\.now\(\)/g) || []).length === 1)
})

test('client: deletion toast derives provider result from Host and clears stale balance cache', () => {
  assert.match(src, /const d = r\.dsh \|\| \{\}/)
  assert.match(src, /if \(d\.ok === false\) providerNote = 'DSH provider 清理失败'/)
  assert.match(src, /else if \(d\.removedProvider\) providerNote = '该账号的 DSH provider 已移除'/)
  assert.match(src, /else if \(ws\.length\) providerNote = 'DSH 同名 provider 已保留/)
  assert.match(src, /flash\('已删除账号 ' \+ label \+ '：令牌已删除；' \+ providerNote/)
  assert.ok(!src.includes('令牌、provider 配置、配额数据已清除'))
  assert.match(src, /setBalance\(\(b\) => \{/)
  assert.match(src, /delete next\[label\]/)
  assert.match(src, /setBulk\(null\)/)
})

test('client: model page / setup messages show the configured main providerId instead of hardcoded workbuddy', () => {
  assert.match(src, /const mainProviderId = data\.providerId \|\| provider\?\.providerId \|\| 'workbuddy'/)
  assert.match(src, /modelAcct === 'main' \? mainProviderId : 'workbuddy-' \+ modelAcct/)
  assert.ok(!src.includes("modelAcct === 'main' ? 'workbuddy' : 'workbuddy-' + modelAcct"))
  assert.match(src, /'已写入 DSH：' \+ \(r\.providerId \|\| 'workbuddy'\) \+ ' provider/)
  assert.match(src, /'还没写入。点右边按钮，把 ' \+ mainProviderId \+ ' provider 自动配进 DSH。'/)
})
