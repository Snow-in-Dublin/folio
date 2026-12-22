import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export interface IsolationProbeResult {
  readonly supported: boolean
  readonly backend: 'bwrap' | 'none'
  readonly reason?: string
  /** True only when the live backend process was actually wrapped with `buildBwrapLaunch`. */
  readonly active?: boolean
  /** True only when a write-block sentinel inside `buildBwrapLaunch` confirmed EROFS/ENOENT. */
  readonly verified?: boolean
  readonly verifyReason?: string
}

export interface IsolationLaunchOptions {
  readonly command: string
  readonly args: readonly string[]
  /** Workspace root mounted read-only so the agent cannot directly mutate original files. Omit to hide workspace completely. */
  readonly workspaceRoot?: string
  /** Dedicated writable scratch/home directory for the agent runtime. */
  readonly writableHomeDir: string
  /** Optional read-only directories needed to execute the driver (e.g. node install, codex-acp, agy). */
  readonly readOnlyPaths?: readonly string[]
  /** Environment variables intended for the sandbox. Callers must pass this via `spawn(..., { env })`; `bwrap` intentionally omits `--clearenv`/`--setenv` so secret values never appear in `/proc/<pid>/cmdline`. */
  readonly env: Record<string, string | undefined>
  /** Disable network inside the sandbox (for offline sentinel / local fixture verification). */
  readonly disableNetwork?: boolean
  /** Optional working directory inside the sandbox. Defaults to `workspaceRoot ?? writableHomeDir`. */
  readonly cwd?: string
  /** Optional extra writable directory (e.g. bridge persistent index dir or narrow driver auth dir). Must NOT overlap workspaceRoot. */
  readonly extraWritableDirs?: readonly string[]
}

export interface WrappedLaunch {
  readonly command: string
  readonly args: string[]
  readonly isolated: boolean
}

function realDirExists(p: string): boolean {
  try {
    return existsSync(p)
  } catch {
    return false
  }
}

function isRealDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

