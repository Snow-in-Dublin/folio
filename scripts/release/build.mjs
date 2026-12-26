/**
 * Build the distributable Folio release package.
 *
 * The package bundles the pure-JS `@agentclientprotocol/codex-acp` adapter and `folio-agy-bridge`,
 * and deliberately excludes `@openai/codex` native binaries (users install the official Codex CLI
 * separately via `npm install -g @openai/codex`). As a result, the release archive is pure JS/CSS/fonts
 * and works across Linux, macOS, and Windows.
 *
 * Usage: node scripts/release/build.mjs
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { windowsStartCmd } from './windows-cmd.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const releaseDir = path.join(root, 'release')
const stage = path.join(releaseDir, 'folio')

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const version = typeof pkg.version === 'string' && pkg.version !== '' && pkg.version !== '0.0.0' ? pkg.version : '0.1.0'

const archiveBase = `folio-${version}`

function run(command, args, options = {}) {
  execFileSync(command, args, { cwd: root, stdio: 'inherit', env: process.env, ...options })
}

function quoteWindowsArg(arg) {
  if (!/[\s"&|<>^()]/.test(arg)) return arg
  return `"${arg.replaceAll('"', '\\"')}"`
}

function pnpm(args) {
  const npmExec = process.env.npm_execpath
  if (npmExec && /\.[cm]?js$/i.test(npmExec) && existsSync(npmExec)) {
    run(process.execPath, [npmExec, ...args])
    return
  }
  if (process.platform === 'win32') {
    const cmdLine = ['pnpm.cmd', ...args.map(quoteWindowsArg)].join(' ')
    run('cmd.exe', ['/d', '/s', '/c', cmdLine])
  } else {
    run('pnpm', args)
  }
}

function readPackageLicenseText(pkgDir) {
  const files = readdirSync(pkgDir).filter(f => /^(?:license|licence|notice)(?:\.|$)/i.test(f)).sort()
  const parts = []
  for (const f of files) {
    const full = path.join(pkgDir, f)
    if (!statSync(full).isFile()) continue
    parts.push(`--- ${f} ---\n${readFileSync(full, 'utf8').trim()}`)
  }
  return parts.join('\n\n')
}

/**
 * Collects license texts for all bundled `@folio/web` production dependencies (including OFL-1.1
 * fonts and MiSans notice) plus server dependencies whose npm tarballs omit a LICENSE file.
 */
