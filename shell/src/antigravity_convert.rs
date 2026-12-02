//! OpenAI 格式 ↔ Gemini `generateContent` 格式的转换。
//!
//! Antigravity 的 Code Assist 接口吃的是 Gemini 原生格式：
//! `contents[].parts[]`（text / inlineData / functionCall / functionResponse）、
//! `systemInstruction`、`tools[].functionDeclarations`。这里把 opencode 发来的
//! OpenAI `messages` / `tools` 换过去，再把 SSE 响应换回来。

use std::collections::{HashMap, HashSet};

use serde_json::{json, Map, Value};

#[derive(Default)]
pub struct ParseState {
    pub text: String,
    pub calls: Vec<Value>,
    pub finish: String,
    pub usage: Option<Value>,
    /// tool_call id → 上游的 thoughtSignature（Gemini 3/4 多轮工具调用必需）
    pub signatures: HashMap<String, String>,
}

/// OpenAI 请求 → Gemini `request` 对象。
pub fn build_request(messages: &[Value], tools: Option<&Value>, params: &Value) -> Value {
    let mut contents: Vec<Value> = Vec::new();
    let mut system: Vec<Value> = Vec::new();
    let mut call_names: HashMap<String, String> = HashMap::new();
    // 缺少 thoughtSignature 的旧工具调用：不能发回上游（会 400），
    // 连同它的 tool 结果一起丢弃，让模型重新生成一次。
    let mut missing_calls: HashSet<String> = HashSet::new();
    let mut dropped = 0usize;
    let mut dropped_details: Vec<String> = Vec::new();

    for message in messages {
        let role = message
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or("user");
        let content = message.get("content").cloned().unwrap_or(Value::Null);
        match role {
            "system" => {
                let text = content_text(&content);
                if !text.trim().is_empty() {
                    system.push(json!({ "text": text }));
                }
            }
            "assistant" => {
                let mut parts: Vec<Value> = Vec::new();
                let text = content_text(&content);
                if !text.is_empty() {
                    parts.push(json!({ "text": text }));
                }
                if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
                    // 先整理出每个调用和它的签名。Gemini 并行调用多个工具时，
                    // 只在**第一个** functionCall 上带 thoughtSignature；后面的调用
                    // 本来就没有签名，不能当缺签名丢掉。
                    let mut prepared: Vec<(String, String, Value, Option<String>)> = Vec::new();
                    for call in calls {
                        let Some(function) = call.get("function") else {
                            continue;
                        };
                        let name = function.get("name").and_then(Value::as_str).unwrap_or("");
                        if name.is_empty() {
                            continue;
                        }
                        let id = call
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let args = function.get("arguments").cloned().unwrap_or(json!({}));
                        let args = match args {
                            Value::String(text) => {
                                serde_json::from_str(&text).unwrap_or(Value::String(text))
                            }
                            other => other,
                        };
                        let args_text = args.to_string();
                        let signature =
                            crate::antigravity_signatures::get(&id, name, &args_text);
                        prepared.push((id, name.to_string(), args, signature));
                    }
                    let first_signed = prepared
                        .first()
                        .map(|(_, _, _, signature)| signature.is_some())
                        .unwrap_or(true);
                    if !prepared.is_empty() && !first_signed {
                        // 第一个调用没有签名（修复前/重启丢缓存/上游异常）：
                        // 整个 tool_calls 批次发回去必 400，连同 tool 结果一起丢弃，
                        // 让模型重新生成这一批调用。
                        for (id, name, _, _) in &prepared {
                            if !id.is_empty() {
                                missing_calls.insert(id.clone());
                            }
                            dropped += 1;
                            if dropped_details.len() < 200 {
                                dropped_details.push(format!(
                                    "{}:{}:has_name={}",
                                    id,
                                    name,
                                    crate::antigravity_signatures::has_name(name)
                                ));
                            }
                        }
                    } else {
                        // 第一个签名在就整批保留；后面的调用有签名就带上，没有就省略。
                        for (id, name, args, signature) in prepared {
                            if !id.is_empty() {
                                call_names.insert(id, name.clone());
                            }
                            let mut part =
                                json!({ "functionCall": { "name": name, "args": args } });
                            if let Some(signature) = signature {
                                part["thoughtSignature"] = json!(signature);
                            }
                            parts.push(part);
                        }
                    }
                }
                push_content(&mut contents, "model", parts);
            }
            "tool" => {
                let id = message
                    .get("tool_call_id")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if missing_calls.contains(id) {
                    // 对应的 functionCall 已经丢弃，不能再单独发 functionResponse。
                    continue;
                }
                let name = message
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| call_names.get(id).cloned())
                    .unwrap_or_default();
                if name.is_empty() {
                    continue;
                }
                let text = content_text(&content);
                let part = json!({
                    "functionResponse": {
                        "name": name,
                        "response": { "result": text }
                    }
                });
                push_content(&mut contents, "user", vec![part]);
            }
            _ => {
                let parts = content_parts(&content);
                push_content(&mut contents, "user", parts);
            }
        }
    }

    if dropped > 0 {
        let head = dropped_details.iter().take(3).cloned().collect::<Vec<_>>().join(", ");
        let tail = dropped_details.iter().rev().take(3).cloned().collect::<Vec<_>>().join(", ");
        crate::append_log(&format!(
            "[antigravity] 丢弃 {dropped} 个缺少 thought_signature 的旧工具调用；head=[{head}] tail=[{tail}]\n"
        ));
    }

    let mut request = json!({ "contents": contents });
    if !system.is_empty() {
        request["systemInstruction"] = json!({ "parts": system });
    }
    if let Some(declarations) = tools.and_then(tool_declarations) {
        request["tools"] = json!([{ "functionDeclarations": declarations }]);
        request["toolConfig"] = json!({ "functionCallingConfig": { "mode": "AUTO" } });
    }
    let mut generation = Map::new();
    if let Some(value) = params.get("temperature").and_then(Value::as_f64) {
        generation.insert("temperature".to_string(), json!(value));
    }
    if let Some(value) = params
        .get("max_completion_tokens")
        .or_else(|| params.get("max_tokens"))
        .and_then(Value::as_u64)
    {
        generation.insert("maxOutputTokens".to_string(), json!(value));
    }
    if let Some(value) = params.get("top_p").and_then(Value::as_f64) {
        generation.insert("topP".to_string(), json!(value));
    }
    if !generation.is_empty() {
        request["generationConfig"] = Value::Object(generation);
    }
    request
}

