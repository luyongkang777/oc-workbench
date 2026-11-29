//! WorkBuddy 的单元测试（独立文件，保证主文件 ≤300 行）。

use super::*;


    #[test]
    fn expiry_prefers_absolute_time() {
        let data: Value = serde_json::from_str(r#"{"expiresAt":1790000000000,"expiresIn":3600}"#)
            .unwrap();
        assert_eq!(expiry_of(&data, "expiresAt", "expiresIn"), 1_790_000_000_000);
    }

    #[test]
    fn expiry_turns_seconds_into_ms() {
        let data: Value = serde_json::from_str(r#"{"expiresIn":3600}"#).unwrap();
        let got = expiry_of(&data, "expiresAt", "expiresIn");
        assert!(got > now_ms() + 3_000_000);
    }

    #[test]
    fn query_and_encode_round_trip() {
        assert_eq!(
            query_value("/local/workbuddy/login/poll?state=82b2e733-e84a", "state").as_deref(),
            Some("82b2e733-e84a")
        );
        assert_eq!(encode("a b"), "a%20b");
        assert_eq!(decode("a%20b"), "a b");
    }

    #[test]
    fn align_base_only_touches_our_endpoint() {
        // 端口变了 → 重建
        assert_eq!(
            align_base("http://127.0.0.1:1234/local/workbuddy/v1", 5000, "").as_deref(),
            Some("http://127.0.0.1:5000/local/workbuddy/v1")
        );
        assert_eq!(
            align_base("http://localhost:1234/local/workbuddy/v1", 5000, "").as_deref(),
            Some("http://localhost:5000/local/workbuddy/v1")
        );
        // 前缀没变、端口没变 → 不写盘
        assert_eq!(
            align_base("http://127.0.0.1:5000/local/workbuddy/v1", 5000, ""),
            None
        );
        assert_eq!(
            align_base("http://127.0.0.1:5000/u/abc/local/workbuddy/v1", 5000, "/u/abc"),
            None
        );
        // 别家端点、别家路径、https、带尾斜杠一律不动
        assert_eq!(align_base("https://api.deepseek.com/v1", 5000, ""), None);
        assert_eq!(
            align_base("http://127.0.0.1:1234/local/provider/v1", 5000, ""),
            None
        );
        assert_eq!(align_base("http://127.0.0.1:1234/other", 5000, ""), None);
    }

    #[test]
    fn align_base_rewrites_foreign_device_prefix() {
        // 换电脑：配置里带着上一台的设备前缀，必须换成这一台的
        assert_eq!(
            align_base(
                "http://127.0.0.1:17800/u/645a6a9ede23f047/local/workbuddy/v1",
                17800,
                "/u/0011aabbccddeeff"
            )
            .as_deref(),
            Some("http://127.0.0.1:17800/u/0011aabbccddeeff/local/workbuddy/v1")
        );
        // 反向：从带前缀的机器换到单机（无前缀）
        assert_eq!(
            align_base(
                "http://127.0.0.1:17800/u/645a6a9ede23f047/local/workbuddy/v1",
                17800,
                ""
            )
            .as_deref(),
            Some("http://127.0.0.1:17800/local/workbuddy/v1")
        );
    }

    #[test]
    fn heal_plan_covers_prefix_and_key() {
        let old = "http://127.0.0.1:17800/u/old/local/workbuddy/v1";
        // 前缀不对 + 密钥是上一台的 → 两样都改
        let (next, stale) = heal_plan(old, "wb-old", 17800, "/u/new", "wb-new").unwrap();
        assert_eq!(
            next.as_deref(),
            Some("http://127.0.0.1:17800/u/new/local/workbuddy/v1")
        );
        assert!(stale);
        // 前缀对、密钥也对 → 不动
        let ok = "http://127.0.0.1:17800/u/new/local/workbuddy/v1";
        assert_eq!(heal_plan(ok, "wb-new", 17800, "/u/new", "wb-new"), None);
        // 不是本机转发地址 → 一个字都不改（用户自己填的中转站）
        assert_eq!(
            heal_plan("https://api.deepseek.com/v1", "sk-x", 17800, "/u/new", "wb-new"),
            None
        );
    }

    #[test]
    fn adopt_local_makes_address_belong_to_this_machine() {
        // 另一台机器同步过来的地址：前缀、端口、密钥全都要换掉
        let (url, key) = adopt_local(
            "http://127.0.0.1:17800/u/645a6a9ede23f047/local/workbuddy/v1",
            17800,
            "/u/0011aabbccddeeff",
            "wb-new",
        )
        .unwrap();
        assert_eq!(
            url,
            "http://127.0.0.1:17800/u/0011aabbccddeeff/local/workbuddy/v1"
        );
        assert_eq!(key, "wb-new");

        // 本机地址已经对了：值不变（仍然返回 Some，方便调用方统一用返回值）
        let (url, key) = adopt_local(
            "http://127.0.0.1:17800/u/0011aabbccddeeff/local/workbuddy/v1",
            17800,
            "/u/0011aabbccddeeff",
            "wb-new",
        )
        .unwrap();
        assert_eq!(
            url,
            "http://127.0.0.1:17800/u/0011aabbccddeeff/local/workbuddy/v1"
        );
        assert_eq!(key, "wb-new");

        // 别家中转站、服务未启动（端口 0）：一个字都不碰
        assert_eq!(
            adopt_local("https://api.deepseek.com/v1", 17800, "/u/x", "wb-new"),
            None
        );
        assert_eq!(
            adopt_local(
                "http://127.0.0.1:17800/local/workbuddy/v1",
                0,
                "/u/x",
                "wb-new"
            ),
            None
        );
    }

    #[test]
    fn code_and_msg_read_upstream_shape() {
        let pending: Value = serde_json::from_str(r#"{"code":11217,"msg":"login ing..."}"#).unwrap();
        assert_eq!(code_of(&pending), 11217);
        assert_eq!(msg_of(&pending), "login ing...");
    }
