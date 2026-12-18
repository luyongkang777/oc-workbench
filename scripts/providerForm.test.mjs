// provider 表单状态机回归（模型带上下文/上限版）。
//
// 重点验三件事：
//   1. 上下文/输出以「上游给的」为准——1M 的模型不能存成 128k；
//   2. 模型名要带商家名（"DeepSeek V4.1 Flash (OpenCode Go)"）；
//   3. 全选 / 取消全选 / 勾选这些按钮判定不卡死。
import assert from 'node:assert/strict'
import './providerLimitMigration.test.mjs'
import './modelSpeed.test.mjs'
import test from 'node:test'

import {
  applyRemoteModels,
  ANTIGRAVITY_PRESET,
  canFetchModels,
  canSave,
  DEFAULT_CONTEXT,
  DEFAULT_OUTPUT,
  deepseekPreset,
  effectiveContext,
  effectiveOutput,
  EMPTY_FORM,
  formFromProvider,
  GEMINI_WEB_PRESET,
  headersForSave,
  inferContext,
  LONG_CONTEXT,
  OPENCODE_FREE_BASE_URL,
  OPENCODE_FREE_KEY,
  OPENCODE_GO_BASE_URL,
  PRESETS,
  presetForBaseURL,
  presetForm,
  saveBlockReason,
  setPickedAll,
  toDraft,
  toSaveModels,
  togglePicked,
  updateModelFast,
  updateModelLimit,
  visibleModels,
  WORKBUDDY_PRESET,
} from '../src/components/providerForm.ts'
import { normalizeBaseURL, GEMINI_BASE_URL } from '../src/api/providerFormat.ts'

const FULL = {
  id: 'command-code',
  name: 'Command Code',
  baseURL: 'https://api.commandcode.ai/provider/v1',
  apiKey: 'user_1234567890abcdef',
}

const OPTIONS = [
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', context: 1_000_000, output: 64_000 },
  { id: 'deepseek/deepseek-v4-flash', name: 'DeepSeek V4 Flash', context: 128_000, output: 8_192 },
]

test('已有 DeepAI 条目读取后保存使用修正上限，不影响其它模型和 Fast', () => {
  const info = {
    id: 'deepai-account', name: 'DeepAI', baseURL: 'https://api2.deepai.org/deepai_code',
    keyMasked: '****', models: [
      { id: 'claude-haiku-5-5', context: 320000, output: 131072, fast: true },
      { id: 'glm-5.3-flash', context: 320000, output: 131072 },
    ],
  }
  const saved = toSaveModels(formFromProvider(info), info.name)
  assert.equal(saved[0].context, 95000)
  assert.equal(saved[0].output, 64000)
  assert.equal(saved[0].fast, true)
  assert.equal(saved[1].context, 320000)
  assert.equal(info.models[0].context, 320000)
})

