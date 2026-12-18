import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { migrateProviderLimits } from '../src/api/providerLimitMigration.ts'

const url = 'https://api2.deepai.org/deepai_code'
const old = { id: 'claude-haiku-5-5', context: 320000, output: 131072, fast: true }
test('真实同步入口：导出和恢复均迁移旧值，保留请求头且不修改云端原对象', async () => {
  const bundled = await build({ entryPoints: ['src/api/providerSync.ts'], bundle: true, write: false, format: 'esm', platform: 'browser' })
  const sync = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`)
  const previousWindow = globalThis.window
  const previousFetch = globalThis.fetch
  const provider = { id: 'deepai-account', name: 'DeepAI', baseURL: url, apiKey: 'test-only', headers: { 'api-key': '{{key}}' }, models: [old] }
  let applied
  globalThis.window = { location: { pathname: '/' }, setTimeout, clearTimeout, localStorage: { getItem: () => null } }
  globalThis.fetch = async (path, init) => {
    if (path === '/local/provider/export') return Response.json({ providers: [provider] })
    assert.equal(path, '/local/provider/apply')
    applied = JSON.parse(init.body)
    return Response.json({ applied: 1 })
  }
  try {
    const profile = await sync.buildLocalProfile()
    assert.equal(profile.providers[0].models[0].context, 95000)
    await sync.applyProfile({ providers: [provider] })
    assert.equal(applied.providers[0].models[0].context, 95000)
    assert.equal(applied.providers[0].models[0].output, 64000)
    assert.deepEqual(applied.providers[0].headers, provider.headers)
    assert.equal(provider.models[0].context, 320000)
  } finally {
    globalThis.window = previousWindow
    globalThis.fetch = previousFetch
  }
})
test('旧 Haiku 错误值迁移且重复同步不会恢复旧值', () => {
  const migrated = migrateProviderLimits(url, [old])
  assert.deepEqual(migrated, [{ ...old, context: 95000, output: 64000 }])
  assert.deepEqual(migrateProviderLimits(url, migrated), migrated)
  assert.equal(old.context, 320000)
})
test('其它渠道、路径、模型及自定义上限保持原样', () => {
  for (const base of ['https://example.com/deepai_code', 'https://api2.deepai.org/other', 'invalid']) {
    assert.deepEqual(migrateProviderLimits(base, [old]), [old])
  }
  const custom = { ...old, context: 80000 }
  assert.deepEqual(migrateProviderLimits(url, [custom]), [custom])
  const other = { ...old, id: 'glm-5.3-flash' }
  assert.deepEqual(migrateProviderLimits(url, [other]), [other])
})
