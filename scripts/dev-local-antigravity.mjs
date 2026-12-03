// dev 的 Antigravity 订阅通道（对齐 shell/src/antigravity_*）。
//
// 登录态从 macOS 钥匙串读（service=gemini, account=antigravity），
// 刷新后落本机 token 文件；聊天走 Code Assist 的 daily 端点。

import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { readBody, sendJson } from './dev-local-provider-util.mjs'

const HOST = 'https://daily-cloudcode-pa.googleapis.com'
const UA =
  'antigravity/cli/1.5.22 (aidev_client; os_type=darwin; arch=arm64; cl=1034017464; auth_method=consumer)'
const CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com'
// 不在仓库里保存 OAuth client secret；运行时从环境变量读取。
const CLIENT_SECRET = process.env.OC_ANTIGRAVITY_CLIENT_SECRET || ''
const KEYRING_PREFIX = 'go-keyring-base64:'
const CONTEXT = 1_048_576
const OUTPUT = 262_144
const FALLBACK_MODELS = [
  ['gemini-4-neon-high', 'Gemini 4 Neon (High)'],
  ['gemini-4-neon-medium', 'Gemini 4 Neon (Medium)'],
  ['gemini-4-neon-low', 'Gemini 4 Neon (Low)'],
  ['gemini-4-carbon-high', 'Gemini 4 Carbon (High)'],
  ['gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)'],
  ['gemini-4-carbon-low', 'Gemini 4 Carbon (Low)'],
  ['gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'],
  ['gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Medium)'],
  ['gemini-4-hydrogen-low', 'Gemini 4 Hydrogen (Low)'],
]

const thoughtSignatures = new Map()

function dir() {
  return path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'oc-workbench')
}

function tokenPath() {
  return path.join(dir(), 'antigravity-token.json')
}

function settingsPath() {
  return path.join(dir(), 'settings.json')
}

function localKey() {
  mkdirSync(dir(), { recursive: true })
  let map = {}
  try {
    map = JSON.parse(readFileSync(settingsPath(), 'utf8'))
  } catch {
    map = {}
  }
  if (map.antigravityKey) return String(map.antigravityKey)
  map.antigravityKey = `ag-${randomBytes(24).toString('hex')}`
  writeFileSync(settingsPath(), JSON.stringify(map), 'utf8')
  return map.antigravityKey
}

function saveToken(token) {
  mkdirSync(dir(), { recursive: true })
  writeFileSync(tokenPath(), JSON.stringify(token), { encoding: 'utf8', mode: 0o600 })
}

function loadLocalToken() {
  try {
    const value = JSON.parse(readFileSync(tokenPath(), 'utf8'))
    if (!value.access) return null
    return {
      access: String(value.access),
      refresh: String(value.refresh || ''),
      expiry: Number(value.expiry || 0),
    }
  } catch {
    return null
  }
}

function readKeychain() {
  const raw = execFileSync('security', ['find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w'], {
    encoding: 'utf8',
  }).trim()
  const body = raw.startsWith(KEYRING_PREFIX) ? raw.slice(KEYRING_PREFIX.length) : raw
  const value = JSON.parse(Buffer.from(body, 'base64').toString('utf8'))
  const token = value.token || value
  return {
    access: String(token.access_token || ''),
    refresh: String(token.refresh_token || ''),
    expiry: token.expiry ? Date.parse(token.expiry) : 0,
  }
}

async function refreshToken(token) {
  if (!CLIENT_SECRET) {
    throw new Error('未设置 OC_ANTIGRAVITY_CLIENT_SECRET，无法刷新 Antigravity 登录态')
  }
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: token.refresh,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    }),
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new Error(`刷新 Antigravity 登录态失败（HTTP ${res.status}）`)
  const value = await res.json()
  if (!value.access_token) throw new Error('刷新响应里没有 access_token')
  const next = {
    access: value.access_token,
    refresh: value.refresh_token || token.refresh,
    expiry: Date.now() + Number(value.expires_in || 3600) * 1000,
  }
  saveToken(next)
  return next
}

