import type { FormInfo, SessionInfo } from '../api/chat.ts'

export type TaskAlert = {
  id: string
  sessionID: string
  directory?: string
  title: string
  text: string
  kind: 'success' | 'error' | 'question'
}

/** 按完成时间和表单 id 去重；首次载入历史会话不会补弹完成提醒。 */
export class TaskAlertTracker {
  private sessions = new Map<string, SessionInfo>()
  private seen = new Set<string>()

  session(session: SessionInfo, liveOutcome?: SessionInfo['outcome']): TaskAlert[] {
    const previous = this.sessions.get(session.id)
    // 轮询和事件查询可能交错返回，旧快照不能倒退完成时间并触发重复判断。
    if (previous && Math.max(session.time?.busy ?? 0, session.time?.idle ?? 0) < Math.max(previous.time?.busy ?? 0, previous.time?.idle ?? 0)) return []
    this.sessions.set(session.id, session)
    if (session.parentID || session.metadata?.kind === 'terminal') return []
    const idle = session.time?.idle ?? 0
    if ((!previous && !liveOutcome) || !idle || idle <= (previous?.time?.idle ?? 0) || idle < (session.time?.busy ?? 0)) return []
    const outcome = liveOutcome ?? session.outcome
    if (outcome === 'interrupted') return []
    const id = `done:${session.id}:${idle}`
    if (!this.remember(id)) return []
    const failed = outcome === 'failed' || Boolean(session.metadata?.error)
    return [{
      id, sessionID: session.id, directory: session.location?.directory,
      title: failed ? '任务执行失败' : '任务已完成',
      text: session.title || '点击查看会话', kind: failed ? 'error' : 'success',
    }]
  }

  forms(forms: FormInfo[], directory?: string): TaskAlert[] {
    return forms.flatMap((form) => {
      const id = `form:${form.id}`
      if (!this.remember(id)) return []
      const session = this.sessions.get(form.sessionID)
      return [{
        id, sessionID: form.sessionID, directory: directory ?? session?.location?.directory,
        title: '需要你选择', text: form.title || form.fields[0]?.title || '请打开会话回答问题',
        kind: 'question' as const,
      }]
    })
  }

  settleForm(id: string): void {
    this.remember(`form:${id}`)
  }

  private remember(id: string): boolean {
    if (this.seen.has(id)) return false
    this.seen.add(id)
    if (this.seen.size > 1000) this.seen.delete(this.seen.values().next().value!)
    return true
  }
}
