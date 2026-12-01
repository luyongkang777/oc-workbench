/**
 * 输入法组合态判定的单测。
 *
 * 核心就一件事：Enter 什么时候算「确认候选」而不是「发送」。
 * 两个平台路径都要覆盖：
 *   * Chromium / WebView2 的组合中按键（isComposing / keyCode 229）；
 *   * WebKit 先 compositionend 再 keydown 的尾巴窗口。
 * 还要保证尾巴不会误吞别的键（方向键、或隔了很久才按的 Enter）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { COMPOSITION_TAIL_MS, isCompositionKey } from '../src/components/imeComposition.ts'

test('组合中的 Enter 交给输入法', () => {
  assert.equal(isCompositionKey({ key: 'Enter', isComposing: true }, 0, 1000), true)
})

test('组合中的字母也交给输入法（不能触发斜杠命令/提及）', () => {
  assert.equal(isCompositionKey({ key: '/', isComposing: true }, 0, 1000), true)
})

test('Safari 式的 keyCode 229 即使 isComposing=false 也算组合键', () => {
  assert.equal(isCompositionKey({ key: 'Enter', isComposing: false, keyCode: 229 }, 0, 1000), true)
})

test('compositionend 之后立刻来的 Enter 仍是确认上屏（WebKit 顺序）', () => {
  assert.equal(isCompositionKey({ key: 'Enter' }, 1000, 1000), true)
  assert.equal(isCompositionKey({ key: 'Enter' }, 1000, 1000 + COMPOSITION_TAIL_MS - 1), true)
})

test('尾巴窗口过去之后 Enter 恢复成发送', () => {
  assert.equal(isCompositionKey({ key: 'Enter' }, 1000, 1000 + COMPOSITION_TAIL_MS), false)
  assert.equal(isCompositionKey({ key: 'Enter' }, 1000, 3000), false)
})

test('没组合过时的 Enter 不受影响', () => {
  assert.equal(isCompositionKey({ key: 'Enter' }, 0, 1000), false)
})

test('尾巴只吞 Enter/Tab，方向键照常可用', () => {
  assert.equal(isCompositionKey({ key: 'ArrowDown' }, 1000, 1001), false)
  assert.equal(isCompositionKey({ key: 'a' }, 1000, 1001), false)
  assert.equal(isCompositionKey({ key: 'Tab' }, 1000, 1001), true)
})

test('时间戳倒退（时钟回拨）不误判', () => {
  assert.equal(isCompositionKey({ key: 'Enter' }, 2000, 1000), false)
})
