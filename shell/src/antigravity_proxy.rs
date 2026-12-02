//! Antigravity 订阅对 opencode 暴露的 OpenAI 兼容转发：`/local/antigravity/v1/*`。
//!
//! | 接口 | 作用 |
//! |---|---|
//! | `GET  /local/antigravity/v1/models`           | Antigravity 当前可用的 Gemini 4 档位 |
//! | `POST /local/antigravity/v1/chat/completions` | 非流式 JSON / 伪流式 SSE |
//!
//! 上游是 Gemini 原生格式，原生工具调用可用；这里只做协议翻译，不替用户执行工具。

use serde_json::{json, Value};
use tiny_http::{Header, Method, Request};

use crate::antigravity_auth;
use crate::antigravity_convert;
use crate::antigravity_models;
use crate::body::{read_body_with_timeout, BodyRead, MAX_BODY};
use crate::openai_sse::{sse_body_with_usage, sse_tool_body_with_usage};

pub fn handle(request: Request, path: &str, _url: &str) {
    if !authorized(&request) {
        let _ = crate::server::respond_json(
            request,
            401,
            json!({ "error": { "message": "Antigravity 本地转发密钥不对", "type": "unauthorized" } })
                .to_string(),
        );
        return;
    }
    match path {
        "/local/antigravity/v1/models" => models_endpoint(request),
        "/local/antigravity/v1/chat/completions" => chat_endpoint(request),
        _ => {
            let _ = crate::server::json_error(request, 404, "未知的 Antigravity 转发路径");
        }
    }
}

fn authorized(request: &Request) -> bool {
    let expected = format!("Bearer {}", antigravity_auth::local_key());
    request.headers().iter().any(|header| {
        header.field.equiv("authorization") && header.value.as_str().trim() == expected
    })
}

fn models_endpoint(request: Request) {
    if request.method() != &Method::Get {
        let _ = crate::server::json_error(request, 405, "模型列表只支持 GET");
        return;
    }
    let models = crate::antigravity_client::models();
    let body = json!({
        "object": "list",
        "data": antigravity_models::openai_models(&models)
    });
    let _ = crate::server::respond_json(request, 200, body.to_string());
}

fn chat_endpoint(request: Request) {
    if request.method() != &Method::Post {
        let _ = crate::server::json_error(request, 405, "聊天只支持 POST");
        return;
    }
    let Some((request, read)) = read_body_with_timeout(request, MAX_BODY) else {
        return;
    };
    let body = match read {
        BodyRead::Ok(body) => body,
        BodyRead::TooLarge => {
            let _ = crate::server::json_error(request, 413, "请求体超过 10MB 上限");
            return;
        }
        BodyRead::Failed(err) => {
            let _ = crate::server::json_error(request, 400, &format!("读请求体失败：{err}"));
            return;
        }
    };
    let payload: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(err) => {
            let _ = crate::server::json_error(request, 400, &format!("请求体不是 JSON：{err}"));
            return;
        }
    };
    let messages = payload
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let tools = payload.get("tools").cloned();
    if messages.is_empty() {
        let _ = crate::server::json_error(request, 400, "消息不能为空");
        return;
    }
    let requested = payload
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let models = crate::antigravity_client::models();
    let model = antigravity_models::find(&models, &requested)
        .map(|model| model.id.clone())
        .or_else(|| models.first().map(|model| model.id.clone()))
        .unwrap_or_else(|| "gemini-4-neon-high".to_string());
    let request_body = antigravity_convert::build_request(&messages, tools.as_ref(), &payload);
    let state = match crate::antigravity_client::chat(&model, request_body) {
        Ok(state) => state,
        Err(err) => {
            let _ = crate::server::respond_json(
                request,
                502,
                json!({ "error": { "message": err, "type": "upstream_error" } }).to_string(),
            );
            return;
        }
    };
    // 记住本轮 functionCall 的 thoughtSignature，下一轮带回给上游。
    crate::antigravity_signatures::remember_state(&state.calls, &state.signatures);
    crate::append_log(&format!(
        "[antigravity] 响应 calls={} sigs={}\n",
        state.calls.len(),
        state.signatures.len()
    ));
    let stream = payload
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let prompt = serde_json::to_string(&messages).unwrap_or_default();
    let real_usage = crate::antigravity_client::usage(&state, &prompt);
    let content = state.text.clone();
    let calls = state.calls.clone();

    if stream {
        let body = if calls.is_empty() {
            sse_body_with_usage(&model, &prompt, &content, Some(real_usage))
        } else {
            sse_tool_body_with_usage(&model, &prompt, &content, &calls, Some(real_usage))
        };
        let mut response = tiny_http::Response::from_data(body.into_bytes());
        for (name, value) in [
            ("content-type", "text/event-stream; charset=utf-8"),
            ("cache-control", "no-cache, no-transform"),
            ("x-accel-buffering", "no"),
        ] {
            if let Ok(header) = Header::from_bytes(name.as_bytes(), value.as_bytes()) {
                response.add_header(header);
            }
        }
        let _ = request.respond(response);
        return;
    }

    let message = if calls.is_empty() {
        json!({ "role": "assistant", "content": content })
    } else {
        json!({
            "role": "assistant",
            "content": if content.is_empty() { Value::Null } else { json!(content) },
            "tool_calls": calls
        })
    };
    let finish = if state.calls.is_empty() {
        "stop"
    } else {
        "tool_calls"
    };
    let body = json!({
        "id": format!("chatcmpl-{}", crate::workbuddy::hex(12)),
        "object": "chat.completion",
        "created": crate::openai_sse::now_secs(),
        "model": model,
        "choices": [{ "index": 0, "message": message, "finish_reason": finish }],
        "usage": real_usage
    });
    let _ = crate::server::respond_json(request, 200, body.to_string());
}
