import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { localBalancePlugin } from './scripts/dev-local-balance.mjs'
import { localFsPlugin } from './scripts/dev-local-fs.mjs'
import { localGitPlugin } from './scripts/dev-local-git.mjs'
import { localProviderPlugin } from './scripts/dev-local-provider.mjs'
import { localGeminiPlugin } from './scripts/dev-local-gemini.mjs'
import { localAntigravityPlugin } from './scripts/dev-local-antigravity.mjs'
import { localUpdatePlugin } from './scripts/dev-local-update.mjs'
import { localWorkBuddyPlugin } from './scripts/dev-local-workbuddy.mjs'
import { localMaxiPlugin } from './scripts/dev-local-maxi.mjs'
import { localUsagePlugin } from './scripts/dev-local-usage.mjs'
import { localPurgePlugin } from './scripts/dev-local-purge.mjs'
import { localRulesPlugin } from './scripts/dev-local-rules.mjs'
import { localRemotePlugin } from './scripts/dev-local-remote.mjs'
import { localProjectsPlugin } from './scripts/dev-local-projects.mjs'
import { prepareProxyRequest, redeemPair, type DevAuth } from './scripts/dev-opencode'
import { exec } from 'node:child_process'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { readFileSync } from 'node:fs'
import { promisify } from 'node:util'

/** 版本号只在构建时注入一次，运行时不再问外壳（顶栏那颗版本号用它）。 */
const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version as string

const execAsync = promisify(exec)
const FALLBACK_TARGET = 'http://127.0.0.1:28894'
/**
 * 联调/自动化验收用的固定上游：设了就直接指向它，不再跑 `opencode pair`。
 * 本地 mock 后端、录制回放服务都靠这个口子接进来（否则 pair 的 20 秒超时
 * 会拖住 dev server 启动）。
 */
const OVERRIDE_TARGET = process.env.OC_WORKBENCH_TARGET?.trim() ?? ''
async function resolveAuth(): Promise<DevAuth> {
  if (OVERRIDE_TARGET) return { target: OVERRIDE_TARGET, passThroughAuth: true }
  try {
    // Finder 和部分 Windows 安装方式没有把官方 CLI 目录写入 PATH。
    const path = [process.env.PATH, join(homedir(), '.opencode', 'bin')].filter(Boolean).join(delimiter)
    const { stdout, stderr } = await execAsync('opencode pair', {
      timeout: 20000,
      windowsHide: true,
      env: { ...process.env, PATH: path },
    }).catch(() => { throw new Error('无法执行 opencode pair') })
    const auth = await redeemPair(`${stdout}\n${stderr}`)
    console.log(`[oc-workbench] 已配对 OpenCode 服务：${auth.target}`)
    return auth
  } catch (err) {
    console.warn(`[oc-workbench] 自动认证失败：${(err as Error).message}，先按无认证启动`)
    return { target: FALLBACK_TARGET }
  }
}

export default defineConfig(async ({ command, isPreview }) => {
  // 只有 dev server 才参与配对：build / preview（command 也是 serve）走配对会白白
  // 消耗一次性链接，构建机上没装 opencode 时还会打印误导性告警。
  const shouldPair = command === 'serve' && !isPreview
  const auth: DevAuth = shouldPair ? await resolveAuth() : { target: FALLBACK_TARGET }

  return {
    // 构建产物用相对路径：同一个 exe 要在不同前缀下工作（`/u/<id>/`）。
    // dev 保持 `/`，否则 Vite 的代理规则和资源路径都要跟着改。
    base: command === 'build' ? './' : '/',
    define: {
      __APP_VERSION__: JSON.stringify(VERSION),
    },
    // 顺序有意义：LocalFs 拦的是所有 `/local/*`，Git / Remote / Purge 必须排它前面，
    // 否则 `/local/git/status`、`/local/remote/accounts`、`/local/purge/status`
    // 会被 fs 插件接走（回「未知的本地文件接口」）。
    // 顺序有意义：balance / browse 这类具体前缀必须在 localFsPlugin 之前，
    // 否则会被它当成「未知的本地文件接口」回 404。
    plugins: [
      react(),
      localGitPlugin(),
      localRemotePlugin(),
      localPurgePlugin(),
      // 项目清单：dev 里没有外壳，落到和 exe 同一个 projects.json，
      // 否则只能存 localStorage，换个 origin（localhost ↔ 127.0.0.1 ↔ 局域网 IP）就丢
      localProjectsPlugin(),
      // 强制规则的读写：规则正文落盘位置与插件共用，dev 只补接口
      localRulesPlugin(),
      localBalancePlugin(),
      // WorkBuddy 登录：dev 里没有外壳，用 Node 补一份同语义实现
      localWorkBuddyPlugin(),
      localMaxiPlugin(),
      // Gemini 网页版订阅：dev 没有登录窗口，只补「导入 Cookie + 聊天转发」
      localGeminiPlugin(),
      // Antigravity 订阅：dev 读同一把钥匙串，转 Code Assist
      localAntigravityPlugin(),
      // 第三方 API 接入：provider 读写 + 拉 /models，dev 只补接口
      localProviderPlugin(),
      // 工作台自身的更新：dev 里没有外壳，补一份模拟实现（不替换 exe）
      localUpdatePlugin(),
      // 用量页：dev 没有外壳，读同一份 magpie 日志补一份接口
      localUsagePlugin(),
      localFsPlugin(),
    ],
    server: {
      port: 5273,
      strictPort: true,
      watch: {
        // Rust 外壳的编译产物被占用时，watcher 会 EBUSY 把 dev server 直接搞崩。
        // release/ 里的 WebView2 缓存（Cookies 等）被运行中的实例锁住，同样会崩。
        ignored: [
          '**/shell/**',
          '**/target/**',
          '**/dist/**',
          '**/release/**',
          '**/.git/**',
          '**/.tmp/**',
        ],
      },
      proxy: {
        '/api': {
          target: auth.target,
          changeOrigin: true,
          ws: true,
          configure: (proxy: any) => {
            proxy.on('proxyReq', (req: any) => prepareProxyRequest(req, auth))
            proxy.on('proxyReqWs', (req: any) => prepareProxyRequest(req, auth))
            // SSE 不能被缓冲；只改头，绝对不要 flushHeaders（会把上游 content-type 吃掉）
            proxy.on('proxyRes', (proxyRes: any) => {
              if (String(proxyRes.headers['content-type'] ?? '').includes('text/event-stream')) {
                proxyRes.headers['cache-control'] = 'no-cache, no-transform'
                proxyRes.headers['x-accel-buffering'] = 'no'
              }
            })
          },
        },
      },
    },
  }
})
