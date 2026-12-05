import test from 'node:test'
import assert from 'node:assert/strict'
import { TaskAlertTracker } from '../src/components/taskAlertState.ts'

const session = (time, extra = {}) => ({ id: 's1', title: '测试任务', time, location: { directory: '/project' }, ...extra })

test('历史空闲不弹窗，新一轮完成只弹一次，短任务也能识别', () => {
  const tracker = new TaskAlertTracker()
  assert.deepEqual(tracker.session(session({ busy: 10, idle: 20 })), [])
  const done = session({ busy: 30, idle: 40 }, { outcome: 'succeeded' })
  assert.equal(tracker.session(done)[0].kind, 'success')
  assert.deepEqual(tracker.session(done), [])
})

test('失败单独提醒，手动中断和子智能体不冒充完成', () => {
  for (const [extra, kind] of [[{ outcome: 'failed' }, 'error'], [{ outcome: 'interrupted' }, undefined], [{ parentID: 'parent' }, undefined], [{ metadata: { kind: 'terminal' } }, undefined]]) {
    const tracker = new TaskAlertTracker()
    tracker.session(session({ busy: 30, idle: 20 }, extra))
    assert.equal(tracker.session(session({ busy: 30, idle: 40 }, extra))[0]?.kind, kind)
  }
})

test('运行中的快照不误报完成，重复表单只提醒一次并带上项目', () => {
  const tracker = new TaskAlertTracker()
  tracker.session(session({ busy: 10, idle: 20 }))
  assert.deepEqual(tracker.session(session({ busy: 50, idle: 40 })), [])
  const form = { id: 'f1', sessionID: 's1', fields: [{ title: '请选择方案' }], state: { status: 'pending' } }
  const alert = tracker.forms([form])[0]
  assert.equal(alert.kind, 'question')
  assert.equal(alert.directory, '/project')
  assert.equal(alert.text, '请选择方案')
  assert.deepEqual(tracker.forms([form]), [])
})

test('轮询旧响应晚到不倒退状态', () => {
  const tracker = new TaskAlertTracker()
  tracker.session(session({ busy: 50, idle: 40 }))
  assert.deepEqual(tracker.session(session({ busy: 10, idle: 20 })), [])
  assert.equal(tracker.session(session({ busy: 50, idle: 60 }))[0].kind, 'success')
  assert.deepEqual(tracker.session(session({ busy: 50, idle: 60 })), [])
})

test('首次见到的实时执行结局也会提醒，历史快照保持安静', () => {
  const tracker = new TaskAlertTracker()
  assert.equal(tracker.session(session({ busy: 50, idle: 60 }), 'succeeded')[0].kind, 'success')
  assert.deepEqual(tracker.session(session({ busy: 50, idle: 60 })), [])
  assert.deepEqual(new TaskAlertTracker().session(session({ busy: 50, idle: 60 })), [])
})

test('已提交表单不被晚到的旧列表重新弹出', () => {
  const tracker = new TaskAlertTracker()
  tracker.settleForm('f1')
  assert.deepEqual(tracker.forms([{ id: 'f1', sessionID: 's1', fields: [], state: { status: 'pending' } }]), [])
})
