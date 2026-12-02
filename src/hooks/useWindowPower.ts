import { useEffect } from 'react'

import { currentPowerState, onPowerStateChange } from '../api/visibility'

/**
 * 把「窗口是否在前台」写到 `<html data-window-state>`。
 *
 * 只做一件事：给 CSS 一个开关，窗口失焦/隐藏时暂停所有无限动画。
 * 后台窗口没人看，呼吸灯、转圈、进度条再跑就是持续唤醒 GPU；暂停后回来
 * 自动从原位置接着跑，不改变任何状态。
 */
export function useWindowPower(): void {
  useEffect(() => {
    const root = document.documentElement
    const apply = () => {
      root.dataset.windowState = currentPowerState()
    }
    apply()
    return onPowerStateChange(apply)
  }, [])
}
