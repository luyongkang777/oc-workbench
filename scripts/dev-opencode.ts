import type { ClientRequest } from 'node:http'

export type DevAuth = {
  target: string
  passThroughAuth?: boolean
  credential?: { name: 'authorization' | 'cookie'; value: string }
}

const PAIR_LINK = /http:\/\/(?:127\.0\.0\.1|localhost|\[::1?\]|0\.0\.0\.0):(\d+)\/auth\/connect\/([A-Za-z0-9_-]+)(?=\s|["',;]|$)/

/** 和外壳共用 OpenCode 的 JSON 配对协议。错误信息不带一次性链接或响应正文。 */
export async function redeemPair(output: string): Promise<DevAuth> {
  const match = PAIR_LINK.exec(output)
  if (!match) throw new Error('没有解析到本机配对链接')
  const [, port, code] = match
  const target = `http://127.0.0.1:${port}`
  const res = await fetch(`${target}/auth/connect/${code}`, {
    headers: { accept: 'application/json', 'cache-control': 'no-store' },
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  }).catch(() => { throw new Error('无法访问 OpenCode 配对接口') })
  if (res.status < 400) {
    const cookies = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') ?? '']
    const prefix = `opencode_session_${port}=`
    for (const header of cookies) {
      const cookie = header.split(';', 1)[0].trim()
      if (cookie.startsWith(prefix) && cookie.slice(prefix.length).trim()) {
        return { target, credential: { name: 'cookie', value: cookie } }
      }
    }
  }
  if (res.status !== 200) throw new Error(`OpenCode 配对失败（HTTP ${res.status}）`)
  const data = await res.json().catch(() => null)
  const token = typeof data?.token === 'string' ? data.token : data?.data?.token
  if (typeof token !== 'string' || !token.trim()) throw new Error('OpenCode 配对响应缺少有效的 token')
  const encoded = Buffer.from(`opencode:${token.trim()}`).toString('base64')
  return { target, credential: { name: 'authorization', value: `Basic ${encoded}` } }
}

/** HTTP、SSE 和 WebSocket 使用同一份服务端凭据，不转发浏览器自己的登录信息。 */
export function prepareProxyRequest(request: ClientRequest, auth: DevAuth) {
  for (const name of ['x-oc-token', 'origin', 'referer']) {
    request.removeHeader(name)
  }
  // 显式指定的测试上游可以沿用调用方自己的认证。自动配对失败时仍要隔离浏览器凭据。
  if (auth.passThroughAuth && !auth.credential) return
  request.removeHeader('authorization')
  request.removeHeader('cookie')
  if (auth.credential) request.setHeader(auth.credential.name, auth.credential.value)
}