function writeThirdPartyLicenses(destFile) {
  const webRoot = path.join(root, 'packages/web')
  const visited = new Map() // realDir -> { name, version, license, text }
  const queue = []

  const enqueueDeps = (fromDir) => {
    const pkgPath = path.join(fromDir, 'package.json')
    if (!existsSync(pkgPath)) return
    const p = JSON.parse(readFileSync(pkgPath, 'utf8'))
    for (const depName of Object.keys(p.dependencies ?? {})) {
      if (depName.startsWith('@folio/')) continue
      queue.push({ depName, fromDir })
    }
  }

  enqueueDeps(webRoot)

  const resolvePkgDir = (depName, fromDir) => {
    let cur = fromDir
    while (true) {
      const candidate = path.join(cur, 'node_modules', depName)
      if (existsSync(path.join(candidate, 'package.json'))) return candidate
      const parent = path.dirname(cur)
      if (parent === cur) return undefined
      cur = parent
    }
  }

  while (queue.length > 0) {
    const { depName, fromDir } = queue.shift()
    const resolved = resolvePkgDir(depName, fromDir)
    if (resolved === undefined) continue
    const real = realpathSync(resolved)
    if (visited.has(real)) continue
    const meta = JSON.parse(readFileSync(path.join(real, 'package.json'), 'utf8'))
    const name = meta.name ?? depName
    const version = meta.version ?? 'unknown'
    const license = typeof meta.license === 'string' ? meta.license : JSON.stringify(meta.license ?? 'UNKNOWN')
    let text = readPackageLicenseText(real)
    if (name === 'misans') {
      const readmePath = path.join(real, 'README.md')
      if (existsSync(readmePath)) {
        const readme = readFileSync(readmePath, 'utf8')
        const idx = readme.indexOf('## Copyright (Fonts)')
        if (idx >= 0) {
          text = [text, '--- README.md (Font License Notice) ---\n' + readme.slice(idx).trim()].filter(Boolean).join('\n\n')
        }
      }
    }
    visited.set(real, { name, version, license, text })
    enqueueDeps(real)
  }

  const entries = [...visited.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
  const sections = [
    'Folio — Bundled Third-Party Software & Font Licenses',
    '====================================================',
    '',
    'This file contains the license and copyright notices for third-party libraries and fonts',
    'bundled into the Folio web assets (`web/`) as well as runtime dependencies whose npm packages',
    'do not include a standalone LICENSE file. Server dependency licenses also reside under',
    '`app/node_modules/<package>/`.',
    '',
    'Note on MiSans font: The MiSans font files bundled under `web/assets/` are NOT licensed under',
    'the MIT License. They remain governed by Xiaomi\'s MiSans Font License Agreement (see below).',
    '',
    'Note on `@cordisjs/core` (in `app/node_modules/`):',
    '- `@cordisjs/core`: MIT License (Copyright (c) Cordis / Shigma contributors).',
    '',
    'Note on Codex CLI: This archive bundles only the pure-JS `@agentclientprotocol/codex-acp`',
    'adapter and does NOT bundle `@openai/codex` native binaries. Users install the official',
    'Codex CLI separately (`npm install -g @openai/codex`).',
    '',
  ]
  for (const item of entries) {
    sections.push('================================================================================')
    sections.push(`${item.name}@${item.version}  (${item.license})`)
    sections.push('================================================================================')
    sections.push(item.text || '(No standalone LICENSE/NOTICE file in package; declared license: ' + item.license + ')')
    sections.push('')
  }
  writeFileSync(destFile, sections.join('\n'), 'utf8')
}

function deploy(filter, dest) {
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(path.dirname(dest), { recursive: true })
  // Deploying inside the repo makes pnpm treat the target as part of the workspace and
  // prune the root devDependencies. A directory outside the repo avoids that.
  // --legacy copies real files instead of linking the store, so the folder can move.
  const outside = path.join(tmpdir(), `folio-deploy-${process.pid}-${path.basename(dest)}`)
  rmSync(outside, { recursive: true, force: true })
  try {
    pnpm(['--filter', filter, 'deploy', '--legacy', outside])
    copyResolved(outside, dest)
    flattenStore(dest)
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
}

/** Files under `dir` whose name matches. */
function findFiles(dir, match, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) findFiles(full, match, found)
    else if (match(entry.name)) found.push(full)
  }
  return found
}

/** Copies a tree with every symlink replaced by the real file or directory it points to. A zip extracted by Windows Explorer turns links into text files. */
function copyResolved(from, to, seen = new Set()) {
  const real = realpathSync(from)
  if (seen.has(real)) throw new Error(`symlink cycle at ${from}`)
  mkdirSync(to, { recursive: true })
  seen.add(real)
  for (const entry of readdirSync(from)) {
    const src = path.join(from, entry)
    const dest = path.join(to, entry)
    const stat = statSync(src)
    if (stat.isDirectory()) copyResolved(src, dest, seen)
    else copyFileSync(src, dest)
  }
  seen.delete(real)
}

/**
 * Moves every package of pnpm's virtual store up into `node_modules` and drops the store. With the
 * links resolved, a package no longer finds its siblings inside `.pnpm`. Type-only packages are
 * left out, and version conflicts across flattened packages emit a warning.
 */
