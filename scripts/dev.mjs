#!/usr/bin/env node
// `pnpm dev`: builds the web app (`vite build --watch`) and starts Folio locally.
// Uses the driver configured in Settings (default: codex), or pass `--backend codex|agy`.
// Extra arguments are passed on to the server (for example `--port 9000` or `--workspace /path`).
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDevArgs } from './dev-args.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { backendName, backendError, serverArgs } = parseDevArgs(process.argv.slice(2))
const webDir = path.join(root, 'packages', 'web')
const workspace = path.join(root, 'dev-workspace')
const viteBin = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js')
const serverBin = path.join(root, 'packages', 'server', 'src', 'bin.ts')

if (!existsSync(viteBin)) {
  console.error('vite is not installed: run `pnpm install` first.')
  process.exit(1)
}

if (serverArgs.includes('--help') || serverArgs.includes('-h')) {
  const child = spawn(process.execPath, ['--conditions=@folio/source', serverBin, '--help'], {
    cwd: root,
    stdio: 'inherit',
  })
  child.on('exit', code => process.exit(code ?? 0))
  await new Promise(() => {})
}

if (backendError !== undefined) {
  console.error(backendError)
  process.exit(1)
}

if (backendName !== undefined && backendName !== 'codex' && backendName !== 'agy') {
  console.error(`unknown --backend "${backendName ?? ''}": use "codex" or "agy".`)
  process.exit(1)
}

const SAMPLE_NOTES = {
  '欢迎.md': `# 欢迎使用 Folio

在左侧资源管理器里新建、重命名或删除笔记，右侧的 Agent 可以回答问题并协助整理笔记。

## 试试看

- 在这里输入文字，按 **Ctrl+S** 保存
- 光标所在行显示 Markdown 源码，其他行隐藏标记，*强调*、\`行内代码\`和[链接](https://example.com)都会渲染
- 锚点会显示成可点击的标签：[12:30](folio://m/demo?t=750)、[第 42 页](folio://m/demo-book?page=42)

> 在 Agent 里问“请修改这篇笔记”，会出现带差异的审批卡片。
`,
  '笔记/第4讲 特征值.md': `# 第4讲 特征值与特征向量

## 1. 为什么要研究特征向量

矩阵作用在向量上，有没有哪些方向是不会改变的？[10:05](folio://m/demo?t=605)

> **定义** 若 Av = λv 且 v ≠ 0，则称 λ 为 A 的特征值，v 为属于 λ 的特征向量。[12:30](folio://m/demo?t=750)

## 2. 几何直观

- 一般的向量经过变换后方向会改变。[12:04](folio://m/demo?t=724)
- 特征向量只被拉伸或压缩[12:48](folio://m/demo?t=768)
`,
}

/** Gives a brand-new dev workspace something to open. */
async function seedWorkspace() {
  const existing = existsSync(workspace) ? await readdir(workspace) : []
  if (existing.length > 0) return
  for (const [file, content] of Object.entries(SAMPLE_NOTES)) {
    const target = path.join(workspace, file)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content)
  }
}

const strip = text => text.replace(/\u001b\[[0-9;]*m/g, '')
const children = new Set()
let stopping = false

function stop(code = 0) {
  if (stopping) return
  stopping = true
  process.exitCode = code
  for (const child of children) child.kill('SIGTERM')
  setTimeout(() => process.exit(code), 400).unref()
}

function run(name, command, args, options) {
  const child = spawn(command, args, options)
  children.add(child)
  child.on('exit', (code, signal) => {
    children.delete(child)
    if (!stopping) {
      console.error(`[dev] ${name} exited (${signal ?? code}); stopping.`)
      stop(code ?? 1)
    }
  })
  return child
}

process.on('SIGINT', () => stop(0))
process.on('SIGTERM', () => stop(0))

const hasExplicitWorkspace =
  Boolean(process.env.FOLIO_WORKSPACE) ||
  serverArgs.some(
    a =>
      a === '--workspace' ||
      a === '-w' ||
      a.startsWith('--workspace=') ||
      a === '--launch-mode' ||
      a.startsWith('--launch-mode='),
  )

if (!hasExplicitWorkspace) {
  await seedWorkspace()
}

let serverStarted = false
function startServer() {
  if (serverStarted || stopping) return
  serverStarted = true
  const backendArgs = backendName !== undefined ? ['--driver', backendName] : []
  const wsArgs = hasExplicitWorkspace ? [] : ['--workspace', workspace, '--create-workspace']
  run(
    'server',
    process.execPath,
    ['--conditions=@folio/source', serverBin, ...wsArgs, ...backendArgs, ...serverArgs],
    { cwd: root, stdio: 'inherit' },
  )
}

process.stdout.write('[folio] Building web app...\n')
const web = run('web build', process.execPath, [viteBin, 'build', '--watch', '--logLevel', 'info'], {
  cwd: webDir,
  stdio: ['ignore', 'pipe', 'pipe'],
})
for (const stream of [web.stdout, web.stderr]) {
  stream.setEncoding('utf8')
  stream.on('data', chunk => {
    const clean = strip(chunk)
    for (const line of clean.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (
        trimmed === '' ||
        trimmed.includes('MODULE_LEVEL_DIRECTIVE') ||
        trimmed.includes('Some chunks are larger') ||
        trimmed.includes('dynamic import()') ||
        trimmed.includes('codeSplitting') ||
        trimmed.includes('chunkSizeWarningLimit') ||
        trimmed.includes('plugin builtin:vite-reporter') ||
        /^\s*[╭│─╰]/.test(line)
      ) {
        continue
      }
      if (/error|failed|ERR!/i.test(trimmed)) {
        process.stderr.write(`[folio:web] ${trimmed}\n`)
      }
    }
    // Start the server once the first Vite build finishes so the printed URL serves fresh assets.
    if (/built in/.test(clean)) startServer()
  })
}
