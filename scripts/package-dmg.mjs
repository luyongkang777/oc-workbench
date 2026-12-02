// 出 macOS 的 DMG：node scripts/package-dmg.mjs
//
// 前置：先跑 `node scripts/package-mac.mjs` 生成并 ad-hoc 签名 .app
// 产物：release/oc-workbench-<版本>-mac-<arch>.dmg
//
// 盘里只放一个安装器：双击后自动把真正的 App 拷到 /Applications、
// 清掉从 DMG 继承的 quarantine、启动 App，并提示安装位置。
// 用户不需要拖拽，也不需要记住 xattr 命令。
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const version = pkg.version

const isMac = process.platform === 'darwin'
const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
const base = `oc-workbench-${version}-mac-${arch}`
const app = path.join(root, 'release', base, 'oc-workbench.app')
const dmg = path.join(root, 'release', `${base}.dmg`)
const volName = 'OpenCode 工作台'
const mountPoint = path.join('/Volumes', volName)
const installerName = '安装到应用程序.app'

function say(line) {
  process.stdout.write(`${line}\n`)
}

function fail(message) {
  process.stdout.write(`\n✗ ${message}\n`)
  process.exit(1)
}

function run(command, args, options = {}) {
  say(`▸ ${command} ${args.join(' ')}`)
  const result = spawnSync(command, args, { stdio: 'inherit', timeout: 120000, ...options })
  if (result.error) fail(`${command} 起不来：${result.error.message}`)
  if (result.status !== 0) fail(`${command} 退出码 ${result.status}`)
  return result
}

if (!isMac) fail('DMG 只能在 macOS 上制作（需要 hdiutil / sips / osacompile / codesign）')
if (!existsSync(app)) {
  fail(`找不到 ${path.relative(root, app)}\n  先运行 node scripts/package-mac.mjs`)
}

const tmp = mkdtempSync(path.join(os.tmpdir(), 'ocwb-dmg-'))
const staging = path.join(tmp, 'staging')
mkdirSync(staging, { recursive: true })

// 1) 生成 AppleScript 安装器 app（内嵌真正的 App，双击即装）
const installerPath = path.join(staging, installerName)
const appleScriptSource = `on run
  set myPath to POSIX path of (path to me)
  set src to myPath & "Contents/Resources/oc-workbench.app"
  set dst to "/Applications/oc-workbench.app"

  display notification "正在安装到「应用程序」…" with title "OpenCode 工作台"

  try
    do shell script "pkill -f oc-workbench-shell >/dev/null 2>&1 || true"
    do shell script "rm -rf " & quoted form of dst
    do shell script "ditto " & quoted form of src & " " & quoted form of dst
    do shell script "xattr -dr com.apple.quarantine " & quoted form of dst & " >/dev/null 2>&1 || true"
    do shell script "open " & quoted form of dst
    display notification "已安装到「应用程序」，以后从启动台打开" with title "OpenCode 工作台"
  on error errMsg
    display dialog "安装失败：" & errMsg buttons {"好"} default button "好" with icon stop
  end try
end run
`
const scriptFile = path.join(tmp, 'installer.applescript')
writeFileSync(scriptFile, appleScriptSource)
run('osacompile', ['-o', installerPath, scriptFile])

// 1.1) 把真正的 App 塞进安装器的 Resources
const resDir = path.join(installerPath, 'Contents', 'Resources')
run('ditto', [app, path.join(resDir, 'oc-workbench.app')])

