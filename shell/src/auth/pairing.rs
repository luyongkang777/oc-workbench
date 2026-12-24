//! OpenCode v2 的配对与认证。令牌只保存在外壳内存中，不回传页面或写入日志。

use base64::{engine::general_purpose::STANDARD, Engine as _};
use std::io::Read;
use std::sync::Arc;
use std::time::Duration;

const MAX_PAIR_BYTES: u64 = 64 * 1024;

// 不派生 Debug，避免意外打印认证头。
enum Credential {
    Basic(String),
    Cookie(String),
}

#[derive(Clone)]
pub struct Backend {
    pub base: String,
    credential: Arc<Credential>,
}

impl Backend {
    pub(crate) fn from_token(base: String, token: &str) -> Self {
        let encoded = STANDARD.encode(format!("opencode:{token}"));
        Self {
            base,
            credential: Arc::new(Credential::Basic(format!("Basic {encoded}"))),
        }
    }

    /// 同一端口重新配对也会生成新凭据。旧请求的 401 只能让原来那次配对失效。
    pub(crate) fn same_pairing(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.credential, &other.credential)
    }

    /// API 代理、SSE、探活和后台采样一律使用配对时的地址和认证方式。
    pub(crate) fn request(&self, agent: &ureq::Agent, method: &str, path: &str) -> ureq::Request {
        let request = agent.request(method, &format!("{}{path}", self.base));
        match self.credential.as_ref() {
            Credential::Basic(value) => request.set("authorization", value),
            Credential::Cookie(value) => request.set("cookie", value),
        }
    }
}

/// HTML 配对在新版只会跳回网页，由网页再请求 JSON。直接走同一 JSON 接口，
/// 一次性链接只消费一次，不跟随重定向，也不把请求 URL 或响应正文带进错误消息。
pub(super) fn redeem(base: String, link: &str) -> Result<Backend, String> {
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(Duration::from_secs(10))
        .build();
    let response = agent
        .get(link)
        .set("accept", "application/json")
        .set("cache-control", "no-store")
        .call()
        .map_err(|err| match err {
            ureq::Error::Status(code, _) => format!("OpenCode 配对失败（HTTP {code}）"),
            ureq::Error::Transport(err) => format!("无法访问 OpenCode 配对接口（{}）", err.kind()),
        })?;
    let backend = parse_response(base, response)?;

    // 先确认服务接受这份凭据，避免把无效连接写入共享状态后反复触发 401 自愈。
    match backend.request(&agent, "GET", "/api/info").call() {
        Ok(response) if response.status() == 200 => {
            let reader = response.into_reader().take(1024 * 1024);
            match serde_json::from_reader::<_, serde_json::Value>(reader) {
                Ok(info) if info.is_object() => Ok(backend),
                _ => Err("OpenCode 的 /api/info 未返回有效的服务信息".into()),
            }
        }
        Ok(response) | Err(ureq::Error::Status(_, response)) => Err(format!(
            "OpenCode 配对后访问 /api/info 失败（HTTP {}）",
            response.status()
        )),
        Err(ureq::Error::Transport(err)) => Err(format!("无法访问 /api/info（{}）", err.kind())),
    }
}

