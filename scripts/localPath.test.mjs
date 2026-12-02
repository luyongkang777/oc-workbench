// 打开路径归一化的回归测试：node --experimental-strip-types --test scripts/localPath.test.mjs
import assert from 'node:assert/strict'
import test from 'node:test'

// Windows 专用断言固定传 'windows'：macOS 上跑同一套测试时不会被平台分支带偏。
const normalizeRootPathWin = (p) => normalizeRootPath(p, 'windows')

import { normalizeRootPath, splitOpenPath, localPathOf } from '../src/components/localPath.ts'

test('相对路径原样保留，root 不变', () => {
  assert.deepEqual(splitOpenPath('F:\\opencode\\workbench', 'src/App.tsx'), {
    root: 'F:\\opencode\\workbench',
    path: 'src/App.tsx',
  })
  assert.deepEqual(splitOpenPath('F:\\opencode\\workbench', './docs/x.md'), {
    root: 'F:\\opencode\\workbench',
    path: 'docs/x.md',
  })
})

test('工作区内的绝对路径转成相对路径', () => {
  assert.deepEqual(splitOpenPath('F:\\opencode\\workbench', 'F:\\opencode\\workbench\\src\\App.tsx'), {
    root: 'F:\\opencode\\workbench',
    path: 'src/App.tsx',
  })
  // 大小写不敏感（Windows），且反斜杠/正斜杠混写
  assert.deepEqual(splitOpenPath('F:\\opencode\\workbench', 'f:/OPENCODE/workbench/src/App.tsx'), {
    root: 'F:\\opencode\\workbench',
    path: 'src/App.tsx',
  })
  // root 带尾斜杠
  assert.deepEqual(splitOpenPath('F:\\opencode\\workbench\\', 'F:\\opencode\\workbench\\a.md'), {
    root: 'F:\\opencode\\workbench\\',
    path: 'a.md',
  })
})

test('工作区外的绝对路径：root 换成文件所在目录', () => {
  assert.deepEqual(
    splitOpenPath(
      'F:\\opencode\\workbench',
      'C:\\Users\\a1890\\.opencode\\plan\\2026-11-11-vt-debugger-from-scratch.md',
    ),
    {
      root: 'C:/Users/a1890/.opencode/plan',
      path: '2026-11-11-vt-debugger-from-scratch.md',
    },
  )
})

test('Git Bash 风格 /c/... 也归一', () => {
  assert.deepEqual(splitOpenPath('F:\\opencode', '/c/Users/a1890/.opencode/plan/x.md'), {
    root: 'c:/Users/a1890/.opencode/plan',
    path: 'x.md',
  })
})

test('指向 root 本身返回空 path（目录，调用方忽略）', () => {
  assert.equal(splitOpenPath('F:\\opencode', 'F:\\opencode').path, '')
  // 盘符根没有文件名
  assert.equal(splitOpenPath('F:\\opencode', 'C:/').path, '')
})

test('打开文件夹：粘贴的各种写法都规范成 C:\\a\\b', () => {
  assert.equal(normalizeRootPathWin('C:\\Users\\a1890\\Desktop'), 'C:\\Users\\a1890\\Desktop')
  assert.equal(normalizeRootPathWin('C:/Users/a1890/Desktop'), 'C:\\Users\\a1890\\Desktop')
  assert.equal(normalizeRootPathWin('/c/Users/a1890/Desktop'), 'C:\\Users\\a1890\\Desktop')
  assert.equal(normalizeRootPathWin('file:///C:/Users/a1890/Desktop'), 'C:\\Users\\a1890\\Desktop')
  // 资源管理器「复制路径」带引号
  assert.equal(normalizeRootPathWin('"C:\\Users\\a1890\\Desktop"'), 'C:\\Users\\a1890\\Desktop')
  // 尾斜杠去掉，但盘符根保留
  assert.equal(normalizeRootPathWin('C:\\Users\\a1890\\Desktop\\'), 'C:\\Users\\a1890\\Desktop')
  assert.equal(normalizeRootPathWin('C:\\'), 'C:\\')
  // 空白输入
  assert.equal(normalizeRootPathWin('   '), '')
})

test('macOS 路径保持正斜杠（不再转成 \\Users\\lu）', () => {
  assert.equal(normalizeRootPath('/Users/lu/项目', 'mac'), '/Users/lu/项目')
  assert.equal(normalizeRootPath('/Users/lu/项目/', 'mac'), '/Users/lu/项目')
  assert.equal(normalizeRootPath('/', 'mac'), '/')
  assert.equal(normalizeRootPath('~', 'mac'), '~')
})

test('POSIX 绝对路径：工作区内转相对路径，工作区外拆出目录当 root（不再拼在工作区下报 404）', () => {
  // 工作区内的 POSIX 绝对路径 → 转成相对路径
  assert.deepEqual(
    splitOpenPath('/Users/lu/项目/opencode工作台', '/Users/lu/项目/opencode工作台/src/App.tsx'),
    { root: '/Users/lu/项目/opencode工作台', path: 'src/App.tsx' },
  )
  // 工作区外的 POSIX 绝对路径（故障复现：/opt/cgw/data/laptop.txt）→ 拆出目录当 root
  assert.deepEqual(
    splitOpenPath('/Users/lu/项目/opencode工作台', '/opt/cgw/data/laptop.txt'),
    { root: '/opt/cgw/data', path: 'laptop.txt' },
  )
  // 根目录下的单层文件：root 是 `/`
  assert.deepEqual(splitOpenPath('/Users/lu/项目/opencode工作台', '/laptop.txt'), {
    root: '/',
    path: 'laptop.txt',
  })
  // POSIX 工作区下的 `/a/b.txt` 不能被误当成 Git Bash 盘符 `a:/b.txt`
  assert.deepEqual(splitOpenPath('/Users/lu/项目', '/a/b.txt'), {
    root: '/a',
    path: 'b.txt',
  })
  // 工作区本身就是 `/`
  assert.deepEqual(splitOpenPath('/', '/opt/cgw/data/laptop.txt'), {
    root: '/',
    path: 'opt/cgw/data/laptop.txt',
  })
  // POSIX 根目录或等于工作区根 → 空 path（目录，调用方忽略）
  assert.equal(splitOpenPath('/Users/lu/项目', '/').path, '')
  assert.equal(splitOpenPath('/Users/lu/项目', '/Users/lu/项目').path, '')
  // 盘符根目录下的文件：root 保留 `C:/` 而不是盘符相对路径 `C:`
  assert.deepEqual(splitOpenPath('F:\\opencode', 'C:\\a.txt'), {
    root: 'C:/',
    path: 'a.txt',
  })
})

test('绝对路径里的 .. 会被归一，不把 ../ 原样交给本地文件通道', () => {
  // 会话里的绝对路径经常带 ..（注释里的 C:\Users\..\plan\x.md 就是这种）
  assert.deepEqual(splitOpenPath('/Users/lu/项目', '/Users/lu/项目/a/../b/c.txt'), {
    root: '/Users/lu/项目',
    path: 'b/c.txt',
  })
  assert.deepEqual(splitOpenPath('/Users/lu/项目', '/Users/lu/项目/../项目/x.md'), {
    root: '/Users/lu/项目',
    path: 'x.md',
  })
  // 越过根只到根，不产生负向路径
  assert.equal(splitOpenPath('/Users/lu/项目', '/Users/lu/项目/../../..').path, '')
  assert.equal(localPathOf('/Users/lu/项目', '/Users/lu/项目/a/../img/x.png'), 'img/x.png')
})
