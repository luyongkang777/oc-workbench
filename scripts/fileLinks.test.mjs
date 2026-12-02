// 消息里文件路径识别的回归测试：node --experimental-strip-types --test scripts/fileLinks.test.mjs
import assert from 'node:assert/strict'
import test from 'node:test'

import { parseFilePath, splitTextPaths } from '../src/components/fileLinks.ts'

test('相对/绝对路径都能认出来', () => {
  assert.deepEqual(parseFilePath('src/components/Chat.tsx'), {
    raw: 'src/components/Chat.tsx',
    path: 'src/components/Chat.tsx',
    line: undefined,
  })
  assert.equal(parseFilePath('F:\\proj\\a.py')?.path, 'F:\\proj\\a.py')
  assert.equal(parseFilePath('./docs/x.md')?.path, './docs/x.md')
  assert.equal(parseFilePath('README.md')?.path, 'README.md')
})

test('行号后缀三种写法都解析成 1 基行号', () => {
  assert.equal(parseFilePath('src/a.ts:42')?.line, 42)
  assert.equal(parseFilePath('src/a.ts:42')?.path, 'src/a.ts')
  assert.equal(parseFilePath('src/a.ts:42:7')?.line, 42)
  assert.equal(parseFilePath('src/a.ts#L7')?.line, 7)
  // 盘符里的冒号不能被当成行号
  assert.equal(parseFilePath('F:\\a\\b.ts')?.line, undefined)
})

test('目录、URL、无扩展名、未知扩展名都不认', () => {
  assert.equal(parseFilePath('src/components'), null)
  assert.equal(parseFilePath('https://x.com/a.ts'), null)
  assert.equal(parseFilePath('1/2'), null)
  assert.equal(parseFilePath('foo.bar'), null)
  assert.equal(parseFilePath('src/'), null)
  assert.equal(parseFilePath(''), null)
  assert.equal(parseFilePath(undefined), null)
})

test('尾部标点剥掉，但路径本身保留', () => {
  assert.equal(parseFilePath('src/a.ts,')?.path, 'src/a.ts')
  // 带汉字前缀的整段不是「路径」本身，交给 splitTextPaths 切
  assert.equal(parseFilePath('见（src/a.ts）。'), null)
  const chunks = splitTextPaths('见（src/a.ts）。')
  assert.equal(chunks.filter((c) => c.kind === 'file')[0]?.ref.path, 'src/a.ts')
})

test('一段话里多个路径按原顺序切出来，文字和标点不丢', () => {
  const chunks = splitTextPaths('改一下 src/a.ts 和 src/b.ts，然后看 docs/x.md。')
  const files = chunks.filter((c) => c.kind === 'file').map((c) => c.ref.path)
  assert.deepEqual(files, ['src/a.ts', 'src/b.ts', 'docs/x.md'])

  const rebuilt = chunks.map((c) => c.text).join('')
  assert.equal(rebuilt.includes('改一下'), true)
  assert.equal(rebuilt.includes('，然后看'), true)
  assert.equal(rebuilt.endsWith('。'), true)
})

test('纯文本原样返回一个 text 片段', () => {
  const chunks = splitTextPaths('这里没有路径，只有一句话。')
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].kind, 'text')
})

test('带空格的绝对路径整条识别，不被空白切断', () => {
  const chunks = splitTextPaths('打开 C:\\Program Files\\App\\readme.md 看看')
  const files = chunks.filter((c) => c.kind === 'file')
  assert.equal(files.length, 1)
  assert.equal(files[0].ref.path, 'C:\\Program Files\\App\\readme.md')
  assert.equal(files[0].text, 'C:\\Program Files\\App\\readme.md')
})

