//! 进程与可执行文件定位。
//!
//! 收口目标：业务模块不再自己写 `Command::new("where"|"taskkill"|"cmd"|"powershell")`，
//! 也不再手工拼 `.exe` 后缀。
//!
//! 这一片（S3）先把**能让 macOS 编译并基本可用**的部分收进来；
//! 现有 Windows 的 `where` 逻辑（要处理 .cmd/.bat shim 和 GBK 输出）暂时留在
//! `auth.rs` / `gitapi.rs` 里不动，避免一次改动太大。

use std::path::{Path, PathBuf};
use std::process::Command;

/// 可执行文件名后缀（Windows 是 `.exe`，其他平台为空）。
pub const EXE_SUFFIX: &str = if cfg!(windows) { ".exe" } else { "" };

/// 给子进程加「不弹控制台窗口」。
///
/// Windows 上是 `CREATE_NO_WINDOW`；其他平台没有控制台窗口的概念，空操作。
pub fn hide_console(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

/// 在 PATH 上找可执行文件。
///
/// Unix 直接扫 PATH 目录并检查执行位：不启动 `which` 子进程，也不受用户
/// shell 配置（alias / function）影响。
///
/// Windows 上会按 PATHEXT 补后缀（`opencode` → `opencode.exe` / `.cmd` / `.bat`），
/// 但**不解析 shim**——那部分仍由 `auth::resolve_opencode` 负责。
pub fn which_on_path(name: &str) -> Option<PathBuf> {
    let name = name.trim();
    if name.is_empty() {
        return None;
    }

    // 带路径分隔符的直接检查，不去 PATH 里找。
    if name.contains('/') || name.contains('\\') {
        let direct = Path::new(name);
        return is_executable(direct).then(|| direct.to_path_buf());
    }

    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let direct = dir.join(name);
        if is_executable(&direct) {
            return Some(direct);
        }
        #[cfg(windows)]
        {
            if Path::new(name).extension().is_none() {
                for ext in windows_exts() {
                    let candidate = dir.join(format!("{name}{ext}"));
                    if is_executable(&candidate) {
                        return Some(candidate);
                    }
                }
            }
        }
    }
    None
}

#[cfg(windows)]
fn windows_exts() -> Vec<String> {
    std::env::var("PATHEXT")
        .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string())
        .split(';')
        .filter(|ext| !ext.trim().is_empty())
        .map(|ext| ext.trim().to_ascii_lowercase())
        .collect()
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .map(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

#[cfg(windows)]
fn is_executable(path: &Path) -> bool {
    path.is_file()
}

/// 杀掉一个进程及其子进程。
///
/// Windows 走 `taskkill /T /F`（只有它能可靠地连带整棵树）；
/// Unix 先 `pkill -P` 清子进程，再 `kill -9` 自己。
pub fn kill_tree(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(windows)]
    {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        hide_console(&mut cmd);
        let _ = cmd.status();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("pkill")
            .args(["-9", "-P", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        let _ = Command::new("kill")
            .args(["-9", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blank_name_returns_none() {
        assert!(which_on_path("").is_none());
        assert!(which_on_path("   ").is_none());
    }

    #[test]
    fn missing_binary_returns_none() {
        assert!(which_on_path("definitely-not-a-real-binary-4f7a").is_none());
    }

    #[test]
    fn exe_suffix_matches_platform() {
        #[cfg(windows)]
        assert_eq!(EXE_SUFFIX, ".exe");
        #[cfg(not(windows))]
        assert_eq!(EXE_SUFFIX, "");
    }

    #[cfg(windows)]
    #[test]
    fn finds_cmd_on_windows() {
        let found = which_on_path("cmd").expect("Windows 上必须有 cmd");
        assert!(found.to_string_lossy().to_lowercase().ends_with(".exe"));
    }

    #[cfg(unix)]
    #[test]
    fn finds_sh_on_unix() {
        let found = which_on_path("sh").expect("Unix 上必须有 sh");
        assert!(found.is_absolute());
    }

    #[test]
    fn kill_zero_is_noop() {
        kill_tree(0);
    }
}
