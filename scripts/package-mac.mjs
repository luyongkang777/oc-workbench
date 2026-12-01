// 出 macOS 的 .app：node scripts/package-mac.mjs
//
// 产物：release/oc-workbench-<版本>-mac-<arch>/oc-workbench.app
//       release/oc-workbench-<版本>-mac-<arch>.zip
//
// Windows 上也能跑（只生成目录 + Info.plist，跳过图标与签名），
// 用来提前发现路径/版本号写错；真正的 icns 与 ad-hoc 签名必须在 macOS 上做。
//
// 为什么必须签名：未签名 + 未公证的 .app 会被 Gatekeeper 拦，
// 首次打开要用户右键 → 打开。这里先做 ad-hoc 签名（codesign -s -），
// 至少保证「本机自己编的包能直接运行」。正式分发需要 Apple Developer ID。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const shellDir = path.join(root, 'shell')
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const version = pkg.version

const isMac = process.platform === 'darwin'
const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
const binName = isMac ? 'oc-workbench-shell' : 'oc-workbench-shell.exe'
const binary = path.join(shellDir, 'target', 'release', binName)

const outDir = path.join(root, 'release', `oc-workbench-${version}-mac-${arch}`)
const app = path.join(outDir, 'oc-workbench.app')
const macOsDir = path.join(app, 'Contents', 'MacOS')
const resourcesDir = path.join(app, 'Contents', 'Resources')

function say(line) {
  process.stdout.write(`${line}\n`)
}

function fail(message) {
  process.stdout.write(`\n✗ ${message}\n`)
  process.exit(1)
}

function run(command, args, cwd) {
  say(`▸ ${command} ${args.join(' ')}`)
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' })
  if (result.error) fail(`${command} 起不来：${result.error.message}`)
  if (result.status !== 0) fail(`${command} 退出码 ${result.status}`)
}

if (!existsSync(binary)) {
  fail(`找不到二进制 ${binary}\n  先在 shell/ 里跑 cargo build --release`)
}

rmSync(outDir, { recursive: true, force: true })
mkdirSync(macOsDir, { recursive: true })
mkdirSync(resourcesDir, { recursive: true })

// 1) 可执行文件
copyFileSync(binary, path.join(macOsDir, 'oc-workbench-shell'))

// 2) Info.plist
const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>OpenCode 工作台</string>
  <key>CFBundleDisplayName</key><string>OpenCode 工作台</string>
  <key>CFBundleIdentifier</key><string>com.ocworkbench.shell</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>oc-workbench-shell</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSRequiresAquaSystemAppearance</key><false/>
  <!-- 网关默认是明文 http（http://81.70.181.82:7800，地址还可由用户改成任意 IP）。
       WKWebView 受 ATS 约束，没有这项时跨源 fetch 会被直接掐断，
       页面只能看到 TypeError「连不上网关，检查地址和网络」——Windows 的
       WebView2 没有 ATS，所以同一个地址在 Win 上正常。只放开 Web 内容，
       原生 URLSession（隧道/更新）继续走 ATS。 -->
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoadsInWebContent</key><true/>
  </dict>
</dict>
</plist>
`
writeFileSync(path.join(app, 'Contents', 'Info.plist'), plist)
say(`✓ Info.plist（${version} / ${arch}）`)

// 3) 图标：把 icon.ico 里的 256px PNG 帧抽出来，再用 sips + iconutil 做成 icns
if (isMac) {
  const ico = readFileSync(path.join(shellDir, 'icon.ico'))
  const count = ico.readUInt16LE(4)
  let png = null
  let best = 0
  for (let i = 0; i < count; i += 1) {
    const entry = 6 + i * 16
    const width = ico[entry] || 256
    const size = ico.readUInt32LE(entry + 8)
    const offset = ico.readUInt32LE(entry + 12)
    const frame = ico.subarray(offset, offset + size)
    const isPng = frame.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    if (isPng && width >= best) {
      best = width
      png = frame
    }
  }
  if (!png) fail('icon.ico 里没有 PNG 帧，无法生成 icns')

  const iconset = path.join(outDir, 'AppIcon.iconset')
  mkdirSync(iconset, { recursive: true })
  const master = path.join(outDir, 'icon-256.png')
  writeFileSync(master, png)

  // iconutil 要求的固定文件名（16~512，每个再带 @2x）
  const sizes = [16, 32, 64, 128, 256, 512]
  for (const size of sizes) {
    run('sips', ['-z', String(size), String(size), master, '--out', path.join(iconset, `icon_${size}x${size}.png`)], root)
  }
  for (const size of [16, 32, 128, 256]) {
    run('sips', ['-z', String(size * 2), String(size * 2), master, '--out', path.join(iconset, `icon_${size}x${size}@2x.png`)], root)
  }
  run('iconutil', ['-c', 'icns', iconset, '-o', path.join(resourcesDir, 'AppIcon.icns')], root)
  rmSync(iconset, { recursive: true, force: true })
  say('✓ AppIcon.icns')
} else {
  say('· 跳过图标（需要 macOS 的 sips/iconutil）')
}

// 4) ad-hoc 签名：不加这一步，Gatekeeper 连本机编的包都会拦
if (isMac) {
  run('codesign', ['--force', '--deep', '--sign', '-', app], root)
  say('✓ ad-hoc 签名')
} else {
  say('· 跳过签名（需要 macOS 的 codesign）')
}

// 5) 打包：ditto 保留资源叉与权限位（mac 官方推荐做法）
if (isMac) {
  const zip = path.join(root, 'release', `oc-workbench-${version}-mac-${arch}.zip`)
  rmSync(zip, { force: true })
  run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zip], root)
  say(`✓ ${path.relative(root, zip)}`)
} else {
  say(`✓ ${path.relative(root, app)}（目录）`)
}

say(`\n完成：${path.relative(root, app)}`)
