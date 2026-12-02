import { useCallback, useEffect, useRef, useState } from 'react'
import { withBase } from '../api/base'
import { getAntigravityStatus, type AntigravityStatus } from '../api/antigravity'
import type { ProviderController } from '../hooks/useProviderPanel'
import { ANTIGRAVITY_PRESET } from './providerForm'
import geminiIcon from '../assets/providers/gemini.svg'

const TTL = 60_000

function openExternal(url: string) {
  const w = window as unknown as { ipc?: { postMessage(message: string): void } }
  if (w.ipc?.postMessage) {
    w.ipc.postMessage(`oc:open-url:${url}`)
    return
  }
  window.open(url, '_blank', 'noopener,noreferrer')
}

function percentText(remaining: number | null): string {
  if (remaining === null || !Number.isFinite(remaining)) return ''
  const percent = Math.max(0, Math.min(100, Math.floor(remaining * 100)))
  return `剩余 ${percent}%`
}

function resetText(iso: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

type Props = {
  controller: ProviderController
  /** 面板开着才读状态 */
  open: boolean
}

/**
 * Antigravity 订阅卡片：复用本机已登录的 Antigravity（Google AI Pro/Ultra）。
 *
 * 登录由 Antigravity 自己做；这里只显示套餐/剩余额度，点一下把本机转发地址接入
 * opencode。登录态失效时提示用户打开 Antigravity 重新登录。
 */
export default function AntigravityCard({ controller, open }: Props) {
  const [status, setStatus] = useState<AntigravityStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const lastLoad = useRef(0)

  const load = useCallback(async (force = false) => {
    if (!force && Date.now() - lastLoad.current < TTL) return
    lastLoad.current = Date.now()
    setBusy(true)
    try {
      const fresh = await getAntigravityStatus()
      setStatus(fresh)
      setError(fresh.error || null)
    } catch (err) {
      setError(err instanceof Error ? err.message : '读不到 Antigravity 状态')
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => {
    if (open) void load(false)
  }, [open, load])

  const connect = useCallback(async () => {
    if (!status?.configured || controller.busy) return
    const baseURL = `${window.location.origin}${withBase(status.path)}`
    await controller.connectPreset({ ...ANTIGRAVITY_PRESET, baseURL, apiKey: status.apiKey }, '')
  }, [controller, status])

  const configured = status?.configured === true
  const remaining = percentText(status?.remaining ?? null)
  const reset = resetText(status?.reset ?? '')
  const subtitle = configured
    ? [status?.tier || 'Antigravity', remaining, `${status?.models ?? 0} 个模型`]
        .filter(Boolean)
        .join(' · ')
    : busy
      ? '检测中…'
      : '未检测到登录 · 先在 Antigravity 登录'

  const primary = () => {
    if (busy || controller.busy) return
    if (configured) void connect()
    else void load(true)
  }

  return (
    <div
      className={`provider-preset provider-wb-card${configured ? ' active' : ''}`}
      role="button"
      tabIndex={0}
      title={error ?? (configured ? `已登录 ${status?.tier || 'Antigravity'}，点击接入` : '打开 Antigravity 登录后点重新检测')}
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
        <span className="provider-preset-name">Antigravity 订阅</span>
        <span className="provider-preset-url">{subtitle}</span>
        {reset ? <span className="provider-preset-url">额度重置：{reset}</span> : null}
      </span>
      <span className="provider-wb-btns">
        <span
          role="button"
          tabIndex={0}
          className="provider-wb-btn"
          title="重新读取 Antigravity 登录态"
          onClick={(event) => {
            event.stopPropagation()
            void load(true)
          }}
        >
          重检
        </span>
        {!configured ? (
          <span
            role="button"
            tabIndex={0}
            className="provider-wb-btn"
            title="打开 Antigravity 官网"
            onClick={(event) => {
              event.stopPropagation()
              openExternal('https://antigravity.google')
            }}
          >
            官网
          </span>
        ) : null}
      </span>
    </div>
  )
}
