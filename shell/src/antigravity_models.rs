//! Antigravity 订阅可用的模型表（动态优先，失败时用内置兜底）。

use serde_json::{json, Value};

#[derive(Clone)]
pub struct Model {
    pub id: String,
    pub name: String,
    pub context: u64,
    pub output: u64,
    /// 0~1；拿不到就是 None，不编数字。
    pub remaining: Option<f64>,
    pub reset: String,
}

pub const FALLBACK_CONTEXT: u64 = 1_048_576;
pub const FALLBACK_OUTPUT: u64 = 262_144;

/// `fetchAvailableModels` 失败时的兜底（与 `agy models` 的 Gemini 档位一致）。
pub fn fallback() -> Vec<Model> {
    [
        ("gemini-4-neon-high", "Gemini 4 Neon (High)"),
        ("gemini-4-neon-medium", "Gemini 4 Neon (Medium)"),
        ("gemini-4-neon-low", "Gemini 4 Neon (Low)"),
        ("gemini-4-neon-xhigh", "Gemini 4 Neon (XHigh)"),
        ("gemini-4-carbon-high", "Gemini 4 Carbon (High)"),
        ("gemini-4-carbon-medium", "Gemini 4 Carbon (Medium)"),
        ("gemini-4-carbon-low", "Gemini 4 Carbon (Low)"),
        ("gemini-4-hydrogen-high", "Gemini 4 Hydrogen (High)"),
        ("gemini-4-hydrogen-medium", "Gemini 4 Hydrogen (Medium)"),
        ("gemini-4-hydrogen-low", "Gemini 4 Hydrogen (Low)"),
        ("gemini-4-hydrogen-xhigh", "Gemini 4 Hydrogen (XHigh)"),
    ]
    .iter()
    .map(|(id, name)| Model {
        id: id.to_string(),
        name: name.to_string(),
        context: FALLBACK_CONTEXT,
        output: FALLBACK_OUTPUT,
        remaining: None,
        reset: String::new(),
    })
    .collect()
}

pub fn find<'a>(models: &'a [Model], id: &str) -> Option<&'a Model> {
    let id = id.trim();
    models.iter().find(|model| model.id == id).or_else(|| {
        // 兼容 `agy models` 里的短名（去掉 -tiered-）与旧名。
        models.iter().find(|model| {
            model.id.replace("-tiered-", "-") == id || model.id.replace("-tiered", "") == id
        })
    })
}

pub fn openai_models(models: &[Model]) -> Vec<Value> {
    models
        .iter()
        .map(|model| {
            json!({
                "id": model.id,
                "object": "model",
                "created": 1_700_000_000,
                "owned_by": "google",
                "name": model.name,
                "context": model.context,
                "output": model.output,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_short_and_tiered_ids() {
        let models = vec![Model {
            id: "gemini-4-neon-tiered-high".to_string(),
            name: "Neon".to_string(),
            context: 1,
            output: 1,
            remaining: None,
            reset: String::new(),
        }];
        assert!(find(&models, "gemini-4-neon-tiered-high").is_some());
        assert!(find(&models, "gemini-4-neon-high").is_some());
        assert!(find(&models, "nope").is_none());
    }
}
