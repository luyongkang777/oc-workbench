/**
 * 平台判定与 shell 命令包装。
 *
 * 工作台以前默认「外壳一定是 Windows」：终端写死 `cmd.exe /c`，
 * 路径处理只认盘符。macOS 版要按平台换 shell、换分隔符。
 *
 * 判定只用纯函数 + 传入的 UA，方便单测（Node 里没有 navigator）。
 */

export type Platform = 'windows' | 'mac' | 'linux' | 'unknown'

/** 从 User-Agent 猜平台。WebView2 含 `Windows NT`，WKWebView 含 `Macintosh`。 */
export function detectPlatform(userAgent: string): Platform {
  const ua = String(userAgent ?? '')
  if (/Windows NT/i.test(ua)) return 'windows'
  if (/Macintosh|Mac OS X/i.test(ua)) return 'mac'
  if (/Android/i.test(ua)) return 'linux'
  if (/Linux/i.test(ua)) return 'linux'
  return 'unknown'
}

/** 当前运行环境所在平台（浏览器 / WebView / Node 都认）。 */
export function currentPlatform(): Platform {
  // Node 优先：Node 21+ 有全局 navigator，但 userAgent 是 "Node.js/x.y.z"，
  // 从它推不出系统，会把 Windows 上的单测带成「非 Windows」分支。
  if (typeof process !== 'undefined' && process.platform) {
    if (process.platform === 'win32') return 'windows'
    if (process.platform === 'darwin') return 'mac'
    return 'linux'
  }
  if (typeof navigator !== 'undefined' && navigator.userAgent) {
    return detectPlatform(navigator.userAgent)
  }
  return 'unknown'
}

/**
 * 界面上显示「主修饰键」的写法：macOS 用 ⌘，其它平台用 Ctrl。
 *
 * 只负责文案，不参与按键判定——键盘处理本来就已经同时接受 ctrlKey / metaKey。
 * 顶栏、代码工具栏的快捷键提示应该走这里，别再写死 Ctrl。
 */
export function primaryModifier(platform: Platform = currentPlatform()): string {
  return platform === 'mac' ? '⌘' : 'Ctrl'
}

/**
 * 副修饰键的写法：macOS 的 Option 键显示为 ⌥，其它平台仍是 Alt。
 * 同样只服务文案，Alt+Z / ⌥Z 这类提示不要写死。
 */
export function altModifier(platform: Platform = currentPlatform()): string {
  return platform === 'mac' ? '⌥' : 'Alt'
}

/** 终端里跑一条命令要用的可执行文件与参数。 */
export type TerminalSpec = {
  command: string
  args: string[]
}

/**
 * 把一条 shell 命令包成「跑完就退出」的形式。
 *
 * - Windows：`cmd.exe /c <命令>`
 * - macOS：`/bin/zsh -lc <命令>`（登录 shell，能带上用户的 PATH / Homebrew）
 * - 其他 Unix：`/bin/sh -lc <命令>`
 */
export function terminalSpec(platform: Platform, command: string): TerminalSpec {
  if (platform === 'windows') {
    return { command: 'cmd.exe', args: ['/c', command] }
  }
  if (platform === 'mac') {
    return { command: '/bin/zsh', args: ['-lc', command] }
  }
  return { command: '/bin/sh', args: ['-lc', command] }
}
