// dev 的 Gemini 网页版通道（对齐 shell/src/gemini_*）。
//
// dev 没有外壳的登录窗口，所以只提供「导入 Cookie」：把
// `__Secure-1PSID=...; __Secure-1PSIDTS=...` 粘进来即可。
// 聊天协议与 Rust 侧同一套：抓页面 SNlM0e/bl → POST StreamGenerate → 解析 wrb.fr。

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

import { httpError, readBody, sendJson } from './dev-local-provider-util.mjs'

const PAGE_URL = 'https://gemini.google.com/app'
const STREAM_URL =
  'https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate'
const BL_FALLBACK = 'boq_assistant-bard-web-server_20260716.08_p0'
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const NET_TIMEOUT = 30_000
const CONTEXT = 1_048_576
const OUTPUT = 65_536

const MODELS = [
  { id: 'gemini-web-flash', name: 'Flash', desc: '日常快答（网页端 FAST）', mode: 1, think: 4 },
  { id: 'gemini-web-thinking', name: 'Thinking', desc: '深度思考（网页端 THINKING）', mode: 2, think: 0 },
  { id: 'gemini-web-pro', name: 'Pro', desc: 'Pro 档位（订阅账号才会真正路由）', mode: 3, think: 4 },
  { id: 'gemini-web-auto', name: 'Auto', desc: '由网页端自动选档', mode: 4, think: 4 },
  { id: 'gemini-web-dynamic', name: '动态思考', desc: '按难度自动调整思考深度', mode: 5, think: 0 },
  { id: 'gemini-web-flash-lite', name: 'Flash Lite', desc: '最轻量的快答档', mode: 6, think: 4 },
]

function dir() {
  return path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'oc-workbench')
}

function authPath() {
  return path.join(dir(), 'gemini-web.json')
}

function settingsPath() {
  return path.join(dir(), 'settings.json')
}

function loadAuth() {
  try {
    const value = JSON.parse(readFileSync(authPath(), 'utf8'))
    return {
      cookie: String(value.cookie || ''),
      psid: String(value.psid || ''),
      psidts: String(value.psidts || ''),
      savedAt: Number(value.savedAt || 0),
    }
  } catch {
    return { cookie: '', psid: '', psidts: '', savedAt: 0 }
  }
}

function saveAuth(auth) {
  mkdirSync(dir(), { recursive: true })
  writeFileSync(authPath(), JSON.stringify(auth), { encoding: 'utf8', mode: 0o600 })
}

function localKey() {
  mkdirSync(dir(), { recursive: true })
  let map = {}
  try {
    map = JSON.parse(readFileSync(settingsPath(), 'utf8'))
  } catch {
    map = {}
  }
  if (map.geminiKey) return String(map.geminiKey)
  map.geminiKey = `gem-${randomBytes(24).toString('hex')}`
  writeFileSync(settingsPath(), JSON.stringify(map), 'utf8')
  return map.geminiKey
}

function statusValue() {
  const auth = loadAuth()
  return {
    ok: true,
    configured: Boolean(auth.psid && auth.cookie),
    savedAt: auth.savedAt,
    path: '/local/gemini/v1',
    apiKey: localKey(),
    models: MODELS.length,
    shell: false,
  }
}

function findModel(id) {
  return MODELS.find((model) => model.id === id) || MODELS[0]
}

function flatten(messages, tools) {
  const parts = []
  const block = toolsBlock(tools)
  if (block) parts.push(block)
  for (const message of messages || []) {
    const role = message?.role || 'user'
    const content = message?.content
    let text = ''
    if (typeof content === 'string') text = content
    else if (Array.isArray(content)) {
      text = content
        .map((part) => {
          if (['text', 'input_text', 'output_text'].includes(part?.type)) return part.text || ''
          if (['image_url', 'input_image', 'image'].includes(part?.type)) return '[Image attached]'
          return ''
        })
        .filter(Boolean)
        .join(' ')
    }
    if (role === 'system') parts.push(`[System instruction]: ${text}`)
    else if (role === 'assistant') {
      let line = `[Assistant]: ${text}`
      for (const call of message?.tool_calls || []) {
        const name = call?.function?.name
        if (!name) continue
        let args = call.function.arguments
        if (typeof args === 'string') {
          try {
            args = JSON.parse(args)
          } catch {
            /* 保持原字符串 */
          }
        }
        line += `\n\`\`\`tool_call\n${JSON.stringify({ name, arguments: args })}\n\`\`\``
      }
      parts.push(line)
    } else if (role === 'tool') {
      parts.push(`[Tool result for ${message?.name || ''} (${message?.tool_call_id || ''})]: ${text}`)
    } else parts.push(text)
  }
  return parts.filter((part) => part.trim()).join('\n\n')
}

