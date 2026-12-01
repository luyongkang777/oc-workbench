//! 平台差异收口层。
//!
//! 业务模块禁止直接碰平台细节（见 `scripts/check-platform.mjs`）：
//! 拿数据目录走 `paths`，执行外部命令走 `proc`，编解码走 `encoding`。
//!
//! 这样加一个平台只需要改这一个目录，不用再翻 15 个文件。

pub mod encoding;
pub mod proc;
pub mod paths;