test('带空格路径紧跟中文：中文不进路径，也不丢字', () => {
  const chunks = splitTextPaths('看 C:\\Program Files\\a.txt，然后改')
  const files = chunks.filter((c) => c.kind === 'file')
  assert.equal(files[0].ref.path, 'C:\\Program Files\\a.txt')
  const rebuilt = chunks.map((c) => c.text).join('')
  assert.equal(rebuilt, '看 C:\\Program Files\\a.txt，然后改')
})

test('带空格路径后面跟英文单词也不会被吞', () => {
  const chunks = splitTextPaths('check C:\\Program Files\\a.txt and then')
  const files = chunks.filter((c) => c.kind === 'file')
  assert.equal(files.length, 1)
  assert.equal(files[0].ref.path, 'C:\\Program Files\\a.txt')
  const rebuilt = chunks.map((c) => c.text).join('')
  assert.equal(rebuilt, 'check C:\\Program Files\\a.txt and then')
})

test('带空格路径的行号后缀仍然生效', () => {
  const chunks = splitTextPaths('C:\\Program Files\\a.txt:12')
  const files = chunks.filter((c) => c.kind === 'file')
  assert.equal(files[0].ref.path, 'C:\\Program Files\\a.txt')
  assert.equal(files[0].ref.line, 12)
})

test('同一行两个带空格路径不会连成一条', () => {
  const chunks = splitTextPaths('C:\\a b\\c.md 和 C:\\d e\\f.md')
  const files = chunks.filter((c) => c.kind === 'file').map((c) => c.ref.path)
  assert.deepEqual(files, ['C:\\a b\\c.md', 'C:\\d e\\f.md'])
})

test('一整条 shell 命令不会被当成一个路径', () => {
  // 实测事故：工具详情 `cd F:/opencode/workbench; node .tmp/x.mjs` 被整段认成文件，
  // 点开把整条命令发给本地文件通道，回 400「路径不允许包含盘符」
  const cmd = 'cd F:/opencode/workbench; node .tmp/make-app-icon.mjs'
  assert.equal(parseFilePath(cmd), null)
  const files = splitTextPaths(cmd).filter((c) => c.kind === 'file').map((c) => c.ref.path)
  assert.deepEqual(files, ['.tmp/make-app-icon.mjs'])
  // 原始文字一个字都不能丢
  const rebuilt = splitTextPaths(cmd).map((c) => c.text).join('')
  assert.equal(rebuilt, cmd)
})

test('命令里的 && / | 也当边界', () => {
  const files = splitTextPaths('npm run build && node dist/x.js').filter((c) => c.kind === 'file')
  assert.deepEqual(files.map((c) => c.ref.path), ['dist/x.js'])
  assert.equal(splitTextPaths('a.ts;b.ts').filter((c) => c.kind === 'file').length, 2)
})

test('中文/带空格的中文绝对路径也能打开', () => {
  const one = splitTextPaths('打开 F:\\项目\\说明.md 看看')
  assert.equal(one.filter((c) => c.kind === 'file')[0]?.ref.path, 'F:\\项目\\说明.md')

  const two = splitTextPaths('看 C:\\a\\文件.txt，然后改')
  const files = two.filter((c) => c.kind === 'file')
  assert.deepEqual(files.map((c) => c.ref.path), ['C:\\a\\文件.txt'])
  assert.equal(two.map((c) => c.text).join(''), '看 C:\\a\\文件.txt，然后改')

  // 紧贴正文的汉字要剥掉（靠扩展名白名单收尾），不能把「看看」吃进路径
  const three = splitTextPaths('C:\\a.txt看看')
  assert.equal(three.filter((c) => c.kind === 'file')[0]?.ref.path, 'C:\\a.txt')
  assert.equal(three.map((c) => c.text).join(''), 'C:\\a.txt看看')
})

