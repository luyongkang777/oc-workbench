import { useEffect, useRef, useState } from 'react'
import { getSession, listForms, type SessionInfo } from '../api/chat'
import { TASK_ACTIVITY_EVENT, type TaskActivity } from '../api/taskAlerts'
import { TaskAlertTracker, type TaskAlert } from '../components/taskAlertState'

export function useTaskAlerts() {
  const tracker = useRef(new TaskAlertTracker())
  const [alerts, setAlerts] = useState<TaskAlert[]>([])

  useEffect(() => {
    let alive = true
    const pending = new Set<string>()
    const dirty = new Set<string>()
    const outcomes = new Map<string, SessionInfo['outcome']>()
    const formPending = new Set<string>()
    const formDirty = new Set<string>()
    const lastFormEvent = new Map<string, number>()
    const add = (items: TaskAlert[]) => {
      if (!alive || !items.length) return
      setAlerts((old) => [...old.filter((item) => !items.some((next) => next.id === item.id)), ...items])
    }
    const refresh = async (sid: string) => {
      if (pending.has(sid)) { dirty.add(sid); return }
      pending.add(sid)
      try {
        do {
          dirty.delete(sid)
          const session = await getSession(sid)
          if (!alive) return
          add(tracker.current.session(session, outcomes.get(sid)))
          outcomes.delete(sid)
        } while (alive && dirty.has(sid))
      } catch {
        // 状态灯的下一次快照会补齐，单次失败不弹错误。
      } finally {
        pending.delete(sid)
      }
    }
    const syncForms = async (sid: string) => {
      if (formPending.has(sid)) { formDirty.add(sid); return }
      formPending.add(sid)
      try {
        do {
          formDirty.delete(sid)
          const list = await listForms(sid)
          if (!alive) return
          // 请求期间又有提交/取消事件：丢弃旧列表，重新取最终状态。
          if (formDirty.has(sid)) continue
          add(tracker.current.forms(list))
          setAlerts((old) => old.filter((item) => item.kind !== 'question' || item.sessionID !== sid || list.some((form) => item.id === `form:${form.id}`)))
        } while (alive && formDirty.has(sid))
      } catch {
        // 表单刷新失败保留已有提醒，不把网络故障当成用户已回答。
      } finally {
        formPending.delete(sid)
      }
    }
    const onActivity = (event: Event) => {
      const { session, forms, sessionID, requestedAt, stream } = (event as CustomEvent<TaskActivity>).detail
      if (session) add(tracker.current.session(session))
      if (forms && (!sessionID || (requestedAt ?? 0) >= (lastFormEvent.get(sessionID) ?? 0))) {
        add(tracker.current.forms(forms))
        // 表单已提交/跳过时同步收起提醒。
        if (sessionID) {
          const sid = sessionID
          setAlerts((old) => old.filter((item) => item.kind !== 'question' || item.sessionID !== sid || forms.some((form) => item.id === `form:${form.id}`)))
        }
      }
      const sid = stream?.data?.sessionID ?? stream?.data?.form?.sessionID
      if (!sid) return
      // 复用聊天区已有事件流，不新增后台轮询或 SSE 连接。
      if (stream?.type?.startsWith('form.')) {
        lastFormEvent.set(sid, performance.now())
        const form = stream.data?.form
        if (stream.type === 'form.created' && form?.id && form.sessionID && form.fields && form.state) {
          add(tracker.current.forms([{ ...form, id: form.id, sessionID: form.sessionID, fields: form.fields, state: form.state }], stream.location?.directory))
        } else if (stream.data?.id) {
          tracker.current.settleForm(stream.data.id)
          setAlerts((old) => old.filter((item) => item.id !== `form:${stream.data?.id}`))
        }
        void syncForms(sid)
        return
      }
      // 一步模型调用结束后还可能继续执行工具；整轮结束才提醒。
      const type = stream?.type ?? ''
      if (type.startsWith('session.execution.')) {
        const outcome = type.slice('session.execution.'.length)
        if (outcome === 'succeeded' || outcome === 'failed' || outcome === 'interrupted') outcomes.set(sid, outcome)
        void refresh(sid)
      } else if (type === 'session.idle') void refresh(sid)
    }
    window.addEventListener(TASK_ACTIVITY_EVENT, onActivity)
    return () => {
      alive = false
      window.removeEventListener(TASK_ACTIVITY_EVENT, onActivity)
    }
  }, [])

  return { alerts, dismiss: (id: string) => setAlerts((old) => old.filter((item) => item.id !== id)) }
}