test('预设：ID 都避开 opencode 内置名', () => {
  assert.deepEqual(PRESETS.map((item) => item.id), [
    'deepseek-official',
    'gemini-official',
    'opencode-zen',
    'opencode-free',
    'command-code',
    'magpie',
    'deepai-account',
  ])
  const form = presetForm(PRESETS[0])
  assert.equal(form.id, 'deepseek-official')
  assert.equal(form.baseURL, 'https://api.deepseek.com/v1')
  assert.deepEqual(form.models, [])
  assert.deepEqual(deepseekPreset(), presetForm(PRESETS[0]))
  for (const preset of PRESETS) {
    assert.equal(normalizeBaseURL(preset.baseURL), preset.baseURL, preset.id)
  }
  // Gemini 走 `/v1beta/openai`：地址不能被补成 `/v1beta/openai/v1`
  const gemini = PRESETS.find((item) => item.id === 'gemini-official')
  assert.equal(gemini?.baseURL, GEMINI_BASE_URL)
  assert.equal(gemini?.icon, 'gemini')
  assert.equal(gemini?.baseURL.endsWith('/openai'), true)
  // OpenCode Go 必须走套餐端点；写成 /zen/v1 会被判按量付费并报 402 余额不足。
  const go = PRESETS.find((item) => item.id === 'opencode-zen')
  assert.equal(go?.baseURL, OPENCODE_GO_BASE_URL)
  assert.ok(go?.baseURL.includes('/inference/go/'), go?.baseURL)
  // 免费池：key 是字面量 public，且预设必须带 filter='free'
  const free = PRESETS.find((item) => item.id === 'opencode-free')
  assert.equal(free?.baseURL, OPENCODE_FREE_BASE_URL)
  assert.equal(free?.apiKey, OPENCODE_FREE_KEY)
  assert.equal(free?.filter, 'free')
  // 两个 opencode 端点只差一段路径，别写成同一个
  assert.notEqual(free?.baseURL, go?.baseURL)
  assert.equal(presetForm(free).filter, 'free')
  assert.equal(presetForm(go).filter, '')
  // DeepAI 只认 api-key 头：预设要自带模板，key 由外壳在写入时替换
  const deepai = PRESETS.find((item) => item.id === 'deepai-account')
  assert.equal(deepai?.baseURL, 'https://api2.deepai.org/deepai_code')
  assert.equal(deepai?.icon, 'deepai')
  assert.deepEqual(deepai?.headers, { 'api-key': '{{key}}', 'X-DeepAI-Code-Theos': '8' })
  assert.deepEqual(presetForm(deepai).headers, { 'api-key': '{{key}}', 'X-DeepAI-Code-Theos': '8' })
  // 上游 /models 不可用：预设要自带模型，并默认全选，否则新装机器无法保存
  const seeded = presetForm(deepai)
  assert.equal(seeded.models.length, 5)
  assert.deepEqual(seeded.picked, seeded.models.map((model) => model.id))
  const haiku = seeded.models.find((model) => model.id === 'claude-haiku-5-5')
  assert.deepEqual(
    { context: haiku?.context, output: haiku?.output },
    { context: 95_000, output: 64_000 },
    'Haiku 5.5 的实际上限是 95k/64k，不能按 320k 写',
  )
  assert.equal(seeded.models.every((model) => model.contextSource === 'catalog'), true)
})

test('从配置读出来的 provider：模型带上下文，key 用掩码', () => {
  const form = formFromProvider({
    id: 'command-code',
    name: 'Command Code',
    baseURL: 'https://api.commandcode.ai/provider/v1',
    keyMasked: 'user…cdef',
    models: [
      { id: 'a', name: 'A (Command Code)', context: 1_000_000, output: 64_000 },
      { id: 'b', name: 'B (Command Code)', context: 0, output: 0 },
    ],
  })
  assert.equal(form.apiKey, 'user…cdef')
  assert.deepEqual(form.picked, ['a', 'b'])
  assert.equal(form.models[0].context, 1_000_000)
})

test('获取模型按钮：地址和 key 都有才可点', () => {
  assert.equal(canFetchModels(EMPTY_FORM), false)
  assert.equal(canFetchModels({ ...EMPTY_FORM, baseURL: 'https://x/v1' }), false)
  assert.equal(canFetchModels({ ...EMPTY_FORM, baseURL: 'https://x/v1', apiKey: 'k' }), true)
})

test('保存按钮：草稿合法且至少勾一个模型', () => {
  const form = { ...EMPTY_FORM, ...FULL, models: OPTIONS, picked: [] }
  assert.equal(canSave(form), false)
  assert.match(saveBlockReason(form) ?? '', /至少勾选一个模型/)
  assert.equal(canSave({ ...form, picked: ['a'] }), true)
  assert.equal(saveBlockReason({ ...form, picked: ['a'] }), null)
})

test('保存按钮：非法草稿给出具体原因', () => {
  const form = { ...EMPTY_FORM, ...FULL, models: OPTIONS, picked: ['a'] }
  assert.match(saveBlockReason({ ...form, id: '' }) ?? '', /填一个 ID/)
  assert.match(saveBlockReason({ ...form, id: 'a b' }) ?? '', /只能用字母/)
  assert.match(saveBlockReason({ ...form, baseURL: 'nope' }) ?? '', /http\(s\)/)
  assert.match(saveBlockReason({ ...form, apiKey: '' }) ?? '', /API Key/)
})