async function ensureToken() {
  const local = loadLocalToken()
  if (local && (local.expiry === 0 || local.expiry > Date.now() + 60_000)) return local
  if (local) {
    try {
      return await refreshToken(local)
    } catch {
      return refreshToken(readKeychain())
    }
  }
  const fresh = readKeychain()
  if (fresh.expiry === 0 || fresh.expiry > Date.now() + 60_000) {
    saveToken(fresh)
    return fresh
  }
  return refreshToken(fresh)
}

let projectCache = { at: 0, value: null }

async function project() {
  if (projectCache.value && Date.now() - projectCache.at < 600_000) return projectCache.value
  const token = await ensureToken()
  const res = await fetch(`${HOST}/v1internal:loadCodeAssist`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token.access}`, 'user-agent': UA, 'content-type': 'application/json' },
    body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } }),
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new Error(`读取 Antigravity 订阅信息失败（HTTP ${res.status}）`)
  const value = await res.json()
  const projectId =
    (typeof value.cloudaicompanionProject === 'string' && value.cloudaicompanionProject) ||
    value.cloudaicompanionProject?.id ||
    'aicode-consumers'
  const tier = value.paidTier?.name || value.currentTier?.name || 'Antigravity'
  projectCache = { at: Date.now(), value: { id: projectId, tier } }
  return projectCache.value
}

let modelsCache = { at: 0, value: null }

async function fetchModels() {
  if (modelsCache.value && Date.now() - modelsCache.at < 300_000) return modelsCache.value
  const token = await ensureToken()
  const res = await fetch(`${HOST}/v1internal:fetchAvailableModels`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token.access}`, 'user-agent': UA, 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(60_000),
  })
  if (!res.ok) throw new Error(`读取 Antigravity 模型失败（HTTP ${res.status}）`)
  const value = await res.json()
  const models = []
  for (const [id, info] of Object.entries(value.models || {})) {
    if (info?.apiProvider !== 'API_PROVIDER_GOOGLE_GEMINI') continue
    models.push({
      id,
      name: String(info.displayName || id),
      context: Number(info.maxTokens) || CONTEXT,
      output: Number(info.maxOutputTokens) || OUTPUT,
      remaining: info.quotaInfo?.remainingFraction ?? null,
      reset: String(info.quotaInfo?.resetTime || ''),
    })
  }
  if (models.length === 0) throw new Error('Antigravity 没有返回 Gemini 模型')
  models.sort((left, right) => left.name.localeCompare(right.name))
  const defaultId = value.defaultAgentModelId
  if (defaultId) {
    const index = models.findIndex((model) => model.id === defaultId)
    if (index > 0) models.unshift(models.splice(index, 1)[0])
  }
  modelsCache = { at: Date.now(), value: models }
  return models
}

export async function antigravityQuota() {
  const models = await modelsOrFallback()
  let remaining = null
  let reset = ''
  for (const model of models) {
    if (model.remaining === null || model.remaining === undefined) continue
    if (remaining === null || model.remaining < remaining) {
      remaining = model.remaining
      reset = model.reset
    }
  }
  return { remaining, reset }
}

async function modelsOrFallback() {
  try {
    return await fetchModels()
  } catch {
    return FALLBACK_MODELS.map(([id, name]) => ({
      id,
      name,
      context: CONTEXT,
      output: OUTPUT,
      remaining: null,
      reset: '',
    }))
  }
}

function findModel(models, id) {
  return (
    models.find((model) => model.id === id) ||
    models.find((model) => model.id.replace('-tiered-', '-') === id) ||
    models[0]
  )
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => (['text', 'input_text', 'output_text'].includes(part?.type) ? part.text || '' : ''))
    .filter(Boolean)
    .join('\n')
}

