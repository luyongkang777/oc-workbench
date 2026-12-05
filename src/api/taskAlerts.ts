import type { FormInfo, SessionInfo, StreamEvent } from './chat'

export const TASK_ACTIVITY_EVENT = 'oc-workbench:task-activity'
export type TaskActivity = { session?: SessionInfo; forms?: FormInfo[]; sessionID?: string; requestedAt?: number; stream?: StreamEvent }

export function publishTaskActivity(detail: TaskActivity): void {
  window.dispatchEvent(new CustomEvent(TASK_ACTIVITY_EVENT, { detail }))
}