test('勾选 / 全选 / 取消全选', () => {
  let form = { ...EMPTY_FORM, models: OPTIONS, picked: ['claude-sonnet-5-5'] }
  form = togglePicked(form, 'deepseek/deepseek-v4-flash')
  assert.deepEqual(form.picked, ['claude-sonnet-5-5', 'deepseek/deepseek-v4-flash'])
  form = togglePicked(form, 'claude-sonnet-5-5')
  assert.deepEqual(form.picked, ['deepseek/deepseek-v4-flash'])
  assert.deepEqual(visibleModels(form), ['claude-sonnet-5-5', 'deepseek/deepseek-v4-flash'])
  assert.deepEqual(setPickedAll(form, true).picked, ['claude-sonnet-5-5', 'deepseek/deepseek-v4-flash'])
  assert.deepEqual(setPickedAll(form, false).picked, [])
})

test('拉取结果：上下文/输出用上游的，首次默认全选', () => {
  const form = applyRemoteModels(EMPTY_FORM, OPTIONS)
  assert.deepEqual(form.picked, ['claude-sonnet-5-5', 'deepseek/deepseek-v4-flash'])
  assert.equal(form.models[0].context, 1_000_000)
  assert.equal(form.models[0].output, 64_000)
})

test('再次拉取时会用上游上下文覆盖旧的 128k（修复上下文问题的关键）', () => {
  const stale = {
    ...EMPTY_FORM,
    models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', context: 128_000, output: 8_192 }],
    picked: ['claude-sonnet-5-5'],
  }
  const fresh = applyRemoteModels(stale, OPTIONS)
  assert.equal(fresh.models[0].context, 1_000_000, '1M 的模型不能还是 128k')
  // 用户已勾选的不能被全选覆盖
  assert.deepEqual(fresh.picked, ['claude-sonnet-5-5'])
})

test('自定义上下文：输入框改的值要能存下来', () => {
  let form = applyRemoteModels(EMPTY_FORM, OPTIONS)
  form = updateModelLimit(form, 'claude-sonnet-5-5', 'context', '2000000')
  form = updateModelLimit(form, 'claude-sonnet-5-5', 'output', '100000')
  assert.equal(form.models[0].context, 2_000_000)
  assert.equal(form.models[0].output, 100_000)
  // 非法输入回落 0（保存时不写 limit），上下文显示时用默认值
  const broken = updateModelLimit(form, 'claude-sonnet-5-5', 'context', 'abc')
  assert.equal(broken.models[0].context, 0)
  assert.equal(effectiveContext(broken.models[0]), DEFAULT_CONTEXT)
  // output 未知时保持 0（保存时不写 limit.output，避免把 64k 模型截成 8k）
  assert.equal(effectiveOutput({ id: 'x', name: 'x', context: 0, output: 0 }), 0)
})

