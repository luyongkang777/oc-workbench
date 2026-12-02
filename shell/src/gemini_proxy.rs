//! Gemini 网页版对 opencode 暴露的 OpenAI 兼容转发：`/local/gemini/v1/*`。
//!
//! opencode 只会发标准 OpenAI 请求（`Authorization: Bearer <apiKey>`），
//! 这里用独立的本机密钥认它，再把消息拍平、补 Cookie/XSRF、调 `StreamGenerate`。
//!
//! | 接口 | 作用 |
//! |---|---|
//! | `GET  /local/gemini/v1/models`           | 网页版档位表 |
//! | `POST /local/gemini/v1/chat/completions` | 非流式 JSON / 伪流式 SSE |
//!
//! 网页端没有原生 function calling：工具调用靠提示词协议（见 gemini_client），
//! 能解析成标准 tool_calls 就返回 tool_calls，解析不出就当普通文本。
//! 流式仍是伪流式（400 字符切片），opencode 侧能正常逐段显示。

use serde_json::{json, Value};
use tiny_http::{Header, Method, Request};

use crate::body::{read_body_with_timeout, BodyRead, MAX_BODY};
use crate::openai_sse::{now_secs, sse_body, sse_tool_body, usage};
use crate::{gemini_client, gemini_models, gemini_web};

pub fn handle(request: Request, path: &str, _url: &str) {
    if !authorized(&request) {
        let _ = crate::server::respond_json(
            request,
            401,
            json!({ "error": { "message": "Gemini 本地转发密钥不对", "type": "unauthorized" } })
                .to_string(),
        );
        return;
    }
    match path {
        "/local/gemini/v1/models" => models_endpoint(request),
        "/local/gemini/v1/chat/completions" => chat_endpoint(request),
        _ => {
            let _ = crate::server::json_error(request, 404, "未知的 Gemini 转发路径");
        }
    }
}

fn authorized(request: &Request) -> bool {
    let expected = format!("Bearer {}", gemini_web::local_key());
    request.headers().iter().any(|header| {
        header.field.equiv("authorization") && header.value.as_str().trim() == expected
    })
}

fn models_endpoint(request: Request) {
    if request.method() != &Method::Get {
        let _ = crate::server::json_error(request, 405, "模型列表只支持 GET");
        return;
    }
    let body = json!({ "object": "list", "data": gemini_models::openai_models() });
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
    let requested = payload
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let model = gemini_models::find(&requested).unwrap_or_else(gemini_models::default_model);
    let messages = payload
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let tools = payload.get("tools").cloned();
    let prompt = gemini_client::flatten_messages(&messages, tools.as_ref());
    if prompt.trim().is_empty() {
        let _ = crate::server::json_error(request, 400, "消息里没有可发送的文本");
        return;
    }
    let stream = payload
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let model_id = if requested.is_empty() {
        model.id.to_string()
    } else {
        requested
    };

    let auth = gemini_web::load();
    let text = match gemini_client::stream_generate(&auth, model, &prompt, |_| {}) {
        Ok(text) => text,
        Err(err) => {
            let _ = crate::server::respond_json(
                request,
                502,
                json!({ "error": { "message": err, "type": "upstream_error" } }).to_string(),
            );
            return;
        }
    };
    let (content, tool_calls) = gemini_client::parse_tool_calls(&text);
    let has_tools = !tool_calls.is_empty();

    if stream {
        let body = if has_tools {
            sse_tool_body(&model_id, &prompt, &content, &tool_calls)
        } else {
            sse_body(&model_id, &prompt, &content)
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

    let message = if has_tools {
        json!({
            "role": "assistant",
            "content": if content.is_empty() { Value::Null } else { json!(content) },
            "tool_calls": tool_calls
        })
    } else {
        json!({ "role": "assistant", "content": content })
    };
    let finish = if has_tools { "tool_calls" } else { "stop" };
    let body = json!({
        "id": format!("chatcmpl-{}", crate::workbuddy::hex(12)),
        "object": "chat.completion",
        "created": now_secs(),
        "model": model_id,
        "choices": [{
            "index": 0,
            "message": message,
            "finish_reason": finish
        }],
        "usage": usage(&prompt, &content)
    });
    let _ = crate::server::respond_json(request, 200, body.to_string());
}
