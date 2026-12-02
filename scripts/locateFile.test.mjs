// 「只能看当前目录」的回归测试：node --experimental-strip-types --test scripts/locateFile.test.mjs
//
// 真实故障：状态栏/工具详情里给的是 `.tmp/patch-verify-4.mjs`，文件不在当前工作区，
// 查看区直接按当前根拼路径 → 404 文件不存在，只有一个「重试」，重试还是 404。
// 修法是按「当前 → 上级目录 → 其它项目」三级作用域依次找。
import assert from 'node:assert/strict'
import test from 'node:test'

// 这些断言描述的是 Windows 路径规则，固定传 'windows' 才能在 mac CI 上稳定通过。
const normalizeRelWin = (p) => normalizeRel(p, 'windows')
const dirNameOfWin = (p) => dirNameOf(p, 'windows')

import {
  baseNameOf,
  dirNameOf,
  isAbsPath,
  joinRoot,
  locateFile,
  normalizeRel,
  parentOf,
  platformOf,
  scopeRoots,
  similarKey,
} from '../src/components/locateFile.ts'

test('盘符根没有上一级，不能把整块盘当搜索范围', () => {
  assert.equal(parentOf('F:\\opencode\\workbench'), 'F:\\opencode')
  assert.equal(parentOf('F:\\opencode'), null)
  assert.equal(parentOf('F:'), null)
  assert.equal(parentOf('F:\\'), null)
  assert.equal(parentOf(''), null)
})

test('作用域顺序：当前 → 上级 → 其它项目，且按大小写/斜杠去重', () => {
  const roots = scopeRoots('F:\\opencode\\workbench', [
    'F:\\opencode\\workbench\\',
    'f:/OPENCODE/workbench',
    'F:\\other',
    '',
  ])
  assert.deepEqual(roots, ['F:\\opencode\\workbench', 'F:\\opencode', 'F:\\other'])
})

test('相对路径归一、绝对路径拼接、目录/文件名拆分', () => {
  assert.equal(normalizeRelWin('.tmp/a.mjs'), '.tmp\\a.mjs')
  assert.equal(normalizeRelWin('/.tmp//a.mjs'), '.tmp\\a.mjs')
  assert.equal(joinRoot('F:\\opencode', '.tmp/a.mjs'), 'F:\\opencode\\.tmp\\a.mjs')
  assert.equal(joinRoot('F:\\opencode\\', '\\a.mjs'), 'F:\\opencode\\a.mjs')
  assert.equal(baseNameOf('F:\\a\\b.mjs'), 'b.mjs')
  assert.equal(baseNameOf('.tmp/patch-verify-4.mjs'), 'patch-verify-4.mjs')
  assert.equal(dirNameOfWin('.tmp/patch-verify-4.mjs'), '.tmp')
  assert.equal(dirNameOfWin('a.mjs'), '')
  assert.equal(dirNameOfWin('a\\b\\c.mjs'), 'a\\b')
})

test('绝对路径判定', () => {
  assert.equal(isAbsPath('F:\\a\\b.mjs'), true)
  assert.equal(isAbsPath('f:/a/b.mjs'), true)
  assert.equal(isAbsPath('\\\\host\\share\\a.mjs'), true)
  assert.equal(isAbsPath('.tmp/a.mjs'), false)
})

test('分隔符跟着 root 的平台走，不跟运行环境走', () => {
  // 裸盘符（日志里偶尔不带分隔符）也算 Windows
  assert.equal(platformOf('C:'), 'windows')
  assert.equal(platformOf('F:\\a'), 'windows')
  assert.equal(platformOf('\\\\host\\share'), 'windows')
  assert.equal(platformOf('/Users/lu/x'), 'mac')
  // 在 mac 上跑也要拼出 Windows 风格：这是之前 F:\a\.tmp/b.mjs 的根因
  assert.equal(joinRoot('F:\\opencode', '.tmp/a.mjs'), 'F:\\opencode\\.tmp\\a.mjs')
  assert.equal(joinRoot('/Users/lu/x', 'a\\b.mjs'), '/Users/lu/x/a/b.mjs')
})

test('相似名键：同族序号文件能互相匹配', () => {
  assert.equal(similarKey('patch-verify-4.mjs'), 'patch-verify-|.mjs')
  assert.equal(similarKey('patch-verify-12.mjs'), 'patch-verify-|.mjs')
  // 扩展名不同不算同族（.mjs 与 .log 多半是无关产物）
  assert.equal(similarKey('patch-verify-9.log'), 'patch-verify-|.log')
  // 没有数字的文件名不参与相似匹配（只认完全同名）
  assert.equal(similarKey('README.md'), null)
  // 前缀太短（只有序号）时相似没有意义
  assert.equal(similarKey('4.mjs'), null)
})