test('旧推断函数保留兼容，实际表单未知上限不再猜测', () => {
  assert.equal(inferContext('gpt-5.5'), LONG_CONTEXT)
  assert.equal(inferContext('gpt-5.6-sol'), LONG_CONTEXT)
  assert.equal(inferContext('gpt-6'), LONG_CONTEXT)
  assert.equal(inferContext('gpt-6.2-astra'), LONG_CONTEXT)
  assert.equal(inferContext('gpt-6.1-terra'), LONG_CONTEXT)
  // 群里公告：除了 6.1sol 是 500k
  assert.equal(inferContext('gpt-6.1-sol'), 500_000)
  assert.equal(inferContext('openai/gpt-6.1-sol'), 500_000)
  // 不认识的老模型 / 别的家族仍回默认值
  assert.equal(inferContext('gpt-4o'), 0)
  assert.equal(inferContext('deepseek-chat'), 0)

  // 上游没给 context 时，只有缺失值才按模型推断。
  const fetched = applyRemoteModels(EMPTY_FORM, [
    { id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', context: 0, output: 0 },
  ])
  assert.equal(fetched.models[0].context, 0)
  assert.equal(effectiveContext(fetched.models[0]), 0, '没有准确元数据时不按模型家族猜测')

  const stale = {
    ...EMPTY_FORM,
    models: [{ id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', context: 253_000, output: 0 }],
    picked: ['gpt-6.2-sol'],
  }
  assert.equal(applyRemoteModels(stale, fetched.models).models[0].context, 253_000)
  // 只是打开旧配置、不点「获取模型」时，253k 视为真实值保留（不擅自吹大）
  const reopened = formFromProvider({
    id: 'relay',
    name: '中转站',
    baseURL: 'https://relay/v1',
    keyMasked: 'sk-…abcd',
    models: [{ id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', context: 253_000 }],
  })
  assert.equal(reopened.models[0].context, 253_000)
  // 无法区分历史默认值和真实 128k：保留明确的正数。
  const legacy = formFromProvider({
    id: 'relay',
    name: '中转站',
    baseURL: 'https://relay/v1',
    keyMasked: 'sk-…abcd',
    models: [{ id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', context: 128_000 }],
  })
  assert.equal(toSaveModels(legacy, 'relay')[0].context, 128_000)
})

test('Fast 开关：勾选后保存清单带 variants.fast', () => {
  let form = applyRemoteModels(EMPTY_FORM, [
    { id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', context: 0, output: 0 },
  ])
  form = updateModelFast(form, 'gpt-6.1-sol', true)
  const saved = toSaveModels(form, '中转站')
  assert.equal(saved[0].fast, true)
  assert.equal(saved[0].context, 0)
  const off = toSaveModels(updateModelFast(form, 'gpt-6.1-sol', false), '中转站')
  assert.equal(off[0].fast, false)
})

test('保存清单：只提交勾选的，名字带商家名，带上真实上下文', () => {
  const form = { ...EMPTY_FORM, ...FULL, models: OPTIONS, picked: ['claude-sonnet-5-5'] }
  const saved = toSaveModels(form, 'Command Code')
  assert.equal(saved.length, 1)
  assert.equal(saved[0].id, 'claude-sonnet-5-5')
  assert.equal(saved[0].name, 'Claude Sonnet 5.5 (Command Code)')
  assert.equal(saved[0].context, 1_000_000)
  assert.equal(saved[0].output, 64_000)
})

test('上游没给输出上限时，保存清单里 output=0（不写死 8192）', () => {
  const form = {
    ...EMPTY_FORM,
    ...FULL,
    models: [{ id: 'm', name: 'M', context: 1_000_000, output: 0 }],
    picked: ['m'],
  }
  const saved = toSaveModels(form, 'Command Code')
  assert.equal(saved[0].output, 0)
  assert.equal(saved[0].context, 1_000_000)
})

test('保存清单：id 当名字时按 id 拆词再拼商家名', () => {
  const form = {
    ...EMPTY_FORM,
    ...FULL,
    models: [{ id: 'deepseek/deepseek-v4.1-flash', name: 'deepseek/deepseek-v4.1-flash', context: 0, output: 0 }],
    picked: ['deepseek/deepseek-v4.1-flash'],
  }
  const saved = toSaveModels(form, 'OpenCode Go')
  assert.equal(saved[0].name, 'DeepSeek V4.1 Flash (OpenCode Go)')
  // 上游没给上下文 → 提交 0，避免伪造 128k
  assert.equal(saved[0].context, DEFAULT_CONTEXT)
})

test('按地址反查预设图标', () => {
  assert.equal(presetForBaseURL('https://api.deepseek.com/v1')?.id, 'deepseek-official')
  assert.equal(presetForBaseURL('https://opencode.ai/zen/v1')?.id, 'opencode-zen')
  assert.equal(presetForBaseURL('https://opencode.ai/inference/go/openai/v1')?.id, 'opencode-zen')
  assert.equal(presetForBaseURL('https://api.commandcode.ai/provider/v1')?.id, 'command-code')
  assert.equal(
    presetForBaseURL('https://generativelanguage.googleapis.com/v1beta/openai')?.id,
    'gemini-official',
  )
  assert.equal(presetForBaseURL('http://127.0.0.1:3425/v1')?.id, 'magpie')
  // WorkBuddy 走本机转发：端口随机，靠路径认
  assert.equal(presetForBaseURL('http://127.0.0.1:54321/local/workbuddy/v1')?.id, 'workbuddy')
  // 本机梯子转发：/local/relay/<secret>/go|cc（dev 里界面拿到的是原始地址）
  assert.equal(presetForBaseURL('http://127.0.0.1:17800/local/relay/abc123/go')?.id, 'opencode-zen')
  assert.equal(presetForBaseURL('http://127.0.0.1:17800/u/x/local/relay/abc123/cc')?.id, 'command-code')
  assert.equal(presetForBaseURL('http://localhost:3425/v1')?.id, 'magpie')
  assert.equal(presetForBaseURL('https://api2.deepai.org/deepai_code')?.id, 'deepai-account')
  assert.equal(presetForBaseURL('https://my-proxy.example.com/v1'), null)
})

test('DeepAI 条目重新打开时带回首部模板（key 仍是掩码）', () => {
  const form = formFromProvider({
    id: 'deepai-account',
    name: 'DeepAI 账号直连',
    baseURL: 'https://api2.deepai.org/deepai_code',
    keyMasked: '3cf0…2944',
    models: [{ id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', context: 320_000, output: 131_072 }],
  })
  assert.deepEqual(form.headers, { 'api-key': '{{key}}', 'X-DeepAI-Code-Theos': '8' })
  assert.equal(form.apiKey, '3cf0…2944')
})

test('保存头只在地址仍匹配 DeepAI 预设时才带', () => {
  const deepai = presetForm(PRESETS.find((item) => item.id === 'deepai-account'))
  assert.deepEqual(
    headersForSave({ ...deepai, baseURL: 'https://api2.deepai.org/deepai_code' }),
    { 'api-key': '{{key}}', 'X-DeepAI-Code-Theos': '8' },
  )
  // 点过预设后又把地址改成别家：不能把 DeepAI 的 api-key 头写给新地址
  assert.equal(headersForSave({ ...deepai, baseURL: 'https://api.deepseek.com/v1' }), undefined)
  assert.equal(headersForSave({ ...EMPTY_FORM, headers: { 'x-a': '1' } }), undefined)
})

test('Magpie 预设：地址指向本机网关，自带非空 key', () => {
  const preset = PRESETS.find((item) => item.id === 'magpie')
  assert.ok(preset, '应该有 magpie 预设')
  const form = presetForm(preset)
  assert.equal(form.baseURL, 'http://127.0.0.1:3425/v1')
  assert.equal(form.apiKey, 'magpie')
  // 本地网关不校验 key，但「获取模型」按钮要求表单有值
  assert.equal(canFetchModels(form), true)
  // 端口不能被补成 /v1/v1
  assert.equal(normalizeBaseURL(form.baseURL), form.baseURL)
})

test('WorkBuddy 预设在界面现拼地址时仍能认出图标', () => {
  assert.equal(WORKBUDDY_PRESET.id, 'workbuddy')
  assert.equal(WORKBUDDY_PRESET.icon, 'workbuddy')
  // 地址留空是给界面按 origin 现拼的，别在预设里写死 127.0.0.1
  assert.equal(WORKBUDDY_PRESET.baseURL, '')
})

test('Gemini 网页版订阅预设：靠本机转发路径认，不写死端口', () => {
  assert.equal(GEMINI_WEB_PRESET.id, 'gemini-web')
  assert.equal(GEMINI_WEB_PRESET.icon, 'gemini')
  assert.equal(GEMINI_WEB_PRESET.baseURL, '')
  assert.equal(
    presetForBaseURL('http://127.0.0.1:17800/local/gemini/v1')?.id,
    'gemini-web',
  )
  assert.equal(
    presetForBaseURL('http://127.0.0.1:17800/u/abc/local/gemini/v1')?.id,
    'gemini-web',
  )
  // API Key 那条 Gemini 预设不能被本机转发抢走
  assert.equal(
    presetForBaseURL('https://generativelanguage.googleapis.com/v1beta/openai')?.id,
    'gemini-official',
  )
})

test('Antigravity 订阅预设：靠本机转发路径认，地址留空', () => {
  assert.equal(ANTIGRAVITY_PRESET.id, 'antigravity')
  assert.equal(ANTIGRAVITY_PRESET.icon, 'gemini')
  assert.equal(ANTIGRAVITY_PRESET.baseURL, '')
  assert.equal(
    presetForBaseURL('http://127.0.0.1:17800/local/antigravity/v1')?.id,
    'antigravity',
  )
  assert.equal(
    presetForBaseURL('http://127.0.0.1:17800/u/abc/local/antigravity/v1')?.id,
    'antigravity',
  )
})

test('toDraft 只取校验需要的四个字段', () => {
  const draft = toDraft({ ...EMPTY_FORM, ...FULL, models: OPTIONS, picked: ['a'] })
  assert.deepEqual(draft, FULL)
})
