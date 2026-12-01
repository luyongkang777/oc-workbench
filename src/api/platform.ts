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

/** 当前页面所在平台。 */
export function currentPlatform(): Platform {
  if (typeof navigator === 'undefined') return 'unknown'
  return detectPlatform(navigator.userAgent)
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
