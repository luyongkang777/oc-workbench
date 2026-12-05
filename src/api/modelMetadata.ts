import type { ModelOption } from './providerFormat.ts'
import fallback from './modelMetadataFallback.json' with { type: 'json' }

type Catalog = Record<string, {
  api?: string
  models?: Record<string, { id?: string; limit?: { context?: number; output?: number } }>
}>

const CACHE_KEY = 'workbench-model-metadata-v1'
const CACHE_AGE = 24 * 60 * 60 * 1000
let pending: Promise<Catalog> | undefined

/** 只接受明确的正整数，拒绝负数、无穷和含糊的“128k”。 */
export function positiveLimit(value: unknown): number {
  if (typeof value !== 'number' && typeof value !== 'string') return 0
  const number = Number(value)
  return Number.isSafeInteger(number) && number > 0 && number <= 100_000_000 ? number : 0
}

function host(value: string): string {
  try { return new URL(value).hostname.toLowerCase() } catch { return '' }
}

/** 精确型号匹配；相同型号跨渠道数值有歧义时不猜测。 */
export function applyCatalogMetadata(models: ModelOption[], baseURL: string, catalog: Catalog): ModelOption[] {
  const providers = Object.values(catalog).filter((p) => p && typeof p === 'object' && p.models)
  const official = providers.filter((p) => host(p.api || '') === host(baseURL) && host(baseURL))
  const pool = official.length ? official : providers
  return models.map((model) => {
    const matches = pool.flatMap((provider) => Object.entries(provider.models || {})
      .filter(([key, value]) => key.toLowerCase() === model.id.toLowerCase() || value?.id?.toLowerCase() === model.id.toLowerCase())
      .map(([, value]) => value))
    const agreed = (field: 'context' | 'output') => {
      const values = new Set(matches.map((m) => positiveLimit(m?.limit?.[field])).filter(Boolean))
      return values.size === 1 ? [...values][0] : 0
    }
    const context = positiveLimit(model.context)
    const output = positiveLimit(model.output)
    const catalogContext = context ? 0 : agreed('context')
    const catalogOutput = output ? 0 : agreed('output')
    return {
      ...model,
      context: context || catalogContext,
      output: output || catalogOutput,
      contextSource: context ? 'api' : catalogContext ? 'catalog' : undefined,
      outputSource: output ? 'api' : catalogOutput ? 'catalog' : undefined,
    }
  })
}

async function loadCatalog(): Promise<Catalog> {
  let cached: { time: number; data: Catalog } | undefined
  try {
    cached = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null') || undefined
    if (cached?.data && Date.now() - cached.time < CACHE_AGE) return cached.data
  } catch { /* 浏览器禁用存储时仍可联网读取 */ }
  try {
    // 公共目录请求不携带用户的地址、密钥和模型清单。
    const response = await fetch('https://models.dev/api.json', { signal: AbortSignal.timeout(4_000), credentials: 'omit' })
    if (!response.ok) throw new Error('模型目录暂不可用')
    const data: Catalog = await response.json()
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Object.values(data).some((p) => p?.models)) {
      throw new Error('模型目录格式错误')
    }
    try { localStorage.setItem(CACHE_KEY, JSON.stringify({ time: Date.now(), data })) } catch { /* 存储已满不影响获取 */ }
    return data
  } catch {
    return cached?.data && typeof cached.data === 'object' ? cached.data : fallback
  }
}

export async function enrichModelMetadata(models: ModelOption[], baseURL: string): Promise<ModelOption[]> {
  if (models.every((m) => positiveLimit(m.context) && positiveLimit(m.output))) {
    return applyCatalogMetadata(models, baseURL, {})
  }
  if (!pending) pending = loadCatalog().finally(() => { pending = undefined })
  return applyCatalogMetadata(models, baseURL, await pending)
}
