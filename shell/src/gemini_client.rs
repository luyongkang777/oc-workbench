//! Gemini 网页版协议客户端：`StreamGenerate` 请求与增量解析。
//!
//! 网页端没有公开 API，这里按它自己前端在用的 RPC 走：
//!   * `GET  https://gemini.google.com/app` 拿 `SNlM0e`（XSRF）与 `bl`（前端构建号）；
//!   * `POST /_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate`
//!     表单 `f.req=<JSON>`（80 个槽位，模式在 `[79]`、思考档在 `[17]`、持久化在 `[41]`）。
//!
//! 响应是「长度行 + JSON 行」的混合体：只在含 `"wrb.fr"` 的行里取
//! `[0][2]` → 内层 JSON → `[4]` → 候选文本。文本是累计的，这里做差分后回调。
//!
//! 认证：Cookie `__Secure-1PSID` / `__Secure-1PSIDTS`（HttpOnly，登录窗口读的是
//! WKHTTPCookieStore / WebView2 CookieManager，不是 `document.cookie`）。
//! 匿名也能用 Flash；订阅账号登录后 Pro 才会真正路由到 Pro。

use std::io::{BufRead, BufReader, Read};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::gemini_models::Model;
use crate::gemini_web::Auth;

const PAGE_URL: &str = "https://gemini.google.com/app";
const STREAM_URL: &str =
    "https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate";
/// 网页端构建号兜底值；正常情况下每次从 `/app` 页面重新抓。
const BL_FALLBACK: &str = "boq_assistant-bard-web-server_20260716.08_p0";
const UA: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const NET_TIMEOUT: Duration = Duration::from_secs(30);
const BODY_LIMIT: u64 = 4 * 1024 * 1024;
const PAGE_TTL: Duration = Duration::from_secs(600);

#[derive(Clone)]
struct PageInfo {
    at: String,
    bl: String,
}

static PAGE_CACHE: Mutex<Option<(Instant, PageInfo)>> = Mutex::new(None);

/// Gemini 的出站代理：`geminiProxy` 优先，其次显式配置的 `relayProxy`。
///
/// 不能用 `relay::proxy()` 的默认值：那是只给 OpenCode/Command Code 用的受限 socks5，
/// 拿去连 Google 会直接 TLS 断开（实测）。没配就直连，交给系统 VPN。
fn proxy() -> Option<String> {
    let settings = crate::update::load_settings();
    for key in ["geminiProxy", "relayProxy"] {
        if let Some(text) = settings.get(key).and_then(Value::as_str) {
            let text = text.trim();
            if !text.is_empty() {
                return Some(text.to_string());
            }
        }
    }
    None
}

/// 登录 / 退出后清缓存，避免继续用上一个账号的 `at`。
pub fn invalidate_page_cache() {
    if let Ok(mut cache) = PAGE_CACHE.lock() {
        *cache = None;
    }
}

fn page_info(auth: &Auth) -> Result<PageInfo, String> {
    if let Ok(cache) = PAGE_CACHE.lock() {
        if let Some((at, info)) = cache.as_ref() {
            if at.elapsed() < PAGE_TTL {
                return Ok(info.clone());
            }
        }
    }
    let info = fetch_page_info(auth)?;
    if let Ok(mut cache) = PAGE_CACHE.lock() {
        *cache = Some((Instant::now(), info.clone()));
    }
    Ok(info)
}

fn fetch_page_info(auth: &Auth) -> Result<PageInfo, String> {
    let proxy = proxy();
    let agent = crate::fetch::agent_with_proxy(NET_TIMEOUT, Some(NET_TIMEOUT), proxy.as_deref())?;
    let response = agent
        .get(PAGE_URL)
        .set("cookie", &auth.cookie_header())
        .set("user-agent", UA)
        .set("accept", "text/html,application/xhtml+xml")
        .call()
        .map_err(|err| match err {
            ureq::Error::Status(code, _) => format!("打开 Gemini 页面返回 HTTP {code}"),
            other => format!("连不上 Gemini 页面：{other}"),
        })?;
    let final_url = response.get_url().to_string();
    // 页面请求也可能顺手轮换 __Secure-1PSIDTS，先落盘再读 body。
    for header in response.all("set-cookie") {
        if let Some(value) = cookie_value(header, "__Secure-1PSIDTS") {
            crate::gemini_web::update_psidts(&value);
        }
    }
    let mut reader = response.into_reader();
    let mut bytes: Vec<u8> = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        let read = reader
            .read(&mut chunk)
            .map_err(|err| format!("读 Gemini 页面失败：{err}"))?;
        if read == 0 {
            break;
        }
        bytes.extend_from_slice(&chunk[..read]);
        if bytes.len() as u64 > BODY_LIMIT {
            break;
        }
    }
    let html = String::from_utf8_lossy(&bytes);
    if final_url.contains("accounts.google.com") {
        return Err("Gemini 登录已过期，请重新登录".to_string());
    }
    let at = extract_field(&html, "\"SNlM0e\":\"").unwrap_or_default();
    let bl = extract_bl(&html).unwrap_or_else(|| BL_FALLBACK.to_string());
    Ok(PageInfo { at, bl })
}

