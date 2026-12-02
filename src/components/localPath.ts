/**
 * Markdown 里的图片 src → 相对工作区根的路径（纯计算，便于单测）。
 *
 * 支持这几种写法：
 *   `F:\proj\a.png`、`F:/proj/a.png`、`/f/proj/a.png`（Git Bash 风格）、
 *   `file:///F:/proj/a.png`、`./docs/a.png`、`docs/a.png`
 *
 * 远程地址、data URL、不在工作区内的绝对路径一律返回 null（调用方显示占位）。
 */
import { currentPlatform, type Platform } from '../api/platform.ts'

/**
 * 消掉路径里的 `.` / `..`：
 *   * 绝对路径不越过根（`/a/../..` → `/`，`C:/a/../b` → `C:/b`）；
 *   * 相对路径保留开头的 `..`，不能悄悄改变「相对哪里」的含义；
 *   * UNC（`//host/share`）原样返回，交给上层按现有规则处理。
 *
 * 会话里的绝对路径经常带 `..`（`C:\Users\..\plan\x.md`）。不归一就整段塞给
 * 本地文件通道时，服务端会按「路径不允许包含 ..」直接 400，表现为打不开。
 */
function collapseDots(path: string): string {
  if (!path || path.startsWith('//')) return path
  const drive = /^([a-zA-Z]:)(?=\/)/.exec(path)
  const rooted = Boolean(drive) || path.startsWith('/')
  const prefix = drive ? drive[1] : rooted ? '/' : ''
  const body = path.slice(prefix.length)

  const parts: string[] = []
  for (const part of body.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop()
      else if (!rooted) parts.push('..')
      continue
    }
    parts.push(part)
  }

  const joined = parts.join('/')
  if (!prefix) return joined
  if (!joined) return prefix === '/' ? '/' : `${prefix}/`
  return `${prefix}${prefix === '/' ? '' : '/'}${joined}`
}

