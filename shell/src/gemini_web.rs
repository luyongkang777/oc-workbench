//! Gemini 网页版订阅的登录态、状态接口与本地转发地址自愈。
//!
//! | 接口 | 作用 |
//! |---|---|
//! | `GET  /local/gemini/status`         | 是否已登录 + 本机转发密钥 |
//! | `POST /local/gemini/login/open`     | 让外壳打开 Gemini 登录窗口 |
//! | `POST /local/gemini/login/capture`  | 从登录窗口再读一次 Cookie |
//! | `POST /local/gemini/login/cookies`  | 手动导入 Cookie（dev / 兜底） |
//! | `POST /local/gemini/logout`         | 清掉本机登录态 |
//!
//! 登录态只落 `gemini-web.json`（Unix 下 0600），响应里永远不回明文 Cookie。

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use serde_json::{json, Value};
use tiny_http::{Method, Request};

use crate::body::{read_body_with_timeout, BodyRead};
use crate::gemini_client;

const PROVIDER_ID: &str = "gemini-web";
const LOCAL_PATH: &str = "/local/gemini/v1";

#[derive(Default, Clone)]
pub struct Auth {
    /// 完整的 `name=value; ...` Cookie 头（只要 `.google.com` 域下的）。
    pub cookie: String,
    pub psid: String,
    pub psidts: String,
    /// 毫秒时间戳；0 表示未知。
    pub saved_at: i64,
}

impl Auth {
    pub fn configured(&self) -> bool {
        !self.psid.is_empty() && !self.cookie.is_empty()
    }

    pub fn cookie_header(&self) -> String {
        if !self.cookie.is_empty() {
            return self.cookie.clone();
        }
        let mut parts: Vec<String> = Vec::new();
        if !self.psid.is_empty() {
            parts.push(format!("__Secure-1PSID={}", self.psid));
        }
        if !self.psidts.is_empty() {
            parts.push(format!("__Secure-1PSIDTS={}", self.psidts));
        }
        parts.join("; ")
    }
}

// ---------- 登录窗口信号 ----------

static OPEN_REQUESTED: AtomicBool = AtomicBool::new(false);
static CAPTURE_REQUESTED: AtomicBool = AtomicBool::new(false);
static WAKER: Mutex<Option<Box<dyn Fn() + Send>>> = Mutex::new(None);

pub fn set_waker(waker: impl Fn() + Send + 'static) {
    if let Ok(mut slot) = WAKER.lock() {
        *slot = Some(Box::new(waker));
    }
}

pub fn has_shell() -> bool {
    WAKER.lock().map(|slot| slot.is_some()).unwrap_or(false)
}

fn wake() {
    if let Ok(slot) = WAKER.lock() {
        if let Some(waker) = slot.as_ref() {
            waker();
        }
    }
}

pub fn ask_login() {
    OPEN_REQUESTED.store(true, Ordering::SeqCst);
    wake();
}

pub fn ask_capture() {
    CAPTURE_REQUESTED.store(true, Ordering::SeqCst);
    wake();
}

pub fn take_open_request() -> bool {
    OPEN_REQUESTED.swap(false, Ordering::SeqCst)
}

pub fn take_capture_request() -> bool {
    CAPTURE_REQUESTED.swap(false, Ordering::SeqCst)
}

// ---------- 落盘 ----------

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis() as i64)
        .unwrap_or(0)
}

fn data_dir() -> PathBuf {
    crate::platform::paths::data_dir_or_default()
}

fn auth_path() -> PathBuf {
    data_dir().join("gemini-web.json")
}

pub fn load() -> Auth {
    let text = fs::read_to_string(auth_path()).unwrap_or_default();
    let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    Auth {
        cookie: field(&value, "cookie"),
        psid: field(&value, "psid"),
        psidts: field(&value, "psidts"),
        saved_at: value.get("savedAt").and_then(Value::as_i64).unwrap_or(0),
    }
}

pub fn save(auth: &Auth) {
    let dir = data_dir();
    let _ = fs::create_dir_all(&dir);
    let body = json!({
        "cookie": auth.cookie,
        "psid": auth.psid,
        "psidts": auth.psidts,
        "savedAt": auth.saved_at,
    });
    let path = auth_path();
    if fs::write(&path, body.to_string()).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
    }
    gemini_client::invalidate_page_cache();
}

pub fn clear() {
    let _ = fs::remove_file(auth_path());
    gemini_client::invalidate_page_cache();
}

/// Cookie 轮换：只替换 Cookie 头里的 `__Secure-1PSIDTS`，其余原样。
pub fn update_psidts(value: &str) {
    if value.trim().is_empty() {
        return;
    }
    let mut auth = load();
    if !auth.configured() {
        return;
    }
    auth.psidts = value.trim().to_string();
    auth.cookie = replace_cookie(&auth.cookie, "__Secure-1PSIDTS", &auth.psidts);
    save(&auth);
}

