// 思考强度档位兜底的回归。
//
// 要防住四件事：
//   1. 配置里没写 variants 就一个档位都没有（换台电脑下拉退回「默认」）；
//   2. **配置只写了 low/medium/high 时，界面跟着只有这三档** ——
//      这是 2026-11-29 真实踩到的坑：第一版写成「配置优先」，笔记本那份配置是
//      low/medium/high，兜底表被整个跳过，用户看到的还是没 max；
//   3. 家族认错，给 DeepSeek 五档、给 GPT 三档；
//   4. 配置里额外的档位（none/minimal）被丢掉或顺序乱跳。
import assert from 'node:assert/strict'
import test from 'node:test'

import { hasVariant, reasoningVariants } from '../src/components/reasoningVariants.ts'

/** 三档家族（workbuddy 的 glm/deepseek/kimi/minimax 实测接受这三档）。 */
const LHV = ['low', 'high', 'max']
/** 五档家族（GPT/Claude/Gemini 官方档位表）。 */
const LMHHX = ['low', 'medium', 'high', 'xhigh', 'max']

const ids = (list) => list.map((item) => item.id)

test('模型没声明 variants 时按家族兜底，不再是空档位', () => {
  assert.deepEqual(ids(reasoningVariants({ id: 'glm-5.3' })), LHV)
  assert.deepEqual(ids(reasoningVariants({ id: 'deepseek-v4-pro' })), LHV)
  assert.deepEqual(ids(reasoningVariants({ id: 'kimi-k3-1' })), LHV)
  assert.deepEqual(ids(reasoningVariants({ id: 'minimax-m3' })), LHV)
})

test('【关键】配置只写 low/medium/high 时，仍然补出 max', () => {
  // 笔记本上的真实形状：配置只声明三档（没有 max）
  const notebookConfig = [{ id: 'low' }, { id: 'medium' }, { id: 'high' }]
  const list = reasoningVariants({ id: 'deepseek-v4.1-flash', variants: notebookConfig })
  assert.ok(
    ids(list).includes('max'),
    '配置里没 max 也必须显示 max，否则就是回到「不跟 json 走」之前',
  )
  // 且顺序按标准排：低 → 中 → 高 → 最高
  assert.deepEqual(ids(list), ['low', 'medium', 'high', 'max'])
})

test('配置声明了 max 时不会重复出现两次', () => {
  const cfg = [{ id: 'low' }, { id: 'high' }, { id: 'max' }]
  const list = reasoningVariants({ id: 'glm-5.3', variants: cfg })
  assert.deepEqual(ids(list), LHV, '不能出现两个 max')
})

test('五档家族给全五档', () => {
  assert.deepEqual(ids(reasoningVariants({ id: 'gpt-6.2-astra' })), LMHHX)
  assert.deepEqual(ids(reasoningVariants({ id: 'claude-sonnet-5' })), LMHHX)
  assert.deepEqual(ids(reasoningVariants({ id: 'gemini-4-argon' })), LMHHX)
})

test('名字里带家族词也能认出来（provider 前缀不影响）', () => {
  assert.deepEqual(ids(reasoningVariants({ id: 'auto', name: 'GLM 5.3 (WorkBuddy)' })), LHV)
  assert.deepEqual(ids(reasoningVariants({ id: 'x', name: 'GPT-6.2 Sol' })), LMHHX)
})

test('认不出家族时给三档，不是空', () => {
  assert.deepEqual(ids(reasoningVariants({ id: 'some-unknown-model' })), LHV)
})

test('配置里额外的档位（none/minimal）会被保留，且按标准顺序排在最前', () => {
  const cfg = [{ id: 'minimal' }, { id: 'none' }, { id: 'high' }]
  const list = ids(reasoningVariants({ id: 'glm-5.3', variants: cfg }))
  assert.deepEqual(list, ['none', 'minimal', 'low', 'high', 'max'],
    '标准顺序：none → minimal → low → high → max')
})

test('配置里的 fast 档位会保留并在最后（服务档位，不是思考强度）', () => {
  const cfg = [{ id: 'fast', body: { service_tier: 'fast' } }]
  const list = ids(reasoningVariants({ id: 'gpt-6.1-sol', variants: cfg }))
  assert.deepEqual(list, [...LMHHX, 'fast'])
})

test('配置里认不出的档位排最后，不插到中间', () => {
  const cfg = [{ id: 'medium' }, { id: 'weird-custom' }]
  const list = ids(reasoningVariants({ id: 'glm-5.3', variants: cfg }))
  assert.deepEqual(list, ['low', 'medium', 'high', 'max', 'weird-custom'])
})

test('没选模型时返回空（调用方据此禁用按钮）', () => {
  assert.deepEqual(reasoningVariants(null), [])
  assert.deepEqual(reasoningVariants(undefined), [])
})

test('hasVariant 判断当前档位是否还在列表里', () => {
  assert.equal(hasVariant([{ id: 'low' }, { id: 'max' }], 'max'), true)
  assert.equal(hasVariant([{ id: 'low' }, { id: 'max' }], 'xhigh'), false)
  assert.equal(hasVariant([{ id: 'low' }], ''), false)
})