function flattenStore(appDir) {
  const modules = path.join(appDir, 'node_modules')
  const store = path.join(modules, '.pnpm')
  const readPkgVersion = dir => {
    try {
      const pkgJson = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
      return typeof pkgJson.version === 'string' ? pkgJson.version : 'unknown'
    } catch {
      return 'unknown'
    }
  }
  const hoist = (inner, name) => {
    if (name.startsWith('@types/') || name === 'undici-types') return
    const src = path.join(inner, name)
    const target = path.join(modules, name)
    if (existsSync(target)) {
      const keptVersion = readPkgVersion(target)
      const skippedVersion = readPkgVersion(src)
      if (keptVersion !== skippedVersion) {
        console.warn(`warning: flattenStore version conflict for ${name}: keeping ${keptVersion}, skipping ${skippedVersion}`)
      }
      return
    }
    mkdirSync(path.dirname(target), { recursive: true })
    cpSync(src, target, { recursive: true })
  }
  for (const entry of readdirSync(store)) {
    const inner = path.join(store, entry, 'node_modules')
    if (entry === 'node_modules' || !existsSync(inner)) continue
    for (const name of readdirSync(inner)) {
      if (name.startsWith('@')) for (const sub of readdirSync(path.join(inner, name))) hoist(inner, `${name}/${sub}`)
      else hoist(inner, name)
    }
  }
  rmSync(store, { recursive: true, force: true })
  rmSync(path.join(modules, '@types'), { recursive: true, force: true })
  for (const entry of findDirs(modules, 'node_modules')) rmSync(entry, { recursive: true, force: true })
}

/** Directories named `name` nested below the top level of `dir`'s packages. */
function findDirs(dir, name) {
  const found = []
  const walk = current => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const full = path.join(current, entry.name)
      if (entry.name === name) found.push(full)
      else walk(full)
    }
  }
  walk(dir)
  return found
}

/** Paths under `dir` that are symlinks. */
function findLinks(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) found.push(full)
    else if (entry.isDirectory()) findLinks(full, found)
  }
  return found
}

// Both starters run check-node.cjs first: an old Node cannot parse start.mjs, so the version
// check inside it would never get to run.
const START_SH = `#!/bin/sh
export FOLIO_CALLER_CWD="$PWD"
# A minimal PATH may not contain dirname, so do not call it.
dir=$0
dir=\${dir%/*}
[ "$dir" = "$0" ] && dir=.
cd "$dir" || exit 1
command -v node >/dev/null 2>&1 || { echo "Node.js not found. Please install Node.js 22.19 or newer from https://nodejs.org/." >&2; exit 1; }
node ./check-node.cjs || exit 1
exec node ./start.mjs "$@"
`

const START_CMD = windowsStartCmd()

const START_MJS = readFileSync(new URL('./launcher.mjs', import.meta.url), 'utf8')

console.log(`building folio ${version}`)
if (process.env.FOLIO_RELEASE_SKIP_BUILD !== '1') pnpm(['-r', 'build'])

/** Removes `@openai/codex` native binaries so release archives stay pure-JS and avoid redistributing third-party native runtimes. */
function pruneBundledCodexBinaries(appDir) {
  const modules = path.join(appDir, 'node_modules')
  rmSync(path.join(modules, '@openai'), { recursive: true, force: true })
  const binDir = path.join(modules, '.bin')
  if (existsSync(binDir)) {
    for (const entry of readdirSync(binDir)) {
      if (entry === 'codex' || entry.startsWith('codex.')) {
        rmSync(path.join(binDir, entry), { force: true })
      }
    }
  }
}

rmSync(stage, { recursive: true, force: true })
deploy('@folio/server', path.join(stage, 'app'))
pruneBundledCodexBinaries(path.join(stage, 'app'))

const forbiddenBinaries = findFiles(path.join(stage, 'app'), name => /\.(?:node|dll|dylib|exe|so(?:\.\d+)*)$/i.test(name))
if (existsSync(path.join(stage, 'app', 'node_modules', '@openai')) || forbiddenBinaries.length > 0) {
  throw new Error(`release archive must not bundle native/@openai binaries:\n${forbiddenBinaries.join('\n')}`)
}

const webDist = path.join(root, 'packages/web/dist')
cpSync(webDist, path.join(stage, 'web'), { recursive: true })

