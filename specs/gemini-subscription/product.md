# Gemini 网页版订阅接入

> **实测结论（2026-12-02）**：网页版会明确拒绝「使用外部工具」，只能聊天。
> opencode 的编码代理需要工具调用，因此这条通道只适合问答/写作；
> 需要真正改代码请用 `specs/antigravity-subscription/` 的 Antigravity 订阅通道。

## 目标

在 oc-workbench 的「第三方 API 接入」面板里，**用 Gemini 网页版订阅账号登录**（Google AI Pro / Ultra），
把网页版对话接成一条 opencode 能直接用的 provider。

不是填 API Key：AI Studio 的 API Key 是另一条预设（`gemini-official`），两者互不影响。

## 用户可见结果

1. 面板里出现「Gemini 网页版」卡片，显示未登录 / 已登录。
2. 点「登录」→ 工作台打开独立登录窗口 → 用户在窗口里登录 Google 订阅账号 →
   工作台自动读取 HttpOnly Cookie 并保存，窗口关闭。
3. 已登录后点卡片 → 自动填好本机转发地址与本机密钥、勾选 6 个网页版档位 → 点「保存」写进 `opencode.json`。
4. 「退出」清掉本机登录态；卡片回到未登录。
5. 已接入后，opencode 模型下拉出现 Flash / Thinking / Pro / Auto / 动态思考 / Flash Lite。

## 接入方式

- 登录态：Cookie `__Secure-1PSID` / `__Secure-1PSIDTS`（HttpOnly，从登录窗口的
  WKHTTPCookieStore / WebView2 CookieManager 读取，不依赖 `document.cookie`）。
- 协议：`GET https://gemini.google.com/app` 抓 `SNlM0e` 与 `bl`；
  `POST /_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate` 发 80 槽位 `f.req`。
- 本地转发：`/local/gemini/v1/models` 与 `/local/gemini/v1/chat/completions`，
  用 `settings.json` 的 `geminiKey` 鉴权，opencode 当普通 OpenAI 兼容端点用。
- 档位映射：网页端 `MODE_CATEGORY` 1=FAST、2=THINKING、3=PRO、4=AUTO、5=FAST_DYNAMIC_THINKING、6=FLASH_LITE。
- 上下文/输出：网页端不返回 token 上限，统一按 1M / 64k 写进模型 `limit`，只用于 opencode 的上下文管理。
- 工具调用：网页端没有原生 function calling，用提示词协议——把 OpenAI `tools` 写进
  `[System instruction]`，要求模型输出 ```tool_call {"name","arguments"} ``` 块；
  本地转发解析成标准 `tool_calls`（非流式）或 `delta.tool_calls`（流式）。

## 不做

- 不伪造、不共享、不代登录他人账号；只用用户自己在登录窗口里登录的账号。
- 不做图片上传、文件上传、真 token 级流式（先按 400 字切片发 SSE）。
- 不把 Cookie 回显到前端、日志或账号同步；只落本机 `gemini-web.json`（Unix 0600）。
- 不保证网页端改版后永远可用：`bl` 从页面实时抓，`SNlM0e` 每次重新取，失效时明确提示重新登录。

## 验收标准

1. 未登录时 `GET /local/gemini/status` 返回 `configured=false`，卡片按钮可点。
2. 点登录后外壳打开独立窗口加载 `https://gemini.google.com/app`；登录完成前不写入任何 Cookie。
3. 登录完成后 `status.configured=true`，且响应里没有明文 Cookie。
4. `GET /local/gemini/v1/models` 返回 6 个档位，带 `context=1048576`、`output=65536`。
5. `POST /local/gemini/v1/chat/completions` 非流式返回 `choices[0].message.content`；
   `stream=true` 返回 `data: ...`、`data: [DONE]`。
6. 退出登录后 `configured=false`，旧 Cookie 文件被删除。
7. 本机端口变化后启动自愈：`/local/gemini/v1` 的地址与 `geminiKey` 自动对齐到当前实例。

## 风险与边界

- Gemini 网页版没有公开 API，这是**逆向网页端协议**；Google 改版或风控会失效，也可能与 Google 服务条款存在冲突。
- 登录窗口登录 Google 账号时，Google 可能对嵌入式浏览器有安全限制；失败时可用「导入 Cookie」兜底。
- Pro 档位是否真正按订阅路由由 Google 决定；未登录时匿名请求通常只走 Flash。
- 网页端模型会随账号/地区/灰度变化，界面用稳定 id，不写死具体版本号。
