import { useCallback, useEffect, useRef, useState } from 'react'
import { withBase } from '../api/base'
import {
  captureGeminiLogin,
  getGeminiStatus,
  importGeminiCookies,
  logoutGemini,
  openGeminiLogin,
  type GeminiStatus,
} from '../api/gemini'
import type { ProviderController } from '../hooks/useProviderPanel'
import { GEMINI_WEB_PRESET } from './providerForm'
import geminiIcon from '../assets/providers/gemini.svg'

const POLL_MS = 1200
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000

type Props = {
  controller: ProviderController
  /** 面板开着才读状态 */
  open: boolean
}

/**
 * Gemini 网页版订阅卡片：和 WorkBuddy / 码栖并排。
 *
 * 未登录 → 点一下由外壳打开 Gemini 登录窗口（登录 Google 订阅账号）；
 * 已登录 → 点一下把本机转发地址与档位填进下面的表单。
 * dev 没有外壳登录窗口，会退化成粘贴 Cookie。
 */
export default function GeminiCard({ controller, open }: Props) {
  const [status, setStatus] = useState<GeminiStatus | null>(null)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [cookieText, setCookieText] = useState('')
  const timer = useRef<number | null>(null)
  const deadline = useRef(0)
  const alive = useRef(true)

  const stop = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
  }, [])

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      stop()
    }
  }, [stop])

  const load = useCallback(async () => {
    try {
      const fresh = await getGeminiStatus()
      if (!alive.current) return
      setStatus(fresh)
    } catch (err) {
      if (alive.current) setError(err instanceof Error ? err.message : '读不到 Gemini 登录状态')
    }
  }, [])

  useEffect(() => {
    if (!open) {
      stop()
      return
    }
    void load()
  }, [open, load, stop])

  const poll = useCallback(async () => {
    try {
      const fresh = await getGeminiStatus()
      if (!alive.current) return
      setStatus(fresh)
      if (fresh.configured) {
        setRunning(false)
        setError(null)
        return
      }
      if (Date.now() > deadline.current) {
        setRunning(false)
        setError('登录超时了，再点一次')
        return
      }
      timer.current = window.setTimeout(() => void poll(), POLL_MS)
    } catch (err) {
      if (!alive.current) return
      setRunning(false)
      setError(err instanceof Error ? err.message : '轮询登录状态失败')
    }
  }, [])

  const start = useCallback(async () => {
    if (running || controller.busy) return
    setError(null)
    stop()
    try {
      const opened = await openGeminiLogin()
      if (!opened.ok) {
        setError(opened.error || '打开登录窗口失败')
        return
      }
      // dev 没有外壳登录窗口：展开 Cookie 导入框兜底
      if (!opened.shell) {
        setImportOpen(true)
        return
      }
      setRunning(true)
      deadline.current = Date.now() + LOGIN_TIMEOUT_MS
      timer.current = window.setTimeout(() => void poll(), POLL_MS)
    } catch (err) {
      setError(err instanceof Error ? err.message : '开始登录失败')
    }
  }, [poll, running, controller.busy, stop])

  const importNow = useCallback(async () => {
    const cookie = cookieText.trim()
    if (!cookie) {
      setError('请先粘贴 Cookie')
      return
    }
    setError(null)
    try {
      const fresh = await importGeminiCookies(cookie)
      if (!alive.current) return
      setStatus(fresh)
      if (!fresh.configured) {
        setError('Cookie 里没有 __Secure-1PSID')
        return
      }
      setImportOpen(false)
      setCookieText('')
    } catch (err) {
      setError(err instanceof Error ? err.message : '导入 Cookie 失败')
    }
  }, [cookieText])

  const capture = useCallback(async () => {
    try {
      await captureGeminiLogin()
      setRunning(true)
      deadline.current = Date.now() + LOGIN_TIMEOUT_MS
      stop()
      timer.current = window.setTimeout(() => void poll(), POLL_MS)
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取登录态失败')
    }
  }, [poll, stop])

  const quit = useCallback(async () => {
    stop()
    setRunning(false)
    setError(null)
    try {
      const fresh = await logoutGemini()
      if (alive.current) setStatus(fresh)
    } catch (err) {
      if (alive.current) setError(err instanceof Error ? err.message : '退出登录失败')
    }
  }, [stop])

  const connect = useCallback(async () => {
    if (!status?.configured) return
    const baseURL = `${window.location.origin}${withBase(status.path)}`
    await controller.connectPreset({ ...GEMINI_WEB_PRESET, baseURL, apiKey: status.apiKey }, '')
  }, [controller, status])

  const configured = status?.configured === true
  const primary = () => {
    if (running || controller.busy) return
    if (configured) void connect()
    else void start()
  }

  let subtitle = '未登录 · 点一下登录 Gemini 订阅'
  if (running) subtitle = status?.shell === false ? '正在导入 Cookie…' : '等待登录窗口…'
  else if (configured) subtitle = '已登录 · 点一下接入'

  return (
    <>
      <div
        className={`provider-preset provider-wb-card${configured ? ' active' : ''}`}
        role="button"
        tabIndex={0}
        title={error ?? (configured ? '已登录 Gemini 网页版，点击接入' : '点击登录 Gemini 网页版订阅')}
        onClick={primary}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            primary()
          }
        }}
      >
        <img className="provider-icon" src={geminiIcon} alt="" />
        <span className="provider-preset-text">
          <span className="provider-preset-name">Gemini 网页版（仅聊天）</span>
          <span className="provider-preset-url">{subtitle}</span>
        </span>
        <span className="provider-wb-btns">
          {!configured ? (
            <span
              role="button"
              tabIndex={0}
              className="provider-wb-btn"
              title="登录窗口打不开时，手动粘贴 Cookie"
              onClick={(event) => {
                event.stopPropagation()
                setImportOpen((open) => !open)
              }}
            >
              导入
            </span>
          ) : null}
          {running && status?.shell !== false ? (
            <span
              role="button"
              tabIndex={0}
              className="provider-wb-btn"
              title="从登录窗口再读一次 Cookie"
              onClick={(event) => {
                event.stopPropagation()
                void capture()
              }}
            >
              读取
            </span>
          ) : null}
          {configured ? (
            <span
              role="button"
              tabIndex={0}
              className="provider-wb-btn"
              title="退出 Gemini 网页版登录"
              onClick={(event) => {
                event.stopPropagation()
                void quit()
              }}
            >
              退出
            </span>
          ) : null}
        </span>
      </div>
      {importOpen ? (
        <div className="provider-cookie-form" onClick={(event) => event.stopPropagation()}>
          <textarea
            className="provider-input provider-cookie-text"
            value={cookieText}
            onChange={(event) => setCookieText(event.target.value)}
            placeholder="粘贴 __Secure-1PSID=...; __Secure-1PSIDTS=..."
            spellCheck={false}
            rows={3}
          />
          <div className="provider-actions">
            <button type="button" className="provider-btn primary" onClick={() => void importNow()}>
              保存 Cookie
            </button>
            <button type="button" className="provider-btn" onClick={() => setImportOpen(false)}>
              取消
            </button>
          </div>
        </div>
      ) : null}
    </>
  )
}
