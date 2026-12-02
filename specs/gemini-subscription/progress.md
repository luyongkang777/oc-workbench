# Gemini 网页版订阅接入 · 进度

## 当前任务

链路已打通，待真实 Google 订阅账号在登录窗口里验收（需要人工登录）。

## 已完成

### 2026-12-02 立项与实现

- 后端：
  * `shell/src/gemini_web.rs`：登录态存储（`gemini-web.json`，Unix 0600）、
    `/local/gemini/status|login/open|login/capture|login/cookies|logout`、
    本机密钥 `geminiKey`、`/local/gemini/v1` 端口/前缀自愈。
  * `shell/src/gemini_client.rs`：抓 `SNlM0e`/`bl`、80 槽位 `StreamGenerate`、
    `wrb.fr` 增量解析、`BardErrorInfo` 错误、`__Secure-1PSIDTS` 轮换落盘。
  * `shell/src/gemini_models.rs`：6 个稳定档位 id（Flash / Thinking / Pro / Auto / 动态 / Lite）。
  * `shell/src/gemini_proxy.rs`：OpenAI 兼容 `/models` 与 `/chat/completions`（JSON + SSE）。
  * 外壳登录窗口：独立 `tao` 窗口加载 `gemini.google.com/app`，从
    WKHTTPCookieStore / WebView2 CookieManager 读 HttpOnly Cookie；读到后自动落盘并关窗。
  * `/local/gemini/v1` 在 `/local` 令牌校验之前分流，用 `geminiKey` 鉴权；
    `provider_upsert` 与启动自愈会按当前端口/远程前缀重建地址。
- dev：`scripts/dev-local-gemini.mjs` 提供同语义接口；没有登录窗口，用「导入 Cookie」兜底。
- 前端：`api/gemini.ts`、`GeminiCard.tsx`，面板里与 WorkBuddy / 码栖并排；
  点登录开窗口，点已登录卡片自动接入 6 个档位；另有「导入」内嵌输入框兜底。
- 工具调用：网页版没有原生 function calling，改成提示词协议：
  OpenAI `tools` → `[System instruction]` 里的工具清单；模型输出 ```tool_call``` 块 →
  解析成标准 `tool_calls`（非流式）或 `delta.tool_calls`（流式）。
- 额度：网页版订阅没有公开额度接口，显示「到 Gemini 页面查看」。

## 实测

- **Rust 匿名真机**：`cargo test live_anonymous_chat -- --ignored` 通过，
  真实请求 `gemini.google.com` 并解析出文本（7.1s）。
- **dev 端到端**（2026-12-02）：
  * `GET /local/gemini/status` → `configured=false`、6 个档位、`shell=false`；
  * `GET /local/gemini/v1/models` → 6 条，带 1M / 64k；
  * 非流式 `POST /chat/completions` → `你好，很高兴为你服务！`；
  * `stream=true` → 正常 SSE，包含 `data: [DONE]`。
- 单测：Rust `gemini*` 18 条全绿；Node `providerForm` / `providerGemini` 22 条全绿；
  `tsc --noEmit` 通过。
- 全量回归（2026-12-02）：Node **788** 项、Rust **356** 项（6 项忽略）、
  `tsc --noEmit`、`vite build` 全绿。

## 待验收 / 已知边界

- **网页版拒绝外部工具调用（实测）**：让模型调用 `read_file` 时，它会明确回答
  「我没有访问文件系统或 read_file 工具」。所以这条通道只做问答；编码代理改用
  `specs/antigravity-subscription/` 的 Antigravity 通道。
- **登录窗口里的 Google 登录还没用真实订阅账号点过**：需要人工在窗口里登录。
  Google 可能对嵌入式浏览器登录有安全限制；失败时用卡片上的「导入」粘贴 Cookie。
- Pro 是否真正按订阅路由由 Google 决定；未登录匿名请求通常只走 Flash。
- 网页端协议随时可能改版；`bl` 每次从页面抓、`SNlM0e` 每次重取，失效会明确提示重新登录。
- 暂不支持图片/文件上传、工具调用；SSE 是按 400 字符切片的伪流式。
- 网页端订阅与 AI Studio API Key 是两条独立通道：
  API Key 走 `gemini-official` 预设，网页版走 `gemini-web` 卡片。
