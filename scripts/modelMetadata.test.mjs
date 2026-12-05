import assert from 'node:assert/strict'
import test from 'node:test'
import { applyCatalogMetadata, positiveLimit, enrichModelMetadata } from '../src/api/modelMetadata.ts'
import { pickModelOptions } from './dev-local-provider-models.mjs'
import { applyRemoteModels, EMPTY_FORM, toSaveModels } from '../src/components/providerForm.ts'

const model = (id, context = 0, output = 0) => ({ id, name: id, context, output })
const catalog = {
  minimax: { api: 'https://api.minimax.cn/anthropic/v1', models: {
    'MiniMax-M4': { limit: { context: 1_000_000, output: 262144 } },
  } },
  relay: { api: 'https://relay.example/v1', models: {
    'MiniMax-M4': { limit: { context: 200000, output: 8192 } },
  } },
}

test('官方域名精确型号补全，覆盖旧 128k 并保存真实参考值', () => {
  const remote = applyCatalogMetadata([model('MiniMax-M4')], 'https://api.minimax.cn/v1', catalog)
  const old = { ...EMPTY_FORM, models: [model('MiniMax-M4', 128000, 8192)], picked: ['MiniMax-M4'] }
  const form = applyRemoteModels(old, remote)
  assert.equal(form.models[0].contextSource, 'catalog')
  assert.equal(toSaveModels(form, 'MiniMax')[0].context, 1_000_000)
  assert.equal(toSaveModels(form, 'MiniMax')[0].output, 262144)
})

test('接口明确值优先，缺失字段单独补全', () => {
  const [result] = applyCatalogMetadata([model('MiniMax-M4', 500000)], 'https://api.minimax.cn/v1', catalog)
  assert.equal(result.context, 500000)
  assert.equal(result.contextSource, 'api')
  assert.equal(result.output, 262144)
  assert.equal(result.outputSource, 'catalog')
})

test('中转站同名模型规格有歧义、不认识的型号、近似名字均不猜测', () => {
  const results = applyCatalogMetadata([model('MiniMax-M4'), model('MiniMax-M4-new'), model('unknown')], 'https://other.example/v1', catalog)
  assert.ok(results.every((m) => m.context === 0 && m.output === 0))
  const form = applyRemoteModels(EMPTY_FORM, results)
  assert.ok(toSaveModels(form, 'relay').every((m) => m.context === 0))
})

test('两套解析兼容的字段、数字字符串及无效值回退', () => {
  const parsed = pickModelOptions({ data: [
    { id: 'a', limit: { context: 0 }, max_model_len: '1000000', top_provider: { max_completion_tokens: '65536' } },
    { id: 'b', context_length: -1, max_context_length: 204800, outputTokenLimit: '131072' },
    { id: 'c', inputTokenLimit: 123456, max_completion_tokens: 12345 },
  ] })
  assert.deepEqual(parsed.map((m) => [m.context, m.output]), [[1000000, 65536], [204800, 131072], [123456, 12345]])
  for (const value of [-1, Infinity, true, {}, '128k', 1.5]) assert.equal(positiveLimit(value), 0)
})

test('公共目录网络失败时 MiniMax 使用已核实的离线规格', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('离线') }
  try {
    const [result] = await enrichModelMetadata([model('MiniMax-M4')], 'https://api.minimax.cn/v1')
    assert.equal(result.context, 1_000_000)
    assert.equal(result.output, 262144)
    assert.equal(result.contextSource, 'catalog')
  } finally { globalThis.fetch = originalFetch }
})
