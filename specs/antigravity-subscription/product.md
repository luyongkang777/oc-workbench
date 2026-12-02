# Antigravity 订阅接入（Gemini Code Assist）

## 目标

复用本机已登录的 **Antigravity**（Google AI Pro / Ultra 订阅），把它的 Gemini 4 模型
接成 opencode 能直接用的 provider，**不需要 API Key**，并且支持原生工具调用。

这是 Gemini 网页版通道的替代方案：网页版实测拒绝外部工具调用，只能聊天；
Antigravity 走 Code Assist 接口，工具调用是原生的，适合编码代理。

## 用户可见结果

1. 面板里出现「Antigravity 订阅」卡片，显示套餐（Google AI Pro）、剩余额度、模型数。
2. 点一下卡片 → 自动填好本机转发地址与本机密钥、勾选当前可用的 Gemini 4 档位 → 保存。
3. opencode 模型下拉出现 `gemini-4-neon-high`、`gemini-4-carbon-high`、
   `gemini-4-hydrogen-high` 等；发消息能出字、能调用 opencode 的工具（读文件、改文件、跑命令）。
4. 登录态失效时卡片提示「打开 Antigravity 重新登录」，点「重检」重新读取。
5. 额度显示：取各模型 `quotaInfo.remainingFraction` 的最小值，附最近重置时间。

## 接入方式

- 登录态：macOS 钥匙串 `service=gemini`、`account=antigravity`，值是
  `go-keyring-base64:<base64 JSON>`，JSON 里是 `{token:{access_token,refresh_token,expiry}}`。
  工作台只读，不写钥匙串；刷新后的 token 落本机 `antigravity-token.json`（0600）。
- 刷新：OAuth `https://oauth2.googleapis.com/token`，client 取自 `agy` 二进制里的
  Antigravity OAuth client。
- 订阅项目：`POST https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist`
  （body `{"metadata":{"ideType":"ANTIGRAVITY"}}`），返回 `cloudaicompanionProject` 与 `paidTier`。
- 模型表：`POST /v1internal:fetchAvailableModels`，按 `apiProvider=API_PROVIDER_GOOGLE_GEMINI`
  过滤；上下文取 `maxTokens`、输出取 `maxOutputTokens`、额度取 `quotaInfo`。
- 聊天：`POST /v1internal:streamGenerateContent?alt=sse`，body
  `{"model","project","request":{contents,systemInstruction,tools,toolConfig,generationConfig}}`。
  请求头必须带 CLI 的完整 UA：
  `antigravity/cli/1.5.22 (aidev_client; os_type=darwin; arch=arm64; cl=1034017464; auth_method=consumer)`。
- 只走 `daily-cloudcode-pa.googleapis.com`：生产域名对当前客户端返回 429（实测）。
- 本地转发：`/local/antigravity/v1/models` 与 `/local/antigravity/v1/chat/completions`，
  用 `settings.json` 的 `antigravityKey` 鉴权。

## 不做

- 不读取/保存 Google 账号密码；只复用 Antigravity 已经登录的 OAuth 令牌。
- 不把令牌回显到前端、日志或账号同步；令牌文件 0600。
- 不执行工具：工具调用原样交给 opencode，由 opencode 自己走权限与执行流程。
- 暂不支持 Windows 的 Antigravity 登录态读取（只实现 macOS 钥匙串）；Windows 会提示不支持。
- 不做真 token 级流式：先拿完整结果，再按 400 字符切片发 SSE。
- 不保证上游永远可用：Antigravity 改版、UA 版本检查、配额窗口变化都可能导致失效。

## 验收标准

1. `GET /local/antigravity/status` 返回 `configured=true`、`tier=Google AI Pro`、模型数 > 0。
2. `GET /local/antigravity/v1/models` 返回 Gemini 4 档位，带 `context`/`output`。
3. 非流式 `POST /chat/completions` 返回 `choices[0].message.content`。
4. 带 `tools` 的请求返回 `finish_reason=tool_calls` 与标准 `tool_calls`；
   工具名/参数与模型输出一致。
5. `stream=true` 返回 `data: ...` 与 `data: [DONE]`；有工具调用时 `delta.tool_calls`。
6. 令牌过期时自动刷新；刷新失败明确提示重新登录。
7. 端口变化后启动自愈：`/local/antigravity/v1` 的地址与 `antigravityKey` 自动对齐。