fn push_content(contents: &mut Vec<Value>, role: &str, parts: Vec<Value>) {
    if parts.is_empty() {
        return;
    }
    if let Some(last) = contents.last_mut() {
        if last.get("role").and_then(Value::as_str) == Some(role) {
            if let Some(list) = last.get_mut("parts").and_then(Value::as_array_mut) {
                list.extend(parts);
                return;
            }
        }
    }
    contents.push(json!({ "role": role, "parts": parts }));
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
            _ => {}
        }
    }
    out.join("\n")
}

/// 用户消息的 parts：文本 + data URL 图片（远程 URL 不抓，标注一下）。
fn content_parts(content: &Value) -> Vec<Value> {
    if let Some(text) = content.as_str() {
        return (!text.is_empty())
            .then(|| vec![json!({ "text": text })])
            .unwrap_or_default();
    }
    let Some(list) = content.as_array() else {
        return Vec::new();
    };
    let mut parts: Vec<Value> = Vec::new();
    for part in list {
        match part.get("type").and_then(Value::as_str) {
            Some("text") | Some("input_text") | Some("output_text") => {
                if let Some(text) = part.get("text").and_then(Value::as_str) {
                    if !text.is_empty() {
                        parts.push(json!({ "text": text }));
                    }
                }
            }
            Some("image_url") | Some("input_image") | Some("image") => {
                let url = part
                    .get("image_url")
                    .and_then(|node| node.get("url").or(Some(node)))
                    .and_then(Value::as_str)
                    .or_else(|| part.get("url").and_then(Value::as_str))
                    .unwrap_or("");
                if let Some((mime, data)) = parse_data_url(url) {
                    parts.push(json!({ "inlineData": { "mimeType": mime, "data": data } }));
                } else {
                    parts.push(json!({ "text": "[Image omitted: only data: URLs are supported]" }));
                }
            }
            _ => {}
        }
    }
    parts
}

fn parse_data_url(url: &str) -> Option<(String, String)> {
    let rest = url.strip_prefix("data:")?;
    let (meta, data) = rest.split_once(',')?;
    let mime = meta.split(';').next().unwrap_or("image/png").to_string();
    if !meta.contains(";base64") {
        return None;
    }
    Some((mime, data.to_string()))
}

fn tool_declarations(tools: &Value) -> Option<Vec<Value>> {
    let list = tools.as_array()?;
    let mut out: Vec<Value> = Vec::new();
    for tool in list {
        let function = tool.get("function").unwrap_or(tool);
        let name = function.get("name").and_then(Value::as_str).unwrap_or("");
        if name.is_empty() {
            continue;
        }
        let parameters = function
            .get("parameters")
            .map(to_gemini_schema)
            .unwrap_or_else(|| json!({ "type": "OBJECT", "properties": {} }));
        out.push(json!({
            "name": name,
            "description": function.get("description").cloned().unwrap_or(Value::String(String::new())),
            "parameters": parameters,
        }));
    }
    (!out.is_empty()).then_some(out)
}

