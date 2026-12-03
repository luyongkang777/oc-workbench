//! Antigravity / Gemini Code Assist 的订阅登录态。
//!
//! macOS 上 Antigravity 用 Go keyring 把 OAuth 令牌存在钥匙串：
//! `service=gemini`、`account=antigravity`，值是 `go-keyring-base64:<base64 JSON>`。
//! 这里只读它、按需刷新，写回的是本机 `antigravity-token.json`（0600），
//! **不改钥匙串**，避免和 Antigravity 自己打架。
//!
//! 刷新用 Antigravity 的公开 OAuth client（从 `agy` 二进制里取到）；
//! 刷新失败就提示用户打开 Antigravity 重新登录。

use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::Engine;
use serde_json::{json, Value};
use tiny_http::{Method, Request};

const SERVICE: &str = "gemini";
const ACCOUNT: &str = "antigravity";
const KEYRING_PREFIX: &str = "go-keyring-base64:";
const CLIENT_ID: &str = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";

/// OAuth client secret 不写进仓库：运行时从环境变量读取。
///
/// 终端启动：`export OC_ANTIGRAVITY_CLIENT_SECRET=...`；
/// 从 Finder / Dock 启动的 .app 不继承 shell 环境，可先执行
/// `launchctl setenv OC_ANTIGRAVITY_CLIENT_SECRET ...` 再重启应用。
fn client_secret() -> Result<String, String> {
    std::env::var("OC_ANTIGRAVITY_CLIENT_SECRET")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            "未设置 OC_ANTIGRAVITY_CLIENT_SECRET，无法刷新 Antigravity 登录态".to_string()
        })
}
pub const HOST: &str = "https://daily-cloudcode-pa.googleapis.com";
pub const UA: &str =
    "antigravity/cli/1.5.22 (aidev_client; os_type=darwin; arch=arm64; cl=1034017464; auth_method=consumer)";
const NET_TIMEOUT: Duration = Duration::from_secs(30);
const PROVIDER_ID: &str = "antigravity";
const LOCAL_PATH: &str = "/local/antigravity/v1";

#[derive(Clone)]
pub struct Token {
    pub access: String,
    pub refresh: String,
    /// 毫秒时间戳；0 = 未知。
    pub expiry_ms: i64,
}

#[derive(Clone)]
pub struct Project {
    pub id: String,
    pub tier: String,
}

static TOKEN_CACHE: Mutex<Option<(Instant, Token)>> = Mutex::new(None);
static PROJECT_CACHE: Mutex<Option<(Instant, Project)>> = Mutex::new(None);

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis() as i64)
        .unwrap_or(0)
}

fn data_dir() -> PathBuf {
    crate::platform::paths::data_dir_or_default()
}

fn token_path() -> PathBuf {
    data_dir().join("antigravity-token.json")
}

fn save_token(token: &Token) {
    let dir = data_dir();
    let _ = fs::create_dir_all(&dir);
    let body = json!({
        "access": token.access,
        "refresh": token.refresh,
        "expiry": token.expiry_ms,
    });
    let path = token_path();
    if fs::write(&path, body.to_string()).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
    }
}

fn load_local() -> Option<Token> {
    let text = fs::read_to_string(token_path()).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    let access = value.get("access").and_then(Value::as_str)?.to_string();
    let refresh = value.get("refresh").and_then(Value::as_str)?.to_string();
    let expiry_ms = value.get("expiry").and_then(Value::as_i64).unwrap_or(0);
    if access.is_empty() {
        return None;
    }
    Some(Token {
        access,
        refresh,
        expiry_ms,
    })
}

/// 从 macOS 钥匙串读 Antigravity 的 Go keyring 值。
#[cfg(target_os = "macos")]
fn read_keychain() -> Result<Token, String> {
    let output = std::process::Command::new("security")
        .args(["find-generic-password", "-s", SERVICE, "-a", ACCOUNT, "-w"])
        .output()
        .map_err(|err| format!("调用 security 失败：{err}"))?;
    if !output.status.success() {
        return Err("没找到 Antigravity 登录态，请先打开 Antigravity 并登录".to_string());
    }
    let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let body = raw.strip_prefix(KEYRING_PREFIX).unwrap_or(&raw);
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(body)
        .map_err(|_| "Antigravity 登录态格式变了（base64 解码失败）".to_string())?;
    let text = String::from_utf8_lossy(&decoded);
    let value: Value =
        serde_json::from_str(&text).map_err(|_| "Antigravity 登录态不是 JSON".to_string())?;
    let token = value.get("token").unwrap_or(&value);
    let access = token
        .get("access_token")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let refresh = token
        .get("refresh_token")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let expiry_ms = token
        .get("expiry")
        .and_then(Value::as_str)
        .and_then(parse_rfc3339_ms)
        .unwrap_or(0);
    if access.is_empty() {
        return Err("Antigravity 登录态里没有 access_token".to_string());
    }
    Ok(Token {
        access,
        refresh,
        expiry_ms,
    })
}