/// 从 `"SNlM0e":"..."` 里取 token；HTML 里也可能出现转义引号。
fn extract_field(text: &str, marker: &str) -> Option<String> {
    let start = text.find(marker)? + marker.len();
    let rest = &text[start..];
    let end = rest
        .find(|c: char| c == '"' || c == '\\' || c == '\'')
        .unwrap_or(rest.len());
    let value = rest[..end].trim();
    (!value.is_empty()).then(|| value.to_string())
}

/// `boq_assistant-bard-web-server_20260716.08_p0`：从页面里抓当前构建号。
fn extract_bl(text: &str) -> Option<String> {
    const MARK: &str = "boq_assistant-bard-web-server_";
    let start = text.find(MARK)?;
    let rest = &text[start..];
    let end = rest
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-'))
        .unwrap_or(rest.len());
    (end > MARK.len()).then(|| rest[..end].to_string())
}

/// 把 opencode 的 `messages` 拍平成网页版的一整段文本。
///
/// `tools` 存在时在开头写一段工具协议：网页版没有原生 function calling，
/// 只能让模型按 ```tool_call {"name","arguments"} ``` 的格式输出，再由
/// [`parse_tool_calls`] 还原成 OpenAI 的 `tool_calls`。
pub fn flatten_messages(messages: &[Value], tools: Option<&Value>) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(block) = tools.and_then(tools_block) {
        parts.push(block);
    }
    for message in messages {
        let role = message
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or("user");
        let content = message.get("content").cloned().unwrap_or(Value::Null);
        let text = content_text(&content);
        match role {
            "system" => parts.push(format!("[System instruction]: {text}")),
            "assistant" => {
                let mut block = format!("[Assistant]: {text}");
                if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
                    for call in calls {
                        let Some(function) = call.get("function") else {
                            continue;
                        };
                        let name = function
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        if name.is_empty() {
                            continue;
                        }
                        let arguments = function.get("arguments").cloned().unwrap_or(json!({}));
                        let arguments = match arguments {
                            Value::String(text) => {
                                serde_json::from_str(&text).unwrap_or(Value::String(text))
                            }
                            other => other,
                        };
                        let payload = json!({ "name": name, "arguments": arguments });
                        block.push_str(&format!("\n```tool_call\n{payload}\n```"));
                    }
                }
                parts.push(block);
            }
            "tool" => {
                let name = message.get("name").and_then(Value::as_str).unwrap_or("");
                let id = message
                    .get("tool_call_id")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                parts.push(format!("[Tool result for {name} ({id})]: {text}"));
            }
            _ => parts.push(text),
        }
    }
    parts
        .into_iter()
        .filter(|part| !part.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// 把 OpenAI `tools` 定义写成一段提示词；没有工具返回 `None`。
fn tools_block(tools: &Value) -> Option<String> {
    let list = tools.as_array()?;
    let mut defs: Vec<Value> = Vec::new();
    for tool in list {
        let function = tool.get("function").unwrap_or(tool);
        let name = function.get("name").and_then(Value::as_str).unwrap_or("");
        if name.is_empty() {
            continue;
        }
        defs.push(json!({
            "name": name,
            "description": function.get("description").cloned().unwrap_or(Value::String(String::new())),
            "parameters": function.get("parameters").cloned().unwrap_or(json!({})),
        }));
    }
    if defs.is_empty() {
        return None;
    }
    let mut body = serde_json::to_string_pretty(&defs).unwrap_or_else(|_| "[]".to_string());
    // 工具定义太长时只留名字与描述：网页版一次能带的提示词有限，塞满会截断用户消息。
    if body.len() > 30_000 {
        let slim: Vec<Value> = defs
            .iter()
            .map(|def| json!({ "name": def["name"], "description": def["description"] }))
            .collect();
        body = serde_json::to_string_pretty(&slim).unwrap_or_else(|_| "[]".to_string());
    }
    Some(format!(
        "[System instruction]: This is an API session. You have NO built-in tools (no web search, no weather cards, no image cards). To call a tool, output exactly one fenced block and nothing else:\n```tool_call\n{{\"name\": \"func_name\", \"arguments\": {{...}}}}\n```\nOnly use tool_call blocks when a tool is needed. Do not answer from memory when a tool can provide the answer.\n\nAvailable tools:\n{body}"
    ))
}

/// 从模型输出里抠出 ```tool_call ...``` 块，返回 `(干净文本, tool_calls)`。
pub fn parse_tool_calls(text: &str) -> (String, Vec<Value>) {
    const MARK: &str = "```tool_call";
    let mut cleaned = String::new();
    let mut rest = text;
    let mut calls: Vec<Value> = Vec::new();
    while let Some(start) = rest.find(MARK) {
        cleaned.push_str(&rest[..start]);
        let after = &rest[start + MARK.len()..];
        let Some(end) = after.find("```") else {
            // 没有收尾：原样保留，别把模型的正文吃掉
            cleaned.push_str(&rest[start..]);
            return (cleaned.trim().to_string(), calls);
        };
        let block = after[..end].trim();
        let original_len = MARK.len() + end + 3;
        match serde_json::from_str::<Value>(block) {
            Ok(value) => {
                let name = value.get("name").and_then(Value::as_str).unwrap_or("");
                if !name.is_empty() {
                    let arguments = value.get("arguments").cloned().unwrap_or(json!({}));
                    let arguments = if arguments.is_string() {
                        arguments
                    } else {
                        Value::String(arguments.to_string())
                    };
                    calls.push(json!({
                        "id": format!("call_{}", crate::workbuddy::hex(8)),
                        "type": "function",
                        "function": { "name": name, "arguments": arguments }
                    }));
                }
            }
            Err(_) => cleaned.push_str(&rest[start..start + original_len]),
        }
        rest = &rest[start + original_len..];
    }
    cleaned.push_str(rest);
    (cleaned.trim().to_string(), calls)
}

fn content_text(content: &Value) -> String {
    if let Some(text) = content.as_str() {
        return text.to_string();
    }
    let Some(list) = content.as_array() else {
        return String::new();
    };
    let mut out: Vec<String> = Vec::new();
    for part in list {
        match part.get("type").and_then(Value::as_str) {
            Some("text") | Some("input_text") | Some("output_text") => {
                if let Some(text) = part.get("text").and_then(Value::as_str) {
                    out.push(text.to_string());
                }
            }
            Some("image_url") | Some("input_image") | Some("image") => {
                out.push("[Image attached]".to_string());
            }
            _ => {}
        }
    }
    out.join(" ")
}

/// 80 槽位的 `f.req` 内层数组。
fn payload_inner(prompt: &str, model: &Model) -> Value {
    let mut inner = vec![Value::Null; 80];
    inner[0] = json!([
        prompt,
        0,
        Value::Null,
        Value::Null,
        Value::Null,
        Value::Null,
        0
    ]);
    inner[1] = json!(["en"]);
    inner[2] = json!([
        "",
        "",
        "",
        Value::Null,
        Value::Null,
        Value::Null,
        Value::Null,
        Value::Null,
        Value::Null,
        ""
    ]);
    inner[6] = json!([0]);
    inner[7] = json!(1);
    inner[10] = json!(1);
    inner[11] = json!(0);
    inner[17] = json!([[model.think]]);
    inner[18] = json!(0);
    inner[27] = json!(1);
    inner[30] = json!([4]);
    // [41]=[2] 是「正常保存到最近对话」；临时会话用 [1]+[45]=1，这里先不做。
    inner[41] = json!([2]);
    inner[53] = json!(0);
    inner[59] = json!(uuid_like());
    inner[61] = json!([]);
    inner[68] = json!(1);
    inner[79] = json!(model.mode);
    Value::Array(inner)
}

fn uuid_like() -> String {
    let raw = crate::workbuddy::hex(16);
    format!(
        "{}-{}-4{}-{}-{}",
        &raw[0..8],
        &raw[8..12],
        &raw[13..16],
        &raw[16..20],
        &raw[20..32]
    )
}

/// 发一次 StreamGenerate，边收边把增量交给 `on_delta`，返回完整文本。
pub fn stream_generate<F: FnMut(&str)>(
    auth: &Auth,
    model: &Model,
    prompt: &str,
    mut on_delta: F,
) -> Result<String, String> {
    let mut last_error = String::new();
    for attempt in 0..2 {
        let info = page_info(auth)?;
        match send_once(auth, model, prompt, &info, &mut on_delta) {
            Ok(text) => return Ok(text),
            Err(err) => {
                last_error = err.clone();
                // 构建号过期时网页端回 405；清缓存重抓一次。
                if attempt == 0 && (err.contains("HTTP 405") || err.contains("过期")) {
                    invalidate_page_cache();
                    continue;
                }
                return Err(err);
            }
        }
    }
    Err(last_error)
}

fn send_once<F: FnMut(&str)>(
    auth: &Auth,
    model: &Model,
    prompt: &str,
    info: &PageInfo,
    on_delta: &mut F,
) -> Result<String, String> {
    let proxy = proxy();
    let agent = crate::fetch::agent_with_proxy(NET_TIMEOUT, Some(NET_TIMEOUT), proxy.as_deref())?;
    let reqid = (std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0))
        % 1_000_000;
    let url = format!("{STREAM_URL}?bl={}&hl=en&_reqid={reqid}&rt=c", info.bl);
    let inner = payload_inner(prompt, model);
    let freq = json!([Value::Null, inner.to_string()]).to_string();
    let mut form: Vec<(&str, &str)> = vec![("f.req", &freq)];
    let at = info.at.as_str();
    if !at.is_empty() {
        form.push(("at", at));
    }
    let call = agent
        .post(&url)
        .set("cookie", &auth.cookie_header())
        .set("user-agent", UA)
        .set("origin", "https://gemini.google.com")
        .set("referer", "https://gemini.google.com/app")
        .set("x-same-domain", "1")
        .set("accept", "*/*");
    let response = call.send_form(&form).map_err(|err| match err {
        ureq::Error::Status(code, response) => {
            let text = response.into_string().unwrap_or_default();
            let detail = extract_error(&text).unwrap_or_default();
            if detail.is_empty() {
                format!("Gemini 返回 HTTP {code}")
            } else {
                format!("Gemini 返回 HTTP {code}：{detail}")
            }
        }
        other => format!("连不上 Gemini：{other}"),
    })?;

    // 轮换后的 __Secure-1PSIDTS 必须落盘，否则下次请求会掉登录。
    for header in response.all("set-cookie") {
        if let Some(value) = cookie_value(header, "__Secure-1PSIDTS") {
            crate::gemini_web::update_psidts(&value);
        }
    }

    let mut reader = BufReader::new(response.into_reader());
    let mut line = String::new();
    let mut previous = String::new();
    let mut final_text = String::new();
    loop {
        line.clear();
        let read = reader
            .read_line(&mut line)
            .map_err(|err| format!("读 Gemini 响应失败：{err}"))?;
        if read == 0 {
            break;
        }
        if let Some(code) = bard_error(&line) {
            return Err(format!(
                "Gemini 拒绝了这次请求（BardErrorInfo [{code}]），可能需要重新登录或稍后再试"
            ));
        }
        let Some(text) = parse_line_text(&line) else {
            continue;
        };
        if text.len() > previous.len() && text.starts_with(&previous) {
            let delta = text[previous.len()..].to_string();
            if !delta.is_empty() {
                on_delta(&delta);
            }
        } else if previous.is_empty() && !text.is_empty() {
            on_delta(&text);
        }
        previous = text.clone();
        final_text = text;
    }
    if final_text.trim().is_empty() {
        return Err("Gemini 没有返回文本（可能被安全策略拦截或需要重新登录）".to_string());
    }
    Ok(final_text)
}

