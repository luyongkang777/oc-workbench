//! 平台数据目录。
//!
//! 收口前有 15 个模块各写一份
//! `std::env::var_os("LOCALAPPDATA").map(PathBuf::from)`，搬到 macOS 每一处都要改。
//! 现在统一从这里取：
//!
//! | 平台 | 目录 |
//! |---|---|
//! | Windows | `%LOCALAPPDATA%\oc-workbench` |
//! | macOS | `~/Library/Application Support/oc-workbench` |
//! | Linux | `$XDG_DATA_HOME/oc-workbench`（缺省 `~/.local/share/oc-workbench`） |
//!
//! 「按平台算路径」写成接收环境变量的纯函数 `data_dir_for`，这样三个平台的分支
//! 在 Windows 上也能被单元测试覆盖，不用真开一台 mac 才能验。

use std::path::PathBuf;

/// 平台族。显式建模而不是散落 `cfg`，目的是让路径规则可单测。
///
/// 非当前平台的分支在单个目标上不会被构造（Windows 编译时 Mac/Linux 就是死的），
/// 但单元测试要覆盖三个平台的规则，所以显式允许。
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Family {
    Windows,
    Mac,
    Linux,
}

/// 当前编译目标的平台族。
pub fn family() -> Family {
    #[cfg(windows)]
    {
        Family::Windows
    }
    #[cfg(target_os = "macos")]
    {
        Family::Mac
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Family::Linux
    }
}

/// 平台的应用数据根目录（不含 `oc-workbench` 这一段）。
///
/// 空字符串按「没设置」处理：某些环境会给出空变量，拼出来会变成相对路径。
pub fn base_dir_for(
    family: Family,
    get: &dyn Fn(&str) -> Option<String>,
) -> Option<PathBuf> {
    let value = |key: &str| get(key).filter(|v| !v.trim().is_empty());
    match family {
        Family::Windows => value("LOCALAPPDATA").map(PathBuf::from),
        Family::Mac => value("HOME")
            .map(PathBuf::from)
            .map(|home| home.join("Library").join("Application Support")),
        Family::Linux => value("XDG_DATA_HOME")
            .map(PathBuf::from)
            .or_else(|| {
                value("HOME").map(|home| {
                    PathBuf::from(home).join(".local").join("share")
                })
            }),
    }
}

/// 工作台自己的数据目录：平台根目录 + `oc-workbench`。
pub fn data_dir_for(
    family: Family,
    get: &dyn Fn(&str) -> Option<String>,
) -> Option<PathBuf> {
    base_dir_for(family, get).map(|base| base.join("oc-workbench"))
}

fn env_get(key: &str) -> Option<String> {
    std::env::var_os(key)
        .map(|value| value.to_string_lossy().into_owned())
        .filter(|value| !value.trim().is_empty())
}

/// 当前平台的工作台数据目录。
pub fn data_dir() -> Option<PathBuf> {
    data_dir_for(family(), &env_get)
}

/// 同 [`data_dir`]，拿不到就退到系统临时目录。
///
/// 只给「返回类型是 PathBuf、不能是 Option」的调用点用（如落一个 token 文件），
/// 比起写不进去，落在临时目录至少功能还能用。
pub fn data_dir_or_temp() -> PathBuf {
    data_dir().unwrap_or_else(std::env::temp_dir)
}

/// 同 [`data_dir`]，拿不到就给相对路径 `oc-workbench`。
///
/// 保持收口前的行为：原来是
/// `var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_default().join("oc-workbench")`。
pub fn data_dir_or_default() -> PathBuf {
    data_dir().unwrap_or_else(|| PathBuf::from("oc-workbench"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: std::collections::HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |key: &str| map.get(key).cloned()
    }

    #[test]
    fn windows_uses_local_app_data() {
        let get = env(&[("LOCALAPPDATA", r"C:\Users\a\AppData\Local")]);
        let dir = data_dir_for(Family::Windows, &get).unwrap();
        assert!(dir.ends_with("oc-workbench"));
        // 分隔符由编译目标决定（Windows 拼 `\\`，其他平台拼 `/`），
        // 所以断言父目录而不是整串。
        assert_eq!(dir.parent(), Some(std::path::Path::new(r"C:\Users\a\AppData\Local")));
    }

    #[test]
    fn mac_uses_application_support() {
        let get = env(&[("HOME", "/Users/a")]);
        let dir = data_dir_for(Family::Mac, &get).unwrap();
        assert_eq!(
            dir,
            PathBuf::from("/Users/a/Library/Application Support/oc-workbench")
        );
    }

    #[test]
    fn linux_prefers_xdg_data_home() {
        let get = env(&[("XDG_DATA_HOME", "/data"), ("HOME", "/home/a")]);
        let dir = data_dir_for(Family::Linux, &get).unwrap();
        assert_eq!(dir, PathBuf::from("/data/oc-workbench"));
    }

    #[test]
    fn linux_falls_back_to_home() {
        let get = env(&[("HOME", "/home/a")]);
        let dir = data_dir_for(Family::Linux, &get).unwrap();
        assert_eq!(dir, PathBuf::from("/home/a/.local/share/oc-workbench"));
    }

    #[test]
    fn empty_value_counts_as_missing() {
        let get = env(&[("LOCALAPPDATA", "  ")]);
        assert_eq!(data_dir_for(Family::Windows, &get), None);
        let get = env(&[("HOME", "")]);
        assert_eq!(data_dir_for(Family::Mac, &get), None);
    }

    #[test]
    fn current_platform_resolves() {
        // 测试机上这三个平台至少有一个变量存在；只断言不 panic 且以 oc-workbench 结尾。
        if let Some(dir) = data_dir() {
            assert!(dir.ends_with("oc-workbench"));
        }
    }
}
