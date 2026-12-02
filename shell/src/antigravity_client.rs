//! Antigravity / Code Assist 的 HTTP 客户端：模型表、SSE 聊天、原生工具调用。
//!
//! 只在 `daily-cloudcode-pa.googleapis.com` 上工作：生产域名对当前客户端返回 429，
//! `agy` CLI 自己也走 daily（从它的日志确认）。请求头必须带 CLI 的完整 User-Agent，
//! 否则会回「This version of Antigravity is no longer supported」。

use std::io::{BufRead, BufReader};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::antigravity_auth::{self, HOST, UA};
use crate::antigravity_convert::{self, ParseState};
use crate::antigravity_models::{self, Model};

const NET_TIMEOUT: Duration = Duration::from_secs(60);
static MODELS_CACHE: Mutex<Option<(Instant, Vec<Model>)>> = Mutex::new(None);

fn post(path: &str, body: Value, token: &str) -> Result<ureq::Response, String> {
    let agent = crate::fetch::agent(NET_TIMEOUT, Some(NET_TIMEOUT))?;
    agent
        .post(&format!("{HOST}{path}"))
        .set("authorization", &format!("Bearer {token}"))
        .set("user-agent", UA)
        .set("content-type", "application/json")
        .send_json(body)
        .map_err(|err| match err {
            ureq::Error::Status(code, response) => {
                let text = response.into_string().unwrap_or_default();
                let detail = extract_error(&text);
                if code == 429 {
                    "Antigravity 配额用完了（5 小时/周窗口），请到 Antigravity 查看重置时间"
                        .to_string()
                } else if text.contains("no longer supported") {
                    "Antigravity 版本过旧，请更新 Antigravity 后重试".to_string()
                } else if detail.is_empty() {
                    format!("Antigravity 返回 HTTP {code}")
                } else {
                    format!("Antigravity 返回 HTTP {code}：{detail}")
                }
            }
            other => format!("连不上 Antigravity：{other}"),
        })
}

fn extract_error(text: &str) -> String {
    if let Ok(value) = serde_json::from_str::<Value>(text) {
        if let Some(message) = value
            .get("error")
            .and_then(|error| error.get("message"))
            .and_then(Value::as_str)
        {
            return message.chars().take(200).collect();
        }
    }
    text.replace(['\r', '\n'], " ")
        .trim()
        .chars()
        .take(200)
        .collect()
}