test('被引号/方括号/圆括号包住的路径，剥掉外层标点', () => {
  assert.equal(parseFilePath('"src/a.ts"')?.path, 'src/a.ts')
  assert.equal(parseFilePath('[src/a.ts]')?.path, 'src/a.ts')
  assert.equal(parseFilePath('`src/a.ts`')?.path, 'src/a.ts')
  assert.equal(parseFilePath('（F:\\项目\\说明.md）')?.path, 'F:\\项目\\说明.md')
  // 命令里带引号的路径：整条命令不认，但引号里的文件要能认出来
  const cmd = 'node "F:/a/b.mjs"'
  assert.equal(parseFilePath(cmd), null)
  const files = splitTextPaths(cmd).filter((c) => c.kind === 'file')
  assert.deepEqual(files.map((c) => c.ref.path), ['F:/a/b.mjs'])
})

test('POSIX 绝对路径（含中文/空格）能识别，但不误吞斜杠命令或 API 路径', () => {
  assert.equal(parseFilePath('/opt/cgw/data/laptop.txt')?.path, '/opt/cgw/data/laptop.txt')
  assert.equal(
    parseFilePath('/Users/lu/项目/opencode工作台/src/App.tsx')?.path,
    '/Users/lu/项目/opencode工作台/src/App.tsx',
  )

  const cn = splitTextPaths('打开 /Users/lu/项目/opencode工作台/src/App.tsx，然后看 /opt/cgw/data/laptop.txt')
  assert.deepEqual(
    cn.filter((c) => c.kind === 'file').map((c) => c.ref.path),
    ['/Users/lu/项目/opencode工作台/src/App.tsx', '/opt/cgw/data/laptop.txt'],
  )

  const spaced = splitTextPaths('打开 /Users/lu/My Project/readme.md 看看')
  assert.deepEqual(
    spaced.filter((c) => c.kind === 'file').map((c) => c.ref.path),
    ['/Users/lu/My Project/readme.md'],
  )

  // 正文里的 /help 或 /api/v1 后跟空格 + 文件名，不能把整段当成带空格的绝对路径
  const apiText = splitTextPaths('GET /api/v1 check a.txt')
  assert.deepEqual(
    apiText.filter((c) => c.kind === 'file').map((c) => c.ref.path),
    ['a.txt'],
  )
  const cmdText = splitTextPaths('/help 看看 README.md')
  assert.deepEqual(
    cmdText.filter((c) => c.kind === 'file').map((c) => c.ref.path),
    ['README.md'],
  )
})

test('POSIX 路径中段含白名单目录名、或带「键=值」前缀时仍识别完整路径', () => {
  const paths = (text) =>
    splitTextPaths(text)
      .filter((c) => c.kind === 'file')
      .map((c) => c.ref.path)

  // 路径中段出现 /opt/、/tmp/ 不能被当成「下一条绝对路径」把整条截断
  assert.deepEqual(paths('看看 /Users/lu/opt/My Project/a.txt 再说'), [
    '/Users/lu/opt/My Project/a.txt',
  ])
  assert.deepEqual(paths('看看 /Volumes/Work/tmp/My Project/a.txt 再说'), [
    '/Volumes/Work/tmp/My Project/a.txt',
  ])
  // 白名单外的根（/data、/workspace）也要支持带空格
  assert.deepEqual(paths('看看 /data/My Project/a.txt 再说'), ['/data/My Project/a.txt'])
  assert.deepEqual(paths('看看 /workspace/My Proj/a.txt 再说'), ['/workspace/My Proj/a.txt'])

  // 日志里的 root=/path、path=C:\... 前缀不算路径
  assert.deepEqual(paths('path=C:\\Program Files\\App\\a.txt 请打开'), [
    'C:\\Program Files\\App\\a.txt',
  ])
  assert.deepEqual(paths('root=/opt/cgw/data/laptop.txt'), ['/opt/cgw/data/laptop.txt'])
  assert.deepEqual(paths('路径=/Users/lu/My Project/a.ts，另一个=C:/x/y.md'), [
    '/Users/lu/My Project/a.ts',
    'C:/x/y.md',
  ])
})
