// Gemini 接入的解析回归：OpenAI 清单 + 原生元数据合并。
//
// 要防住两件事：
//   1. 只有 OpenAI 清单时上下文全是 0 → 1M 的模型被存成默认 128k；
//   2. 原生元数据异常（把对话模型也判成不支持）时把清单清空 → 保存后模型消失。
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  applyGeminiMetadata,
  isGeminiBase,
  pickModelOptions,
} from './dev-local-provider-models.mjs'

/** OpenAI 兼容层 `/v1beta/openai/models` 的真实形状（不带上下文）。 */
const OPENAI_LIST = {
  data: [
    { id: 'gemini-3.8-flash', object: 'model', created: 0, owned_by: 'google' },
    { id: 'gemini-embedding-2', object: 'model', created: 0, owned_by: 'google' },
  ],
}

/** 原生 `/v1beta/models` 的形状（带上下文与支持的方法）。 */
const NATIVE_LIST = {
  models: [
    {
      name: 'models/gemini-3.8-flash',
      baseModelId: 'gemini-3.8-flash',
      displayName: 'Gemini 3.8 Flash',
      inputTokenLimit: 1048576,
      outputTokenLimit: 65536,
      supportedGenerationMethods: ['generateContent', 'countTokens'],
    },
    {
      name: 'models/gemini-embedding-2',
      baseModelId: 'gemini-embedding-2',
      displayName: 'Gemini Embedding 2',
      inputTokenLimit: 2048,
      outputTokenLimit: 1,
      supportedGenerationMethods: ['embedContent'],
    },
  ],
}

test('只认 Gemini 原生域名的地址', () => {
  assert.equal(isGeminiBase('https://generativelanguage.googleapis.com/v1beta/openai'), true)
  assert.equal(isGeminiBase('https://api.deepseek.com/v1'), false)
})

test('OpenAI 清单本身不带上下文（所以必须补原生元数据）', () => {
  const models = pickModelOptions(OPENAI_LIST)
  assert.equal(models.length, 2)
  assert.equal(models[0].context, 0)
  assert.equal(models[0].output, 0)
})

test('原生元数据补上上下文/输出/显示名，并排掉 embedding', () => {
  const merged = applyGeminiMetadata(pickModelOptions(OPENAI_LIST), NATIVE_LIST)
  assert.deepEqual(merged.map((item) => item.id), ['gemini-3.8-flash'])
  assert.equal(merged[0].context, 1048576)
  assert.equal(merged[0].output, 65536)
  assert.equal(merged[0].name, 'Gemini 3.8 Flash')
})

test('原生清单里没有的模型原样保留（别名/中转模型不能丢）', () => {
  const models = [{ id: 'gemini-custom-alias', name: 'Alias', context: 0, output: 0 }]
  const merged = applyGeminiMetadata(models, NATIVE_LIST)
  assert.deepEqual(merged, models)
})

test('过滤后一个都不剩时保留原清单（不能清空用户配置）', () => {
  const models = pickModelOptions({ data: [{ id: 'gemini-embedding-2' }] })
  const merged = applyGeminiMetadata(models, NATIVE_LIST)
  assert.equal(merged.length, 1)
  assert.equal(merged[0].id, 'gemini-embedding-2')
})