// 1.2) 换图标，并统一 Info.plist 的显示信息
const appIcon = path.join(app, 'Contents', 'Resources', 'AppIcon.icns')
if (existsSync(appIcon)) {
  copyFileSync(appIcon, path.join(resDir, 'applet.icns'))
}
// osacompile 生成的 app 带 Assets.car，里面是默认脚本图标，优先级高于 applet.icns；
// 不删掉的话 Finder 永远显示白色卷轴图标。
rmSync(path.join(resDir, 'Assets.car'), { force: true })
const plist = path.join(installerPath, 'Contents', 'Info.plist')
spawnSync('/usr/libexec/PlistBuddy', ['-c', 'Delete :CFBundleIconName', plist], { stdio: 'ignore' })
for (const [key, value] of [
  ['CFBundleName', '安装到应用程序'],
  ['CFBundleDisplayName', '安装到应用程序'],
  ['CFBundleIdentifier', `com.ocworkbench.installer.v${version.replace(/\./g, '')}`],
  ['CFBundleIconFile', 'applet.icns'],
  ['LSMinimumSystemVersion', '12.0'],
]) {
  const set = spawnSync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${value}`, plist], { stdio: 'ignore' })
  if (set.status !== 0) {
    spawnSync('/usr/libexec/PlistBuddy', ['-c', `Add :${key} string ${value}`, plist], { stdio: 'ignore' })
  }
}

// 1.3) ad-hoc 签名（内层 App 已签，这里递归签整个安装器）
run('codesign', ['--force', '--deep', '--sign', '-', installerPath])

// 2) 背景图：浅色底 + 中文说明（Swift + CoreGraphics/Text 直接生成）
const bgFile = path.join(tmp, 'bg.png')
const swiftFile = path.join(tmp, 'genbg.swift')
const swiftSource = `import Foundation
import CoreGraphics
import CoreText
import ImageIO
import UniformTypeIdentifiers

let w = 600.0
let h = 440.0
let cs = CGColorSpaceCreateDeviceRGB()
guard let ctx = CGContext(data: nil, width: Int(w), height: Int(h), bitsPerComponent: 8, bytesPerRow: 0, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { exit(1) }

ctx.setFillColor(CGColor(red: 0.97, green: 0.97, blue: 0.98, alpha: 1))
ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
ctx.setFillColor(CGColor(red: 0.36, green: 0.30, blue: 0.95, alpha: 1))
ctx.fill(CGRect(x: 0, y: h - 4, width: w, height: 4))

func draw(_ s: String, size: CGFloat, weight: String, y: CGFloat) {
  let font = CTFontCreateWithName("PingFangSC-\\(weight)" as CFString, size, nil)
  let color = CGColor(red: 0.13, green: 0.13, blue: 0.16, alpha: 1)
  let attrs: [CFString: Any] = [kCTFontAttributeName: font, kCTForegroundColorAttributeName: color]
  let attr = CFAttributedStringCreate(nil, s as CFString, attrs as CFDictionary)!
  let line = CTLineCreateWithAttributedString(attr)
  let bounds = CTLineGetBoundsWithOptions(line, .useOpticalBounds)
  ctx.textPosition = CGPoint(x: (w - bounds.width) / 2, y: y)
  CTLineDraw(line, ctx)
}

draw("双击安装到「应用程序」", size: 21, weight: "Medium", y: 78)
draw("装好后从启动台或程序坞打开，不必再点这里", size: 14, weight: "Regular", y: 48)

guard let image = ctx.makeImage() else { exit(1) }
let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else { exit(1) }
CGImageDestinationAddImage(dest, image, nil)
CGImageDestinationFinalize(dest)
`
writeFileSync(swiftFile, swiftSource)
const bgResult = spawnSync('swift', [swiftFile, bgFile], { stdio: 'inherit', timeout: 180000 })
let hasBg = bgResult.status === 0 && existsSync(bgFile)
if (hasBg) {
  const bgDir = path.join(staging, '.background')
  mkdirSync(bgDir, { recursive: true })
  copyFileSync(bgFile, path.join(bgDir, 'background.png'))
} else {
  const fallback = path.join(root, 'design', 'workbench-industrial-dark.png')
  if (existsSync(fallback)) {
    const bgDir = path.join(staging, '.background')
    mkdirSync(bgDir, { recursive: true })
    run('sips', ['-z', '400', '600', fallback, '--out', path.join(bgDir, 'background.png')])
    hasBg = true
  }
}

// 3) 先做可读写镜像，挂载后设置 Finder 窗口布局
const rw = path.join(tmp, 'rw.dmg')
run('hdiutil', ['create', '-volname', volName, '-srcfolder', staging, '-fs', 'HFS+', '-format', 'UDRW', '-ov', rw])

spawnSync('hdiutil', ['detach', mountPoint, '-quiet'], { stdio: 'ignore' })
run('hdiutil', ['attach', rw, '-nobrowse', '-readwrite', '-mountpoint', mountPoint])

// 4) Finder 布局：安装器居中。失败不致命。
const bgLine = hasBg ? 'set background picture of viewOptions to file ".background:background.png"' : ''
const layoutScript = `
tell application "Finder"
  tell disk "${volName}"
    open
    set current view of container window to icon view
    set toolbar visible of container window to false
    set statusbar visible of container window to false
    set the bounds of container window to {200, 200, 800, 668}
    set viewOptions to the icon view options of container window
    set arrangement of viewOptions to not arranged
    set icon size of viewOptions to 96
    ${bgLine}
    set position of item "${installerName}" of container window to {300, 160}
    close
    open
    update without registering applications
    delay 1
  end tell
end tell
`
say('▸ osascript（设置 Finder 窗口布局）')
const layout = spawnSync('osascript', ['-e', layoutScript], { stdio: 'inherit', timeout: 20000 })
if (layout.status !== 0) say('· Finder 布局设置失败（可能未授予自动化权限），使用默认布局')

// 5) 卸载并转成压缩镜像
const detached = spawnSync('hdiutil', ['detach', mountPoint, '-quiet'], { stdio: 'inherit', timeout: 60000 })
if (detached.status !== 0) {
  say('· 正常卸载失败，强制卸载')
  spawnSync('hdiutil', ['detach', mountPoint, '-force', '-quiet'], { stdio: 'inherit' })
}

rmSync(dmg, { force: true })
run('hdiutil', ['convert', rw, '-format', 'UDZO', '-o', dmg])
rmSync(tmp, { recursive: true, force: true })

say(`\n✓ ${path.relative(root, dmg)}`)
