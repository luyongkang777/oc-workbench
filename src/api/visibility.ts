/**
 * 页面可见性的小工具。
 *
 * 工作台最小化、切到别的应用、被别的窗口盖住（不可见时浏览器会回 hidden）时，
 * 轮询没必要继续打接口：既费 CPU 又占外壳的请求线程。各轮询在 tick 开头调用
 * [`pageVisible`] 跳过一次，恢复可见后下一次 tick 立刻接着跑。
 *
 * dev / 单测里没有 document 时一律当可见，行为与之前完全一致。
 */
export function pageVisible(): boolean {
  if (typeof document === 'undefined') return true
  return document.visibilityState !== 'hidden'
}

/**
 * 页面是否在前台（可见且窗口有焦点）。
 *
 * `pageVisible` 只回答「有没有被最小化/隐藏」；桌面端把工作台放到别的窗口后面时，
 * 页面通常仍是 visible，但没人看。持续流式输出期间，后台窗口继续按前台频率轮询
 * 和跑动画就是纯耗电，所以低频轮询用它决定要不要放慢。
 */
export function pageFocused(): boolean {
  if (typeof document === 'undefined') return true
  if (document.visibilityState === 'hidden') return false
  if (typeof document.hasFocus !== 'function') return true
  return document.hasFocus()
}

/** 纯函数版：给单测用，避免依赖全局 document。 */
export function powerState(hidden: boolean, focused: boolean): 'hidden' | 'blur' | 'active' {
  if (hidden) return 'hidden'
  return focused ? 'active' : 'blur'
}

/** 当前窗口状态。没有 document（单测/SSR）时按前台处理。 */
export function currentPowerState(): 'hidden' | 'blur' | 'active' {
  if (typeof document === 'undefined') return 'active'
  return powerState(document.visibilityState === 'hidden', pageFocused())
}

/**
 * 后台节流：窗口隐藏时放慢到 1/4，只是失焦时放慢到 1/2。
 *
 * 轮询方拿它包一层基础间隔即可，不需要各自判断 visibility / hasFocus。
 * 返回的是**延迟毫秒数**，不是倍数，避免调用方漏乘。
 */
export function pollInterval(base: number): number {
  const state = currentPowerState()
  if (state === 'hidden') return base * 4
  if (state === 'blur') return base * 2
  return base
}

/** 窗口重新回到前台时回调（focus 与 visibilitychange 都会触发）。 */
export function onPageFocus(listener: () => void): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {}
  const handler = () => {
    if (pageFocused()) listener()
  }
  window.addEventListener('focus', handler)
  document.addEventListener('visibilitychange', handler)
  return () => {
    window.removeEventListener('focus', handler)
    document.removeEventListener('visibilitychange', handler)
  }
}

/** 窗口状态变化时回调（前台/失焦/隐藏都算）。 */
export function onPowerStateChange(listener: () => void): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {}
  const handler = () => listener()
  window.addEventListener('focus', handler)
  window.addEventListener('blur', handler)
  document.addEventListener('visibilitychange', handler)
  return () => {
    window.removeEventListener('focus', handler)
    window.removeEventListener('blur', handler)
    document.removeEventListener('visibilitychange', handler)
  }
}

/**
 * 注册「恢复可见」回调：轮询用它立即补一次，不用干等一个完整周期。
 * 返回取消注册函数。
 */
export function onPageVisible(listener: () => void): () => void {
  if (typeof document === 'undefined') return () => {}
  const handler = () => {
    if (pageVisible()) listener()
  }
  document.addEventListener('visibilitychange', handler)
  return () => document.removeEventListener('visibilitychange', handler)
}