/// OpenAI 的 JSON Schema（小写 type）→ Gemini Schema（大写枚举）。
///
/// Gemini 的 `function_declarations[].parameters` 只认一小撮字段：
/// `type/description/nullable/enum/items/properties/required/minItems/...`。
/// opencode 的工具 schema 会带 `exclusiveMinimum`、`minimum`、`additionalProperties`、
/// `format` 等标准 JSON Schema 字段，原样透传会被上游 400 拒掉
/// （实测：Unknown name "exclusiveMinimum"）。这里做白名单，递归清洗。
fn to_gemini_schema(value: &Value) -> Value {
    let Value::Object(map) = value else {
        return value.clone();
    };
    let mut out = Map::new();
    let mut nullable = false;

    if let Some(kind) = map.get("type") {
        let (name, is_nullable) = schema_type(kind);
        nullable = is_nullable;
        if let Some(name) = name {
            out.insert("type".to_string(), json!(name));
        }
    }
    if nullable {
        out.insert("nullable".to_string(), json!(true));
    }
    if let Some(description) = map.get("description") {
        out.insert("description".to_string(), description.clone());
    }
    if let Some(list) = map.get("enum").and_then(Value::as_array) {
        let values: Vec<Value> = list
            .iter()
            .map(|item| match item {
                Value::String(text) => json!(text),
                other => json!(other.to_string()),
            })
            .collect();
        out.insert("enum".to_string(), Value::Array(values));
    }
    for key in [
        "minItems",
        "maxItems",
        "minProperties",
        "maxProperties",
        "minLength",
        "maxLength",
        "pattern",
    ] {
        if let Some(child) = map.get(key) {
            out.insert(key.to_string(), child.clone());
        }
    }
    if let Some(props) = map.get("properties").and_then(Value::as_object) {
        let mut converted = Map::new();
        for (name, schema) in props {
            converted.insert(name.clone(), to_gemini_schema(schema));
        }
        out.insert("properties".to_string(), Value::Object(converted));
        out.entry("type".to_string()).or_insert(json!("OBJECT"));
    }
    if let Some(items) = map.get("items") {
        let items = items
            .as_array()
            .and_then(|list| list.first())
            .unwrap_or(items);
        if !items.is_null() {
            out.insert("items".to_string(), to_gemini_schema(items));
            out.entry("type".to_string()).or_insert(json!("ARRAY"));
        }
    }
    if let Some(list) = map.get("required").and_then(Value::as_array) {
        let required: Vec<Value> = list
            .iter()
            .filter_map(Value::as_str)
            .map(|name| json!(name))
            .collect();
        if !required.is_empty() {
            out.insert("required".to_string(), Value::Array(required));
        }
    }
    if let Some(list) = map.get("anyOf").and_then(Value::as_array) {
        let converted: Vec<Value> = list.iter().map(to_gemini_schema).collect();
        if !converted.is_empty() {
            out.insert("anyOf".to_string(), Value::Array(converted));
        }
    }
    Value::Object(out)
}

fn schema_type(value: &Value) -> (Option<String>, bool) {
    if let Some(text) = value.as_str() {
        return (Some(text.to_ascii_uppercase()), false);
    }
    let Some(list) = value.as_array() else {
        return (None, false);
    };
    let mut nullable = false;
    let mut kind = None;
    for item in list {
        let text = item.as_str().unwrap_or("");
        if text.eq_ignore_ascii_case("null") {
            nullable = true;
        } else if kind.is_none() && !text.is_empty() {
            kind = Some(text.to_ascii_uppercase());
        }
    }
    (kind, nullable)
}