#[cfg(not(target_os = "macos"))]
fn read_keychain() -> Result<Token, String> {
    Err("当前平台暂不支持读取 Antigravity 登录态（只实现了 macOS 钥匙串）".to_string())
}

/// 刷新 OAuth 令牌；返回新 token 并落盘。
fn refresh(token: &Token) -> Result<Token, String> {
    if token.refresh.is_empty() {
        return Err("Antigravity 登录态没有 refresh_token，请重新登录".to_string());
    }
    let client_secret = client_secret()?;
    let agent = crate::fetch::agent(NET_TIMEOUT, Some(NET_TIMEOUT))?;
    let response = agent
        .post(TOKEN_URL)
        .set("content-type", "application/x-www-form-urlencoded")
        .send_form(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", token.refresh.as_str()),
            ("client_id", CLIENT_ID),
            ("client_secret", client_secret.as_str()),
        ])
        .map_err(|err| match err {
            ureq::Error::Status(code, _) => format!("刷新 Antigravity 登录态失败（HTTP {code}）"),
            other => format!("刷新 Antigravity 登录态时连不上：{other}"),
        })?;
    let value: Value = response
        .into_json()
        .map_err(|err| format!("刷新响应不是 JSON：{err}"))?;
    let access = value
        .get("access_token")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if access.is_empty() {
        return Err("刷新响应里没有 access_token".to_string());
    }
    let refresh = value
        .get("refresh_token")
        .and_then(Value::as_str)
        .unwrap_or(&token.refresh)
        .to_string();
    let expires_in = value
        .get("expires_in")
        .and_then(Value::as_i64)
        .unwrap_or(3600);
    let next = Token {
        access,
        refresh,
        expiry_ms: now_ms() + expires_in * 1000,
    };
    save_token(&next);
    Ok(next)
}

/// 上游返回 401 时强制刷新一次（缓存里的 token 可能已被服务端提前作废）。
pub fn force_refresh() -> Result<Token, String> {
    if let Ok(mut cache) = TOKEN_CACHE.lock() {
        *cache = None;
    }
    let token = load_local()
        .or_else(|| read_keychain().ok())
        .ok_or_else(|| "没读到 Antigravity 登录态，请先打开 Antigravity 登录".to_string())?;
    let next = refresh(&token)?;
    if let Ok(mut cache) = TOKEN_CACHE.lock() {
        *cache = Some((Instant::now(), next.clone()));
    }
    Ok(next)
}

/// 拿一个可用的 access token：本地文件 → 钥匙串 → 刷新。
pub fn ensure_token() -> Result<Token, String> {
    if let Ok(cache) = TOKEN_CACHE.lock() {
        if let Some((at, token)) = cache.as_ref() {
            if at.elapsed() < Duration::from_secs(30)
                && (token.expiry_ms == 0 || token.expiry_ms > now_ms() + 60_000)
            {
                return Ok(token.clone());
            }
        }
    }
    let local = load_local();
    let mut token = match local {
        Some(token) if token.expiry_ms == 0 || token.expiry_ms > now_ms() + 60_000 => token,
        Some(token) => {
            refresh(&token).or_else(|_| read_keychain().and_then(|fresh| refresh(&fresh)))?
        }
        None => {
            let fresh = read_keychain()?;
            if fresh.expiry_ms == 0 || fresh.expiry_ms > now_ms() + 60_000 {
                save_token(&fresh);
                fresh
            } else {
                refresh(&fresh)?
            }
        }
    };
    if token.expiry_ms == 0 {
        // 钥匙串没给 expiry 时，按一小时算，避免永远不刷新。
        token.expiry_ms = now_ms() + 3_600_000;
        save_token(&token);
    }
    if let Ok(mut cache) = TOKEN_CACHE.lock() {
        *cache = Some((Instant::now(), token.clone()));
    }
    Ok(token)
}