function contentParts(content) {
  if (typeof content === 'string') return content ? [{ text: content }] : []
  if (!Array.isArray(content)) return []
  const parts = []
  for (const part of content) {
    if (['text', 'input_text', 'output_text'].includes(part?.type) && part.text) {
      parts.push({ text: part.text })
    } else if (['image_url', 'input_image', 'image'].includes(part?.type)) {
      const url = part?.image_url?.url || part?.image_url || part?.url || ''
      const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(String(url))
      if (match && match[2]) {
        parts.push({ inlineData: { mimeType: match[1] || 'image/png', data: match[3] } })
      } else {
        parts.push({ text: '[Image omitted: only data: URLs are supported]' })
      }
    }
  }
  return parts
}

function toGeminiSchema(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const out = {}
  let nullable = false
  if (value.type !== undefined) {
    if (typeof value.type === 'string') out.type = value.type.toUpperCase()
    else if (Array.isArray(value.type)) {
      const kind = value.type.find((item) => typeof item === 'string' && item.toLowerCase() !== 'null')
      nullable = value.type.some((item) => String(item).toLowerCase() === 'null')
      if (kind) out.type = kind.toUpperCase()
    }
  }
  if (nullable) out.nullable = true
  for (const key of ['description', 'minItems', 'maxItems', 'minProperties', 'maxProperties', 'minLength', 'maxLength', 'pattern']) {
    if (value[key] !== undefined) out[key] = value[key]
  }
  if (Array.isArray(value.enum)) out.enum = value.enum.map((item) => (typeof item === 'string' ? item : String(item)))
  if (value.properties && typeof value.properties === 'object') {
    out.properties = Object.fromEntries(
      Object.entries(value.properties).map(([name, schema]) => [name, toGeminiSchema(schema)]),
    )
    if (!out.type) out.type = 'OBJECT'
  }
  if (value.items) {
    const items = Array.isArray(value.items) ? value.items[0] : value.items
    if (items) {
      out.items = toGeminiSchema(items)
      if (!out.type) out.type = 'ARRAY'
    }
  }
  if (Array.isArray(value.required)) {
    const required = value.required.filter((item) => typeof item === 'string')
    if (required.length) out.required = required
  }
  if (Array.isArray(value.anyOf)) {
    const anyOf = value.anyOf.map(toGeminiSchema)
    if (anyOf.length) out.anyOf = anyOf
  }
  return out
}

function toolDeclarations(tools) {
  if (!Array.isArray(tools)) return null
  const out = []
  for (const tool of tools) {
    const fn = tool?.function || tool
    if (!fn?.name) continue
    out.push({
      name: fn.name,
      description: fn.description || '',
      parameters: toGeminiSchema(fn.parameters || { type: 'OBJECT', properties: {} }),
    })
  }
  return out.length ? out : null
}

function buildRequest(messages, tools, params) {
  const contents = []
  const system = []
  const callNames = new Map()
  const push = (role, parts) => {
    if (!parts.length) return
    const last = contents[contents.length - 1]
    if (last && last.role === role) last.parts.push(...parts)
    else contents.push({ role, parts })
  }
  for (const message of messages || []) {
    const role = message?.role || 'user'
    const content = message?.content
    if (role === 'system') {
      const text = contentText(content)
      if (text.trim()) system.push({ text })
    } else if (role === 'assistant') {
      const parts = []
      const text = contentText(content)
      if (text) parts.push({ text })
      for (const call of message?.tool_calls || []) {
        const fn = call?.function
        if (!fn?.name) continue
        if (call.id) callNames.set(call.id, fn.name)
        let args = fn.arguments ?? {}
        if (typeof args === 'string') {
          try {
            args = JSON.parse(args)
          } catch {
            /* 保持字符串 */
          }
        }
        const argsText = JSON.stringify(args)
        const signature =
          thoughtSignatures.get(call.id) || thoughtSignatures.get(`${fn.name}:${argsText}`)
        const part = { functionCall: { name: fn.name, args } }
        if (signature) part.thoughtSignature = signature
        parts.push(part)
      }
      push('model', parts)
    } else if (role === 'tool') {
      const name = message?.name || callNames.get(message?.tool_call_id) || ''
      if (name) push('user', [{ functionResponse: { name, response: { result: contentText(content) } } }])
    } else {
      push('user', contentParts(content))
    }
  }
  const request = { contents }
  if (system.length) request.systemInstruction = { parts: system }
  const declarations = toolDeclarations(tools)
  if (declarations) {
    request.tools = [{ functionDeclarations: declarations }]
    request.toolConfig = { functionCallingConfig: { mode: 'AUTO' } }
  }
  const generation = {}
  if (typeof params?.temperature === 'number') generation.temperature = params.temperature
  if (typeof params?.max_tokens === 'number') generation.maxOutputTokens = params.max_tokens
  if (typeof params?.top_p === 'number') generation.topP = params.top_p
  if (Object.keys(generation).length) request.generationConfig = generation
  return request
}

