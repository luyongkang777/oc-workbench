import { useAppContext } from '../appContext'
import { useTaskAlerts } from '../hooks/useTaskAlerts'
import type { TaskAlert } from './taskAlertState'
import '../styles/task-alerts.css'

export default function TaskAlerts() {
  const { alerts, dismiss } = useTaskAlerts()
  const { root, applyRoot, openInTab, mobile, setPane } = useAppContext()

  function open(alert: TaskAlert) {
    if (alert.directory && alert.directory !== root) {
      if (!applyRoot(alert.directory)) return
    }
    openInTab(alert.sessionID)
    if (mobile) setPane('chat')
    dismiss(alert.id)
  }

  if (!alerts.length) return null
  return (
    <aside className="task-alerts" aria-label="任务提醒" aria-live="polite" aria-relevant="additions">
      {alerts.map((alert) => (
        <div key={alert.id} className={`task-alert task-alert-${alert.kind}`}>
          <span className="task-alert-symbol" aria-hidden="true">{alert.kind === 'success' ? '✓' : alert.kind === 'error' ? '!' : '?'}</span>
          <button type="button" className="task-alert-open" onClick={() => open(alert)}>
            <strong>{alert.title}</strong>
            <span>{alert.text}</span>
            <small>{alert.kind === 'question' ? '点击前往选择' : '点击查看会话'}</small>
          </button>
          <button type="button" className="task-alert-close" aria-label={`关闭${alert.title}提醒`} onClick={() => dismiss(alert.id)}>×</button>
        </div>
      ))}
    </aside>
  )
}
