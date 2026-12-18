/** 仅迁移早期工作台写错的 DeepAI Haiku 上限，不覆盖其它渠道或用户自定义值。 */
export function migrateProviderLimits<T extends { id: string; context?: number; output?: number }>(
  baseURL: string,
  models: T[],
): T[] {
  let url: URL
  try { url = new URL(baseURL) } catch { return models }
  if (!['api2.deepai.org', 'api.deepai.org'].includes(url.hostname)
    || url.pathname.replace(/\/+$/, '') !== '/deepai_code') return models
  return models.map((model) => {
    if (model.id !== 'claude-haiku-5-5' || model.context !== 320_000 || model.output !== 131_072) {
      return model
    }
    return { ...model, context: 95_000, output: 64_000 }
  })
}
