import { localRequest } from './client'

/**
 * Gemini 网页版订阅（`/local/gemini/*`）。
 *
 * 登录由工作台自己做：外壳开一个独立登录窗口，用户登录 Google 后从
 * WKHTTPCookieStore / WebView2 CookieManager 读 HttpOnly Cookie，只落本机文件。
 * 这里只拿「有没有登录、转发路径、本机密钥」，永远不回明文 Cookie。
 */

export type GeminiStatus = {
  ok: boolean
  configured: boolean
  /** 登录态保存时间（毫秒时间戳，0 = 未登录） */
  savedAt: number
  /** 填进 provider 表单的路径（前缀 + 端口由前端按当前 origin 拼） */
  path: string
  /** 本地转发用密钥（opencode 直接用它连本地端口） */
  apiKey: string
  /** 可选档位数量 */
  models: number
  /** 当前是不是桌面外壳；dev 为 false（没有登录窗口） */
  shell: boolean
}

export type GeminiLoginOpen = {
  ok: boolean
  shell: boolean
  error?: string
}

export function getGeminiStatus(): Promise<GeminiStatus> {
  return localRequest<GeminiStatus>('/local/gemini/status')
}

export function openGeminiLogin(): Promise<GeminiLoginOpen> {
  return localRequest<GeminiLoginOpen>('/local/gemini/login/open', undefined, 20_000, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
}

export function captureGeminiLogin(): Promise<{ ok: boolean; pending?: boolean }> {
  return localRequest('/local/gemini/login/capture', undefined, 20_000, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
}

/** dev / 兜底：手动导入 `__Secure-1PSID=...; __Secure-1PSIDTS=...`。 */
export function importGeminiCookies(cookie: string): Promise<GeminiStatus> {
  return localRequest<GeminiStatus>('/local/gemini/login/cookies', undefined, 20_000, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cookie }),
  })
}

export function logoutGemini(): Promise<GeminiStatus> {
  return localRequest<GeminiStatus>('/local/gemini/logout', undefined, 20_000, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
}