function canonicalOrResolve(target: string): string {
  const resolved = path.resolve(target)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

function isSameOrInside(child: string, parent: string): boolean {
  const rel = path.relative(canonicalOrResolve(parent), canonicalOrResolve(child))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

function isLexicallySameOrInside(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

/**
 * Collects minimal read-only runtime directories needed to execute a Node/CLI driver inside `bwrap`
 * without mounting the entire user home directory or overlapping read-only mounts.
 */
export function collectDriverReadOnlyPaths(
  command: string,
  args: readonly string[],
  env?: Record<string, string | undefined>,
): string[] {
  const candidates = new Set<string>()
  const home = path.resolve(homedir())
  const addAncestor = (target: string, levelsUp = 0) => {
    if (!path.isAbsolute(target)) return
    let dir = isRealDirectory(target) ? target : path.dirname(target)
    for (let i = 0; i < levelsUp; i += 1) {
      const parent = path.dirname(dir)
      if (parent === dir || parent === '/') break
      dir = parent
    }
    const resolved = path.resolve(dir)
    if (
      resolved === '/' ||
      resolved === home ||
      isLexicallySameOrInside(resolved, '/usr') ||
      isLexicallySameOrInside(resolved, '/etc')
    ) {
      return
    }
    if (isRealDirectory(resolved)) {
      candidates.add(resolved)
    }
  }
  const addPathTarget = (target: string) => {
    if (!target.startsWith('/') || target.startsWith('/proc/') || target.startsWith('/dev/')) return
    const targets = [target]
    const real = canonicalOrResolve(target)
    if (real !== target) targets.push(real)
    for (const candidate of targets) {
      const nmIdx = candidate.indexOf('/node_modules/')
      if (nmIdx > 0) addAncestor(candidate.slice(0, nmIdx), 0)
      else addAncestor(candidate, 0)
    }
  }
  addAncestor(command, 1)
  for (const arg of args) addPathTarget(arg)
  if (typeof env?.['CODEX_PATH'] === 'string' && env['CODEX_PATH'] !== '') {
    addPathTarget(env['CODEX_PATH'])
  }

  // Prune any directory already covered by a shallower read-only ancestor so bwrap never
  // attempts nested --ro-bind mounts over an already read-only mount point.
  const sorted = [...candidates].sort((a, b) => a.length - b.length || a.localeCompare(b))
  const out: string[] = []
  for (const dir of sorted) {
    if (out.some(parent => isLexicallySameOrInside(dir, parent))) continue
    out.push(dir)
  }
  return out
}

/**
 * Resolves narrow writable directories for a driver process outside the workspace root.
 * Never binds the entire user home directory.
 */
export function resolveDriverWritableDirs(
  driverId: string,
  sandboxBaseDir: string,
  workspaceRoot: string | undefined,
  env: Record<string, string | undefined>,
): { writableHomeDir: string; extraWritableDirs: string[] } {
  const writableHomeDir = path.join(path.resolve(sandboxBaseDir), driverId)
  mkdirSync(writableHomeDir, { recursive: true, mode: 0o700 })
  const extraWritableDirs: string[] = []
  const realHome = env['HOME'] ?? homedir()
  const addNarrow = (candidate: string | undefined) => {
    if (candidate === undefined || candidate.trim() === '') return
    const resolved = path.resolve(candidate)
    if (!realDirExists(resolved)) return
    if (workspaceRoot !== undefined && (isSameOrInside(resolved, workspaceRoot) || isSameOrInside(workspaceRoot, resolved))) return
    if (resolved === path.resolve(realHome) || resolved === '/' || resolved === path.resolve(writableHomeDir)) return
    if (!extraWritableDirs.includes(resolved)) extraWritableDirs.push(resolved)
  }
  if (driverId === 'codex') {
    addNarrow(env['CODEX_HOME'] ?? path.join(realHome, '.codex'))
  } else if (driverId === 'agy') {
    addNarrow(path.join(realHome, '.config', 'agy'))
    addNarrow(path.join(realHome, '.gemini'))
  }
  return { writableHomeDir, extraWritableDirs }
}

/**
 * Probes whether OS-level read-only filesystem isolation (`bwrap` on Linux) is
 * actually usable in this environment. Never assumes presence of binary == working sandbox.
 */
export function probeIsolation(platform: NodeJS.Platform = process.platform): Promise<IsolationProbeResult> {
  if (platform !== 'linux') {
    return Promise.resolve({
      supported: false,
      backend: 'none',
      active: false,
      verified: false,
      reason: `当前平台（${platform}）尚未实现经实测的 OS 级只读沙箱包装`,
    })
  }
  const bwrap = '/usr/bin/bwrap'
  if (!realDirExists(bwrap)) {
    return Promise.resolve({
      supported: false,
      backend: 'none',
      active: false,
      verified: false,
      reason: '未找到 /usr/bin/bwrap，无法启用 Linux OS 级只读隔离',
    })
  }
  return new Promise<IsolationProbeResult>(resolve => {
    const args = [
      '--die-with-parent',
      '--unshare-pid',
      '--ro-bind',
      '/usr',
      '/usr',
      '--symlink',
      'usr/bin',
      '/bin',
      '--symlink',
      'usr/lib',
      '/lib',
      ...(realDirExists('/lib64') ? ['--symlink', 'usr/lib64', '/lib64'] : []),
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--tmpfs',
      '/tmp',
      '/bin/true',
    ]
    execFile(
      bwrap,
      args,
      { timeout: 3000 },
      error => {
        if (error === null) resolve({ supported: true, backend: 'bwrap', active: false, verified: false })
        else {
          resolve({
            supported: false,
            backend: 'none',
            active: false,
            verified: false,
            reason: `bwrap 沙箱在当前运行环境不可用（${error.message.trim().slice(0, 160)}）`,
          })
        }
      },
    )
  })
}

/**
 * Verifies at runtime via the exact `buildBwrapLaunch` wrapper that writes inside `workspaceRoot`
 * fail with `EROFS` (read-only mount) while writes inside `writableHomeDir` succeed.
 */
export function verifyReadOnlyWorkspaceMount(
  workspaceRoot: string,
  writableHomeDir: string,
): Promise<{ verified: boolean; reason?: string }> {
  const ws = path.resolve(workspaceRoot)
  const home = path.resolve(writableHomeDir)
  const sentinelWs = path.join(ws, `.folio-ro-probe-${process.pid}`)
  const sentinelHome = path.join(home, `.folio-rw-probe-${process.pid}`)
  const script = [
    'const fs = require("node:fs");',
    `let wsBlocked = false;`,
    `try { fs.writeFileSync(${JSON.stringify(sentinelWs)}, "x"); } catch (e) { wsBlocked = e && (e.code === "EROFS" || e.code === "EACCES" || e.code === "ENOENT"); }`,
    `let homeOk = false;`,
    `try { fs.writeFileSync(${JSON.stringify(sentinelHome)}, "ok"); fs.unlinkSync(${JSON.stringify(sentinelHome)}); homeOk = true; } catch { homeOk = false; }`,
    'if (!wsBlocked || !homeOk) { console.error(JSON.stringify({ wsBlocked, homeOk })); process.exit(2); }',
  ].join(' ')
  const probeEnv: Record<string, string> = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: home }
  let wrapped: WrappedLaunch
  try {
    wrapped = buildBwrapLaunch({
      command: process.execPath,
      args: ['-e', script],
      workspaceRoot: ws,
      writableHomeDir: home,
      readOnlyPaths: collectDriverReadOnlyPaths(process.execPath, []),
      env: probeEnv,
      disableNetwork: true,
    })
  } catch (error) {
    return Promise.resolve({ verified: false, reason: error instanceof Error ? error.message : String(error) })
  }
  return new Promise(resolve => {
    execFile(wrapped.command, wrapped.args, { timeout: 5000, env: probeEnv }, error => {
      if (error === null) resolve({ verified: true })
      else resolve({ verified: false, reason: `只读挂载校验未通过：${error.message.trim().slice(0, 160)}` })
    })
  })
}

/**
 * Wraps a command launch in Linux `bwrap` with:
 *  - workspace root mounted **read-only** (`--ro-bind`), or omitted completely when undefined (background tasks),
 *  - only `writableHomeDir` (and optional `extraWritableDirs` outside the workspace) writable,
 *  - inherits the parent's allowlisted `spawn(..., { env })` directly (no `--clearenv` / `--setenv` so secret env values never appear in `/proc/<pid>/cmdline`),
 *  - `--die-with-parent` to prevent orphan processes.
 *
 * Throws if a writable dir overlaps `workspaceRoot` so isolation cannot be accidentally weakened.
 */
export function buildBwrapLaunch(options: IsolationLaunchOptions): WrappedLaunch {
  const ws = options.workspaceRoot !== undefined ? path.resolve(options.workspaceRoot) : undefined
  const home = path.resolve(options.writableHomeDir)
  if (ws !== undefined && (isSameOrInside(home, ws) || isSameOrInside(ws, home))) {
    throw new Error('isolation error: writableHomeDir must not overlap workspaceRoot')
  }
  const extraWritable = (options.extraWritableDirs ?? []).map(d => path.resolve(d))
  if (ws !== undefined) {
    for (const dir of extraWritable) {
      if (isSameOrInside(dir, ws) || isSameOrInside(ws, dir)) {
        throw new Error(`isolation error: writable directory ${dir} must not overlap workspaceRoot`)
      }
    }
  }

  const args: string[] = [
    '--die-with-parent',
    ...(options.disableNetwork === true ? ['--unshare-all'] : ['--unshare-pid', '--unshare-ipc', '--unshare-uts']),
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/lib',
    '/lib',
  ]
  if (realDirExists('/lib64')) args.push('--symlink', 'usr/lib64', '/lib64')
  args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp')
  for (const etcFile of ['/etc/passwd', '/etc/group', '/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf']) {
    if (realDirExists(etcFile)) args.push('--ro-bind', etcFile, etcFile)
  }
  if (realDirExists('/etc/ssl')) args.push('--ro-bind', '/etc/ssl', '/etc/ssl')

  // Mount caller-supplied executable/runtime paths read-only (deduplicated & non-overlapping).
  const mountedRo: string[] = ['/usr', '/etc/ssl']
  const sortedRo = [...new Set((options.readOnlyPaths ?? []).map(p => path.resolve(p)))].sort(
    (a, b) => a.length - b.length || a.localeCompare(b),
  )
  for (const resolved of sortedRo) {
    if (!realDirExists(resolved)) continue
    if (mountedRo.some(parent => isLexicallySameOrInside(resolved, parent))) continue
    mountedRo.push(resolved)
    args.push('--ro-bind', resolved, resolved)
  }

  // Dedicated writable home & optional state directories.
  args.push('--bind', home, home)
  for (const dir of extraWritable) {
    args.push('--bind', dir, dir)
  }

  // Workspace is ALWAYS mounted read-only (and layered AFTER writable dirs) when provided.
  if (ws !== undefined) {
    args.push('--ro-bind', ws, ws)
  }

  args.push('--chdir', path.resolve(options.cwd ?? ws ?? home), '--', options.command, ...options.args)
  return { command: '/usr/bin/bwrap', args, isolated: true }
}
