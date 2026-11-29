// 思考强度档位兜底的回归。
//
// 要防住三件事：
//   1. 配置里没写 variants 就一个档位都没有（换台电脑下拉退回「默认」）；
//   2. 模型自己声明了档位却被兜底表覆盖（用户定制的档位失效）；
//   3. 家族认错，给 DeepSeek 塞 xhigh 这种后端必然拒的档位。
import assert from 'node:assert/strict'
import test from 'node:test'

import { hasVariant, reasoningVariants } from '../src/components/reasoningVariants.ts'

/** 三档家族（实测 workbuddy 的 glm/deepseek/kimi/minimax 都接受这三档）。 */
const LHV = ['low', 'high', 'max']
/** 五档家族（GPT/Claude/Gemini 官方档位表）。 */
const LMHHX = ['low', 'medium', 'high', 'xhigh', 'max']

const ids = (list) => list.map((item) => item.id)

test('模型没声明 variants 时按家族兜底，不再是空档位', () => {
  // 配置里没写 variants 的真实形状
  assert.deepEqual(ids(reasoningVariants({ id: 'glm-5.3' })), LHV)
  assert.deepEqual(ids(reasoningVariants({ id: 'deepseek-v4-pro' })), LHV)
  assert.deepEqual(ids(reasoningVariants({ id: 'kimi-k3-1' })), LHV)
  assert.deepEqual(ids(reasoningVariants({ id: 'minimax-m3' })), LHV)
})

test('五档家族给全五档', () => {
  assert.deepEqual(ids(reasoningVariants({ id: 'gpt-6.2-astra' })), LMHHX)
  assert.deepEqual(ids(reasoningVariants({ id: 'claude-sonnet-5' })), LMHHX)
  assert.deepEqual(ids(reasoningVariants({ id: 'gemini-4-argon' })), LMHHX)
})

test('名字里带家族词也能认出来（provider 前缀不影响）', () => {
  // name 参与识别：id 是 auto 这种没有关键词的，靠名字兜住
  assert.deepEqual(ids(reasoningVariants({ id: 'auto', name: 'GLM 5.3 (WorkBuddy)' })), LHV)
  assert.deepEqual(ids(reasoningVariants({ id: 'x', name: 'GPT-6.2 Sol' })), LMHHX)
})

test('认不出家族时给三档，不是空', () => {
  const list = reasoningVariants({ id: 'some-unknown-model' })
  assert.deepEqual(ids(list), LHV, '至少给最常见三档，别让下拉点不开')
})

test('模型自己声明了档位就完全听声明的（不被兜底覆盖）', () => {
  const custom = [{ id: 'minimal' }, { id: 'high' }]
  assert.deepEqual(ids(reasoningVariants({ id: 'glm-5.3', variants: custom })), ['minimal', 'high'])

  // 空数组视为「没声明」，走兜底
  assert.deepEqual(ids(reasoningVariants({ id: 'glm-5.3', variants: [] })), LHV)
})

test('没选模型时返回空（调用方据此禁用按钮）', () => {
  assert.deepEqual(reasoningVariants(null), [])
  assert.deepEqual(reasoningVariants(undefined), [])
})

test('hasVariant 判断当前档位是否还在列表里', () => {
  assert.equal(hasVariant([{ id: 'low' }, { id: 'max' }], 'max'), true)
  assert.equal(hasVariant([{ id: 'low' }, { id: 'max' }], 'xhigh'), false)
  // 空 id（= 用默认档位）不算命中
  assert.equal(hasVariant([{ id: 'low' }], ''), false)
})

test('会话记着的档位不在兜底表里时，能被补回列表（否则下拉没有一项高亮）', () => {
  // 场景：另一台机器的配置给 glm 开过 xhigh，本机兜底表只有三档
  const declared = reasoningVariants({ id: 'glm-5.3' })
  assert.equal(hasVariant(declared, 'xhigh'), false, '兜底表里本来没有 xhigh')

  // 顶栏的合并逻辑：列表里没有就补一条，保证能选中
  const variantId = 'xhigh'
  const merged = variantId && !hasVariant(declared, variantId)
    ? [...declared, { id: variantId }]
    : declared
  assert.deepEqual(ids(merged), ['low', 'high', 'max', 'xhigh'])
  assert.equal(hasVariant(merged, variantId), true, '补进来之后必须能命中')
})
