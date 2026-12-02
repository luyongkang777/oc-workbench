//! Gemini 3/4 的 `thought_signature` 缓存。
//!
//! 上游在模型返回的 `functionCall` 旁边带一个 `thoughtSignature`。多轮工具调用时，
//! 把同一个 functionCall 再发回去必须原样带回这个签名，否则会 400：
//! `Function call is missing a thought_signature`。
//!
//! opencode 的 OpenAI 消息里没有这个字段，所以由本地转发在响应时记住、
//! 下一轮按 tool_call id 取回。只在进程内保存：重启后丢失的进行中会话需要重发。

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::Value;

const LIMIT: usize = 512;

static STORE: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

fn key(name: &str, args: &str) -> String {
    format!("{name}:{args}")
}

pub fn remember(id: &str, name: &str, args: &str, signature: &str) {
    if id.is_empty() || signature.is_empty() {
        return;
    }
    let Ok(mut guard) = STORE.lock() else {
        return;
    };
    let map = guard.get_or_insert_with(HashMap::new);
    if map.len() >= LIMIT {
        map.clear();
    }
    map.insert(id.to_string(), signature.to_string());
    if !name.is_empty() {
        map.insert(key(name, args), signature.to_string());
    }
}

/// 先按 tool_call id 找；opencode 若换了 id，再用 name+arguments 兜底。
pub fn get(id: &str, name: &str, args: &str) -> Option<String> {
    let guard = STORE.lock().ok()?;
    let map = guard.as_ref()?;
    map.get(id)
        .cloned()
        .or_else(|| map.get(&key(name, args)).cloned())
}

/// 把一次响应里所有 functionCall 的签名登记下来。
pub fn remember_state(calls: &[Value], signatures: &HashMap<String, String>) {
    for (id, signature) in signatures {
        let Some(call) = calls.iter().find(|call| call["id"].as_str() == Some(id)) else {
            continue;
        };
        let name = call["function"]["name"].as_str().unwrap_or("");
        let args = call["function"]["arguments"].as_str().unwrap_or("");
        remember(id, name, args, signature);
    }
}

/// 缓存里有没有这个工具名的任何签名（诊断 id 对不上时用）。
pub fn has_name(name: &str) -> bool {
    let Ok(guard) = STORE.lock() else {
        return false;
    };
    let Some(map) = guard.as_ref() else {
        return false;
    };
    let prefix = format!("{name}:");
    map.keys().any(|key| key.starts_with(&prefix))
}

pub fn clear() {
    if let Ok(mut guard) = STORE.lock() {
        *guard = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remembers_by_id_and_name_args() {
        remember("sig-remember-call", "read_file", "{\"path\":\"sig-remember\"}", "sig-remember");
        assert_eq!(
            get("sig-remember-call", "", "").as_deref(),
            Some("sig-remember")
        );
        assert_eq!(
            get("other", "read_file", "{\"path\":\"sig-remember\"}").as_deref(),
            Some("sig-remember")
        );
        assert!(get("missing-unique", "missing", "{}").is_none());
    }
}
