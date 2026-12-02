//! Gemini 原生模型元数据：补上下文 / 输出上限，并排掉不能对话的模型。
//!
//! OpenAI 兼容层 `GET /v1beta/openai/models` 只回 `{id, object, owned_by}`，
//! 没有上下文长度。原生 `GET /v1beta/models` 会给 `inputTokenLimit` /
//! `outputTokenLimit` / `supportedGenerationMethods`，用同一把 API Key 就能读。
//! 不补的话，1M 上下文的 Gemini 会被存成默认 128k（项目明确不允许）。

use std::collections::HashMap;
use std::time::Duration;

use serde_json::{json, Value};

const NATIVE_MODELS: &str = "https://generativelanguage.googleapis.com/v1beta/models";
const NET_TIMEOUT: Duration = Duration::from_secs(20);
const BODY_LIMIT: u64 = 2 * 1024 * 1024;

pub(crate) fn is_gemini(base_url: &str) -> bool {
    base_url
        .to_ascii_lowercase()
        .contains("generativelanguage.googleapis.com")
}

/// 用原生接口补全模型元数据；拿不到就原样返回（不阻断「获取模型」）。
pub(crate) fn enrich(models: &mut Vec<Value>, api_key: &str) {
    let Ok(payload) = fetch_native(api_key) else {
        return;
    };
    apply_native(models, &payload);
}

fn fetch_native(api_key: &str) -> Result<Value, String> {
    let agent = crate::fetch::agent(NET_TIMEOUT, Some(NET_TIMEOUT))?;
    let response = agent
        .get(NATIVE_MODELS)
        .set("x-goog-api-key", api_key.trim())
        .set("accept", "application/json")
        .call()
        .map_err(|err| match err {
            ureq::Error::Status(code, _) => format!("HTTP {code}"),
            other => format!("连不上：{other}"),
        })?;
    let mut reader = response.into_reader();
    use std::io::Read;
    let mut bytes: Vec<u8> = Vec::new();
    let mut chunk = vec![0u8; 16 * 1024];
    loop {
        let read = reader
            .read(&mut chunk)
            .map_err(|err| format!("读响应失败：{err}"))?;
        if read == 0 {
            break;
        }
        bytes.extend_from_slice(&chunk[..read]);
        if bytes.len() as u64 > BODY_LIMIT {
            return Err("响应体过大".to_string());
        }
    }
    serde_json::from_slice(&bytes).map_err(|err| format!("响应不是 JSON：{err}"))
}

/// 把原生元数据合并进 OpenAI 清单。
///
/// 只保留 `supportedGenerationMethods` 含 `generateContent` 的模型（排掉 embedding 等）；
/// 但**如果过滤后一个都不剩，就保留原清单**——不能因为上游元数据异常把用户清单清空。
fn apply_native(models: &mut Vec<Value>, payload: &Value) {
    let Some(list) = payload.get("models").and_then(Value::as_array) else {
        return;
    };
    let mut by_id: HashMap<String, &Value> = HashMap::new();
    for item in list {
        if let Some(name) = item.get("name").and_then(Value::as_str) {
            by_id.insert(name.to_string(), item);
            let short = name.strip_prefix("models/").unwrap_or(name);
            by_id.insert(short.to_string(), item);
        }
        if let Some(base) = item.get("baseModelId").and_then(Value::as_str) {
            by_id.insert(base.to_string(), item);
        }
    }

    let original = models.clone();
    let mut kept: Vec<Value> = Vec::new();
    for mut model in models.drain(..) {
        let Some(id) = model.get("id").and_then(Value::as_str).map(str::to_string) else {
            continue;
        };
        let Some(meta) = by_id.get(&id) else {
            // 原生清单里没有这条（别名 / 中转模型）：原样保留
            kept.push(model);
            continue;
        };
        if !supports_chat(meta) {
            continue;
        }
        if let Some(context) = meta.get("inputTokenLimit").and_then(Value::as_u64) {
            if context > 0 {
                model["context"] = json!(context);
            }
        }
        if let Some(output) = meta.get("outputTokenLimit").and_then(Value::as_u64) {
            if output > 0 {
                model["output"] = json!(output);
            }
        }
        if let Some(name) = meta.get("displayName").and_then(Value::as_str) {
            if !name.trim().is_empty() {
                model["name"] = json!(name.trim());
            }
        }
        kept.push(model);
    }
    *models = if kept.is_empty() { original } else { kept };
}

/// 原生接口没给方法列表时按「能对话」处理，避免误删。
fn supports_chat(meta: &Value) -> bool {
    let Some(methods) = meta
        .get("supportedGenerationMethods")
        .and_then(Value::as_array)
    else {
        return true;
    };
    if methods.is_empty() {
        return true;
    }
    methods
        .iter()
        .any(|method| method.as_str() == Some("generateContent"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(id: &str) -> Value {
        json!({ "id": id, "name": id, "context": 0, "output": 0, "free": false, "type": "chat" })
    }

    #[test]
    fn recognizes_gemini_host() {
        assert!(is_gemini(
            "https://generativelanguage.googleapis.com/v1beta/openai"
        ));
        assert!(!is_gemini("https://api.deepseek.com/v1"));
    }

    #[test]
    fn fills_context_output_and_display_name() {
        let payload = json!({
            "models": [{
                "name": "models/gemini-3.8-flash",
                "baseModelId": "gemini-3.8-flash",
                "displayName": "Gemini 3.8 Flash",
                "inputTokenLimit": 1048576,
                "outputTokenLimit": 65536,
                "supportedGenerationMethods": ["generateContent", "countTokens"]
            }]
        });
        let mut models = vec![model("gemini-3.8-flash")];
        apply_native(&mut models, &payload);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0]["context"], 1048576);
        assert_eq!(models[0]["output"], 65536);
        assert_eq!(models[0]["name"], "Gemini 3.8 Flash");
    }

    #[test]
    fn drops_non_chat_models() {
        let payload = json!({
            "models": [{
                "name": "models/gemini-embedding-2",
                "displayName": "Gemini Embedding 2",
                "inputTokenLimit": 2048,
                "outputTokenLimit": 1,
                "supportedGenerationMethods": ["embedContent"]
            }]
        });
        let mut models = vec![model("gemini-embedding-2")];
        apply_native(&mut models, &payload);
        // 只有这一条且被排掉时保留原清单，防止「一个都不剩」
        assert_eq!(models.len(), 1);
    }

    #[test]
    fn keeps_models_missing_from_native_list() {
        let payload = json!({ "models": [] });
        let mut models = vec![model("gemini-unknown-alias")];
        apply_native(&mut models, &payload);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0]["context"], 0);
    }
}