/// 处理一条 SSE `data:` 里的 `response` 对象。
pub fn parse_event(value: &Value, state: &mut ParseState) {
    let response = value.get("response").unwrap_or(value);
    if let Some(usage) = response.get("usageMetadata") {
        state.usage = Some(usage.clone());
    }
    let Some(candidates) = response.get("candidates").and_then(Value::as_array) else {
        return;
    };
    let Some(candidate) = candidates.first() else {
        return;
    };
    if let Some(reason) = candidate.get("finishReason").and_then(Value::as_str) {
        if !reason.is_empty() {
            state.finish = reason.to_string();
        }
    }
    let Some(parts) = candidate
        .get("content")
        .and_then(|content| content.get("parts"))
        .and_then(Value::as_array)
    else {
        return;
    };
    for part in parts {
        if part
            .get("thought")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            // 思考内容不返回给 opencode，避免把内部推理混进正文。
            continue;
        }
        if let Some(text) = part.get("text").and_then(Value::as_str) {
            if text.is_empty() {
                continue;
            }
            // 上游多数时候发累计文本；也兼容增量。
            if !state.text.is_empty() && text.starts_with(&state.text) {
                state.text = text.to_string();
            } else if !state.text.is_empty() && state.text.starts_with(text) {
                // 更短的重复片段，忽略
            } else {
                state.text.push_str(text);
            }
        }
        if let Some(call) = part.get("functionCall") {
            let name = call.get("name").and_then(Value::as_str).unwrap_or("");
            if name.is_empty() {
                continue;
            }
            let args = call.get("args").cloned().unwrap_or(json!({}));
            let duplicate = state.calls.iter().any(|seen| {
                let seen_name = seen["function"]["name"].as_str().unwrap_or("");
                let seen_args = seen["function"]["arguments"].as_str().unwrap_or("");
                seen_name == name && seen_args == args.to_string()
            });
            if duplicate {
                continue;
            }
            let id = call
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("call_{}", crate::workbuddy::hex(8)));
            if let Some(signature) = part.get("thoughtSignature").and_then(Value::as_str) {
                if !signature.is_empty() {
                    state.signatures.insert(id.clone(), signature.to_string());
                }
            }
            state.calls.push(json!({
                "id": id,
                "type": "function",
                "function": { "name": name, "arguments": args.to_string() }
            }));
        }
    }
    // 工具调用时上游常给 STOP；对 opencode 要说 tool_calls。
    if !state.calls.is_empty() {
        state.finish = "tool_calls".to_string();
    } else if state.finish.is_empty() {
        state.finish = "stop".to_string();
    } else {
        state.finish = map_finish(&state.finish);
    }
}