function toolsBlock(tools) {
  if (!Array.isArray(tools)) return ''
  const defs = []
  for (const tool of tools) {
    const fn = tool?.function || tool
    if (!fn?.name) continue
    defs.push({
      name: fn.name,
      description: fn.description || '',
      parameters: fn.parameters || {},
    })
  }
  if (defs.length === 0) return ''
  let body = JSON.stringify(defs, null, 2)
  if (body.length > 30_000) {
    body = JSON.stringify(
      defs.map((def) => ({ name: def.name, description: def.description })),
      null,
      2,
    )
  }
  return (
    '[System instruction]: This is an API session. You have NO built-in tools ' +
    '(no web search, no weather cards, no image cards). To call a tool, output exactly ' +
    'one fenced block and nothing else:\n' +
    '```tool_call\n{"name": "func_name", "arguments": {...}}\n```\n' +
    'Only use tool_call blocks when a tool is needed. Do not answer from memory when ' +
    'a tool can provide the answer.\n\nAvailable tools:\n' +
    body
  )
}

function parseToolCalls(text) {
  const mark = '```tool_call'
  const calls = []
  let cleaned = ''
  let rest = text
  while (true) {
    const start = rest.indexOf(mark)
    if (start < 0) break
    cleaned += rest.slice(0, start)
    const after = rest.slice(start + mark.length)
    const end = after.indexOf('```')
    if (end < 0) {
      cleaned += rest.slice(start)
      return { content: cleaned.trim(), calls }
    }
    const block = after.slice(0, end).trim()
    const original = rest.slice(start, start + mark.length + end + 3)
    try {
      const value = JSON.parse(block)
      if (value?.name) {
        let args = value.arguments ?? {}
        if (typeof args !== 'string') args = JSON.stringify(args)
        calls.push({
          id: `call_${randomBytes(4).toString('hex')}`,
          type: 'function',
          function: { name: value.name, arguments: args },
        })
      }
    } catch {
      cleaned += original
    }
    rest = rest.slice(start + mark.length + end + 3)
  }
  cleaned += rest
  return { content: cleaned.trim(), calls }
}

let pageCache = { at: 0, info: null }

function invalidatePage() {
  pageCache = { at: 0, info: null }
}

async function pageInfo(auth) {
  if (pageCache.info && Date.now() - pageCache.at < 600_000) return pageCache.info
  const res = await fetch(PAGE_URL, {
    headers: { cookie: auth.cookie || '', 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
    redirect: 'follow',
    signal: AbortSignal.timeout(NET_TIMEOUT),
  })
  if (res.url.includes('accounts.google.com')) throw new Error('Gemini 登录已过期，请重新登录')
  const html = await res.text()
  const at = /"SNlM0e":"([^"]+)"/.exec(html)?.[1] || ''
  const bl = /(boq_assistant-bard-web-server_[0-9.]+_p[0-9]+)/.exec(html)?.[1] || BL_FALLBACK
  const info = { at, bl }
  pageCache = { at: Date.now(), info }
  return info
}

function innerPayload(prompt, model) {
  const inner = new Array(80).fill(null)
  inner[0] = [prompt, 0, null, null, null, null, 0]
  inner[1] = ['en']
  inner[2] = ['', '', '', null, null, null, null, null, null, '']
  inner[6] = [0]
  inner[7] = 1
  inner[10] = 1
  inner[11] = 0
  inner[17] = [[model.think]]
  inner[18] = 0
  inner[27] = 1
  inner[30] = [4]
  inner[41] = [2]
  inner[53] = 0
  inner[59] = crypto.randomUUID()
  inner[61] = []
  inner[68] = 1
  inner[79] = model.mode
  return inner
}