/// 从 `set-cookie` 头里取指定 cookie 的值。
fn cookie_value(header: &str, name: &str) -> Option<String> {
    let first = header.split(';').next()?.trim();
    let (key, value) = first.split_once('=')?;
    (key.trim() == name && !value.trim().is_empty()).then(|| value.trim().to_string())
}

fn bard_error(line: &str) -> Option<String> {
    if !line.contains("BardErrorInfo") {
        return None;
    }
    let start = line.find("BardErrorInfo")?;
    let rest = &line[start..];
    let open = rest.find('[')?;
    let close = rest[open..].find(']')? + open;
    let code = rest[open + 1..close].trim().to_string();
    (!code.is_empty()).then_some(code)
}

/// 一行响应里取最后一个候选文本；不是 `wrb.fr` 行就返回 `None`。
fn parse_line_text(line: &str) -> Option<String> {
    if !line.contains("\"wrb.fr\"") || line.len() < 200 {
        return None;
    }
    let outer: Value = serde_json::from_str(line).ok()?;
    let inner_text = outer.get(0)?.get(2)?.as_str()?;
    if inner_text.len() < 50 {
        return None;
    }
    let inner: Value = serde_json::from_str(inner_text).ok()?;
    let parts = inner.get(4)?.as_array()?;
    let mut texts: Vec<String> = Vec::new();
    for part in parts {
        let Some(list) = part.get(1).and_then(Value::as_array) else {
            continue;
        };
        for item in list {
            if let Some(text) = item.as_str() {
                if !text.is_empty() {
                    texts.push(text.to_string());
                }
            }
        }
    }
    texts.pop()
}