const pluginsSrc = path.join(root, 'plugins')
if (existsSync(pluginsSrc)) {
  const pluginsDest = path.join(stage, 'plugins')
  mkdirSync(pluginsDest, { recursive: true })
  for (const entry of readdirSync(pluginsSrc, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const candidate = path.join(pluginsSrc, entry.name)
    if (!existsSync(path.join(candidate, 'folio-plugin.json'))) continue
    copyResolved(candidate, path.join(pluginsDest, entry.name))
  }
}

writeFileSync(path.join(stage, 'start.mjs'), START_MJS)
writeFileSync(path.join(stage, 'check-node.cjs'), readFileSync(new URL('./check-node.cjs', import.meta.url)))
writeFileSync(path.join(stage, 'start.cmd'), START_CMD)
writeFileSync(path.join(stage, 'start.sh'), START_SH)
chmodSync(path.join(stage, 'start.sh'), 0o755)
copyFileSync(path.join(root, 'LICENSE'), path.join(stage, 'LICENSE'))
copyFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), path.join(stage, 'THIRD_PARTY_NOTICES.md'))
writeThirdPartyLicenses(path.join(stage, 'THIRD_PARTY_LICENSES.txt'))

writeFileSync(
  path.join(stage, 'README.txt'),
  [
    `Folio ${version}`,
    '',
    'Prerequisites: Node.js 22.19 or newer, and ffmpeg (including ffprobe) for video preprocessing.',
    'This archive bundles the pure-JS Codex ACP v2 adapter (@agentclientprotocol/codex-acp) and Antigravity bridge (folio-agy-bridge).',
    'It does NOT bundle native Codex CLI binaries.',
    '- Codex mode (default): install the official Codex CLI (`npm install -g @openai/codex`) and run `codex login` before starting.',
    '- Antigravity mode (experimental): install the official `agy` CLI, run `agy acp --login`, and launch with `--driver agy` or switch in Settings.',
    '',
    'Start:',
    '  Windows: double-click start.cmd',
    '  macOS / Linux: run ./start.sh in a terminal',
    'Default address: http://127.0.0.1:18787/ (if occupied, pass --port <n> or set FOLIO_PORT=<n>).',
    'Close the terminal window or press Ctrl+C to stop.',
    '',
    'See LICENSE, THIRD_PARTY_NOTICES.md, and THIRD_PARTY_LICENSES.txt for licensing details.',
    '',
  ].join('\n'),
)

const links = findLinks(stage)
if (links.length > 0) throw new Error(`the release folder has symlinks; Windows would extract them as text files:\n${links.join('\n')}`)
const producedArchives = []
const tgz = path.join(releaseDir, `${archiveBase}.tar.gz`)
rmSync(tgz, { force: true })
run('tar', ['-czf', tgz, '-C', releaseDir, 'folio'])
producedArchives.push(tgz)
console.log(`release archive: ${tgz}`)

const requireZip = process.env.CI === 'true' || process.env.FOLIO_RELEASE_REQUIRE_ZIP === '1'
const zip = path.join(releaseDir, `${archiveBase}.zip`)
rmSync(zip, { force: true })
if (process.platform === 'win32') {
  const escPs = s => s.replaceAll("'", "''")
  run('powershell', ['-NoProfile', '-Command', `Compress-Archive -Path '${escPs(stage)}' -DestinationPath '${escPs(zip)}'`])
  producedArchives.push(zip)
  console.log(`release archive: ${zip}`)
} else {
  try {
    run('zip', ['-qry', zip, 'folio'], { cwd: releaseDir })
    producedArchives.push(zip)
    console.log(`release archive: ${zip}`)
  } catch (error) {
    if (requireZip) {
      throw new Error(`failed to create required release zip archive ${zip}: ${error instanceof Error ? error.message : String(error)}`)
    }
    console.log('zip is not installed; only the .tar.gz was written')
  }
}

const checksumLines = producedArchives.map(archivePath => {
  const digest = createHash('sha256').update(readFileSync(archivePath)).digest('hex')
  return `${digest}  ${path.basename(archivePath)}`
})
const sumsFile = path.join(releaseDir, 'SHA256SUMS.txt')
writeFileSync(sumsFile, checksumLines.join('\n') + '\n', 'utf8')
console.log(`release checksums: ${sumsFile}`)