fn parse_response(base: String, response: ureq::Response) -> Result<Backend, String> {
    // 部分旧服务直接下发会话 Cookie，只接受当前服务端口对应的非空值。
    let port = super::port_of(&base).ok_or("OpenCode 服务地址缺少端口")?;
    let name = format!("opencode_session_{port}=");
    for header in response.all("set-cookie") {
        let cookie = header.split(';').next().unwrap_or_default().trim();
        if cookie
            .strip_prefix(&name)
            .is_some_and(|value| !value.trim().is_empty())
        {
            return Ok(Backend {
                base,
                credential: Arc::new(Credential::Cookie(cookie.to_string())),
            });
        }
    }
    if response.status() != 200 {
        return Err(format!(
            "OpenCode 配对未返回凭据（HTTP {}）",
            response.status()
        ));
    }
    let mut body = Vec::new();
    response
        .into_reader()
        .take(MAX_PAIR_BYTES + 1)
        .read_to_end(&mut body)
        .map_err(|_| "读取 OpenCode 配对响应失败")?;
    if body.len() as u64 > MAX_PAIR_BYTES {
        return Err("OpenCode 配对响应过大".into());
    }
    let data: serde_json::Value =
        serde_json::from_slice(&body).map_err(|_| "OpenCode 配对响应不是有效的 JSON")?;
    let token = data["token"]
        .as_str()
        .or_else(|| data["data"]["token"].as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or("OpenCode 配对响应缺少有效的 token")?;
    Ok(Backend::from_token(base, token))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tiny_http::{Request, Response, Server};

    fn header<'a>(req: &'a Request, name: &'static str) -> Option<&'a str> {
        req.headers()
            .iter()
            .find(|h| h.field.equiv(name))
            .map(|h| h.value.as_str())
    }

    /// 模拟新版服务。HTML 跳转不会下发 Cookie，JSON 配对后才接受 Basic。
    fn pair_with(info_status: u16, info_body: &'static str) -> Result<Backend, String> {
        let server = Server::http("127.0.0.1:0").unwrap();
        let base = format!("http://{}", server.server_addr());
        let worker = std::thread::spawn(move || {
            let receive = || {
                server
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap()
                    .unwrap()
            };
            let pair = receive();
            assert_eq!(pair.url(), "/auth/connect/example-code");
            assert_eq!(header(&pair, "accept"), Some("application/json"));
            assert_eq!(header(&pair, "authorization"), None);
            pair.respond(Response::from_string(r#"{"token":"paired"}"#))
                .unwrap();
            let info = receive();
            assert_eq!(info.url(), "/api/info");
            assert_eq!(
                header(&info, "authorization"),
                Some("Basic b3BlbmNvZGU6cGFpcmVk")
            );
            assert_eq!(header(&info, "cookie"), None);
            info.respond(Response::from_string(info_body).with_status_code(info_status))
                .unwrap();
        });
        let link = format!("{base}/auth/connect/example-code");
        let result = redeem(base, &link);
        worker.join().unwrap();
        result
    }

    #[test]
    fn json_pairing_verifies_basic_auth_and_reuses_it_for_events() {
        let backend = pair_with(200, r#"{"version":"2.6.7"}"#).unwrap();
        let req = backend.request(&ureq::agent(), "GET", "/api/event");
        assert_eq!(
            req.header("authorization"),
            Some("Basic b3BlbmNvZGU6cGFpcmVk")
        );
        assert_eq!(req.header("cookie"), None);
    }

    #[test]
    fn refused_credentials_and_html_are_not_reported_as_connected() {
        let error = pair_with(401, "paired example-code").err().unwrap();
        assert!(error.contains("401"));
        assert!(!error.contains("paired") && !error.contains("example-code"));
        assert!(pair_with(200, "<html>login</html>").is_err());
    }

    #[test]
    fn nested_token_and_port_scoped_legacy_cookie() {
        let base = "http://127.0.0.1:4096";
        let json = ureq::Response::new(200, "OK", r#"{"data":{"token":" paired "}}"#).unwrap();
        let backend = parse_response(base.into(), json).unwrap();
        let req = backend.request(&ureq::agent(), "POST", "/api/shell");
        assert_eq!(
            req.header("authorization"),
            Some("Basic b3BlbmNvZGU6cGFpcmVk")
        );

        let raw = "HTTP/1.1 302 Found\r\nSet-Cookie: other=x\r\nSet-Cookie: opencode_session_4096=legacy; HttpOnly; Path=/\r\n\r\n";
        let backend = parse_response(base.into(), raw.parse().unwrap()).unwrap();
        let req = backend.request(&ureq::agent(), "GET", "/api/session");
        assert_eq!(req.header("cookie"), Some("opencode_session_4096=legacy"));
        assert_eq!(req.header("authorization"), None);
        assert!(parse_response("http://127.0.0.1:4097".into(), raw.parse().unwrap()).is_err());
    }

    #[test]
    fn malformed_responses_do_not_expose_pairing_data() {
        let oversized = format!(r#"{{"token":"{}"}}"#, "x".repeat(MAX_PAIR_BYTES as usize));
        for body in [
            "not-json example-code",
            r#"{"token":"  "}"#,
            r#"{"token":3}"#,
            &oversized,
        ] {
            let response = ureq::Response::new(200, "OK", body).unwrap();
            let error = parse_response("http://127.0.0.1:4096".into(), response)
                .err()
                .unwrap();
            assert!(!error.contains("example-code") && error.len() < 150);
        }
        let redirect = "HTTP/1.1 302 Found\r\nLocation: /#pair=example-code\r\n\r\n";
        let error = parse_response("http://127.0.0.1:4096".into(), redirect.parse().unwrap())
            .err()
            .unwrap();
        assert!(error.contains("302") && !error.contains("example-code"));
    }
}
