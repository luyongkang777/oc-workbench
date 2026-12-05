import assert from 'node:assert/strict'
import test from 'node:test'
import { splitSpeed, speedVariant, supportsSpeed } from '../src/components/modelSpeed.ts'

test('快速和思考强度独立组合，默认与旧 fast 兼容', () => {
  for (const effort of ['', 'low', 'medium', 'high', 'xhigh', 'max']) {
    for (const fast of [false, true]) {
      assert.deepEqual(splitSpeed(speedVariant(effort, fast)), { effort, fast })
    }
  }
  assert.deepEqual(splitSpeed('default'), { effort: '', fast: false })
  assert.deepEqual(splitSpeed('high-fast'), { effort: 'high', fast: true })
  const model = { id: 'gpt-test', variants: [{ id: 'fast' }, { id: 'workbench-fast-high' }] }
  assert.equal(supportsSpeed(model, 'high'), true)
  assert.equal(supportsSpeed(model, 'max'), false)
})
