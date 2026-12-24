import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { prepareProxyRequest, redeemPair } from './dev-opencode.ts'

async function localPair(t, respond) {
  const server = createServer(respond)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const target = `http://127.0.0.1:${server.address().port}`
  return { target, link: `${target}/auth/connect/pairing-code` }
}

test('新版 HTML 只跳转时，直接兑换 JSON，代理只传工作台的 Basic 凭据', async t => {
  let requests = 0
  const { target, link } = await localPair(t, (req, res) => {
    requests++
    if (req.headers.accept !== 'application/json') {
      res.writeHead(302, { location: '/#pair=pairing-code' }).end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"token":"paired"}')
  })
  const auth = await redeemPair(`http://192.168.0.1:4096/auth/connect/other\r\n  ${link}\r\n`)
  assert.equal(auth.target, target)
  assert.equal(requests, 1)
  const headers = new Map([['cookie', 'browser'], ['authorization', 'browser'], ['x-oc-token', 'local'], ['accept', 'text/event-stream']])
  prepareProxyRequest({ removeHeader: key => headers.delete(key), setHeader: (k, v) => headers.set(k, v) }, auth)
  assert.deepEqual(Object.fromEntries(headers), { authorization: 'Basic b3BlbmNvZGU6cGFpcmVk', accept: 'text/event-stream' })
})

test('配对兼容 data.token 和旧版同端口 Cookie', async t => {
  const json = await localPair(t, (_, res) => res.end('{"data":{"token":" paired "}}'))
  const auth = await redeemPair(json.link.replace('127.0.0.1', '[::1]'))
  assert.deepEqual(auth.credential, { name: 'authorization', value: 'Basic b3BlbmNvZGU6cGFpcmVk' })
  const legacy = await localPair(t, (req, res) => {
    res.writeHead(302, { 'set-cookie': ['other=x', `opencode_session_${req.socket.localPort}=old; HttpOnly`] }).end()
  })
  const cookie = await redeemPair(legacy.link)
  assert.deepEqual(cookie.credential, { name: 'cookie', value: `opencode_session_${new URL(legacy.target).port}=old` })
})

test('显式指定的测试上游沿用自带认证，自动配对失败时不向默认端口泄漏浏览器凭据', () => {
  const headers = new Map([['cookie', 'browser'], ['authorization', 'mock'], ['x-oc-token', 'local']])
  const request = { removeHeader: key => headers.delete(key), setHeader: (k, v) => headers.set(k, v) }
  const target = 'http://127.0.0.1:4096'
  prepareProxyRequest(request, { target, passThroughAuth: true })
  assert.deepEqual(Object.fromEntries(headers), { cookie: 'browser', authorization: 'mock' })
  prepareProxyRequest(request, { target })
  assert.equal(headers.size, 0)
})

test('拒绝错误端口、空令牌、失效或重定向的凭据，错误信息不泄漏原文', async t => {
  for (const [status, body] of [[302, ''], [401, 'pairing-code'], [200, '{"token":"  "}'], [200, 'pairing-code']]) {
    const { link } = await localPair(t, (_, res) => {
      res.writeHead(status, { 'set-cookie': 'opencode_session_1=wrong', location: '/#pair=pairing-code' }).end(body)
    })
    await assert.rejects(redeemPair(link), err => !/pairing-code|wrong/.test(err.message))
  }
})
