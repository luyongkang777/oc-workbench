/** 用构建产物 + mock SSE 验收弹窗，不连接真实服务或改写用户配置。 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const outDir = join(rootDir, '.tmp', 'task-alerts')
mkdirSync(outDir, { recursive: true })
const profile = mkdtempSync(join(outDir, 'edge-'))
const browser = process.env.OC_BROWSER || (process.platform === 'darwin'
  ? '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe')
const roots = process.platform === 'win32' ? ['F:\\mock\\项目甲', 'F:\\mock\\项目乙'] : ['/mock/项目甲', '/mock/项目乙']
const sessions = Array.from({ length: 8 }, (_, index) => ({
  id: `s${index}`, title: `验收会话${index}`, location: { directory: roots[index === 7 ? 1 : 0] },
  time: { created: 1, updated: 20, busy: 10, idle: 20 },
  metadata: { source: 'oc-workbench' }, outcome: 'succeeded',
}))
const streams = new Set()
let forms = []
let replyCount = 0
let formReads = 0
let sessionReads = 0
let savedProvider
let modelRequests = 0
const model = { id: 'mock', providerID: 'mock', name: '验收模型', limit: { context: 100000 } }
const json = (res, data, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname
  if (path === '/api/info') return json(res, { version: 'mock' })
  if (path === '/api/event') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    res.write(': ready\n\n')
    streams.add(res)
    req.on('close', () => streams.delete(res))
    return
  }
  if (path === '/local/projects') return json(res, roots.map((path, i) => ({ path, name: `项目${i}`, lastUsed: 100 - i })))
  if (path === '/local/provider/status') return json(res, { ok: true, providers: [], path: 'mock/opencode.json' })
  if (path === '/local/provider/models') {
    modelRequests++
    return json(res, { ok: true, models: [
      { id: 'MiniMax-M4', name: 'MiniMax-M4', context: 0, output: 0 },
      { id: 'unknown-private-model', name: '未知型号', context: 0, output: 0 },
      { id: 'explicit-model', name: '接口明确值', context: 200000, output: 16000 },
    ] })
  }
  if (path === '/local/provider/save') {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => { savedProvider = JSON.parse(body); json(res, { ok: true, saved: savedProvider.id, providers: [] }) })
    return
  }
  if (path === '/local/rules/status') return json(res, { global: { items: [] }, local: { items: [] } })
  if (path === '/api/session') {
    const parent = url.searchParams.get('parentID')
    return json(res, { data: parent && parent !== 'null' ? [] : sessions, cursor: {} })
  }
  if (path === '/api/model') return json(res, { data: [model] })
  if (path === '/api/model/default') return json(res, { data: model })
  if (path === '/api/agent') return json(res, { data: [{ id: 'build', name: '执行' }] })
  const match = /^\/api\/session\/(s\d+)(?:\/(.*))?$/.exec(path)
  if (match) {
    const [, sid, sub] = match
    if (!sub) { sessionReads++; return json(res, { data: sessions.find((item) => item.id === sid) }) }
    if (sub === 'form') {
      formReads++
      return json(res, { data: forms.filter((form) => form.sessionID === sid) })
    }
    if (sub?.endsWith('/reply')) {
      replyCount++
      forms = []
      emit('form.replied', sid, { id: 'f1' })
      res.writeHead(204)
      return res.end()
    }
    if (sub === 'message') return json(res, { data: [{ id: `u-${sid}`, type: 'user', text: `当前会话：${sid}`, time: { created: 1 } }], cursor: {} })
    return json(res, { data: [] })
  }
  if (path.startsWith('/api/')) return json(res, { data: [] })
  if (path.startsWith('/local/')) return json(res, { entries: [], ok: true })
  const file = join(rootDir, 'dist', path === '/' ? 'index.html' : path)
  if (!existsSync(file)) return json(res, { error: '未找到文件' }, 404)
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' }
  res.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream' })
  res.end(readFileSync(file))
})
function emit(type, sid, data = {}) {
  const payload = { type, created: Date.now(), location: sessions.find((item) => item.id === sid)?.location, data: { sessionID: sid, ...data } }
  for (const stream of streams) stream.write(`data: ${JSON.stringify(payload)}\n\n`)
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(fn, label) {
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (await fn()) return
    await pause(80)
  }
  throw new Error(`等待超时：${label}`)
}
let edge
let ws
const pending = new Map()
const errors = []
let seq = 0
function send(method, params = {}) {
  const id = ++seq
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP 超时：${method}`)) }, 10000)
    pending.set(id, { resolve, reject, timer })
    ws.send(JSON.stringify({ id, method, params }))
  })
}
async function evaluate(expression) {
  const value = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (value.exceptionDetails) throw new Error(value.exceptionDetails.exception?.description || value.exceptionDetails.text)
  return value.result?.value
}
const waitDom = (expression) => until(() => evaluate(`Boolean(${expression})`), expression)
async function click(selector) {
  const point = await evaluate(`(() => { const element = document.querySelector(${JSON.stringify(selector)}); if (!element) return null; element.scrollIntoView({ block: 'nearest' }); const r = element.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`)
  assert.ok(point, `找不到点击目标：${selector}`)
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 })
}
async function shot(name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(join(outDir, `${name}.png`), Buffer.from(data, 'base64'))
}

try {
  assert.ok(existsSync(browser), `找不到浏览器：${browser}`)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  edge = spawn(browser, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' })
  edge.on('error', (error) => errors.push(error.message))
  const activePortFile = join(profile, 'DevToolsActivePort')
  await until(() => existsSync(activePortFile), '浏览器调试端口')
  const port = readFileSync(activePortFile, 'utf8').split('\n')[0]
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  ws = new WebSocket(targets.find((target) => target.type === 'page').webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text)
    const call = pending.get(message.id)
    if (!call) return
    clearTimeout(call.timer)
    pending.delete(message.id)
    if (message.error) call.reject(new Error(message.error.message))
    else call.resolve(message.result)
  })
  await send('Runtime.enable')
  await send('Page.enable')
  // 模型目录断网时也应走已核实的离线备用；不依赖测试机的外网。
  await send('Network.enable')
  await send('Network.setBlockedURLs', { urls: ['*://models.dev/*'] })
  const tabState = { [roots[0]]: { list: sessions.slice(0, 6).map((item) => ({ id: `tab-${item.id}`, sessionID: item.id })), activeID: 'tab-s0' } }
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('oc-workbench:root', ${JSON.stringify(roots[0])}); localStorage.setItem('oc-workbench:chat-tabs', ${JSON.stringify(JSON.stringify(tabState))});` })
  // 根目录是字符串本身，标签清单则是 JSON。
  await send('Page.navigate', { url: origin })
  await waitDom(`document.querySelectorAll('.chat-tab').length === 6 && document.body.textContent.includes('当前会话：s0')`)
  await until(() => streams.size > 0, '事件流已订阅')
  assert.equal(await evaluate(`document.querySelectorAll('.task-alert').length`), 0)

  sessions[6].time = { ...sessions[6].time, busy: 30, idle: 40 }
  emit('session.execution.succeeded', 's6')
  await waitDom(`document.querySelectorAll('.task-alert-success').length === 1`)
  emit('session.execution.succeeded', 's6')
  await pause(150)
  assert.equal(await evaluate(`document.querySelectorAll('.task-alert-success').length`), 1)
  await shot('完成提醒')
  await click('.task-alert-success .task-alert-open')
  await waitDom(`document.body.textContent.includes('当前会话：s6') && document.querySelectorAll('.task-alert').length === 0`)
  assert.equal(await evaluate(`document.querySelectorAll('.chat-tab').length`), 6)
  console.log('通过：完成提醒去重，标签已满仍能跳转到目标会话')

  forms = [{ id: 'f1', sessionID: 's7', title: '请选择执行方案', fields: [{ key: 'choice', title: '采用哪个方案？', type: 'string', options: [{ value: 'a', label: '方案甲' }] }], state: { status: 'pending' } }]
  emit('form.created', 's7', { form: forms[0] })
  await waitDom(`document.querySelectorAll('.task-alert-question').length === 1`)
  await shot('选择提醒')
  await click('.task-alert-question .task-alert-open')
  await waitDom(`document.body.textContent.includes('当前会话：s7') && document.querySelector('.chat-form-option')`)
  assert.equal(await evaluate(`localStorage.getItem('oc-workbench:root')`), roots[1])
  await click('.chat-form-option')
  await click('.chat-form-submit')
  await waitDom(`!document.querySelector('.chat-form') && !document.querySelector('.task-alert-question')`)
  assert.equal(replyCount, 1)
  console.log('通过：选择提醒跨项目跳转，提交选择后收起')

  forms = [{ id: 'f2', sessionID: 's7', title: '第二个选择', fields: [{ key: 'ok', title: '继续吗？', type: 'boolean' }], state: { status: 'pending' } }]
  emit('form.created', 's7', { form: forms[0] })
  await waitDom(`document.querySelector('.task-alert-question')`)
  forms = []
  emit('form.cancelled', 's7', { id: 'f2' })
  await waitDom(`!document.querySelector('.task-alert-question')`)

  sessions[7].time = { busy: 50, idle: 60 }
  sessions[7].outcome = 'failed'
  emit('session.execution.failed', 's7')
  await waitDom(`document.querySelector('.task-alert-error')`)
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  await waitDom(`document.querySelector('.app')?.dataset.mobile === '1' && innerWidth === 390`)
  await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
  await shot('手机失败提醒')
  const rect = await evaluate(`(() => { const r = document.querySelector('.task-alerts').getBoundingClientRect(); return { left: r.left, right: r.right, bottom: r.bottom, width: innerWidth, height: innerHeight }; })()`)
  assert.equal(rect.width, 390)
  assert.ok(rect.left >= 0 && rect.right <= 390 && rect.bottom <= 844)
  assert.ok(await evaluate(`document.documentElement.scrollWidth <= 390`), '手机页面不应横向溢出')
  await click('.task-alert-error .task-alert-open')
  await waitDom(`document.querySelector('.main')?.dataset.pane === 'chat' && !document.querySelector('.task-alert-error')`)
  assert.ok(await evaluate(`(() => { const r = document.querySelector('.chat-pane').getBoundingClientRect(); return r.width > 300 && r.left >= 0 && r.right <= 390; })()`), '点击提醒后应显示完整聊天区')
  sessions[7].time = { busy: 70, idle: 80 }
  sessions[7].outcome = 'interrupted'
  emit('session.execution.interrupted', 's7')
  await pause(200)
  assert.equal(await evaluate(`document.querySelectorAll('.task-alert').length`), 0)
  sessions[7].time = { busy: 90, idle: 100 }
  sessions[7].outcome = 'succeeded'
  emit('session.execution.succeeded', 's7')
  await waitDom(`document.querySelector('.task-alert-success')`)
  await click('.task-alert-close')
  await waitDom(`!document.querySelector('.task-alert')`)
  console.log('通过：表单取消后收起、失败提醒、手动中断不误报、手机视口不溢出')
  await send('Emulation.clearDeviceMetricsOverride')
  await waitDom(`document.querySelector('.app')?.dataset.mobile !== '1'`)
  await click('button[title="第三方 API 接入：配置模型服务商，自动获取模型"]')
  await waitDom(`document.querySelector('.provider-panel.open')`)
  await evaluate(`(() => {
    const values = ['verify-minimax', '验收 MiniMax', 'https://api.minimax.cn/v1', 'mock-key'];
    document.querySelectorAll('.provider-field input').forEach((input, i) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, values[i]);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  })()`)
  await waitDom(`Array.from(document.querySelectorAll('.provider-panel button')).some(b => b.textContent === '获取模型' && !b.disabled)`)
  await evaluate(`Array.from(document.querySelectorAll('.provider-panel button')).find(b => b.textContent === '获取模型').click()`)
  await waitDom(`document.querySelectorAll('.provider-model').length === 3`)
  const limits = await evaluate(`Array.from(document.querySelectorAll('.provider-model')).map(row => ({ text: row.textContent, values: Array.from(row.querySelectorAll('.provider-limit-input')).map(i => i.value) }))`)
  assert.deepEqual(limits.find((m) => m.text.includes('MiniMax-M4')).values, ['1000000', '262144'])
  assert.deepEqual(limits.find((m) => m.text.includes('未知型号')).values, ['', ''])
  assert.deepEqual(limits.find((m) => m.text.includes('接口明确值')).values, ['200000', '16000'])
  assert.ok(limits.find((m) => m.text.includes('MiniMax-M4')).text.includes('目录参考'))
  assert.ok(limits.find((m) => m.text.includes('接口明确值')).text.includes('接口返回'))
  await shot('模型上限来源')
  await evaluate(`Array.from(document.querySelectorAll('.provider-panel button')).find(b => b.textContent === '保存').click()`)
  await until(() => Boolean(savedProvider), '模型配置提交')
  assert.equal(savedProvider.models.find(m => m.id === 'MiniMax-M4').context, 1000000)
  assert.equal(savedProvider.models.find(m => m.id === 'unknown-private-model').context, 0)
  assert.equal(modelRequests, 1)
  console.log('通过：模型目录离线补全、未知上限留空、接口值优先、保存不伪造 128k')
  assert.deepEqual(errors, [])
  console.log(`浏览器验收通过；截图：${outDir}；会话查询 ${sessionReads} 次，表单查询 ${formReads} 次`)
} catch (error) {
  if (ws?.readyState === WebSocket.OPEN) {
    console.error('页面状态：', await evaluate(`({ text: document.body.innerText.slice(0, 1000), tabs: document.querySelectorAll('.chat-tab').length, root: localStorage.getItem('oc-workbench:root'), mobile: document.querySelector('.app')?.dataset.mobile, innerWidth, clientWidth: document.documentElement.clientWidth, viewport: window.visualViewport?.width, screenWidth: screen.width })`).catch(() => null))
    console.error('页面异常：', errors)
    await shot('失败现场').catch(() => {})
  }
  throw error
} finally {
  if (ws?.readyState === WebSocket.OPEN) await send('Browser.close').catch(() => {})
  ws?.close()
  if (edge && edge.exitCode === null) edge.kill('SIGTERM')
  for (const stream of streams) stream.end()
  server.closeAllConnections()
  server.close()
  // 仅清理本次 mkdtemp 创建的专用浏览器目录。
  if (!edge || edge.exitCode !== null) {
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
    catch { console.warn('浏览器资料目录仍被系统占用，保留本次验收目录：', profile) }
  }
}