/// 读订阅项目与套餐（`loadCodeAssist`）。
pub fn project() -> Result<Project, String> {
    if let Ok(cache) = PROJECT_CACHE.lock() {
        if let Some((at, project)) = cache.as_ref() {
            if at.elapsed() < Duration::from_secs(600) {
                return Ok(project.clone());
            }
        }
    }
    let token = ensure_token()?;
    let agent = crate::fetch::agent(NET_TIMEOUT, Some(NET_TIMEOUT))?;
    let response = agent
        .post(&format!("{HOST}/v1internal:loadCodeAssist"))
        .set("authorization", &format!("Bearer {}", token.access))
        .set("user-agent", UA)
        .set("content-type", "application/json")
        .send_json(json!({ "metadata": { "ideType": "ANTIGRAVITY" } }))
        .map_err(|err| match err {
            ureq::Error::Status(code, _) => format!("读取 Antigravity 订阅信息失败（HTTP {code}）"),
            other => format!("连不上 Antigravity 订阅接口：{other}"),
        })?;
    let value: Value = response
        .into_json()
        .map_err(|err| format!("订阅信息不是 JSON：{err}"))?;
    let id = value
        .get("cloudaicompanionProject")
        .and_then(|node| {
            node.as_str()
                .map(str::to_string)
                .or_else(|| node.get("id").and_then(Value::as_str).map(str::to_string))
        })
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| "aicode-consumers".to_string());
    let tier = value
        .get("paidTier")
        .or_else(|| value.get("currentTier"))
        .and_then(|node| node.get("name"))
        .and_then(Value::as_str)
        .unwrap_or("Antigravity")
        .to_string();
    let project = Project { id, tier };
    if let Ok(mut cache) = PROJECT_CACHE.lock() {
        *cache = Some((Instant::now(), project.clone()));
    }
    Ok(project)
}

/// RFC3339（允许小数秒与时区）→ 毫秒时间戳。
fn parse_rfc3339_ms(text: &str) -> Option<i64> {
    let text = text.trim();
    let (date, rest) = text.split_once('T')?;
    let mut date_parts = date.split('-');
    let year: i64 = date_parts.next()?.parse().ok()?;
    let month: i64 = date_parts.next()?.parse().ok()?;
    let day: i64 = date_parts.next()?.parse().ok()?;
    let (time, zone) = if let Some(rest) = rest.strip_suffix('Z') {
        (rest, 0i64)
    } else {
        let split = rest
            .rfind(['+', '-'])
            .ok_or_else(|| "缺少时区".to_string())
            .ok()?;
        let time = &rest[..split];
        let sign = if rest.as_bytes()[split] == b'+' {
            1
        } else {
            -1
        };
        let zone_text = &rest[split + 1..];
        let (hours, minutes) = zone_text.split_once(':')?;
        let offset = sign * (hours.parse::<i64>().ok()? * 3600 + minutes.parse::<i64>().ok()? * 60);
        (time, offset)
    };
    let time = time.split('.').next().unwrap_or(time);
    let mut time_parts = time.split(':');
    let hour: i64 = time_parts.next()?.parse().ok()?;
    let minute: i64 = time_parts.next()?.parse().ok()?;
    let second: i64 = time_parts.next()?.parse().ok()?;
    let days = days_from_civil(year, month, day);
    Some((days * 86_400 + hour * 3600 + minute * 60 + second - zone) * 1000)
}

/// Howard Hinnant 的 civil-date 算法。
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = year - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

// ---------- 本机转发密钥 / 地址 ----------

static KEY_LOCK: Mutex<()> = Mutex::new(());

pub fn local_key() -> String {
    let _guard = KEY_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let path = data_dir().join("settings.json");
    let text = fs::read_to_string(&path).unwrap_or_default();
    let mut map: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({}));
    if let Some(existing) = map.get("antigravityKey").and_then(Value::as_str) {
        if !existing.trim().is_empty() {
            return existing.to_string();
        }
    }
    let key = format!("ag-{}", crate::workbuddy::hex(24));
    if let Some(obj) = map.as_object_mut() {
        obj.insert("antigravityKey".to_string(), Value::String(key.clone()));
    }
    let _ = fs::create_dir_all(data_dir());
    let _ = fs::write(&path, map.to_string());
    key
}

