// 平台判定与终端命令包装的回归测试。
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  altModifier,
  detectPlatform,
  primaryModifier,
  terminalSpec,
} from '../src/api/platform.ts'

test('从 UA 认出三个平台', () => {
  assert.equal(
    detectPlatform(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36 Edg/120.0',
    ),
    'windows',
  )
  assert.equal(
    detectPlatform(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
    ),
    'mac',
  )
  assert.equal(
    detectPlatform('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0'),
    'linux',
  )
  assert.equal(detectPlatform(''), 'unknown')
})

test('终端命令按平台换 shell', () => {
  assert.deepEqual(terminalSpec('windows', 'npm test'), {
    command: 'cmd.exe',
    args: ['/c', 'npm test'],
  })
  assert.deepEqual(terminalSpec('mac', 'npm test'), {
    command: '/bin/zsh',
    args: ['-lc', 'npm test'],
  })
  assert.deepEqual(terminalSpec('linux', 'npm test'), {
    command: '/bin/sh',
    args: ['-lc', 'npm test'],
  })
  // 未知平台按 Unix 处理：比按 Windows 处理更容易碰对
  assert.deepEqual(terminalSpec('unknown', 'ls'), {
    command: '/bin/sh',
    args: ['-lc', 'ls'],
  })
})

test('快捷键提示按平台写：mac 用 ⌘ / ⌥，其它用 Ctrl / Alt', () => {
  assert.equal(primaryModifier('mac'), '⌘')
  assert.equal(primaryModifier('windows'), 'Ctrl')
  assert.equal(primaryModifier('linux'), 'Ctrl')
  assert.equal(primaryModifier('unknown'), 'Ctrl')

  assert.equal(altModifier('mac'), '⌥')
  assert.equal(altModifier('windows'), 'Alt')
  assert.equal(altModifier('linux'), 'Alt')
  assert.equal(altModifier('unknown'), 'Alt')
})

test('Mac 的 UA 不能误判成 Linux', () => {
  // 有的浏览器 UA 同时含 Macintosh 和 Linux 字样（如部分 WebKit 版本），顺序必须 Mac 优先
  assert.equal(
    detectPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Linux'),
    'mac',
  )
})