function parseEvent(value, state) {
  const response = value.response || value
  if (response.usageMetadata) state.usage = response.usageMetadata
  const candidate = response.candidates?.[0]
  if (!candidate) return
  if (candidate.finishReason) state.finish = candidate.finishReason
  for (const part of candidate.content?.parts || []) {
    if (part.thought) continue
    if (typeof part.text === 'string' && part.text) {
      if (state.text && part.text.startsWith(state.text)) state.text = part.text
      else if (state.text && state.text.startsWith(part.text)) {
        /* 更短的重复片段 */
      } else state.text += part.text
    }
    if (part.functionCall?.name) {
      const args = part.functionCall.args ?? {}
      const argsText = JSON.stringify(args)
      const duplicate = state.calls.some(
        (call) => call.function.name === part.functionCall.name && call.function.arguments === argsText,
      )
      if (!duplicate) {
        const id = part.functionCall.id || `call_${randomUUID().slice(0, 8)}`
        if (typeof part.thoughtSignature === 'string' && part.thoughtSignature) {
          thoughtSignatures.set(id, part.thoughtSignature)
          thoughtSignatures.set(`${part.functionCall.name}:${argsText}`, part.thoughtSignature)
        }
        state.calls.push({
          id,
          type: 'function',
          function: { name: part.functionCall.name, arguments: argsText },
        })
      }
    }
  }
  state.finish = state.calls.length ? 'tool_calls' : 'stop'
}

async function chat(model, request) {
  const token = await ensureToken()
  const projectValue = await project()
  const res = await fetch(`${HOST}/v1internal:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token.access}`, 'user-agent': UA, 'content-type': 'application/json' },
    body: JSON.stringify({ model, project: projectValue.id, request }),
    signal: AbortSignal.timeout(120_000),
  })
  const text = await res.text()
  if (!res.ok) {
    if (res.status === 429) throw new Error('Antigravity 配额用完了（5 小时/周窗口）')
    if (text.includes('no longer supported')) throw new Error('Antigravity 版本过旧，请更新')
    throw new Error(`Antigravity 返回 HTTP ${res.status}`)
  }
  const state = { text: '', calls: [], finish: 'stop', usage: null }
  for (const line of text.split('\n')) {
    const data = line.trim().startsWith('data: ') ? line.trim().slice(6) : ''
    if (!data || data === '[DONE]') continue
    try {
      parseEvent(JSON.parse(data), state)
    } catch {
      /* 跳过坏行 */
    }
  }
  return state
}

function sseBody(model, prompt, content) {
  const id = `chatcmpl-${randomUUID().slice(0, 12).replace(/-/g, '')}`
  const created = Math.floor(Date.now() / 1000)
  const events = []
  const push = (value) => events.push(`data: ${JSON.stringify(value)}\n\n`)
  push({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })
  const chars = [...content]
  for (let index = 0; index < chars.length; index += 400) {
    push({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: chars.slice(index, index + 400).join('') }, finish_reason: null }] })
  }
  push({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: estimateUsage(prompt, content) })
  events.push('data: [DONE]\n\n')
  return events.join('')
}

function sseToolBody(model, prompt, content, calls) {
  const id = `chatcmpl-${randomUUID().slice(0, 12).replace(/-/g, '')}`
  const created = Math.floor(Date.now() / 1000)
  const events = []
  const push = (value) => events.push(`data: ${JSON.stringify(value)}\n\n`)
  push({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })
  if (content) push({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content }, finish_reason: null }] })
  push({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { tool_calls: calls.map((call, index) => ({ index, ...call })) }, finish_reason: null }] })
  push({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: estimateUsage(prompt, content) })
  events.push('data: [DONE]\n\n')
  return events.join('')
}

