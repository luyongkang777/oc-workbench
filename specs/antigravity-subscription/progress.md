# Antigravity 订阅接入 · 进度

## 当前任务

链路已打通，真机验证通过（普通对话 + 原生工具调用 + 令牌刷新 + dev 端到端）。

## 已完成（2026-12-02）

- 登录态：
  * `shell/src/antigravity_auth.rs`：读 macOS 钥匙串 `service=gemini, account=antigravity`
    （`go-keyring-base64:<base64 JSON>`），刷新 OAuth、落本机 `antigravity-token.json`（0600），
    读 `loadCodeAssist` 拿项目/套餐，`/local/antigravity/status`、`antigravityKey`、端口自愈。
  * 刷新用 Antigravity 的 OAuth client（从 `agy` 二进制取到，已实测刷新成功）。
  * 只读钥匙串、不写回，避免和 Antigravity 抢登录态。
- 协议：
  * `shell/src/antigravity_client.rs`：`fetchAvailableModels`（28 个 Gemini 模型）、
    `streamGenerateContent?alt=sse`、原生 `functionCall` 解析、401 刷新重试、429 友好提示。
  * 只在 `daily-cloudcode-pa.googleapis.com` 上工作：生产域名对当前客户端 429（实测）。
  * 请求头带 CLI 完整 UA，否则会回「This version of Antigravity is no longer supported」。
  * `shell/src/antigravity_convert.rs`：OpenAI messages/tools ↔ Gemini contents/tools，
    JSON Schema 类型大写转换、data URL 图片、tool_calls / functionResponse。
  * `shell/src/antigravity_proxy.rs`：`/local/antigravity/v1/models|chat/completions`。
  * 共用 `shell/src/openai_sse.rs`：Gemini 网页版与 Antigravity 都用同一套 SSE。
- 前端：`api/antigravity.ts`、`AntigravityCard.tsx`；面板显示套餐、剩余额度、模型数，
  点一下接入；「重检」重新读登录态。
- dev：`scripts/dev-local-antigravity.mjs` 读同一把钥匙串，补同语义接口。
- 额度：status 取各模型 `quotaInfo.remainingFraction` 的最小值 + 最近重置时间；
  provider 列表里的额度行仍显示「到 Antigravity 查看」。

## 实测（2026-12-02）

- Rust 真机（`cargo test live_antigravity_* -- --ignored`）：
  * 普通对话成功，返回文本；
  * 原生工具调用成功：`functionCall {name:"read_file", args:{path:"README.md"}}`；
  * OAuth 刷新成功，返回新的 access token。
- dev 端到端（localhost:5273）：
  * `status`：`configured=true`、`tier=Google AI Pro`、`remaining=0.8558`、28 个模型；
  * `models`：28 条，带 1M 上下文 / 65536 输出；
  * 非流式：`你好！很高兴为你服务。`；
  * 带 `tools`：`finish_reason=tool_calls`，`tool_calls[0].function.name=read_file`、
    `arguments={"path":"README.md"}`；
  * `stream=true`：正常 SSE，包含 `data: [DONE]`。
- 单测：Rust `antigravity*` 8 条全绿（另有 3 条联网测试默认忽略）。
- 全量回归（2026-12-02）：Node **788** 项、Rust **356** 项（6 项忽略）、
  `tsc --noEmit`、`vite build` 全绿。

## 2026-12-02 修复（用户实测反馈）

### 1. Gemini 不能用：工具 schema 被上游 400

- 现象：opencode 发来的工具带 `exclusiveMinimum` / `minimum` 等标准 JSON Schema 字段，
  Gemini 的 `function_declarations[].parameters` 不认，直接 400
  （`Unknown name "exclusiveMinimum"`），界面表现为“连接中断，正在自动重试”。
- 修法：`antigravity_convert::to_gemini_schema` 改成**白名单 + 递归清洗**：
  只保留 `type/description/nullable/enum/items/properties/required/min*/pattern/anyOf`；
  丢弃 `exclusiveMinimum`、`minimum`、`format`、`additionalProperties`、`$ref` 等。
  `type` 数组转成单类型 + `nullable`。
- 验证：真机用带 `exclusiveMinimum` 的 schema 请求 Antigravity，正常返回 tool_calls。

### 2. 额度要直接看到

- `provider_quota` 对 Antigravity 返回 `kind: "percent"`：
  `remaining` 取各模型 `quotaInfo.remainingFraction` 的最小值，`resetsAt` 取对应重置时间。
- 前端 `ProviderQuotaBox` 新增 percent 分支，显示
  `剩余 85% · 重置 12-02 22:15`，不再写“到 Antigravity 查看”。
- 面板里的 Antigravity 卡片本来就显示套餐/剩余/模型数；现在 provider 列表行也直接显示。

### 3. 1M 上下文 / 输出上限丢失

- 根因一：`/local/provider/models` 解析器只认 `limit.context` / `context_length` /
  `context_window`，不认本机转发返回的顶层 `context` / `output` → 面板保存时回落 128k。
  修法：Rust + dev 解析器都补上顶层 `context` / `output`。
- 根因二：账号同步启动时会把云端旧配置写回，旧配置没有 `output`，
  `provider_upsert` 用 `{context}` 覆盖了本地已知的 `output`。
  修法：incoming `output=0` 时保留磁盘上已有的 `output`（context 同理）。
- 真机结果：`antigravity` 两个模型现在都是
  `limit.context=1048576, limit.output=262144`，重启并应用账号配置后仍然保留。

### 4. 多轮工具调用 400：missing thought_signature

- 现象：第二轮工具调用时上游 400：
  `Function call is missing a thought_signature`。
- 根因：Gemini 3/4 在 `functionCall` 的同一个 part 上带 `thoughtSignature`；
  上一轮我们只把 `functionCall` 转成 OpenAI `tool_calls`，签名被丢掉，
  下一轮把 assistant 的 functionCall 发回去时缺签名。
- 修法：`antigravity_signatures` 进程内缓存（id + name/arguments 双键）；
  `parse_event` 收集 `part.thoughtSignature`，`build_request` 在对应
  `functionCall` part 上补回 `thoughtSignature`。
- 验证：真机两轮工具调用（第一轮拿签名 → 第二轮带 tool result 再发）成功，不再 400。

### 回归

- Rust：357 通过 / 7 忽略；Node：789 通过；`tsc --noEmit`、`vite build` 通过。
- 真机重新打包并重启；真实端口验证：28 个模型、普通对话、带 `exclusiveMinimum` 的
  工具调用、SSE 带 `data: [DONE]` 全部通过。

## 待验收 / 已知边界

- 还需在真实工作台界面里点一次「Antigravity 订阅 → 接入 → 保存」，
  确认 opencode 模型下拉出现并跑一轮带工具的任务（需要用户点保存，会写 `opencode.json`）。
- 目前只实现 macOS 钥匙串读取；Windows 会提示「当前平台暂不支持」。
- 不做真 token 级流式：先拿完整结果，再按 400 字符切片发 SSE。
- Antigravity 改版 / UA 版本检查 / 配额窗口变化都可能导致失效；失效时提示更新或重新登录。
- 模型表只保留 `API_PROVIDER_GOOGLE_GEMINI`；Claude/GPT 档位暂不接入。
