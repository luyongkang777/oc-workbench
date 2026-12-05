//! provider 条目的写入与删除（upsert / remove）。
//!
//! 从 `provider_store.rs` 拆出来：那边只管读写与视图，具体「怎么合并一条」在这里。

use serde_json::{json, Map, Value};

use crate::provider_store::ModelSpec;

pub(crate) fn update_fast(fields: &mut Map<String, Value>, model: &str, enabled: bool) -> Result<(), String> {
    if enabled {
        let variants = fields.entry("variants").or_insert_with(|| json!({}));
        let variants = variants.as_object_mut().ok_or("模型 variants 不是对象")?;
        // OpenCode 自定义 GPT 的隐式三档会被显式 variants 整段替代。
        let bare_id = model.rsplit(['/', ':']).next().unwrap_or(model);
        if variants.keys().all(|key| key == "fast") && bare_id.to_ascii_lowercase().starts_with("gpt-") {
            for effort in ["low", "medium", "high", "xhigh", "max"] {
                variants.insert(effort.into(), json!({ "reasoningEffort": effort }));
            }
        }
        if bare_id.to_ascii_lowercase().starts_with("gpt-") {
            for effort in ["low", "medium", "high", "xhigh", "max"] {
                variants.entry(effort).or_insert_with(|| json!({ "reasoningEffort": effort }));
            }
        }
        let slot = variants.entry("fast").or_insert_with(|| json!({}));
        if !crate::provider_store::is_fast_slot(slot) {
            slot.as_object_mut().ok_or("模型 variants.fast 不是对象")?
                .insert("service_tier".into(), json!("fast"));
        }
        let fast = slot.as_object().ok_or("模型 variants.fast 不是对象")?.clone();
        // 组合保留原档位的全部请求参数，不把快速当成一种思考强度。
        let bases: Vec<_> = variants.iter()
            .filter(|(id, _)| ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].contains(&id.as_str()))
            .map(|(id, value)| (id.clone(), value.clone())).collect();
        for (id, base) in bases {
            let Some(mut combined) = base.as_object().cloned() else { continue };
            // 浅合并之外，对 body/settings 也保留思考参数。
            if let Some(tier) = fast.get("service_tier") {
                combined.insert("service_tier".into(), tier.clone());
            }
            for (parent, key) in [("body", "service_tier"), ("settings", "serviceTier")] {
                if let Some(tier) = fast.get(parent).and_then(|value| value.get(key)) {
                    let inner = combined.entry(parent).or_insert_with(|| json!({}));
                    inner.as_object_mut().ok_or("档位参数不是对象")?.insert(key.into(), tier.clone());
                }
            }
            // 专用命名空间可安全重建，不覆盖用户手写的 high-fast。
            variants.insert(format!("workbench-fast-{id}"), Value::Object(combined));
        }
        return Ok(());
    }

    let Some(variants) = fields.get_mut("variants").and_then(Value::as_object_mut) else { return Ok(()) };
    // 组合档位保留在磁盘：可能仍有会话引用它们；开关只控制可配置的默认 fast 槽位。
    let Some(slot) = variants.get_mut("fast").filter(|v| crate::provider_store::is_fast_slot(v)).and_then(Value::as_object_mut) else { return Ok(()) };
    if slot.get("service_tier") == Some(&json!("fast")) { slot.remove("service_tier"); }
    for (parent, key) in [("body", "service_tier"), ("settings", "serviceTier")] {
        if let Some(inner) = slot.get_mut(parent).and_then(Value::as_object_mut) {
            if inner.get(key) == Some(&json!("fast")) {
                inner.remove(key);
                if inner.is_empty() { slot.remove(parent); }
            }
        }
    }
    if slot.is_empty() { variants.remove("fast"); }
    if variants.is_empty() { fields.remove("variants"); }
    Ok(())
}

pub(crate) fn upsert_provider(
    map: &mut Map<String, Value>,
    id: &str,
    name: &str,
    base_url: &str,
    api_key: &str,
    models: &[ModelSpec],
) -> Result<(), String> {
    upsert_provider_with_headers(map, id, name, base_url, api_key, models, &Map::new())
}

/// 把 `{{key}}` 换成真实 key：预设只声明一次头，key 仍只从表单来。
fn resolve_header(value: &str, api_key: &str) -> String {
    value.replace("{{key}}", api_key)
}