/** 假 IO：只认给定的「绝对路径 → 存在」集合，find/list 按预置表返回。 */
function fakeIo({ exists = [], files = {}, dirs = {} } = {}) {
  const calls = []
  const found = new Set(exists.map((p) => p.toLowerCase()))
  return {
    calls,
    stat: async (root, rel) => {
      calls.push(['stat', root, rel])
      if (found.has(joinRoot(root, rel).toLowerCase())) return { size: 1 }
      throw new Error('404 文件不存在：' + rel)
    },
    find: async (root, name) => {
      calls.push(['find', root, name])
      return (files[root]?.[name] ?? []).map((p) => ({ path: p, type: 'file' }))
    },
    list: async (root, dir) => {
      calls.push(['list', root, dir])
      const entries = dirs[`${root}\u0000${dir}`]
      if (!entries) throw new Error('404 文件不存在：' + dir)
      return entries.map((p) => ({ path: p, type: 'file' }))
    },
  }
}

test('精确相对路径命中：当前工作区里就有，不该再往上扫', async () => {
  const io = fakeIo({ exists: ['F:\\opencode\\workbench\\a.mjs'] })
  const hits = await locateFile('a.mjs', { root: 'F:\\opencode\\workbench' }, io)
  assert.deepEqual(hits, [
    {
      abs: 'F:\\opencode\\workbench\\a.mjs',
      root: 'F:\\opencode\\workbench',
      path: 'a.mjs',
      how: 'exact',
    },
  ])
  assert.equal(io.calls.some(([kind]) => kind !== 'stat'), false)
})

test('当前工作区没有 → 退到上级目录按原相对路径找到', async () => {
  const io = fakeIo({ exists: ['F:\\opencode\\.tmp\\patch-verify-4.mjs'] })
  const hits = await locateFile('.tmp/patch-verify-4.mjs', { root: 'F:\\opencode\\workbench' }, io)
  assert.deepEqual(hits, [
    {
      abs: 'F:\\opencode\\.tmp\\patch-verify-4.mjs',
      root: 'F:\\opencode',
      path: '.tmp\\patch-verify-4.mjs',
      how: 'exact',
    },
  ])
})

test('精确路径全落空 → 按文件名在其它项目里找到', async () => {
  const io = fakeIo({
    files: { 'F:\\other': { 'patch-verify-4.mjs': ['lib\\patch-verify-4.mjs'] } },
  })
  const hits = await locateFile(
    '.tmp/patch-verify-4.mjs',
    { root: 'F:\\opencode\\workbench', projects: ['F:\\other'] },
    io,
  )
  assert.deepEqual(hits, [
    {
      abs: 'F:\\other\\lib\\patch-verify-4.mjs',
      root: 'F:\\other',
      path: 'lib\\patch-verify-4.mjs',
      how: 'basename',
    },
  ])
})

test('同名也找不到 → 在原目录里给出同族序号文件（patch-verify-1/3）', async () => {
  const io = fakeIo({
    dirs: {
      'F:\\opencode\\workbench\u0000.tmp': [
        '.tmp\\patch-verify-1.mjs',
        '.tmp\\patch-verify-3.mjs',
        '.tmp\\other.mjs',
        '.tmp\\patch-verify-9.log',
      ],
    },
  })
  const hits = await locateFile('.tmp/patch-verify-4.mjs', { root: 'F:\\opencode\\workbench' }, io)
  assert.deepEqual(
    hits.map((hit) => hit.path),
    ['.tmp\\patch-verify-1.mjs', '.tmp\\patch-verify-3.mjs'],
  )
  assert.equal(hits[0].how, 'similar')
  // 第 3 级只 list 目录，绝不再发全树搜索
  assert.equal(io.calls.some(([kind]) => kind === 'mentions'), false)
})

test('第一级命中后不再发 find / list（别为已找到的继续烧查询）', async () => {
  const io = fakeIo({ exists: ['F:\\opencode\\workbench\\.tmp\\a.mjs'] })
  await locateFile('.tmp/a.mjs', { root: 'F:\\opencode\\workbench' }, io)
  assert.deepEqual(
    io.calls.map(([kind]) => kind),
    ['stat'],
  )
})

