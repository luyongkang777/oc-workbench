#!/usr/bin/env node
// 平台依赖规则检查（arch-refactor 第 3 步的守护）。
//
// 目的：让「Windows 专属写法」不再散落到业务模块。新增平台时只改 shell/src/platform/。
//
// 分级：
//   ERROR  —— 已迁移完成，再出现就失败（S1：数据目录）
//   WARN   —— 还没迁移，只报告数量，作为后续切片的进度条（S2~S7）
// 每完成一个切片，把对应规则从 WARN 升到 ERROR，并删掉它的豁免。

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const SRC = 'shell/src'

// [名称, 正则, 级别, 说明]
const RULES = [
  [
    '数据目录',
    /var_os\(\s*"(LOCALAPPDATA|APPDATA)"\s*\)/,
    'error',
    '改用 crate::platform::paths::data_dir()',
  ],
  [
    'Windows 命令',
    /Command::new\(\s*"(cmd|powershell|where|taskkill|tasklist)"\s*\)/,
    'warn',
    'S3 迁移到 platform::proc / platform::shell',
  ],
  [
    'exe 后缀',
    /"\.[eE]xe"/,
    'warn',
    'S3 迁移到 platform::proc::exe_name()',
  ],
  [
    'kernel32/user32',
    /#\[link\(name = "(kernel32|user32)"\)\]/,
    'warn',
    'S2/S4 迁移到 platform/*',
  ],
]

// 这些位置允许出现平台细节。
const ALLOW = [
  /^platform\//, // 收口层本身
  /_tests\.rs$/, // 测试里出现 Windows 路径属于样本数据
  /^win32\.rs$/, // S4 前仍是集中声明的 Win32 绑定
  /^winenc\.rs$/, // S2 前仍是编码实现
  /^shellprobe\.rs$/, // S3 前仍是 pwsh 探针
  /^single/, // S4：单实例
  /^maxi_/, // S6：码栖导入，mac 上整体禁用
  /^gitbundle\.rs$/, // S6：便携 git，mac 上禁用
  /^usage\.rs$/, // 本地日期，已有非 Windows 分支
]

function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else if (name.endsWith('.rs')) out.push(full)
  }
  return out
}

const errors = []
const warns = []

for (const full of walk(SRC)) {
  const rel = relative(SRC, full).replace(/\\/g, '/')
  if (ALLOW.some((re) => re.test(rel))) continue
  const lines = readFileSync(full, 'utf8').split('\n')
  lines.forEach((line, index) => {
    for (const [label, re, level, hint] of RULES) {
      if (!re.test(line)) continue
      const where = `${rel}:${index + 1}`
      const text = `${where}  [${label}] ${line.trim()}  -> ${hint}`
      if (level === 'error') errors.push(text)
      else warns.push(text)
    }
  })
}

if (errors.length) {
  console.error('平台依赖规则违规（这些必须改到 platform/ 里）：')
  for (const item of errors) console.error('  ' + item)
  process.exit(1)
}

const counts = new Map()
for (const item of warns) {
  const label = /\[(.+?)\]/.exec(item)?.[1] ?? '?'
  counts.set(label, (counts.get(label) ?? 0) + 1)
}
console.log('平台依赖规则检查通过（ERROR 0）')
if (counts.size) {
  const summary = [...counts.entries()].map(([k, v]) => `${k} ${v}`).join('，')
  console.log(`待迁移（WARN，不阻塞）：${summary}`)
}
