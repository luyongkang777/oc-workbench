// dev 的「拉上游模型列表」实现（对齐 shell/src/provider_models.rs）。

import { httpError } from './dev-local-provider-util.mjs'

const NET_TIMEOUT = 20_000

function tokenLimit(...values) {
  return values.map((value) => typeof value === 'number' || typeof value === 'string' ? Number(value) : 0)
    .find((value) => Number.isSafeInteger(value) && value > 0 && value <= 100_000_000) || 0
}

/** Gemini 原生模型清单（OpenAI 兼容清单不带上下文长度）。 */
const GEMINI_NATIVE_MODELS = 'https://generativelanguage.googleapis.com/v1beta/models'

export function isGeminiBase(baseURL) {
  return String(baseURL || '').toLowerCase().includes('generativelanguage.googleapis.com')
}

/**
 * 用 Gemini 原生 `/v1beta/models` 补上下文 / 输出上限，并排掉不能对话的模型。
 *
 * 与 `shell/src/provider_models_gemini.rs` 同口径：拿不到元数据或过滤后一个不剩时，
 * 保留原清单——不能因为上游异常把用户的模型清单清空。
 */
export function applyGeminiMetadata(models, payload) {
  const list = Array.isArray(payload?.models) ? payload.models : null
  if (!list) return models
  const byId = new Map()
  for (const item of list) {
    if (typeof item?.name === 'string') {
      byId.set(item.name, item)
      byId.set(item.name.replace(/^models\//, ''), item)
    }
    if (typeof item?.baseModelId === 'string') byId.set(item.baseModelId, item)
  }
  const kept = []
  for (const model of models) {
    const meta = byId.get(model.id)
    if (!meta) {
      kept.push(model)
      continue
    }
    const methods = meta.supportedGenerationMethods
    if (Array.isArray(methods) && methods.length > 0 && !methods.includes('generateContent')) {
      continue
    }
    const context = Number(meta.inputTokenLimit) || 0
    const output = Number(meta.outputTokenLimit) || 0
    const displayName = typeof meta.displayName === 'string' ? meta.displayName.trim() : ''
    kept.push({
      ...model,
      name: displayName || model.name,
      context: context > 0 ? context : model.context,
      output: output > 0 ? output : model.output,
    })
  }
  return kept.length > 0 ? kept : models
}

async function fetchGeminiNative(apiKey) {
  const res = await fetch(GEMINI_NATIVE_MODELS, {
    headers: { 'x-goog-api-key': apiKey, accept: 'application/json' },
    signal: AbortSignal.timeout(NET_TIMEOUT),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

export function pickModelOptions(payload) {
  const out = []
  const push = (item) => {
    if (typeof item === 'string') {
      const id = item.trim()
      if (id && !out.some((seen) => seen.id === id)) {
        out.push({ id, name: id, context: 0, output: 0, free: false, type: 'chat' })
      }
      return
    }
    const id = [item?.id, item?.name, item?.model].find((value) => typeof value === 'string' && value.trim())
    if (!id) return
    const key = id.trim()
    if (out.some((seen) => seen.id === key)) return
    const limit = item?.limit || {}
    const context = tokenLimit(limit.context, item?.context_length, item?.context_window,
      item?.context, item?.max_context_length, item?.max_model_len, item?.context_window_size,
      item?.inputTokenLimit, item?.max_input_tokens)
    const output = tokenLimit(limit.output, item?.max_output_tokens, item?.output,
      item?.outputTokenLimit, item?.max_completion_tokens, item?.top_provider?.max_completion_tokens)
    out.push({
      id: key,
      name: typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : key,
      context,
      output,
      free: isFreeModel(item),
      type: modelType(item),
    })
  }
  if (Array.isArray(payload)) {
    payload.forEach(push)
    return out
  }
  for (const field of ['data', 'models']) {
    if (Array.isArray(payload?.[field])) payload[field].forEach(push)
  }
  return out
}

/**
 * 上游是否声明这条模型免费（输入输出单价都是 0）。
 *
 * 与 `shell/src/provider_models.rs` 的 `is_free` 同口径：**没有 cost 字段一律不免费**，
 * 否则 DeepSeek / Command Code 这类不报价格的接口会被整份判成免费。
 */
function isFreeModel(item) {
  const cost = item?.cost
  if (!cost || typeof cost !== 'object') return false
  const priceOf = (node) => {
    if (node === undefined || node === null) return null
    if (typeof node === 'number') return node
    const price = node?.price
    return typeof price === 'number' ? price : null
  }
  const text = cost.text || {}
  const input = priceOf(text.input) ?? priceOf(cost.input)
  const output = priceOf(text.output) ?? priceOf(cost.output)
  return input === 0 && output === 0
}

/** 模型类型；没给按 chat 处理（多数 OpenAI 兼容接口不给这个字段）。 */
function modelType(item) {
  const text = typeof item?.type === 'string' ? item.type.trim().toLowerCase() : ''
  return text || 'chat'
}

/** 兼容旧名字（只取 id）。 */
export function pickModelIds(payload) {
  return pickModelOptions(payload).map((item) => item.id)
}

function legacyPickModelIds(payload) {
  // 旧实现，保留仅为减少 diff；实际调用点已改用 pickModelOptions
  const out = []
  const push = (item) => {
    if (typeof item === 'string') {
      const text = item.trim()
      if (text && !out.includes(text)) out.push(text)
      return
    }
    for (const field of ['id', 'name', 'model']) {
      const text = item?.[field]
      if (typeof text === 'string' && text.trim()) {
        if (!out.includes(text.trim())) out.push(text.trim())
        return
      }
    }
  }
  if (Array.isArray(payload)) {
    payload.forEach(push)
    return out
  }
  for (const field of ['data', 'models']) {
    if (Array.isArray(payload?.[field])) payload[field].forEach(push)
  }
  return out
}

export async function fetchModels(baseURL, apiKey) {
  const url = `${String(baseURL).replace(/\/+$/, '')}/models`
  let res
  try {
    res = await fetch(url, {
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      signal: AbortSignal.timeout(NET_TIMEOUT),
    })
  } catch (err) {
    throw httpError(502, `连不上 ${url}：${err.message}`)
  }
  const text = await res.text()
  if (!res.ok) {
    let detail = ''
    try {
      const body = JSON.parse(text)
      detail = body?.error?.message || body?.error?.detail || body?.message || ''
    } catch {
      detail = text.slice(0, 120)
    }
    throw httpError(502, detail ? `上游返回 HTTP ${res.status}：${detail}` : `上游返回 HTTP ${res.status}`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw httpError(502, `上游返回的不是 JSON：${text.slice(0, 120)}`)
  }
  const models = pickModelOptions(parsed)
  if (models.length === 0) throw httpError(502, '上游没有返回任何模型（响应里找不到 id / data / models）')
  if (!isGeminiBase(baseURL)) return models
  // Gemini 的 OpenAI 清单没有上下文长度：再读一次原生接口补全。
  // 原生接口失败（key 权限、网络）时保留 OpenAI 清单，不阻断「获取模型」。
  try {
    return applyGeminiMetadata(models, await fetchGeminiNative(apiKey))
  } catch {
    return models
  }
}

export function isMasked(key) {
  const text = String(key ?? '').trim()
  return text.length > 0 && (text.includes('…') || [...text].every((c) => c === '*'))
}
