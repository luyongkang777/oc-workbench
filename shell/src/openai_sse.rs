//! OpenAI 兼容的 SSE / usage 输出（Gemini 网页版与 Antigravity 共用）。
//!
//! 两家上游都不是真 token 流：先把完整文本拿到，再按 400 字符切片发 SSE。
//! opencode 的 AI SDK 只要求 `data: {...}\n\n` 与 `data: [DONE]`，这样足够。

use serde_json::{json, Value};

pub fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or(0)
}

pub fn estimate_tokens(text: &str) -> usize {
    text.chars().count() / 4 + 1
}

pub fn sse_body(model: &str, prompt: &str, text: &str) -> String {
    sse_body_with_usage(model, prompt, text, None)
}

/// 同 [`sse_body`]，但最后一块用上游给的真实 usage（含缓存/思考明细）。
pub fn sse_body_with_usage(
    model: &str,
    prompt: &str,
    text: &str,
    final_usage: Option<Value>,
) -> String {
    let id = format!("chatcmpl-{}", crate::workbuddy::hex(12));
    let created = now_secs();
    let mut out = String::new();
    push_event(
        &mut out,
        &json!({
            "id": id,
            "object": "chat.completion.chunk",
            "created": created,
            "model": model,
            "choices": [{ "index": 0, "delta": { "role": "assistant" }, "finish_reason": null }]
        }),
    );
    for chunk in text.chars().collect::<Vec<_>>().chunks(400) {
        let content: String = chunk.iter().collect();
        push_event(
            &mut out,
            &json!({
                "id": id,
                "object": "chat.completion.chunk",
                "created": created,
                "model": model,
                "choices": [{ "index": 0, "delta": { "content": content }, "finish_reason": null }]
            }),
        );
    }
    push_event(
        &mut out,
        &json!({
            "id": id,
            "object": "chat.completion.chunk",
            "created": created,
            "model": model,
            "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }],
            "usage": final_usage.unwrap_or_else(|| usage(prompt, text))
        }),
    );
    out.push_str("data: [DONE]\n\n");
    out
}

/// 带工具调用的 SSE：正文（可选）发完后，一次性发完整 tool_calls。
pub fn sse_tool_body(model: &str, prompt: &str, content: &str, calls: &[Value]) -> String {
    sse_tool_body_with_usage(model, prompt, content, calls, None)
}

/// 同 [`sse_tool_body`]，但最后一块用上游给的真实 usage。
pub fn sse_tool_body_with_usage(
    model: &str,
    prompt: &str,
    content: &str,
    calls: &[Value],
    final_usage: Option<Value>,
) -> String {
    let id = format!("chatcmpl-{}", crate::workbuddy::hex(12));
    let created = now_secs();
    let mut out = String::new();
    push_event(
        &mut out,
        &json!({
            "id": id,
            "object": "chat.completion.chunk",
            "created": created,
            "model": model,
            "choices": [{ "index": 0, "delta": { "role": "assistant" }, "finish_reason": null }]
        }),
    );
    if !content.is_empty() {
        for chunk in content.chars().collect::<Vec<_>>().chunks(400) {
            let text: String = chunk.iter().collect();
            push_event(
                &mut out,
                &json!({
                    "id": id,
                    "object": "chat.completion.chunk",
                    "created": created,
                    "model": model,
                    "choices": [{ "index": 0, "delta": { "content": text }, "finish_reason": null }]
                }),
            );
        }
    }
    let indexed: Vec<Value> = calls
        .iter()
        .enumerate()
        .map(|(index, call)| {
            let mut call = call.clone();
            call["index"] = json!(index);
            call
        })
        .collect();
    push_event(
        &mut out,
        &json!({
            "id": id,
            "object": "chat.completion.chunk",
            "created": created,
            "model": model,
            "choices": [{ "index": 0, "delta": { "tool_calls": indexed }, "finish_reason": null }]
        }),
    );
    push_event(
        &mut out,
        &json!({
            "id": id,
            "object": "chat.completion.chunk",
            "created": created,
            "model": model,
            "choices": [{ "index": 0, "delta": {}, "finish_reason": "tool_calls" }],
            "usage": final_usage.unwrap_or_else(|| usage(prompt, content))
        }),
    );
    out.push_str("data: [DONE]\n\n");
    out
}

/// OpenAI 非流式响应的 usage 段。
pub fn usage(prompt: &str, completion: &str) -> Value {
    json!({
        "prompt_tokens": estimate_tokens(prompt),
        "completion_tokens": estimate_tokens(completion),
        "total_tokens": estimate_tokens(prompt) + estimate_tokens(completion)
    })
}

fn push_event(out: &mut String, value: &Value) {
    out.push_str("data: ");
    out.push_str(&value.to_string());
    out.push_str("\n\n");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sse_contains_role_content_and_done() {
        let body = sse_body("m", "hi", "你好");
        assert!(body.contains("\"role\":\"assistant\""));
        assert!(body.contains("你好"));
        assert!(body.ends_with("data: [DONE]\n\n"));
    }

    #[test]
    fn sse_tool_body_carries_tool_calls_and_finish_reason() {
        let calls = vec![json!({
            "id": "call_1",
            "type": "function",
            "function": { "name": "read_file", "arguments": "{\"path\":\"a.txt\"}" }
        })];
        let body = sse_tool_body("m", "hi", "好的", &calls);
        assert!(body.contains("\"tool_calls\""));
        assert!(body.contains("\"name\":\"read_file\""));
        assert!(body.contains("\"finish_reason\":\"tool_calls\""));
        assert!(body.ends_with("data: [DONE]\n\n"));
    }

    #[test]
    fn estimates_tokens_without_panicking_on_unicode() {
        assert!(estimate_tokens("你好世界") >= 1);
        assert!(estimate_tokens("") >= 1);
    }
}