fn map_finish(reason: &str) -> String {
    match reason {
        "MAX_TOKENS" => "length".to_string(),
        "SAFETY" | "RECITATION" | "BLOCKLIST" | "PROHIBITED_CONTENT" => {
            "content_filter".to_string()
        }
        // parse_event 可能被多条事件重复调用，已经映射过的值保持不变。
        "stop" | "length" | "content_filter" | "tool_calls" => reason.to_string(),
        _ => "stop".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_messages_and_tools() {
        let messages = vec![
            json!({ "role": "system", "content": "be brief" }),
            json!({ "role": "user", "content": "read a.txt" }),
            json!({ "role": "assistant", "tool_calls": [{ "id": "c1", "type": "function",
                "function": { "name": "read_file", "arguments": "{\"path\":\"a.txt\"}" } }] }),
            json!({ "role": "tool", "tool_call_id": "c1", "content": "hello" }),
        ];
        let tools = json!([{ "type": "function", "function": {
            "name": "read_file", "description": "read",
            "parameters": { "type": "object", "properties": {
                "path": { "type": "string" },
                "offset": { "type": "integer", "minimum": 0, "exclusiveMinimum": 0, "description": "start" }
            }, "required": ["path"] }
        }}]);
        crate::antigravity_signatures::remember(
            "c1",
            "read_file",
            "{\"path\":\"a.txt\"}",
            "sig-test",
        );
        let request = build_request(&messages, Some(&tools), &json!({}));
        assert_eq!(request["systemInstruction"]["parts"][0]["text"], "be brief");
        assert_eq!(request["contents"][0]["role"], "user");
        assert_eq!(
            request["contents"][1]["parts"][0]["functionCall"]["name"],
            "read_file"
        );
        assert_eq!(
            request["contents"][2]["parts"][0]["functionResponse"]["name"],
            "read_file"
        );
        assert_eq!(
            request["tools"][0]["functionDeclarations"][0]["parameters"]["type"],
            "OBJECT"
        );
        assert_eq!(
            request["tools"][0]["functionDeclarations"][0]["parameters"]["properties"]["path"]
                ["type"],
            "STRING"
        );
        let offset = &request["tools"][0]["functionDeclarations"][0]["parameters"]["properties"]
            ["offset"];
        assert_eq!(offset["type"], "INTEGER");
        // Gemini 不认这些标准 JSON Schema 字段，必须被清洗掉
        assert!(offset.get("exclusiveMinimum").is_none());
        assert!(offset.get("minimum").is_none());
    }

    #[test]
    fn keeps_parallel_calls_when_first_is_signed() {
        // Gemini 并行调用时只给第一个 functionCall 签名；后面的没有签名是正常的。
        crate::antigravity_signatures::remember(
            "parallel-signed-1",
            "read_file",
            "{\"path\":\"a\"}",
            "parallel-sig",
        );
        let messages = vec![
            json!({ "role": "user", "content": "hi" }),
            json!({ "role": "assistant", "tool_calls": [
                { "id": "parallel-signed-1", "type": "function",
                  "function": { "name": "read_file", "arguments": "{\"path\":\"a\"}" } },
                { "id": "parallel-unsigned-2", "type": "function",
                  "function": { "name": "glob", "arguments": "{\"pattern\":\"**/*\"}" } }
            ] }),
            json!({ "role": "tool", "tool_call_id": "parallel-signed-1", "content": "a" }),
            json!({ "role": "tool", "tool_call_id": "parallel-unsigned-2", "content": "b" }),
        ];
        let request = build_request(&messages, None, &json!({}));
        let model = &request["contents"][1];
        assert_eq!(model["role"], "model");
        assert_eq!(model["parts"].as_array().unwrap().len(), 2);
        assert_eq!(model["parts"][0]["functionCall"]["name"], "read_file");
        assert_eq!(model["parts"][0]["thoughtSignature"], "parallel-sig");
        assert_eq!(model["parts"][1]["functionCall"]["name"], "glob");
        assert!(model["parts"][1].get("thoughtSignature").is_none());
        assert_eq!(request["contents"][2]["parts"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn drops_unsigned_tool_calls_and_their_results() {
        let messages = vec![
            json!({ "role": "user", "content": "hi" }),
            json!({ "role": "assistant", "tool_calls": [{
                "id": "unsigned-old-call-unique", "type": "function",
                "function": { "name": "read_file", "arguments": "{\"path\":\"unsigned-unique-path\"}" }
            }] }),
            json!({ "role": "tool", "tool_call_id": "unsigned-old-call-unique", "content": "old result" }),
        ];
        let request = build_request(&messages, None, &json!({}));
        let contents = request["contents"].as_array().expect("contents");
        // 只保留原始用户消息；没有签名的旧 functionCall 和它的结果都丢弃
        assert_eq!(contents.len(), 1);
        assert_eq!(contents[0]["role"], "user");
        assert!(contents[0]["parts"][0].get("text").is_some());
    }

    #[test]
    fn carries_thought_signature_back() {
        let mut state = ParseState::default();
        parse_event(
            &json!({ "response": { "candidates": [{ "content": { "parts": [{
                "thoughtSignature": "sig-1",
                "functionCall": { "name": "read_file", "args": { "path": "a" }, "id": "call_1" }
            }] } }] } }),
            &mut state,
        );
        assert_eq!(
            state.signatures.get("call_1").map(String::as_str),
            Some("sig-1")
        );
        crate::antigravity_signatures::remember_state(&state.calls, &state.signatures);
        let messages = vec![
            json!({ "role": "assistant", "tool_calls": [{
                "id": "call_1", "type": "function",
                "function": { "name": "read_file", "arguments": "{\"path\":\"a\"}" }
            }] }),
            json!({ "role": "tool", "tool_call_id": "call_1", "content": "hello" }),
        ];
        let request = build_request(&messages, None, &json!({}));
        assert_eq!(
            request["contents"][0]["parts"][0]["thoughtSignature"],
            "sig-1"
        );
    }

    #[test]
    fn parses_text_and_function_calls() {
        let mut state = ParseState::default();
        parse_event(
            &json!({ "response": { "candidates": [{ "content": { "parts": [{ "text": "OK" }] } }] } }),
            &mut state,
        );
        assert_eq!(state.text, "OK");
        parse_event(
            &json!({ "response": { "candidates": [{ "content": { "parts": [
            { "functionCall": { "name": "read_file", "args": { "path": "a.txt" }, "id": "call_1" } }
        ] }, "finishReason": "STOP" }] } }),
            &mut state,
        );
        assert_eq!(state.calls.len(), 1);
        assert_eq!(state.calls[0]["function"]["name"], "read_file");
        assert_eq!(state.finish, "tool_calls");
    }

    #[test]
    fn parses_data_url_images() {
        let parts = content_parts(
            &json!([{ "type": "image_url", "image_url": { "url": "data:image/png;base64,AAAA" } }]),
        );
        assert_eq!(parts[0]["inlineData"]["mimeType"], "image/png");
        assert_eq!(parts[0]["inlineData"]["data"], "AAAA");
    }
}