fn field(value: &Value, name: &str) -> String {
    value
        .get(name)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

fn replace_cookie(header: &str, name: &str, value: &str) -> String {
    let mut parts: Vec<String> = header
        .split(';')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(str::to_string)
        .collect();
    let mut found = false;
    for part in parts.iter_mut() {
        if part.split_once('=').map(|(key, _)| key.trim()) == Some(name) {
            *part = format!("{name}={value}");
            found = true;
        }
    }
    if !found {
        parts.push(format!("{name}={value}"));
    }
    parts.join("; ")
}

// ---------- 登录态来源 ----------

/// 从登录窗口读到的 Cookie（`(name, value, domain)`）里挑出 Google 域下的。
pub fn auth_from_pairs(pairs: &[(String, String, String)]) -> Option<Auth> {
    let mut header: Vec<String> = Vec::new();
    let mut psid = String::new();
    let mut psidts = String::new();
    for (name, value, domain) in pairs {
        if !domain.to_ascii_lowercase().contains("google.com") {
            continue;
        }
        if name == "__Secure-1PSID" {
            psid = value.clone();
        }
        if name == "__Secure-1PSIDTS" {
            psidts = value.clone();
        }
        // 同名 Cookie（.google.com 与 gemini.google.com 各有一份）只送第一份，
        // 避免 Cookie 头里出现重复键。
        let prefix = format!("{name}=");
        if header.iter().any(|part| part.starts_with(&prefix)) {
            continue;
        }
        header.push(format!("{name}={value}"));
    }
    if psid.is_empty() {
        return None;
    }
    Some(Auth {
        cookie: header.join("; "),
        psid,
        psidts,
        saved_at: now_ms(),
    })
}

/// 手动导入：整段 `name=value; ...`，或单独的 psid/psidts。
pub fn parse_import(cookie: &str, psid: &str, psidts: &str) -> Auth {
    let raw = cookie.trim();
    let mut auth = Auth {
        cookie: raw.to_string(),
        psid: psid.trim().to_string(),
        psidts: psidts.trim().to_string(),
        saved_at: now_ms(),
    };
    for part in raw.split(';') {
        let Some((name, value)) = part.split_once('=') else {
            continue;
        };
        match name.trim() {
            "__Secure-1PSID" => auth.psid = value.trim().to_string(),
            "__Secure-1PSIDTS" => auth.psidts = value.trim().to_string(),
            _ => {}
        }
    }
    if auth.cookie.is_empty() && !auth.psid.is_empty() {
        let mut parts = vec![format!("__Secure-1PSID={}", auth.psid)];
        if !auth.psidts.is_empty() {
            parts.push(format!("__Secure-1PSIDTS={}", auth.psidts));
        }
        auth.cookie = parts.join("; ");
    }
    auth
}

// ---------- 本机转发密钥 ----------

static KEY_LOCK: Mutex<()> = Mutex::new(());

pub fn local_key() -> String {
    let _guard = KEY_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let path = data_dir().join("settings.json");
    let text = fs::read_to_string(&path).unwrap_or_default();
    let mut map: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({}));
    if let Some(existing) = map.get("geminiKey").and_then(Value::as_str) {
        if !existing.trim().is_empty() {
            return existing.to_string();
        }
    }
    let key = format!("gem-{}", crate::workbuddy::hex(24));
    if let Some(obj) = map.as_object_mut() {
        obj.insert("geminiKey".to_string(), Value::String(key.clone()));
    }
    let _ = fs::create_dir_all(data_dir());
    let _ = fs::write(&path, map.to_string());
    key
}

pub fn status_json() -> Value {
    let auth = load();
    json!({
        "ok": true,
        "configured": auth.configured(),
        "savedAt": auth.saved_at,
        "path": LOCAL_PATH,
        "apiKey": local_key(),
        "models": crate::gemini_models::MODELS.len(),
        "shell": has_shell(),
    })
}

// ---------- HTTP ----------

pub fn handle(request: Request, path: &str, _url: &str) {
    match path {
        "/local/gemini/status" => status_endpoint(request),
        "/local/gemini/login/open" => login_open(request),
        "/local/gemini/login/capture" => login_capture(request),
        "/local/gemini/login/cookies" => login_cookies(request),
        "/local/gemini/logout" => logout(request),
        _ => {
            let _ = crate::server::json_error(request, 404, "未知的 Gemini 接口");
        }
    }
}

fn status_endpoint(request: Request) {
    if request.method() != &Method::Get {
        let _ = crate::server::json_error(request, 405, "状态只支持 GET");
        return;
    }
    let _ = crate::server::respond_json(request, 200, status_json().to_string());
}

fn login_open(request: Request) {
    if request.method() != &Method::Post {
        let _ = crate::server::json_error(request, 405, "登录只支持 POST");
        return;
    }
    if has_shell() {
        ask_login();
        let _ = crate::server::respond_json(
            request,
            200,
            json!({ "ok": true, "shell": true }).to_string(),
        );
        return;
    }
    let _ = crate::server::respond_json(
        request,
        200,
        json!({
            "ok": true,
            "shell": false,
            "error": "dev 模式没有内置登录窗口，请在下方导入 Cookie",
        })
        .to_string(),
    );
}

