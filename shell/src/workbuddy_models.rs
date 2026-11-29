//! WorkBuddy 内置模型表与 `/models` 端点（从 `workbuddy_proxy.rs` 拆出来）。
//!
//! 这张表是本地转发的「能力声明」：模型 id、显示名、上下文、输出上限。
//! 上游真正的模型列表由它自己的 `/v2/...` 返回，这里只给 opencode 用的静态描述。

use serde_json::{json, Value};
use tiny_http::{Method, Request};

pub(crate) const MODELS: &[(&str, &str, u64, u64)] = &[
    ("auto", "Auto", 168_000, 0),
    ("hy4-preview-f", "Hy4 preview", 1_000_000, 0),
    ("hy3", "Hy3", 192_000, 0),
    ("hy3-x", "Hy3-X", 192_000, 0),
    ("deepseek-v4.1-flash", "Deepseek-V4.1-Flash", 1_000_000, 128_000),
    ("glm-5.3", "GLM-5.3", 1_000_000, 0),
    ("glm-5.3-flash", "GLM-5.3-Flash", 1_000_000, 131_072),
    ("glm-5.2", "GLM-5.2", 1_000_000, 0),
    ("glm-5.1", "GLM-5.1", 200_000, 0),
    ("glm-5v-turbo", "GLM-5v-Turbo", 200_000, 0),
    ("minimax-m3", "MiniMax-M3", 512_000, 0),
    ("kimi-k3-1", "Kimi-K3", 1_000_000, 0),
    ("kimi-k2.7", "Kimi-K2.7-Code", 256_000, 0),
    ("kimi-k2.6", "Kimi-K2.6", 256_000, 0),
    ("deepseek-v4-pro", "Deepseek-V4-Pro", 1_000_000, 128_000),
];

/// 每个模型支持哪些推理档位；空 = 不声明。
///
/// 依据：2026-11-29 用 1 token 的 stream 探针对每个模型分别打 low / high / max。
/// `hy3` / `hy3-x` / `hy4-preview-f` 上游本身 502，`auto` 是路由模型不认档位，
/// 这四个故意不声明——声明了只会让用户选中之后才报错。
pub(crate) fn efforts(model: &str) -> &'static [&'static str] {
    match model {
        "deepseek-v4-pro"
        | "deepseek-v4.1-flash"
        | "glm-5.1"
        | "glm-5.2"
        | "glm-5.3"
        | "glm-5.3-flash"
        | "glm-5v-turbo"
        | "kimi-k2.6"
        | "kimi-k2.7"
        | "kimi-k3-1"
        | "minimax-m3" => &["low", "high", "max"],
        _ => &[],
    }
}

/// 写进 `opencode.json` 的 `variants` 对象。
///
/// 旧 `provider` 键下必须是**扁平** `reasoningEffort`：写成 `{"settings":{...}}`
/// 会被塞进 `variants[].body.settings`，界面能选但请求里不带档位。
pub(crate) fn variants_json(model: &str) -> Option<Value> {
    let list = efforts(model);
    if list.is_empty() {
        return None;
    }
    let mut map = serde_json::Map::new();
    for effort in list {
        map.insert(
            (*effort).to_string(),
            json!({ "reasoningEffort": *effort }),
        );
    }
    Some(Value::Object(map))
}

/// 修旧配置里 `"low": {}` 这种「档位名在、值没有」的写法。
///
/// opencode 认这个 id（下拉能选），但发请求时没有 `reasoning_effort` 字段，
/// 等于选了等于没选。发现空壳就补成扁平值，别覆盖已有内容。
pub(crate) fn fill_flat_efforts(variants: &mut Value) {
    let Some(map) = variants.as_object_mut() else {
        return;
    };
    for (id, slot) in map.iter_mut() {
        let Some(inner) = slot.as_object_mut() else {
            continue;
        };
        if inner.is_empty() {
            inner.insert("reasoningEffort".to_string(), Value::String(id.clone()));
        }
    }
}

/// 聊天可以跑很久（思考 + 长回答），只限制连接和单次读，不设总时限。

pub(crate) fn models_endpoint(request: Request) {
    if request.method() != &Method::Get {
        let _ = crate::server::json_error(request, 405, "模型列表只支持 GET");
        return;
    }
    let data: Vec<Value> = MODELS
        .iter()
        .map(|(id, name, context, output)| {
            json!({
                "id": id,
                "object": "model",
                "name": name,
                "owned_by": "workbuddy",
                "context_length": context,
                "context_window": context,
                "max_output_tokens": output,
            })
        })
        .collect();
    let body = json!({ "object": "list", "data": data });
    let _ = crate::server::respond_json(request, 200, body.to_string());
}
