# oc-workbench macOS 兼容 — 现状勘察报告

> 日期：2026-12-01　目标版本：1.22.6（HEAD 39f0f08）
> 范围：完整功能对等（用户已确认 B 档），真机验证（用户有 mac）

## 一、规模

| 项 | 数量 |
|---|---|
| Rust 非测试源文件 | 71 个 / 23,667 行 |
| Rust 测试文件 | 13 个 / 2,782 行 |
| 前端 TS/TSX | `src/` 下 100+ 文件（Vite + React 18） |
| 构建/验收脚本 | `scripts/` 下 100+ 个 `.mjs` |
| 出现 `windows` 关键词 | 127 处 / 25 个文件 |
| 硬编码 `LOCALAPPDATA` / `APPDATA` | 58 处 / 15 个文件 |
| 外部命令调用点 | 18 处（`where` / `cmd` / `taskkill` / `powershell` / `tasklist`） |
| CI | 只有 `windows-latest`（`release.yml` / `ci.yml`） |

变更热点（`git log` 统计）：`shell/src/main.rs`(41)、`src/App.tsx`(36)、`Chat.tsx`(31)、
`server.rs`(24)、`auth.rs`(23)。平台化改动会撞上最热的 `main.rs` 和 `auth.rs`。

## 二、耦合点分类

### A. 平台数据目录（58 处，15 文件）

`account.rs` `auth.rs` `cli.rs` `draft.rs` `gitbundle.rs` `main.rs` `maxi_auth.rs`
`maxi_import.rs` `projects.rs` `remoteapi.rs` `tunnel_proc.rs` `tunnel_setup.rs`
`update.rs` `workbuddy_store.rs` `workbuddy.rs`

全部写法一致：`std::env::var_os("LOCALAPPDATA").map(PathBuf::from)` 再 `.join("oc-workbench")`。
mac 对应 `~/Library/Application Support/oc-workbench`。**这一层可以纯搬家，不改逻辑。**

### B. Win32 API 直接调用（7 文件）

| 文件 | 行数 | 用途 |
|---|---|---|
| `win32.rs` | 61 | 集中声明的 kernel32/user32（互斥体、进程枚举、窗口操作） |
| `single.rs` | 189 | 命名互斥体 `Local\oc-workbench-single-instance` |
| `single_guard.rs` | 160 | 每 2 秒巡检并清理重复实例 |
| `single_peer.rs` | 223 | 跨版本进程枚举（认 exe 文件名） |
| `shellprobe.rs` | 251 | 探测 `pwsh.exe` 是否真的能跑 |
| `winenc.rs` | 118 | kernel32 做 GB18030 编解码 |
| `usage.rs` | 256 | `GetLocalTime` / `FileTimeToSystemTime`（**已有非 Windows 分支**，只是回退到 UTC） |

`update.rs` / `gitapi.rs` / `tunnel_setup.rs` 里的 `CREATE_NO_WINDOW` 属于「调命令时隐藏黑框」，
mac 上无意义，加 cfg 即可。

### C. 外部命令 Windows 专属（6 文件）

| 位置 | 命令 | mac 替代 |
|---|---|---|
| `auth.rs:294/435/483` | `where` / `cmd` / `taskkill` | `which` / `sh -c` / `kill` |
| `cli.rs:398` | `taskkill` | `kill` |
| `fetch.rs:161` | `powershell Expand-Archive` | `unzip` / `tar` |
| `gitapi.rs:190/458` | `where` / `taskkill`（已有 `kill` 分支） | `which` |
| `tunnel_proc.rs:93/111/172` | `powershell` / `tasklist`（已有 `pgrep`/`pkill` 分支） | 保留 Unix 分支 |
| `update.rs:883` | `cmd /c apply-*.cmd` | `.sh` + `open`/直接拉起 |

### D. mac 上应直接禁用（共约 2,700 行，占非测试代码 11%）

- `maxi_auth/bind/convert/import/proxy.rs`（1,678 行）：码栖客户端是 Windows 桌面程序，登录态在 DPAPI/OSCrypt，
  mac 上没有对应物。→ 整体 `#[cfg(windows)]`，前端隐藏「扫码绑定码栖」入口。
- `gitbundle.rs`（274 行）：下载 Windows 便携 git。mac 上系统自带 git（需 Xcode CLT）。
- `cli.rs`（1,163 行）：自动下载安装 opencode Windows CLI。mac 上走 Homebrew / 官方安装脚本。

### E. 打包与发版

- `scripts/build-exe.mjs` / `embed-exe-icon.mjs` / `package-release.mjs`：单 exe + ICO，Windows 专用。
- `release.yml`：`runs-on: windows-latest`，资产名写死 `oc-workbench-<版本>-win64.exe`。
- `update.rs` 里的更新链路按 `.exe` + `.cmd` 覆盖写死。
- mac 需要 `.app` bundle（Info.plist + `Contents/MacOS/`），更新用 zip/dmg，且**必须签名**
  （未签名 + 未公证的 app 会被 Gatekeeper 拦，首次打开要用户右键「打开」）。

