//! WorkBuddy 登录态与本地密钥的读写（从 `workbuddy.rs` 拆出来）。
//!
//! 这里只做「磁盘上有什么」，网络刷新在 `workbuddy.rs`。

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

/// 一份登录态（落盘形状见 `save`）。
#[derive(Debug, Default, Clone)]
pub struct Auth {
    pub access: String,
    pub refresh: String,
    /// 毫秒时间戳；0 表示上游没给
    pub expires: i64,
    pub refresh_expires: i64,
    pub uid: String,
    /// 账号的 domain（企业版是它自己的主机名）；普通账号为空
    pub domain: String,
    pub account: String,
    pub enterprise: String,
}

impl Auth {
    pub fn configured(&self) -> bool {
        !self.access.is_empty() || !self.refresh.is_empty()
    }
}


pub(crate) fn data_dir() -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_default()
        .join("oc-workbench")
}


pub(crate) fn auth_path() -> PathBuf {
    data_dir().join("workbuddy.json")
}


pub(crate) fn settings_path() -> PathBuf {
    data_dir().join("settings.json")
}


pub(crate) fn save(auth: &Auth) {
    let dir = data_dir();
    let _ = fs::create_dir_all(&dir);
    let body = json!({
        "access": auth.access,
        "refresh": auth.refresh,
        "expires": auth.expires,
        "refreshExpiresAt": auth.refresh_expires,
        "uid": auth.uid,
        "domain": auth.domain,
        "account": auth.account,
        "enterpriseId": auth.enterprise,
    });
    let _ = fs::write(auth_path(), body.to_string());
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}


/// 随机字节 → 小写十六进制（本机密钥、请求 id 用）。

// ---------- 端口与前缀校正 ----------

/// 本机转发地址 → 主机名；不是「回环 + `/…/local/workbuddy/v1`」就返回 `None`。
///
/// 只认这种形状，是因为别家中转站的地址也可能长成 `http://127.0.0.1:xxxx/...`
/// （用户自己起的中转），认宽了会把人家地址改坏。
fn local_host(base: &str) -> Option<String> {
    let rest = base.trim().strip_prefix("http://")?;
    let (host, path) = rest.split_once('/')?;
    let (name, _port) = host.rsplit_once(':')?;
    if name != "127.0.0.1" && name != "localhost" {
        return None;
    }
    // 远程入口会在前面加 `/u/<id>` 前缀，所以按「结尾」判断而不是开头
    let path = path.trim_end_matches('/');
    if !(path == "local/workbuddy/v1" || path.ends_with("/local/workbuddy/v1")) {
        return None;
    }
    Some(name.to_string())
}

/// 是不是本机转发地址（不看端口与前缀对不对）。
pub fn is_local_url(base: &str) -> bool {
    local_host(base).is_some()
}

/// 本机转发地址 → 按当前端口与设备前缀重建；已经对上了返回 `None`。
///
/// **换电脑就是死在这里**：这条地址会被配置一起带到新机器，里面留着上一台的
/// `/u/<旧设备id>`，新机器 `server::strip_base` 匹配不上，直接 404。
/// 端口同理：单机模式每次启动随机，留着旧端口就是死地址。
pub fn align_base(base: &str, port: u16, current_base: &str) -> Option<String> {
    let name = local_host(base)?;
    let prefix = current_base.trim().trim_end_matches('/');
    let next = format!("http://{name}:{port}{prefix}/local/workbuddy/v1");
    (next != base).then_some(next)
}

/// 启动时要打什么补丁：`(新 baseURL, 要不要换密钥)`；`None` = 不用动。
///
/// 密钥也是每台机器自己生成的（`settings.json` 的 `workbuddyKey`）：只修前缀
/// 不修密钥，404 会变成 401。
pub fn heal_plan(
    base: &str,
    key: &str,
    port: u16,
    current_base: &str,
    fresh_key: &str,
) -> Option<(Option<String>, bool)> {
    if port == 0 || !is_local_url(base) {
        return None;
    }
    let next = align_base(base, port, current_base);
    let key_stale = key != fresh_key;
    if next.is_none() && !key_stale {
        return None;
    }
    Some((next, key_stale))
}

/// 写入 provider 时把本机转发地址换成**这台机器**的：端口、设备前缀、密钥一次对齐。
///
/// 云端账号同步带过来的是上一台机器的值（面板保存也走同一条路），直接用就是
/// 404（前缀不匹配）或 401（密钥不是本机的）。返回 `None` 表示不是本机转发地址，
/// 调用方按原样写。
pub fn adopt_local(
    base: &str,
    port: u16,
    current_base: &str,
    fresh_key: &str,
) -> Option<(String, String)> {
    if port == 0 || !is_local_url(base) {
        return None;
    }
    let url = align_base(base, port, current_base).unwrap_or_else(|| base.to_string());
    Some((url, fresh_key.to_string()))
}

pub fn heal_provider_port(port: u16) {
    if port == 0 {
        return;
    }
    let Some(path) = crate::provider_store::config_path(None) else {
        return;
    };
    let (value, error) = crate::provider_store::read_config(&path);
    if error.is_some() {
        return;
    }
    let options = value
        .get("provider")
        .and_then(|providers| providers.get("workbuddy"))
        .and_then(|entry| entry.get("options"));
    let base = options
        .and_then(|options| options.get("baseURL"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let key = options
        .and_then(|options| options.get("apiKey"))
        .and_then(Value::as_str)
        .unwrap_or("");
    // 不是本机转发地址就别碰（用户自己填的中转站），也别白生成一把密钥
    if !is_local_url(base) {
        return;
    }
    let current_base = crate::remote_auth::remote_base();
    let fresh_key = crate::workbuddy::local_key();
    let Some((next, key_stale)) = heal_plan(base, key, port, &current_base, &fresh_key) else {
        return;
    };
    let saved = crate::provider_store::save_config(&path, |map| {
        let options = map
            .get_mut("provider")
            .and_then(Value::as_object_mut)
            .and_then(|providers| providers.get_mut("workbuddy"))
            .and_then(Value::as_object_mut)
            .and_then(|entry| entry.get_mut("options"))
            .and_then(Value::as_object_mut)
            .ok_or_else(|| "找不到 workbuddy 配置".to_string())?;
        if let Some(next) = next.as_deref() {
            options.insert("baseURL".to_string(), Value::String(next.to_string()));
        }
        if key_stale {
            options.insert("apiKey".to_string(), Value::String(fresh_key.clone()));
        }
        Ok(())
    });
    match saved {
        Ok(_) => crate::append_log(&format!(
            "[workbuddy] 已把本地转发地址对齐到本机（端口 {port}，前缀 {}）{}\n",
            crate::remote_auth::remote_base(),
            if key_stale { "，密钥换成本机" } else { "" }
        )),
        Err((_, message)) => {
            crate::append_log(&format!("[workbuddy] 校正本地转发失败：{message}\n"))
        }
    }
}
