import { useEffect, useState } from 'react'

import { currentPlatform } from '../api/platform'
import { hasWindowControls, onWindowMaximized, sendWindowCommand } from '../api/window'

/**
 * 自绘窗口按钮（最小化 / 最大化 / 关闭），只用于 Windows/Linux 的无边框窗口。
 *
 * 窗口已经去掉系统边框（`with_decorations(false)`），这里就是唯一的关闭入口，
 * 所以放在顶栏最右、紧贴「已连接」后面，高度撑满顶栏（Windows 习惯的点击区）。
 *
 * macOS 保留系统 Titled 窗口，红黄绿交通灯由 AppKit 画在左上角；
 * 再画一套右上角按钮就等于把 Windows 标题栏搬过去，所以直接不渲染。
 *
 * 最大化状态由外壳在 resize 时推过来，不能只看自己上一次点了什么：
 * 用户可能用 Win+↑、双击标题栏、快捷键或系统菜单改变窗口状态。
 */
export default function WindowControls() {
  const [maximized, setMaximized] = useState(false)

  useEffect(() => onWindowMaximized(setMaximized), [])

  // 浏览器里（dev / 手机 / 远程网页）没有外壳 IPC，这三个按钮点了只会没反应，
  // 不渲染比画出来更诚实。桌面 exe 拖窄到手机宽度时仍然保留——那是唯一的关闭入口。
  if (!hasWindowControls() || currentPlatform() === 'mac') return null

  const minTitle = '最小化'
  const maxTitle = maximized ? '向下还原' : '最大化'
  const closeTitle = '关闭'

  return (
    <div className="win-controls" data-win-controls>
      <button
        type="button"
        className="win-control"
        onClick={() => sendWindowCommand('minimize')}
        title={minTitle}
        aria-label={minTitle}
      >
        <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true">
          <path d="M2 5.5h6" />
        </svg>
      </button>

      <button
        type="button"
        className="win-control"
        onClick={() => sendWindowCommand('toggleMaximize')}
        title={maxTitle}
        aria-label={maxTitle}
      >
        {maximized ? (
          <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true">
            <rect x="1.6" y="3.1" width="5.1" height="5.1" />
            <path d="M3.5 3.1V1.8h4.7v4.7H6.7" />
          </svg>
        ) : (
          <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true">
            <rect x="1.9" y="1.9" width="6.2" height="6.2" />
          </svg>
        )}
      </button>

      <button
        type="button"
        className="win-control win-close"
        onClick={() => sendWindowCommand('close')}
        title={closeTitle}
        aria-label={closeTitle}
      >
        <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true">
          <path d="M2.2 2.2l5.6 5.6M7.8 2.2l-5.6 5.6" />
        </svg>
      </button>
    </div>
  )
}