### F. 前端平台假设

| 位置 | 问题 |
|---|---|
| `src/api/terminal.ts:64` | 终端命令写死 `cmd.exe /c` |
| `src/api/locateFile.ts:68/126` | 只认 `C:\` 和 `\\` 开头，mac 绝对路径 `/Users/...` 会被判成相对路径 |
| `src/api/cli.ts:10/67` | 「仅 Windows 支持」文案与自动安装入口 |
| `src/components/WindowControls` | 自绘最小化/最大化/关闭，mac 应走系统标题栏（traffic lights） |
| `src/api/maxi.ts` / `gateway.ts` | 依赖 Windows 路径与码栖 |

### G. 已经跨平台、不用动的部分（大头）

`tao`+`wry` 窗口层（`main.rs` 仅 12 处 cfg）、`server.rs` 路由、`fsapi*` 文件服务、
`provider*` 供应商配置、`usage*` 用量统计、`workbuddy*`、`relay*`、`balance.rs`、
`browse.rs`、`proxy.rs`、`remoteapi.rs`、`projects.rs`、`draft.rs`、`auth.rs` 的协议逻辑。
`ureq` + `native-tls` 在 mac 走 Security.framework，`rusqlite(bundled)`、`rfd`、`open` 均支持 mac。

## 三、风险面

| 风险 | 说明 | 缓解 |
|---|---|---|
| **测试覆盖不均** | `single*`、`shellprobe`、`tunnel*`、`update` 几乎没有单测；单实例只有 Windows 验收脚本 | 先补特征测试锁 Windows 行为，再动 |
| **单实例语义** | `single_peer` 是「枚举同名 exe 并杀掉后启动的」，mac 的进程身份模型不同（`.app` 内进程名 = 二进制名） | mac 用 Unix socket + flock 实现，跨版本靠 bundle id |
| **更新链** | 覆盖正在运行的 `.app` 需要「退出 → 替换 → 重开」，且未签名会被拦 | 用 ad-hoc 签名起步，正式发版要 Developer ID + 公证 |
| **平台分叉蔓延** | 若不强制「业务层禁止直接碰平台细节」，`cfg` 会散落到 20+ 文件 | 第一天就加 CI 检查脚本 |
| **本机无法编译 mac** | Windows 上没有 macOS SDK | 依赖 GitHub Actions `macos-latest` + 用户真机 |

## 四、建议的目标架构（草案，待确认）

新增 `shell/src/platform/`，对业务层只暴露窄接口：

```
platform/
  paths.rs     data_dir() / exe_path() / log_path()     替代 58 处 LOCALAPPDATA
  proc.rs      hide_console() / kill_pid() / which()    替代 where/taskkill/CREATE_NO_WINDOW
  shell.rs     default_shell() / run_shell_cmd()        替代 cmd.exe/powershell
  encoding.rs  gb18030_to_utf8()                        Windows: kernel32；其他: encoding_rs
  single.rs    acquire() / guard_thread()                Windows: mutex+枚举；mac: socket+flock
  update.rs    apply_update()                            Windows: .cmd；mac: .sh + .app
```

**依赖方向规则（进 CI）**：
1. `platform/*` 不得依赖任何业务模块（只依赖 std + 少数 crate）。
2. 业务模块不得直接出现 `LOCALAPPDATA` / `APPDATA` / `"cmd"` / `"powershell"` / `"where"` /
   `"taskkill"` / `".exe"` 字面量。
3. 平台差异只能出现在 `platform/` 或 `#[cfg(...)]` 块里，且 cfg 块必须成对（win 有，非 win 也有）。

## 五、切片清单（按风险升序）

| # | 切片 | 改动量 | 回滚 | Windows 可验证？ |
|---|---|---|---|---|
| S1 | 数据目录收口到 `platform/paths.rs` | 15 文件 ~120 行 | revert | 是（全量测试 + 启动） |
| S2 | 编码抽象（`winenc` → `platform/encoding`） | 2 文件 ~80 行 | revert | 是 |
| S3 | 进程/命令抽象（which/kill/shell/解压） | 6 文件 ~150 行 | revert | 是 |
| S4 | 单实例 + 跨版本守护分平台 | 4 文件 ~400 行 | revert | Windows 是，mac 需真机 |
| S5 | 更新与打包（`.app` + `.sh` + CI mac job） | `update.rs` + 3 脚本 + workflow | revert | mac 需真机 |
| S6 | mac 禁用项（码栖 / 便携 git / 自动装 CLI） | 5 文件 cfg + 前端入口 | revert | 是 |
| S7 | 前端平台判断（终端、路径、标题栏、文案） | 6 文件 ~200 行 | revert | 是（浏览器 + mac） |

## 六、需要你确认的三件事

1. 目标架构与切片顺序是否认可（有无必须提前/延后的）；
2. mac 机器怎么接（SSH？还是你按我给的命令跑）；
3. mac 最低支持版本（默认按 macOS 12 Monterey 及以上，影响 WKWebView 特性）。