/// 校验并取出请求头。
///
/// 拒绝控制字符：自定义头会原样写进 `opencode.json` 再随请求发出，
/// 里面混进 `\r\n` 等于让调用方能注入任意头。
pub(crate) fn normalize_headers(value: Option<&Value>) -> Result<Map<String, Value>, String> {
    let Some(value) = value else {
        return Ok(Map::new());
    };
    let Some(map) = value.as_object() else {
        return Err("headers 必须是对象".to_string());
    };
    let mut out = Map::new();
    for (key, item) in map {
        let name = key.trim();
        if name.is_empty() {
            return Err("header 名不能为空".to_string());
        }
        if name.chars().any(|c| c.is_control() || c == ' ') {
            return Err(format!("header 名不合法：{name}"));
        }
        let Some(text) = item.as_str() else {
            return Err(format!("header {name} 的值必须是字符串"));
        };
        if text.chars().any(|c| c == '\r' || c == '\n' || c.is_control()) {
            return Err(format!("header {name} 的值不能换行或含控制字符"));
        }
        out.insert(name.to_string(), Value::String(text.to_string()));
    }
    Ok(out)
}

/// 同 `upsert_provider`，额外写入预设要求的请求头（`options.headers`）。
///
/// 只覆盖传入的键，磁盘上已有的其它头原样保留；这样用户手调的
/// `x-org`、`anthropic-beta` 之类不会被一次保存清掉。
pub(crate) fn upsert_provider_with_headers(
    map: &mut Map<String, Value>,
    id: &str,
    name: &str,
    base_url: &str,
    api_key: &str,
    models: &[ModelSpec],
    headers: &Map<String, Value>,
) -> Result<(), String> {
    // 走梯子的两个上游在磁盘上记成本地转发地址（界面与账号同步仍是真地址）。
    let base_url = crate::relay::to_local(base_url, crate::relay::port());
    // WorkBuddy 的本机转发地址带着「它属于哪台电脑」：端口、/u/<设备id>、转发密钥。
    // 账号同步会把它原样带到另一台机器 —— 前缀对不上 404、密钥对不上 401（换机实测）。
    // 写入是唯一收口的地方，这里按本机重建，不再只靠启动时自愈。
    let is_workbuddy = crate::workbuddy_store::is_local_url(&base_url);
    let adopted = if is_workbuddy {
        crate::workbuddy_store::adopt_local(
            &base_url,
            crate::relay::port(),
            &crate::remote_auth::remote_base(),
            &crate::workbuddy::local_key(),
        )
    } else if id == "maxi" && crate::maxi_auth::is_local_url(&base_url) {
        // 码栖同样是「本机转发地址」：账号同步会把上一台机器的 /u/<id> 前缀
        // 和旧密钥一起带过来，写入这里按本机重建，和启动自愈形成双保险。
        crate::maxi_auth::adopt_local(
            &base_url,
            crate::relay::port(),
            &crate::remote_auth::remote_base(),
            &crate::maxi_auth::local_key(),
        )
    } else if crate::gemini_web::is_local_url(&base_url) {
        // Gemini 网页版通道同样是本机转发：端口每次随机、密钥每台机器不同。
        crate::gemini_web::adopt_local(
            &base_url,
            crate::relay::port(),
            &crate::remote_auth::remote_base(),
            &crate::gemini_web::local_key(),
        )
    } else if crate::antigravity_auth::is_local_url(&base_url) {
        // Antigravity 订阅通道：同样是本机转发地址 + 本机密钥。
        crate::antigravity_auth::adopt_local(
            &base_url,
            crate::relay::port(),
            &crate::remote_auth::remote_base(),
            &crate::antigravity_auth::local_key(),
        )
    } else {
        None
    };
    let (base_url, api_key) = match adopted {
        Some((url, key)) => (url, key),
        None => (base_url.to_string(), api_key.to_string()),
    };

    let providers = map
        .entry("provider".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(providers) = providers.as_object_mut() else {
        return Err("配置里的 provider 不是对象，已放弃写入".to_string());
    };

    // 覆盖已有条目时：models 按界面勾选，但保留每条模型里手调的字段（limit/variants…）；
    // provider 级别的未知字段（env / blacklist / whitelist / doc…）与自定义 npm 也要留着，
    // 否则用户手写的 provider 点一次保存就被「标准化」成四键，等于悄悄改了人家的配置。
    let previous = providers.get(id).cloned().unwrap_or(Value::Null);
    let previous_models = previous
        .get("models")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let mut model_map = Map::new();
    for spec in models {
        let key = spec.id.trim();
        if key.is_empty() {
            continue;
        }
        // 保留旧条目里除 name/limit 之外的字段（variants、modalities、cost…）
        let mut fields = match previous_models.get(key).cloned() {
            Some(Value::Object(map)) => map,
            _ => Map::new(),
        };
        // WorkBuddy 的档位声明丢了，就只剩「界面能选、后端不认」：
        // opencode 按配置硬校验（Variant unavailable for ...: max），
        // 所以换机器 / 账号同步重建 provider 时在这里补回来。
        // 已有 variants 的不覆盖，只把 "low": {} 这种空壳补上值。
        if is_workbuddy {
            match fields.get_mut("variants") {
                Some(value) => crate::workbuddy_models::fill_flat_efforts(value),
                None => {
                    if let Some(value) = crate::workbuddy_models::variants_json(key) {
                        fields.insert("variants".to_string(), value);
                    }
                }
            }
        }
        // Fast 档位：勾选就补 `variants.fast = { service_tier: "fast" }`，
        // 取消时只删工作台写的那个，保留用户自己的 low/high/max 等档位。
        if let Some(enabled) = spec.fast {
            update_fast(&mut fields, key, enabled)?;
        }
        let display = spec.name.trim();
        if !display.is_empty() {
            fields.insert("name".to_string(), Value::String(display.to_string()));
        } else {
            fields
                .entry("name".to_string())
                .or_insert_with(|| Value::String(key.to_string()));
        }
        // 上下文以调用方给的为准（1M 的模型就写 1M），没给才不写 limit。
        // 输出为 0 时保留磁盘上已有的 output：账号同步的旧配置经常没带 output，
        // 直接写成 {context} 会把本地已知的 262k 输出上限抹掉（用户会看到 128k/默认值）。
        if spec.context > 0 {
            let previous_output = fields
                .get("limit")
                .and_then(|limit| limit.get("output"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let output = if spec.output > 0 {
                spec.output
            } else {
                previous_output
            };
            let limit = if output > 0 {
                json!({ "context": spec.context, "output": output })
            } else {
                json!({ "context": spec.context })
            };
            fields.insert("limit".to_string(), limit);
        }
        model_map.insert(key.to_string(), Value::Object(fields));
    }

    // options 里除了 baseURL / apiKey 还可能有 headers、timeout、fetch 之类
    // 用户手调的字段（中转站常要求自定义 header），只覆盖这两个，其余原样带过去。
    let mut options = previous
        .get("options")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    options.insert("baseURL".to_string(), Value::String(base_url.to_string()));
    options.insert("apiKey".to_string(), Value::String(api_key.to_string()));
    // 预设要求的请求头：只覆盖同名键，其余保留。
    if !headers.is_empty() {
        let mut merged = options
            .get("headers")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        for (key, value) in headers {
            let key = key.trim();
            let Some(text) = value.as_str() else { continue };
            if key.is_empty() {
                continue;
            }
            merged.insert(
                key.to_string(),
                Value::String(resolve_header(text, &api_key)),
            );
        }
        if !merged.is_empty() {
            options.insert("headers".to_string(), Value::Object(merged));
        }
    }

    // 以旧条目为底，保留 provider 级未知字段（env / blacklist / whitelist / doc…）
    // 与用户自定义的 npm；我们只覆盖 name / options / models 三个键。
    let mut entry = match previous.clone() {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    entry.insert("name".to_string(), Value::String(name.to_string()));
    entry
        .entry("npm".to_string())
        .or_insert_with(|| Value::String("@ai-sdk/openai-compatible".to_string()));
    entry.insert("options".to_string(), Value::Object(options));
    entry.insert("models".to_string(), Value::Object(model_map));

    providers.insert(id.to_string(), Value::Object(entry));
    Ok(())
}

/// 删掉一条 provider。删空后保留 `{}`，不整个删掉 `provider` 键
/// （让它继续出现在文件里，用户一眼能看出「这里配过」）。
pub(crate) fn remove_provider(map: &mut Map<String, Value>, id: &str) -> Result<(), String> {
    let Some(providers) = map.get_mut("provider").and_then(Value::as_object_mut) else {
        return Err("配置里没有 provider，没什么可删".to_string());
    };
    if providers.remove(id).is_none() {
        return Err(format!("没有找到 provider {id}"));
    }
    Ok(())
}

#[cfg(test)]
#[path = "provider_upsert_tests.rs"]
mod tests;