/// 错误体里抠一句人话（`BardErrorInfo [code]` 或普通文本）。
fn extract_error(text: &str) -> Option<String> {
    if let Some(code) = bard_error(text) {
        return Some(format!("BardErrorInfo [{code}]"));
    }
    let flat = text.replace(['\r', '\n'], " ");
    let flat = flat.trim();
    (!flat.is_empty()).then(|| flat.chars().take(200).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_page_token_and_build_label() {
        let html = r#"<script>window.WIZ_global_data = {"SNlM0e":"abc-123","cfb2h":"boq_assistant-bard-web-server_20260716.08_p0"}</script>"#;
        assert_eq!(
            extract_field(html, "\"SNlM0e\":\"").as_deref(),
            Some("abc-123")
        );
        assert_eq!(
            extract_bl(html).as_deref(),
            Some("boq_assistant-bard-web-server_20260716.08_p0")
        );
    }

    #[test]
    fn flattens_openai_messages() {
        let messages = vec![
            json!({ "role": "system", "content": "be brief" }),
            json!({ "role": "user", "content": "hi" }),
            json!({ "role": "assistant", "content": "hello" }),
        ];
        assert_eq!(
            flatten_messages(&messages, None),
            "[System instruction]: be brief\n\nhi\n\n[Assistant]: hello"
        );
    }

    #[test]
    fn tools_are_written_into_the_prompt_and_calls_are_parsed() {
        let tools = json!([{
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "Read a file",
                "parameters": { "type": "object", "properties": { "path": { "type": "string" } } }
            }
        }]);
        let prompt = flatten_messages(&[json!({ "role": "user", "content": "read a.txt" })], Some(&tools));
        assert!(prompt.contains("Available tools:"));
        assert!(prompt.contains("read_file"));

        let reply = "我来读。\n```tool_call\n{\"name\":\"read_file\",\"arguments\":{\"path\":\"a.txt\"}}\n```\n";
        let (clean, calls) = parse_tool_calls(reply);
        assert_eq!(clean, "我来读。");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0]["function"]["name"], "read_file");
        assert_eq!(calls[0]["function"]["arguments"], "{\"path\":\"a.txt\"}");
    }

    #[test]
    fn malformed_tool_block_is_kept_as_text() {
        let reply = "见下：\n```tool_call\nnot-json\n```";
        let (clean, calls) = parse_tool_calls(reply);
        assert!(calls.is_empty());
        assert!(clean.contains("not-json"), "解析失败不能把正文吃掉：{clean}");
    }

    #[test]
    fn extracts_text_from_wrb_line() {
        let line = r#"[["wrb.fr",null,"[null,[\"c_1\",\"r_1\"],null,null,[[\"rc_1\",[\"Hello there\"],null,null,null,null,null,null,[1],\"en\",null,null,[null,null,null,null,null,null,null,[]],null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,[],null,null,null,null,null,null,null,null,[]]]]"]]"#;
        assert_eq!(parse_line_text(line).as_deref(), Some("Hello there"));
    }

    #[test]
    fn detects_upstream_error_code() {
        assert_eq!(
            bard_error("... BardErrorInfo [1037] ...").as_deref(),
            Some("1037")
        );
        assert!(bard_error("normal line").is_none());
    }

    #[test]
    fn reads_rotated_cookie() {
        let header = "__Secure-1PSIDTS=abc; Path=/; Secure; HttpOnly";
        assert_eq!(
            cookie_value(header, "__Secure-1PSIDTS").as_deref(),
            Some("abc")
        );
        assert!(cookie_value(header, "__Secure-1PSID").is_none());
    }

    #[test]
    fn payload_puts_mode_and_think_in_right_slots() {
        let model = crate::gemini_models::find("gemini-web-pro").unwrap();
        let inner = payload_inner("hi", model);
        assert_eq!(inner[79], 3);
        assert_eq!(inner[17], json!([[4]]));
        assert_eq!(inner[41], json!([2]));
        assert_eq!(inner[0][0], "hi");
    }

    #[test]
    #[ignore = "需要外网访问 gemini.google.com"]
    fn live_anonymous_chat() {
        let auth = Auth::default();
        let model = crate::gemini_models::default_model();
        let text = stream_generate(&auth, model, "Reply with exactly: OK", |_| {})
            .expect("匿名请求应该能拿到文本");
        assert!(!text.trim().is_empty(), "返回文本不能为空：{text:?}");
    }
}