/// 拉一次 `fetchAvailableModels`，只留 Gemini 模型。
pub fn fetch_models() -> Result<Vec<Model>, String> {
    let mut token = antigravity_auth::ensure_token()?;
    let response = match post("/v1internal:fetchAvailableModels", json!({}), &token.access) {
        Ok(response) => response,
        Err(err) if err.contains("HTTP 401") => {
            token = antigravity_auth::force_refresh()?;
            post("/v1internal:fetchAvailableModels", json!({}), &token.access)?
        }
        Err(err) => return Err(err),
    };
    let value: Value = response
        .into_json()
        .map_err(|err| format!("模型列表不是 JSON：{err}"))?;
    let Some(map) = value.get("models").and_then(Value::as_object) else {
        return Err("Antigravity 模型列表里没有 models".to_string());
    };
    let mut out: Vec<Model> = Vec::new();
    for (id, info) in map {
        let provider = info
            .get("apiProvider")
            .and_then(Value::as_str)
            .unwrap_or("");
        if provider != "API_PROVIDER_GOOGLE_GEMINI" {
            continue;
        }
        out.push(Model {
            id: id.clone(),
            name: info
                .get("displayName")
                .and_then(Value::as_str)
                .unwrap_or(id)
                .to_string(),
            context: info
                .get("maxTokens")
                .and_then(Value::as_u64)
                .unwrap_or(antigravity_models::FALLBACK_CONTEXT),
            output: info
                .get("maxOutputTokens")
                .and_then(Value::as_u64)
                .unwrap_or(antigravity_models::FALLBACK_OUTPUT),
            remaining: info
                .get("quotaInfo")
                .and_then(|quota| quota.get("remainingFraction"))
                .and_then(Value::as_f64),
            reset: info
                .get("quotaInfo")
                .and_then(|quota| quota.get("resetTime"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        });
    }
    if out.is_empty() {
        return Err("Antigravity 没有返回可用的 Gemini 模型".to_string());
    }
    out.sort_by(|left, right| left.name.cmp(&right.name));
    // 上游声明了默认 Agent 模型（通常是最新的 Gemini 4），放到第一，代理默认用它。
    if let Some(default_id) = value.get("defaultAgentModelId").and_then(Value::as_str) {
        if let Some(index) = out.iter().position(|model| model.id == default_id) {
            let model = out.remove(index);
            out.insert(0, model);
        }
    }
    Ok(out)
}

/// 带缓存的模型表；失败时用内置兜底，不让面板空着。
pub fn models() -> Vec<Model> {
    if let Ok(cache) = MODELS_CACHE.lock() {
        if let Some((at, models)) = cache.as_ref() {
            if at.elapsed() < Duration::from_secs(300) {
                return models.clone();
            }
        }
    }
    match fetch_models() {
        Ok(models) => {
            if let Ok(mut cache) = MODELS_CACHE.lock() {
                *cache = Some((Instant::now(), models.clone()));
            }
            models
        }
        Err(_) => antigravity_models::fallback(),
    }
}

/// 最紧的剩余比例与对应重置时间；拿不到返回 None，不编数字。
pub fn quota(models: &[Model]) -> (Option<f64>, String) {
    let mut min: Option<f64> = None;
    let mut reset = String::new();
    for model in models {
        let Some(remaining) = model.remaining else {
            continue;
        };
        if min.map_or(true, |current| remaining < current) {
            min = Some(remaining);
            reset = model.reset.clone();
        }
    }
    (min, reset)
}

/// 发一次 `streamGenerateContent`，解析成 `ParseState`。
pub fn chat(model: &str, request: Value) -> Result<ParseState, String> {
    let project = antigravity_auth::project()?;
    let mut token = antigravity_auth::ensure_token()?;
    let body = json!({
        "model": model,
        "project": project.id,
        "request": request,
    });
    for attempt in 0..2 {
        let response = match post(
            "/v1internal:streamGenerateContent?alt=sse",
            body.clone(),
            &token.access,
        ) {
            Ok(response) => response,
            Err(err) if attempt == 0 && err.contains("HTTP 401") => {
                token = antigravity_auth::force_refresh()?;
                continue;
            }
            Err(err) => return Err(err),
        };
        return parse_stream(response);
    }
    Err("Antigravity 登录态失效，请打开 Antigravity 重新登录".to_string())
}

fn parse_stream(response: ureq::Response) -> Result<ParseState, String> {
    let mut state = ParseState::default();
    let mut reader = BufReader::new(response.into_reader());
    let mut line = String::new();
    loop {
        line.clear();
        let read = reader
            .read_line(&mut line)
            .map_err(|err| format!("读 Antigravity 响应失败：{err}"))?;
        if read == 0 {
            break;
        }
        let Some(data) = line.trim().strip_prefix("data: ") else {
            continue;
        };
        if data.trim() == "[DONE]" {
            break;
        }
        let Ok(value) = serde_json::from_str::<Value>(data) else {
            continue;
        };
        if let Some(message) = value
            .get("error")
            .and_then(|error| error.get("message"))
            .and_then(Value::as_str)
        {
            return Err(format!("Antigravity 拒绝了请求：{message}"));
        }
        antigravity_convert::parse_event(&value, &mut state);
    }
    if state.text.trim().is_empty() && state.calls.is_empty() {
        return Err("Antigravity 没有返回文本或工具调用".to_string());
    }
    Ok(state)
}

/// 把 Gemini usage 换成 OpenAI usage；拿不到就用估算。
///
/// Gemini 的 `promptTokenCount` 是**总提示词**，`cachedContentTokenCount` 是其中命中
/// 隐式缓存的部分；OpenAI 侧用 `prompt_tokens_details.cached_tokens` 表达。
/// `candidatesTokenCount` 是正文输出，`thoughtsTokenCount` 是思考（单独放 details）。
pub fn usage(state: &ParseState, prompt: &str) -> Value {
    if let Some(usage) = state.usage.as_ref() {
        let input = usage
            .get("promptTokenCount")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let cached = usage
            .get("cachedContentTokenCount")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let output = usage
            .get("candidatesTokenCount")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let reasoning = usage
            .get("thoughtsTokenCount")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let total = usage
            .get("totalTokenCount")
            .and_then(Value::as_u64)
            .unwrap_or(input + output + reasoning);
        if input + output + reasoning > 0 {
            return json!({
                "prompt_tokens": input,
                "completion_tokens": output,
                "total_tokens": total,
                "prompt_tokens_details": { "cached_tokens": cached },
                "completion_tokens_details": { "reasoning_tokens": reasoning },
                // 兼容部分 OpenAI 兼容层/统计工具使用的别名
                "cache_read_input_tokens": cached,
                "cache_creation_input_tokens": 0
            });
        }
    }
    crate::openai_sse::usage(prompt, &state.text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_openai_style_error() {
        let text = r#"{"error":{"message":"Resource exhausted"}}"#;
        assert_eq!(extract_error(text), "Resource exhausted");
    }

    #[test]
    fn maps_cached_and_reasoning_usage() {
        let mut state = ParseState::default();
        state.usage = Some(json!({
            "promptTokenCount": 4041,
            "candidatesTokenCount": 2,
            "totalTokenCount": 4084,
            "cachedContentTokenCount": 1984,
            "thoughtsTokenCount": 41
        }));
        let usage = usage(&state, "hi");
        assert_eq!(usage["prompt_tokens"], 4041);
        assert_eq!(usage["prompt_tokens_details"]["cached_tokens"], 1984);
        assert_eq!(usage["completion_tokens"], 2);
        assert_eq!(usage["completion_tokens_details"]["reasoning_tokens"], 41);
        assert_eq!(usage["cache_read_input_tokens"], 1984);
    }

    #[test]
    fn maps_usage_from_gemini() {
        let mut state = ParseState::default();
        state.usage = Some(json!({ "promptTokenCount": 10, "candidatesTokenCount": 3 }));
        let usage = usage(&state, "hi");
        assert_eq!(usage["prompt_tokens"], 10);
        assert_eq!(usage["completion_tokens"], 3);
    }

    #[test]
    #[ignore = "需要本机 Antigravity 已登录 + 外网"]
    fn live_antigravity_refresh() {
        let token = crate::antigravity_auth::force_refresh().expect("刷新应该成功");
        assert!(!token.access.is_empty());
        assert!(token.expiry_ms > 0);
    }

    #[test]
    #[ignore = "需要本机 Antigravity 已登录 + 外网"]
    fn live_antigravity_chat() {
        let models = crate::antigravity_client::models();
        assert!(!models.is_empty(), "模型表不能为空");
        let request = json!({
            "contents": [{ "role": "user", "parts": [{ "text": "Reply with exactly: OK" }] }]
        });
        let state = crate::antigravity_client::chat(&models[0].id, request)
            .expect("Antigravity 订阅请求应该成功");
        assert!(!state.text.trim().is_empty(), "返回文本不能为空");
    }

    #[test]
    #[ignore = "需要本机 Antigravity 已登录 + 外网"]
    fn live_antigravity_accepts_opencode_tool_schema() {
        let models = crate::antigravity_client::models();
        let model = models.first().expect("至少一个模型");
        let tools = json!([{
            "type": "function",
            "function": {
                "name": "grep",
                "description": "search files",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string" },
                        "limit": { "type": "integer", "minimum": 1, "exclusiveMinimum": 0 }
                    },
                    "required": ["pattern"]
                }
            }
        }]);
        let request = crate::antigravity_convert::build_request(
            &[json!({ "role": "user", "content": "Reply with exactly: OK" })],
            Some(&tools),
            &json!({}),
        );
        let state = crate::antigravity_client::chat(&model.id, request)
            .expect("带 exclusiveMinimum 的 schema 不能被上游 400");
        assert!(!state.text.trim().is_empty());
    }

    #[test]
    #[ignore = "需要本机 Antigravity 已登录 + 外网"]
    fn live_antigravity_tool_signature_roundtrip() {
        crate::antigravity_signatures::clear();
        let models = crate::antigravity_client::models();
        let model = models.first().expect("至少一个模型");
        let tools = json!([{
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "Read a file",
                "parameters": { "type": "OBJECT", "properties": { "path": { "type": "STRING" } }, "required": ["path"] }
            }
        }]);
        let first = crate::antigravity_convert::build_request(
            &[json!({ "role": "user", "content": "Use read_file to read README.md. Call the tool now." })],
            Some(&tools),
            &json!({}),
        );
        let state = crate::antigravity_client::chat(&model.id, first)
            .expect("第一轮工具调用应该成功");
        assert!(!state.calls.is_empty(), "第一轮应该返回 functionCall");
        assert!(!state.signatures.is_empty(), "上游应该带 thoughtSignature");
        crate::antigravity_signatures::remember_state(&state.calls, &state.signatures);
        let call = state.calls[0].clone();
        let id = call["id"].as_str().unwrap_or("").to_string();
        let second = crate::antigravity_convert::build_request(
            &[
                json!({ "role": "user", "content": "Use read_file to read README.md. Call the tool now." }),
                json!({ "role": "assistant", "tool_calls": [call] }),
                json!({ "role": "tool", "tool_call_id": id, "name": "read_file", "content": "README first line" }),
            ],
            Some(&tools),
            &json!({}),
        );
        let result = crate::antigravity_client::chat(&model.id, second)
            .expect("第二轮带 thoughtSignature 不能 400");
        assert!(!result.text.trim().is_empty() || !result.calls.is_empty());
        crate::antigravity_signatures::clear();
    }

    #[test]
    #[ignore = "需要本机 Antigravity 已登录 + 外网"]
    fn live_antigravity_tool_call() {
        let models = crate::antigravity_client::models();
        let model = models
            .iter()
            .find(|model| model.id.contains("carbon-high"))
            .or_else(|| models.first())
            .expect("至少一个模型");
        let request = json!({
            "contents": [{ "role": "user", "parts": [{ "text": "Use read_file to read README.md. Call the tool now." }] }],
            "tools": [{ "functionDeclarations": [{
                "name": "read_file",
                "description": "Read a file",
                "parameters": { "type": "OBJECT", "properties": { "path": { "type": "STRING" } }, "required": ["path"] }
            }]}],
            "toolConfig": { "functionCallingConfig": { "mode": "AUTO" } }
        });
        let state = crate::antigravity_client::chat(&model.id, request)
            .expect("Antigravity 工具调用应该成功");
        assert!(!state.calls.is_empty(), "应该返回 functionCall");
    }
}
