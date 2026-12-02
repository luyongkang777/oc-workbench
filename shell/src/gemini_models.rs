//! Gemini 网页版（gemini.google.com）可选的网页档位。
//!
//! 网页版没有公开的模型列表 API，模型是按「模式分类」路由的（参考网页端 JS 的
//! `MODE_CATEGORY`：1=FAST、2=THINKING、3=PRO、4=AUTO、5=FAST_DYNAMIC_THINKING、
//! 6=FLASH_LITE）。这里用**稳定的自定义 id**，显示名写清楚是网页版档位：
//! 上游以后把 Flash 从 3.7 升到 3.8，id 不会跟着变，用户的默认模型也不会失效。

use serde_json::{json, Value};

pub struct Model {
    pub id: &'static str,
    pub name: &'static str,
    pub desc: &'static str,
    /// 网页端 `inner[79]` 的模式分类。
    pub mode: i64,
    /// 网页端 `inner[17]` 的思考档位。
    pub think: i64,
}

/// 上下文按 Gemini 网页版当前档位保守写 1M；输出 64k。
/// 网页端不返回 token 上限，这两个值只用于 opencode 的上下文管理。
pub const CONTEXT: u64 = 1_048_576;
pub const OUTPUT: u64 = 65_536;

pub const MODELS: &[Model] = &[
    Model {
        id: "gemini-web-flash",
        name: "Flash",
        desc: "日常快答（网页端 FAST）",
        mode: 1,
        think: 4,
    },
    Model {
        id: "gemini-web-thinking",
        name: "Thinking",
        desc: "深度思考（网页端 THINKING，输出更长）",
        mode: 2,
        think: 0,
    },
    Model {
        id: "gemini-web-pro",
        name: "Pro",
        desc: "Pro 档位（订阅账号才会真正路由到 Pro）",
        mode: 3,
        think: 4,
    },
    Model {
        id: "gemini-web-auto",
        name: "Auto",
        desc: "由网页端自动选档",
        mode: 4,
        think: 4,
    },
    Model {
        id: "gemini-web-dynamic",
        name: "动态思考",
        desc: "按问题难度自动调整思考深度",
        mode: 5,
        think: 0,
    },
    Model {
        id: "gemini-web-flash-lite",
        name: "Flash Lite",
        desc: "最轻量的快答档",
        mode: 6,
        think: 4,
    },
];

/// 认我们的稳定 id，也认几组常见的历史/上游 id（手填模型时用）。
pub fn find(id: &str) -> Option<&'static Model> {
    let id = id.trim();
    if let Some(model) = MODELS.iter().find(|model| model.id == id) {
        return Some(model);
    }
    let alias = match id {
        "gemini-3.7-flash" | "gemini-3.6-flash" | "gemini-3.5-flash" => "gemini-web-flash",
        "gemini-3.5-flash-thinking" => "gemini-web-thinking",
        "gemini-3.1-pro" => "gemini-web-pro",
        "gemini-auto" => "gemini-web-auto",
        "gemini-3.5-flash-thinking-lite" => "gemini-web-dynamic",
        "gemini-flash-lite" => "gemini-web-flash-lite",
        _ => return None,
    };
    MODELS.iter().find(|model| model.id == alias)
}

pub fn default_model() -> &'static Model {
    &MODELS[0]
}

/// OpenAI `/v1/models` 的形状（opencode 只读 id 与元数据）。
pub fn openai_models() -> Vec<Value> {
    MODELS
        .iter()
        .map(|model| {
            json!({
                "id": model.id,
                "object": "model",
                "created": 1_700_000_000,
                "owned_by": "google",
                "name": model.name,
                "description": model.desc,
                "context": CONTEXT,
                "output": OUTPUT,
            })
        })
        .collect()
}

/// opencode 配置里写进去的模型名由前端按「模型名 (商家名)」拼，后端只提供 id。

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_stable_ids_and_aliases() {
        assert_eq!(find("gemini-web-pro").unwrap().mode, 3);
        assert_eq!(find("gemini-3.1-pro").unwrap().id, "gemini-web-pro");
        assert_eq!(find("gemini-3.7-flash").unwrap().id, "gemini-web-flash");
        assert!(find("no-such-model").is_none());
    }

    #[test]
    fn model_list_has_limits() {
        let list = openai_models();
        assert_eq!(list.len(), MODELS.len());
        assert_eq!(list[0]["context"], CONTEXT);
        assert_eq!(list[0]["output"], OUTPUT);
    }
}
