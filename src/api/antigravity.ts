import { localRequest } from './client'

/**
 * Antigravity 订阅（`/local/antigravity/*`）。
 *
 * 登录由 Antigravity 自己做；工作台只读 macOS 钥匙串里的登录态、按需刷新，
 * 再把 Code Assist 接口转成 OpenAI 兼容端点。响应里不包含令牌。
 */

export type AntigravityStatus = {
  ok: boolean
  configured: boolean
  /** Google AI Pro / Ultra 等套餐名 */
  tier: string
  project: string
  /** 0~1；拿不到为 null */
  remaining: number | null
  /** 最近的重置时间（ISO 字符串） */
  reset: string
  /** 可用 Gemini 模型数 */
  models: number
  /** 填进 provider 表单的路径 */
  path: string
  /** 本地转发密钥 */
  apiKey: string
  error: string
}

export function getAntigravityStatus(): Promise<AntigravityStatus> {
  return localRequest<AntigravityStatus>('/local/antigravity/status', undefined, 30_000)
}