function parseLine(line) {
  if (!line.includes('"wrb.fr"') || line.length < 200) return null
  try {
    const outer = JSON.parse(line)
    const innerText = outer?.[0]?.[2]
    if (!innerText || innerText.length < 50) return null
    const inner = JSON.parse(innerText)
    const parts = inner?.[4]
    if (!Array.isArray(parts)) return null
    const texts = []
    for (const part of parts) {
      const list = part?.[1]
      if (!Array.isArray(list)) continue
      for (const item of list) if (typeof item === 'string' && item) texts.push(item)
    }
    return texts.pop() || null
  } catch {
    return null
  }
}

function bardError(text) {
  const match = /BardErrorInfo\s*\[(\d+)\]/.exec(text)
  return match ? match[1] : ''
}

async function chat(auth, model, prompt) {
  let lastError = ''
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const info = await pageInfo(auth)
    const url = `${STREAM_URL}?bl=${encodeURIComponent(info.bl)}&hl=en&_reqid=${Date.now() % 1_000_000}&rt=c`
    const form = new URLSearchParams()
    form.set('f.req', JSON.stringify([null, JSON.stringify(innerPayload(prompt, model))]))
    if (info.at) form.set('at', info.at)
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        cookie: auth.cookie || '',
        'user-agent': UA,
        origin: 'https://gemini.google.com',
        referer: 'https://gemini.google.com/app',
        'x-same-domain': '1',
        accept: '*/*',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(120_000),
    })
    const raw = await res.text()
    if (!res.ok) {
      lastError = `Gemini 返回 HTTP ${res.status}`
      if (res.status === 405 && attempt === 0) {
        invalidatePage()
        continue
      }
      throw new Error(lastError)
    }
    const code = bardError(raw)
    if (code) throw new Error(`Gemini 拒绝了这次请求（BardErrorInfo [${code}]），可能需要重新登录`)
    let final = ''
    for (const line of raw.split('\n')) {
      const text = parseLine(line)
      if (text) final = text
    }
    if (!final.trim()) throw new Error('Gemini 没有返回文本（可能被安全策略拦截或需要重新登录）')
    return final
  }
  throw new Error(lastError || 'Gemini 请求失败')
}

function sseBody(model, prompt, text) {
  const id = `chatcmpl-${randomBytes(6).toString('hex')}`
  const created = Math.floor(Date.now() / 1000)
  const events = []
  const push = (value) => events.push(`data: ${JSON.stringify(value)}\n\n`)
  push({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
  })
  const chars = [...text]
  for (let index = 0; index < chars.length; index += 400) {
    push({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta: { content: chars.slice(index, index + 400).join('') }, finish_reason: null }],
    })
  }
  push({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
  events.push('data: [DONE]\n\n')
  return events.join('')
}

function sseToolBody(model, prompt, content, calls) {
  const id = `chatcmpl-${randomBytes(6).toString('hex')}`
  const created = Math.floor(Date.now() / 1000)
  const events = []
  const push = (value) => events.push(`data: ${JSON.stringify(value)}\n\n`)
  push({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
  })
  if (content) {
    const chars = [...content]
    for (let index = 0; index < chars.length; index += 400) {
      push({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: { content: chars.slice(index, index + 400).join('') }, finish_reason: null }],
      })
    }
  }
  push({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta: { tool_calls: calls.map((call, index) => ({ index, ...call })) },
        finish_reason: null,
      },
    ],
  })
  push({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    usage: {
      prompt_tokens: estimate(prompt),
      completion_tokens: estimate(content),
      total_tokens: estimate(prompt) + estimate(content),
    },
  })
  events.push('data: [DONE]\n\n')
  return events.join('')
}

function estimate(text) {
  return Math.ceil([...String(text)].length / 4)
}

function authorized(req) {
  return req.headers.authorization === `Bearer ${localKey()}`
}