fn login_capture(request: Request) {
    if request.method() != &Method::Post {
        let _ = crate::server::json_error(request, 405, "读取登录态只支持 POST");
        return;
    }
    if !has_shell() {
        let _ = crate::server::json_error(request, 400, "dev 模式没有登录窗口");
        return;
    }
    ask_capture();
    let _ = crate::server::respond_json(
        request,
        200,
        json!({ "ok": true, "pending": true }).to_string(),
    );
}

fn login_cookies(request: Request) {
    if request.method() != &Method::Post {
        let _ = crate::server::json_error(request, 405, "导入 Cookie 只支持 POST");
        return;
    }
    let Some((request, read)) = read_body_with_timeout(request, 256 * 1024) else {
        return;
    };
    let body = match read {
        BodyRead::Ok(body) => body,
        BodyRead::TooLarge => {
            let _ = crate::server::json_error(request, 413, "Cookie 太长");
            return;
        }
        BodyRead::Failed(err) => {
            let _ = crate::server::json_error(request, 400, &format!("读请求体失败：{err}"));
            return;
        }
    };
    let value: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let auth = parse_import(
        value.get("cookie").and_then(Value::as_str).unwrap_or(""),
        value.get("psid").and_then(Value::as_str).unwrap_or(""),
        value.get("psidts").and_then(Value::as_str).unwrap_or(""),
    );
    if !auth.configured() {
        let _ = crate::server::json_error(request, 400, "Cookie 里没有 __Secure-1PSID");
        return;
    }
    save(&auth);
    crate::append_log("[gemini] 已保存网页版登录态\n");
    let _ = crate::server::respond_json(request, 200, status_json().to_string());
}

fn logout(request: Request) {
    if request.method() != &Method::Post {
        let _ = crate::server::json_error(request, 405, "退出只支持 POST");
        return;
    }
    clear();
    let _ = crate::server::respond_json(request, 200, status_json().to_string());
}

// ---------- 本机转发地址自愈 ----------

fn local_host(base: &str) -> Option<String> {
    let rest = base.trim().strip_prefix("http://")?;
    let (host, path) = rest.split_once('/')?;
    let (name, _port) = host.rsplit_once(':')?;
    if name != "127.0.0.1" && name != "localhost" {
        return None;
    }
    let path = path.trim_end_matches('/');
    if !(path == "local/gemini/v1" || path.ends_with("/local/gemini/v1")) {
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
    let current_base = crate::remote_auth::remote_base();
    let next = align_base(base, port, &current_base);
    let key_stale = key != fresh_key;
    if next.is_none() && !key_stale {
        return;
    }
    let saved = crate::provider_store::save_config(&path, |map| {
        let options = map
            .get_mut("provider")
            .and_then(Value::as_object_mut)
            .and_then(|providers| providers.get_mut(PROVIDER_ID))
            .and_then(Value::as_object_mut)
            .and_then(|entry| entry.get_mut("options"))
            .and_then(Value::as_object_mut)
            .ok_or_else(|| "找不到 gemini-web 配置".to_string())?;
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
            "[gemini] 已把本地转发地址对齐到本机（端口 {port}）\n"
        )),
        Err((_, message)) => crate::append_log(&format!("[gemini] 校正本地转发失败：{message}\n")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_google_cookies_and_requires_psid() {
        let pairs = vec![
            (
                "__Secure-1PSID".to_string(),
                "psid-value".to_string(),
                ".google.com".to_string(),
            ),
            (
                "__Secure-1PSIDTS".to_string(),
                "ts-value".to_string(),
                ".google.com".to_string(),
            ),
            (
                "other".to_string(),
                "x".to_string(),
                "example.com".to_string(),
            ),
        ];
        let auth = auth_from_pairs(&pairs).unwrap();
        assert!(auth.configured());
        assert!(auth.cookie.contains("__Secure-1PSID=psid-value"));
        assert!(!auth.cookie.contains("other=x"));
        assert!(auth_from_pairs(&pairs[2..]).is_none());
    }

    #[test]
    fn parses_manual_cookie_header() {
        let auth = parse_import("__Secure-1PSID=abc; __Secure-1PSIDTS=def", "", "");
        assert_eq!(auth.psid, "abc");
        assert_eq!(auth.psidts, "def");
        assert!(auth.configured());
    }

    #[test]
    fn replaces_rotated_cookie_value() {
        let next = replace_cookie("a=1; __Secure-1PSIDTS=old; b=2", "__Secure-1PSIDTS", "new");
        assert_eq!(next, "a=1; __Secure-1PSIDTS=new; b=2");
        let added = replace_cookie("a=1", "__Secure-1PSIDTS", "new");
        assert_eq!(added, "a=1; __Secure-1PSIDTS=new");
    }

    #[test]
    fn aligns_local_address() {
        assert_eq!(
            align_base("http://127.0.0.1:1234/local/gemini/v1", 5000, "").as_deref(),
            Some("http://127.0.0.1:5000/local/gemini/v1")
        );
        assert!(is_local_url("http://127.0.0.1:5000/u/x/local/gemini/v1"));
        assert!(!is_local_url("https://gemini.google.com"));
    }
}
