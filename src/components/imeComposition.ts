/**
 * 输入法组合态判定。
 *
 * 中文/日文输入法里 Enter 有两个身份：确认候选（上屏）和发送。判断错了就是
 * 「拼音还没上屏，半句话被直接发出去」。各家引擎对组合态的报告还不一样：
 *   * Chromium / WebView2：组合中的按键带 isComposing=true、keyCode=229；
 *   * WebKit / WKWebView（macOS 外壳）：确认上屏时可能**先**发 compositionend
 *     再发 keydown，此刻 isComposing 已经是 false。
 * 所以除了组合标记，还要在 compositionend 之后留一个很短的尾巴；尾巴只吞
 * Enter/Tab 这两个我们会抢着处理的键，方向键、 Esc、字母都不受影响。
 */

/** compositionend 之后仍当成「确认输入法」的时间窗口（同一按键的 end→keydown 通常不到 1ms） */
export const COMPOSITION_TAIL_MS = 60

type KeyLike = {
  key: string
  isComposing?: boolean
  keyCode?: number
}

/**
 * 这次按键是否还该交给输入法。
 *
 * @param endedAt 最近一次 compositionend 的时间戳；0 表示从没组合过
 * @param now     当前时间戳（Date.now()）
 */
export function isCompositionKey(event: KeyLike, endedAt: number, now: number): boolean {
  if (event.isComposing || event.keyCode === 229) return true
  if (event.key !== 'Enter' && event.key !== 'Tab') return false
  if (endedAt <= 0) return false
  const gap = now - endedAt
  return gap >= 0 && gap < COMPOSITION_TAIL_MS
}
