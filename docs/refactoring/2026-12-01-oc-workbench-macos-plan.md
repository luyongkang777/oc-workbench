# oc-workbench macOS 兼容 — 执行计划与进度

> 依据：`2026-12-01-oc-workbench-macos-survey.md`（勘察报告）
> 目标：完整功能对等（B 档），最低 macOS 12 Monterey
> 分支：`feature/workbench-v0`

## 进度总表

| # | 切片 | 状态 | 提交 | 验证 |
|---|---|---|---|---|
| S1 | 数据目录收口 `platform::paths` | ✅ | `b9e0ae6` | Windows 全量绿 + CI |
| S2 | GB18030 编码换 `encoding_rs` | ✅ | `7565dfb` | Windows 全量绿 + CI |
| S3 | 进程/命令/解压分平台 | ✅ | `40d125b` | Windows 全量绿；mac 待 CI/真机 |
| S7a | 前端终端与路径 | ✅ | `s7a` | Windows tsc + 767 单测 |
| S6 | mac 功能降级 + opencode 定位 | ✅ | `78d8416` | Windows 全量绿 |
| CI | macOS runner 编译与单测 | ✅ | `ebcd3f6` | 等首次结果 |
| S4 | 单实例分平台（Unix socket） | ✅ | `77e380f` | mac CI 编译通过，运行需真机 |
| S5 | `.app` 打包 + Release | ✅ 打包部分 | `3d27ee9` | mac CI 出包，真机安装需验证 |
| S5b | 自动更新链路（zip 替换 .app） | ⬜ | — | 需 mac 真机 |
| S7b | 窗口标题栏 / Dock 行为 | ⬜ | — | 需 mac 真机 |

## macOS CI 实测记录（2026-12-01）

| 轮次 | 结果 | 说明 |
|---|---|---|
| 第一次（S1-S3） | ✅ 编译通过 | cargo check --release 在 macos-latest 上通过 |
| 第二次（+测试） | ❌ 9 个测试失败 | 全是测试假设 Windows（盘符、.cmd、powershell、尖括号文件名） |
| 第三次（修完测试 + S4） | 待验证 | 9 个测试已加 cfg(windows)，另修 pid_is_running 真 bug |

**结论**：mac 上编译没有阻塞问题，产品代码的 cfg(not(windows)) 分支是完整的。

## 已完成细节

### S1 数据目录

`shell/src/platform/paths.rs`：

| 平台 | 目录 |
|---|---|
| Windows | `%LOCALAPPDATA%\oc-workbench` |
| macOS | `~/Library/Application Support/oc-workbench` |
| Linux | `$XDG_DATA_HOME/oc-workbench`（缺省 `~/.local/share/...`） |

`data_dir_for(Family, env)` 是纯函数，三个平台分支在 Windows 上也有单测。
`scripts/check-platform.mjs` 接进 `npm test`：业务层再写 `LOCALAPPDATA` 直接失败。

### S2 编码

`winenc.rs`（kernel32 代码页 54936）→ `platform/encoding.rs`（`encoding_rs`）。
顺带让外壳与前端 Node `TextDecoder('gb18030')` 行为一致（都是 WHATWG）。

### S3 进程

`platform/proc.rs`：`which_on_path`（Unix 扫 PATH 检查执行位）、`kill_tree`、
`hide_console`、`EXE_SUFFIX`。

- `browse.rs`：盘符枚举只在 Windows；mac 用 `/` 当唯一起点
- `fetch.rs`：mac 用 `unzip` / `bsdtar`，不再调 PowerShell
- `auth.rs` / `gitapi.rs`：非 Windows 的 `where_lookup` 改走 `which_on_path`
- `maxi_import.rs`：DPAPI 加 `cfg(windows)`
- `single_guard.rs` / `single_peer.rs`：补非 Windows 空实现

### S6 降级

- `cli::spawn_auto_update` 非 Windows 直接跳过
- `gitbundle::request_install` 非 Windows 返回「先 xcode-select --install」
- **opencode 定位**：mac 从 Finder 启动时 PATH 只有 `/usr/bin:/bin`，
  补扫 `/opt/homebrew/bin`、`/usr/local/bin`、`~/.opencode/bin`、`~/.local/bin`、
  `~/.bun/bin`、`~/.npm-global/bin`
- 前端码栖卡片只在 Windows 渲染

### S7a 前端

`src/api/platform.ts`：`detectPlatform` / `terminalSpec`（纯函数 + 单测）。
终端 mac 用 `/bin/zsh -lc`；`locateFile` 支持 POSIX 绝对路径与 `/Users → /`。

## 剩余工作

### S4 单实例（mac）

Windows 是命名互斥体 + 进程枚举。mac 方案：

1. `~/Library/Application Support/oc-workbench/instance.sock`
2. 启动先 `connect`：连上 = 已有实例，发 `activate` 后退出
3. 连不上 = 删残留 socket，`bind` + 后台线程 `accept`

注意：不要用锁文件（强杀会残留，把以后所有启动都挡死——这是 Windows 侧的教训）。

### S5 打包与更新

| 项 | Windows 现状 | mac 需要 |
|---|---|---|
| 产物 | 单 exe（内嵌 dist） | `.app` bundle：`Contents/MacOS/oc-workbench-shell` + `Info.plist` + 图标 |
| 发布名 | `oc-workbench-<ver>-win64.exe` | `oc-workbench-<ver>-mac-arm64.zip` / `-mac-x64.zip` |
| 更新 | 下载 exe + `.cmd` 覆盖 | 下载 zip + `.sh` 替换 `.app`，或 Sparkle |
| 签名 | 无（用户可能看到 SmartScreen） | 不签名会被 Gatekeeper 拦，起步用 ad-hoc `codesign -s -` |
| CI | `release.yml` windows job | 加 `macos-14` / `macos-13` 两个 job |

**Gatekeeper 风险**：未签名 + 未公证的 `.app` 首次打开要用户右键 → 打开。
正式分发建议 Apple Developer ID + `notarytool`，但需要开发者账号。

### S7b 窗口

`main.rs` 现在 `with_decorations(false)` 自绘标题栏，拖动走 `window.drag_window()`
（tao 跨平台 API，mac 可用）。需要真机确认：

- 三个按钮在 mac 上是否可见可用
- 拖动是否生效
- 是否需要改成系统 traffic lights（`with_titlebar_transparent`）

## 验证清单（mac 真机）

```bash
cd shell && cargo check --release     # 第一关
cargo test --release                  # 第二关
npm run dev                           # 浏览器模式先看前端
```

浏览器模式下可验：终端命令（应走 zsh）、文件树路径、项目切换。
外壳模式（`cargo run`）可验：窗口、IPC、opencode 发现、余额胶囊。

## 已知风险

1. **`#[cfg(not(windows))]` 代码在 Windows 上完全不编译**，任何笔误只能靠
   CI 的 macos job 或真机发现。
2. **`cargo test` 的 340 项里有相当一部分假设 Windows 路径**（`C:\...`），
   在 mac 上可能有个别失败——失败先看是不是测试样本写死了 Windows 路径，
   不要改被测逻辑。
3. **`tao`/`wry` 在 mac 上的首次编译**要拉 objc 相关 crate，比 Windows 慢。
4. **`rusqlite(bundled)`** 需要 Xcode Command Line Tools 提供 `cc`。