test('绝对路径只查它自己，不按同名去别处乱找', async () => {
  const io = fakeIo({ exists: ['D:\\proj\\a.mjs'] })
  const hits = await locateFile('D:\\proj\\a.mjs', { root: 'F:\\opencode\\workbench' }, io)
  assert.deepEqual(hits, [
    { abs: 'D:\\proj\\a.mjs', root: 'D:\\proj', path: 'a.mjs', how: 'exact' },
  ])
  assert.equal(io.calls.some(([, root]) => root === 'F:\\opencode\\workbench'), false)
})

test('哪里都没有 → 空结果，不抛错', async () => {
  const io = fakeIo()
  const hits = await locateFile('nope.mjs', { root: 'F:\\opencode\\workbench' }, io)
  assert.deepEqual(hits, [])
})

test('空输入直接返回，不发任何请求', async () => {
  const io = fakeIo()
  assert.deepEqual(await locateFile('   ', { root: 'F:\\a' }, io), [])
  assert.deepEqual(io.calls, [])
})

test('POSIX 根目录拼接与定位（/laptop.txt 不丢前导斜杠）', async () => {
  assert.equal(joinRoot('/', 'laptop.txt'), '/laptop.txt')
  assert.equal(joinRoot('/', ''), '/')

  const io = fakeIo({ exists: ['/laptop.txt'] })
  const hits = await locateFile('/laptop.txt', { root: '/Users/lu/proj' }, io)
  assert.deepEqual(hits, [{ abs: '/laptop.txt', root: '/', path: 'laptop.txt', how: 'exact' }])
})

test('外部文件只查已记录项目，不爬外部系统上级目录', async () => {
  const io = fakeIo({
    files: { '/Users/lu/proj': { 'laptop.txt': ['data/laptop.txt'] } },
  })
  const hits = await locateFile('laptop.txt', { root: '', projects: ['/Users/lu/proj'] }, io)
  assert.deepEqual(hits, [
    {
      abs: '/Users/lu/proj/data/laptop.txt',
      root: '/Users/lu/proj',
      path: 'data/laptop.txt',
      how: 'basename',
    },
  ])
  assert.equal(io.calls.some(([, root]) => root === '/opt' || root === '/opt/cgw'), false)
})

test('盘符根的文件：定位 root 必须是 C:/，不能是「C 盘当前目录」C:', async () => {
  const io = fakeIo({ exists: ['C:\\a.txt'] })
  const hits = await locateFile('C:\\a.txt', { root: 'F:\\opencode' }, io)
  assert.deepEqual(hits, [{ abs: 'C:\\a.txt', root: 'C:/', path: 'a.txt', how: 'exact' }])
  // Windows 上 "C:" 是盘符相对路径，stat 会去 C 盘当前目录找，表现为明明存在却 404
  assert.deepEqual(io.calls, [['stat', 'C:/', 'a.txt']])
})

test('工作区根目录（/ 或 C:\\）不会被作用域计算丢掉', () => {
  assert.deepEqual(scopeRoots('/', ['/Users/lu/proj']), ['/', '/Users/lu/proj'])
  assert.deepEqual(scopeRoots('C:\\', ['F:/proj']), ['C:/', 'F:/proj'])
  assert.deepEqual(scopeRoots('C:/', ['F:/proj']), ['C:/', 'F:/proj'])
})

test('混合平台项目：每个作用域按自己的分隔符归一，不被第一个项目带偏', async () => {
  const io = fakeIo({ exists: ['/Users/lu/proj/data/a.mjs'] })
  const hits = await locateFile(
    'data/a.mjs',
    { root: '', projects: ['F:\\win', '/Users/lu/proj'] },
    io,
  )
  assert.deepEqual(hits, [
    {
      abs: '/Users/lu/proj/data/a.mjs',
      root: '/Users/lu/proj',
      path: 'data/a.mjs',
      how: 'exact',
    },
  ])
  assert.deepEqual(
    io.calls.find(([, root]) => root === '/Users/lu/proj'),
    ['stat', '/Users/lu/proj', 'data/a.mjs'],
  )
})

test('按文件名定位不递归父目录（避免扫到 Downloads/Documents 触发权限弹窗）', async () => {
  const io = fakeIo()
  await locateFile('nope.mjs', { root: '/Users/lu/proj/opencode工作台' }, io)
  const findRoots = io.calls.filter(([kind]) => kind === 'find').map(([, root]) => root)
  // 只扫当前工作区（有项目时再加项目），不扫 /Users/lu/proj、/Users/lu
  assert.deepEqual(findRoots, ['/Users/lu/proj/opencode工作台'])
  assert.equal(io.calls.some(([kind, root]) => kind === 'find' && root === '/Users/lu'), false)
})