function estimateUsage(prompt, content) {
  const tokens = (text) => Math.ceil([...String(text)].length / 4) + 1
  return { prompt_tokens: tokens(prompt), completion_tokens: tokens(content), total_tokens: tokens(prompt) + tokens(content) }
}

function authorized(req) {
  return req.headers.authorization === `Bearer ${localKey()}`
}

async function handle(req, res) {
  const pathname = (req.url || '').split('?')[0]
  if (pathname === '/local/antigravity/status') {
    let configured = false
    let tier = ''
    let projectId = ''
    let models = []
    let error = ''
    try {
      await ensureToken()
      const projectValue = await project()
      tier = projectValue.tier
      projectId = projectValue.id
      models = await modelsOrFallback()
      configured = true
    } catch (err) {
      error = err.message || String(err)
    }
    const remaining = models.reduce((min, model) => {
      if (model.remaining === null || model.remaining === undefined) return min
      return min === null || model.remaining < min ? model.remaining : min
    }, null)
    return sendJson(res, 200, {
      ok: true,
      configured,
      tier,
      project: projectId,
      remaining,
      reset: models.find((model) => model.remaining === remaining)?.reset || '',
      models: models.length,
      path: '/local/antigravity/v1',
      apiKey: localKey(),
      error,
    })
  }
  if (!authorized(req)) return sendJson(res, 401, { error: { message: 'Antigravity 本地转发密钥不对' } })
  if (pathname === '/local/antigravity/v1/models') {
    const models = await modelsOrFallback()
    return sendJson(res, 200, {
      object: 'list',
      data: models.map((model) => ({
        id: model.id,
        object: 'model',
        created: 1_700_000_000,
        owned_by: 'google',
        name: model.name,
        context: model.context,
        output: model.output,
      })),
    })
  }
  if (pathname === '/local/antigravity/v1/chat/completions') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
    const models = await modelsOrFallback()
    const model = findModel(models, String(body.model || ''))
    const request = buildRequest(body.messages, body.tools, body)
    let state
    try {
      state = await chat(model.id, request)
    } catch (err) {
      return sendJson(res, 502, { error: { message: err.message || String(err), type: 'upstream_error' } })
    }
    const prompt = JSON.stringify(body.messages || [])
    if (body.stream) {
      res.statusCode = 200
      res.setHeader('content-type', 'text/event-stream; charset=utf-8')
      res.setHeader('cache-control', 'no-cache, no-transform')
      res.end(
        state.calls.length
          ? sseToolBody(model.id, prompt, state.text, state.calls)
          : sseBody(model.id, prompt, state.text),
      )
      return
    }
    const message = state.calls.length
      ? { role: 'assistant', content: state.text || null, tool_calls: state.calls }
      : { role: 'assistant', content: state.text }
    const usage = state.usage
      ? {
          prompt_tokens: Number(state.usage.promptTokenCount || 0),
          completion_tokens: Number(state.usage.candidatesTokenCount || 0),
          total_tokens: Number(state.usage.totalTokenCount || 0),
        }
      : estimateUsage(prompt, state.text)
    return sendJson(res, 200, {
      id: `chatcmpl-${randomUUID().slice(0, 12).replace(/-/g, '')}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: model.id,
      choices: [{ index: 0, message, finish_reason: state.calls.length ? 'tool_calls' : 'stop' }],
      usage,
    })
  }
  sendJson(res, 404, { error: '未知的 Antigravity 接口' })
}

export function localAntigravityPlugin() {
  return {
    name: 'oc-workbench-local-antigravity',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url || !req.url.startsWith('/local/antigravity')) {
          next()
          return
        }
        handle(req, res).catch((err) => {
          sendJson(res, err.status || 500, { error: err.message || String(err) })
        })
      })
    },
  }
}
