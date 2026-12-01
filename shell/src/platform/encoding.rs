//! GB18030 编解码。
//!
//! 收口前是 `winenc.rs`：直接调 kernel32 的代码页 54936。macOS 上没有代码页，
//! 换成 `encoding_rs`（纯 Rust，WHATWG 标准实现）。
//!
//! 附带的好处：前端 dev 用 Node 的 `TextDecoder('gb18030')`，同样是 WHATWG 实现，
//! 边缘字节的判断终于和外壳一致了（以前是 kernel32 vs Node，偶尔会分歧）。
//!
//! 用 GB18030 而不是 GBK：GB18030 是 GBK 的超集，常见 GBK 文件逐字节一致，
//! 生僻字还能多覆盖一层。

use encoding_rs::GB18030;

/// 严格解码：遇到非法字节返回 None（检测编码时靠这个区分「像不像 GBK」）。
pub fn decode_strict(bytes: &[u8]) -> Option<String> {
    GB18030
        .decode_without_bom_handling_and_without_replacement(bytes)
        .map(|text| text.into_owned())
}

/// 宽松解码：非法字节替换成 U+FFFD，不失败。
pub fn decode_lossy(bytes: &[u8]) -> String {
    GB18030.decode(bytes).0.into_owned()
}

/// 编码回 GB18030。
///
/// GB18030 覆盖全部 Unicode 码位，正常不会失败；保留 Option 是为了跟原实现
/// 的签名一致（调用方已经在处理 None）。
pub fn encode(text: &str) -> Option<Vec<u8>> {
    // encoding_rs 的 encode 返回 (字节, 实际编码, 是否有不可映射字符)
    let (bytes, _, had_errors) = GB18030.encode(text);
    if had_errors {
        return None;
    }
    Some(bytes.into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 「中文」在 GBK/GB18030 里的字节。
    const ZHONGWEN: &[u8] = &[0xD6, 0xD0, 0xCE, 0xC4];

    #[test]
    fn decodes_common_gbk() {
        assert_eq!(decode_strict(ZHONGWEN).as_deref(), Some("中文"));
        assert_eq!(decode_lossy(ZHONGWEN), "中文");
    }

    #[test]
    fn encodes_back() {
        assert_eq!(encode("中文").as_deref(), Some(ZHONGWEN));
        assert_eq!(encode("").as_deref(), Some(&[] as &[u8]));
    }

    #[test]
    fn empty_is_ok() {
        assert_eq!(decode_strict(b"").as_deref(), Some(""));
    }

    #[test]
    fn invalid_bytes_are_rejected_strictly() {
        assert_eq!(decode_strict(&[0xFF]), None);
        // 宽松模式不失败，只是出现替换字符
        assert!(decode_lossy(&[0xFF]).contains('\u{FFFD}'));
    }

    #[test]
    fn arbitrary_bytes_do_not_panic() {
        // 注意：GBK/GB18030 的字节空间很宽，很多 UTF-8 序列碰巧也是合法 GBK
        // （kernel32 的老实现同样如此），所以编码检测不能只靠「能不能解」，
        // 这里只保证任意字节不会 panic。
        let _ = decode_lossy(b"\xE4\xB8\xAD\xE6\x96\x87");
        let _ = decode_strict(&[0x00, 0x80, 0xFF, 0xFE]);
    }
}