fn local_host(base: &str) -> Option<String> {
    let rest = base.trim().strip_prefix("http://")?;
    let (host, path) = rest.split_once('/')?;
    let (name, _port) = host.rsplit_once(':')?;
    if name != "127.0.0.1" && name != "localhost" {
        return None;
    }
    let path = path.trim_end_matches('/');
    if !(path == "local/antigravity/v1" || path.ends_with("/local/antigravity/v1")) {
        return None;
    }
    Some(name.to_string())
}

pub fn is_local_url(base: &str) -> bool {
    local_host(base).is_some()
}

pub fn align_base(base: &str, port: u16, current_base: &str) -> Option<String> {
    let name = local_host(base)?;
    let prefix = current_base.trim().trim_end_matches('/');
    let next = format!("http://{name}:{port}{prefix}{LOCAL_PATH}");
    (next != base).then_some(next)
}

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
    let Some(options) = value
        .get("provider")
        .and_then(|providers| providers.get(PROVIDER_ID))
        .and_then(|entry| entry.get("options"))
    else {
        return;
    };
    let base = options.get("baseURL").and_then(Value::as_str).unwrap_or("");
    if !is_local_url(base) {
        return;
    }
    let key = options.get("apiKey").and_then(Value::as_str).unwrap_or("");
    let fresh_key = local_key();
    let next = align_base(base, port, &crate::remote_auth::remote_base());
    let key_stale = key != fresh_key;
    if next.is_none() && !key_stale {
        return;
    }
    let _ = crate::provider_store::save_config(&path, |map| {
        let options = map
            .get_mut("provider")
            .and_then(Value::as_object_mut)
            .and_then(|providers| providers.get_mut(PROVIDER_ID))
            .and_then(Value::as_object_mut)
            .and_then(|entry| entry.get_mut("options"))
            .and_then(Value::as_object_mut)
            .ok_or_else(|| "找不到 antigravity 配置".to_string())?;
        if let Some(next) = next.as_deref() {
            options.insert("baseURL".to_string(), Value::String(next.to_string()));
        }
        if key_stale {
            options.insert("apiKey".to_string(), Value::String(fresh_key.clone()));
        }
        Ok(())
    });
}

// ---------- HTTP ----------

pub fn status_json() -> Value {
    let configured = ensure_token().is_ok();
    let project = project().ok();
    let (tier, project_id) = project
        .map(|project| (project.tier, project.id))
        .unwrap_or_default();
    let (remaining, reset, models) = if configured {
        let models = crate::antigravity_client::models();
        let (remaining, reset) = crate::antigravity_client::quota(&models);
        (remaining, reset, models.len())
    } else {
        (None, String::new(), 0)
    };
    json!({
        "ok": true,
        "configured": configured,
        "tier": tier,
        "project": project_id,
        "remaining": remaining,
        "reset": reset,
        "models": models,
        "path": LOCAL_PATH,
        "apiKey": local_key(),
        "error": if configured { "" } else { "没读到 Antigravity 登录态，请先打开 Antigravity 登录" },
    })
}

pub fn handle(request: Request, path: &str, _url: &str) {
    if path != "/local/antigravity/status" {
        let _ = crate::server::json_error(request, 404, "未知的 Antigravity 接口");
        return;
    }
    if request.method() != &Method::Get {
        let _ = crate::server::json_error(request, 405, "状态只支持 GET");
        return;
    }
    let _ = crate::server::respond_json(request, 200, status_json().to_string());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_rfc3339_with_offset_and_fraction() {
        let ms = parse_rfc3339_ms("2026-12-02T22:04:36.058759+08:00").unwrap();
        let utc = parse_rfc3339_ms("2026-12-02T14:04:36Z").unwrap();
        assert_eq!(ms, utc);
    }

    #[test]
    fn aligns_local_address() {
        assert_eq!(
            align_base("http://127.0.0.1:1234/local/antigravity/v1", 5000, "").as_deref(),
            Some("http://127.0.0.1:5000/local/antigravity/v1")
        );
        assert!(is_local_url(
            "http://127.0.0.1:5000/u/x/local/antigravity/v1"
        ));
        assert!(!is_local_url("https://daily-cloudcode-pa.googleapis.com"));
    }
}