export function localPathOf(root: string, src: string | undefined): string | null {
  if (!src) return null
  let raw = src.trim()
  if (!raw) return null

  if (/^file:\/\//i.test(raw)) {
    raw = raw.replace(/^file:\/\//i, '')
    try {
      raw = decodeURIComponent(raw)
    } catch {
      // 非法百分号编码就当原样
    }
    // file:///C:/x → C:/x
    raw = raw.replace(/^\/([a-zA-Z]:)/, '$1')
  }
  // 有 scheme 的（http/data/blob/mailto/vscode…）都不是本地文件；
  // 盘符不是 scheme，单独放行
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[a-zA-Z]:[\\/]/.test(raw)) return null
  if (raw.startsWith('//')) return null

  const norm = (p: string) => {
    const slashed = p.replace(/\\/g, '/')
    if (/^\/+$/.test(slashed)) return '/'
    return slashed.replace(/\/+$/, '')
  }
  const abs = norm(raw)
  const isAbs = /^[a-zA-Z]:\//.test(abs) || abs.startsWith('/')

  if (!isAbs) return abs.replace(/^\.\//, '')

  const base = norm(root)
  if (!base) return null
  const isWinRoot = /^[a-zA-Z]:(?:\/|$)/.test(base) || base.startsWith('//')

  // /f/opencode/x → f:/opencode/x，只在 Windows 工作区下转换，方便和工作区根前缀比较
  let full = collapseDots(abs)
  if (isWinRoot && !/^[a-zA-Z]:\//.test(full) && /^\/[a-zA-Z]\//.test(full)) {
    full = `${full[1]}:/${full.slice(3)}`
  }
  if (full.toLowerCase() === base.toLowerCase()) return ''
  if (base === '/' && full.startsWith('/')) return full.slice(1)
  if (!full.toLowerCase().startsWith(`${base.toLowerCase()}/`)) return null
  return full.slice(base.length + 1)
}

/**
 * 决定「打开这个文件该用哪个 root」。
 *
 * 会话里的路径经常是绝对路径（`C:\Users\..\plan\x.md`、`/c/Users/../x.md`、`/opt/cgw/data/laptop.txt`），
 * 而本地文件通道只接受相对 root 的路径：盘符那一段会被当成非法片段，直接 400
 * 「路径不允许包含盘符」；POSIX 绝对路径不拆开就会被拼在当前工作区下面直接 404。
 * 所以这里先拆开——落在当前工作区内就转成相对路径，
 * 落在外面就把 root 换成该文件所在目录（只影响编辑器，不动整个工作区）。
 *
 * 返回的 path 为空表示指向的就是目录（root 本身 / 盘符根 / `/`），调用方应当忽略。
 */
export function splitOpenPath(root: string, path: string): { root: string; path: string } {
  const raw = String(path ?? '').trim()
  if (!raw) return { root, path: '' }

  const norm = (p: string) => {
    const slashed = p.replace(/\\/g, '/')
    if (/^\/+$/.test(slashed)) return '/'
    return slashed.replace(/\/+$/, '')
  }

  let full = collapseDots(norm(raw))
  const base = norm(root)
  const isWinRoot = /^[a-zA-Z]:(?:\/|$)/.test(base) || base.startsWith('//')

  // Git Bash 风格 /c/Users/x → c:/Users/x（只在 Windows 工作区或空 root 的 Windows 环境转换，
  // 避免把 macOS / Linux 上真实的 `/a/b.txt` 误改写成盘符）
  if ((isWinRoot || (!base && currentPlatform() === 'windows')) && /^\/[a-zA-Z]\//.test(full)) {
    full = `${full[1]}:${full.slice(2)}`
  }

  // 盘符根（`C:` / `C:/`）或 POSIX 根（`/`）是目录，没有可打开的文件
  if (/^[a-zA-Z]:$/.test(full) || full === '/') return { root, path: '' }

  const isWinAbs = /^[a-zA-Z]:\//.test(full)
  const isPosixAbs = full.startsWith('/') && !full.startsWith('//')
  if (!isWinAbs && !isPosixAbs) {
    return { root, path: full.replace(/^\.\//, '') }
  }

  if (base) {
    const lowerFull = full.toLowerCase()
    const lowerBase = base.toLowerCase()
    if (lowerFull === lowerBase) return { root, path: '' }
    if (base === '/' && isPosixAbs) {
      return { root, path: full.slice(1) }
    }
    if (lowerFull.startsWith(`${lowerBase}/`)) {
      return { root, path: full.slice(base.length + 1) }
    }
  }

  const cut = full.lastIndexOf('/')
  if (isWinAbs) {
    // cut <= 1 说明只到盘符根（`C:/`），没有文件名可开
    if (cut <= 1) return { root, path: '' }
    const dir = full.slice(0, cut)
    return { root: /^[a-zA-Z]:$/.test(dir) ? `${dir}/` : dir, path: full.slice(cut + 1) }
  }

  // POSIX 绝对路径：`/a.txt` 的目录是 `/`，`/opt/cgw/data/laptop.txt` 的目录是 `/opt/cgw/data`
  const dir = cut === 0 ? '/' : full.slice(0, cut)
  return { root: dir, path: full.slice(cut + 1) }
}

/**
 * 规范化「用户手输/粘贴的目录路径」：`"C:\Users\x"`、`C:/Users/x`、`/c/Users/x`、
 * `file:///C:/Users/x`、带尾斜杠的写法，统一成 `C:\Users\x`。
 *
 * 资源管理器「复制路径」会带一对英文引号，Git Bash 里 `pwd` 给的是 `/c/...`，
 * 这两种直接喂给 realpath 都会 404，所以在进 applyRoot 之前先抹平。
 * 空串或只剩空白时返回空串，调用方忽略。
 */
export function normalizeRootPath(
  input: string,
  platform: Platform = currentPlatform(),
): string {
  let raw = String(input ?? '').trim()
  if (!raw) return ''

  // 首尾引号（资源管理器复制路径）
  raw = raw.replace(/^["'`]+/, '').replace(/["'`]+$/, '').trim()
  if (!raw) return ''

  if (/^file:\/\//i.test(raw)) {
    raw = raw.replace(/^file:\/\//i, '')
    try {
      raw = decodeURIComponent(raw)
    } catch {
      // 非法百分号编码就按原样
    }
    // file:///C:/x → C:/x
    raw = raw.replace(/^\/([a-zA-Z]:)/, '$1')
  }

  if (platform === 'windows') {
    // Windows：统一成反斜杠，Git Bash 的 /c/Users → C:\Users
    raw = raw.replace(/\//g, '\\')
    if (/^\\[a-zA-Z]\\/.test(raw)) raw = `${raw[1].toUpperCase()}:\\${raw.slice(3)}`
    // 去尾斜杠，但盘符根（C:\）保留
    while (raw.length > 3 && raw.endsWith('\\')) raw = raw.slice(0, -1)
    if (/^[a-zA-Z]:$/.test(raw)) raw += '\\'
    return raw
  }

  // macOS / Linux：必须保持正斜杠。转成 \\Users\\lu 之后 opencode 找不到目录，
  // 表现就是「服务已连接但模型列表加载失败」。
  raw = raw.replace(/\\/g, '/')
  while (raw.length > 1 && raw.endsWith('/')) raw = raw.slice(0, -1)
  return raw
}
