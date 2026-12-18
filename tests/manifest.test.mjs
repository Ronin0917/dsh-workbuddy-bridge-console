import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'))

test('manifest has valid bundle identity and compatibility', () => {
  assert.equal(pkg.name, 'dsh-workbuddy-bridge-console')
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.engines.dsh, '^0.3.0-rc.2')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.ok(pkg.exports['./package.json'])
})

test('client identity matches package and patch', () => {
  const client = fs.readFileSync('client.js', 'utf8')
  const host = fs.readFileSync('index.js', 'utf8')
  const patch = fs.readFileSync('cordis.patch.yml', 'utf8')
  assert.ok(client.includes(`id: '${pkg.name}'`))
  assert.ok(host.includes(`export const name = '${pkg.name}'`))
  assert.ok(patch.includes(`name: ${pkg.name}`))
})

test('public distribution resources exist', () => {
  for (const file of ['LICENSE', 'README.md', 'docs/DETAIL.md', 'docs/preview.svg', 'icon.svg', 'locale/en.json', 'locale/zh.json']) {
    assert.ok(fs.existsSync(file), file)
  }
})