async function handleModels(req, res) {
  if (!authorized(req)) return sendJson(res, 401, { error: { message: 'Gemini 本地转发密钥不对' } })
  sendJson(res, 200, {
    object: 'list',
    data: MODELS.map((model) => ({
      id: model.id,
      object: 'model',
      created: 1_700_000_000,
      owned_by: 'google',
      name: model.name,
      description: model.desc,
      context: CONTEXT,
      output: OUTPUT,
    })),
  })
}

async function handleChat(req, res) {
  if (!authorized(req)) return sendJson(res, 401, { error: { message: 'Gemini 本地转发密钥不对' } })
  const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
  const prompt = flatten(body.messages, body.tools)
  if (!prompt.trim()) return sendJson(res, 400, { error: { message: '消息里没有可发送的文本' } })
  const requested = String(body.model || '').trim()
  const model = findModel(requested)
  const modelId = requested || model.id
  const auth = loadAuth()
  let text
  try {
    text = await chat(auth, model, prompt)
  } catch (err) {
    return sendJson(res, 502, { error: { message: err.message || String(err), type: 'upstream_error' } })
  }
  const parsed = parseToolCalls(text)
  const hasTools = parsed.calls.length > 0
  if (body.stream) {
    res.statusCode = 200
    res.setHeader('content-type', 'text/event-stream; charset=utf-8')
    res.setHeader('cache-control', 'no-cache, no-transform')
    res.end(
      hasTools
        ? sseToolBody(modelId, prompt, parsed.content, parsed.calls)
        : sseBody(modelId, prompt, parsed.content),
    )
    return
  }
  const message = hasTools
    ? {
        role: 'assistant',
        content: parsed.content || null,
        tool_calls: parsed.calls,
      }
    : { role: 'assistant', content: parsed.content }
  sendJson(res, 200, {
    id: `chatcmpl-${randomBytes(6).toString('hex')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: modelId,
    choices: [
      {
        index: 0,
        message,
        finish_reason: hasTools ? 'tool_calls' : 'stop',
      },
    ],
    usage: {
      prompt_tokens: estimate(prompt),
      completion_tokens: estimate(parsed.content),
      total_tokens: estimate(prompt) + estimate(parsed.content),
    },
  })
}

async function route(req, res) {
  const pathname = (req.url || '').split('?')[0]
  if (pathname === '/local/gemini/status') return sendJson(res, 200, statusValue())
  if (pathname === '/local/gemini/login/open') {
    return sendJson(res, 200, {
      ok: true,
      shell: false,
      error: 'dev 模式没有内置登录窗口，请在下方导入 Cookie',
    })
  }
  if (pathname === '/local/gemini/login/cookies') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    let cookie = String(body.cookie || '').trim()
    let psid = String(body.psid || '').trim()
    let psidts = String(body.psidts || '').trim()
    for (const part of cookie.split(';')) {
      const [name, value] = part.split('=')
      if (name?.trim() === '__Secure-1PSID') psid = (value || '').trim()
      if (name?.trim() === '__Secure-1PSIDTS') psidts = (value || '').trim()
    }
    if (!psid) return sendJson(res, 400, { error: 'Cookie 里没有 __Secure-1PSID' })
    if (!cookie) cookie = `__Secure-1PSID=${psid}${psidts ? `; __Secure-1PSIDTS=${psidts}` : ''}`
    saveAuth({ cookie, psid, psidts, savedAt: Date.now() })
    invalidatePage()
    return sendJson(res, 200, statusValue())
  }
  if (pathname === '/local/gemini/logout') {
    rmSync(authPath(), { force: true })
    invalidatePage()
    return sendJson(res, 200, statusValue())
  }
  if (pathname === '/local/gemini/v1/models') return handleModels(req, res)
  if (pathname === '/local/gemini/v1/chat/completions') return handleChat(req, res)
  throw httpError(404, '未知的 Gemini 接口')
}

export function localGeminiPlugin() {
  return {
    name: 'oc-workbench-local-gemini',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url || !req.url.startsWith('/local/gemini')) {
          next()
          return
        }
        route(req, res).catch((err) => {
          sendJson(res, err.status || 500, { error: err.message || String(err) })
        })
      })
    },
  }
}
