import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type { Readable, Writable } from 'node:stream'

export interface BackendProcessOptions {
  command: string
  args: readonly string[]
  cwd: string
  /** Merged over the server's allowlisted environment (or full env when `envAllowlist` is omitted). */
  env?: Record<string, string | undefined>
  /** Explicit parent env keys permitted for the child process. */
  envAllowlist?: readonly string[]
  /** Stderr lines kept for `logs()`. Default 500. */
  logLimit?: number
  /** After closing stdin, wait this long for the backend to exit by itself. Default 2000 ms. */
  stopGraceMs?: number
  /** After SIGTERM, wait this long before SIGKILL. Default 2000 ms. */
  killGraceMs?: number
}

export interface BackendExit {
  code: number | null
  signal: NodeJS.Signals | null
  /** True when `stop()` asked for it. */
  requested: boolean
}

export interface ProcessHandle {
  pid: number
  /** Write side of the backend's stdin. */
  stdin: Writable
  /** Read side of the backend's stdout (the protocol stream). */
  stdout: Readable
}

const MAX_LINE = 4000

const BATCH_FILE = /\.(?:cmd|bat)$/i
/** Characters cmd.exe still expands or treats as syntax inside a quoted argument. */
const BATCH_UNSAFE = /["%^&|<>!\r\n]/

const BASE_SAFE_ENV = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'ComSpec',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
] as const

const DRIVER_ENV_ALLOWLIST: Record<string, readonly string[]> = {
  codex: [
    ...BASE_SAFE_ENV,
    'CODEX_HOME',
    'CODEX_PATH',
    'CODEX_CONFIG',
    'INITIAL_AGENT_MODE',
    'MODEL_PROVIDER',
    'NO_BROWSER',
    'CODEX_API_KEY',
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
  ],
  agy: [
    ...BASE_SAFE_ENV,
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_CLOUD_PROJECT',
    'GOOGLE_CLOUD_LOCATION',
    'DISABLE_TELEMETRY',
    'NO_BROWSER',
  ],
}

/** Builds a minimal allowlisted environment for a child driver instead of inheriting the whole server env. */
export function buildChildEnv(
  parentEnv: NodeJS.ProcessEnv,
  overrides: Record<string, string | undefined> | undefined,
  allowlist?: readonly string[],
): Record<string, string | undefined> {
  if (allowlist === undefined) return { ...parentEnv, ...overrides }
  const out: Record<string, string | undefined> = {}
  for (const key of allowlist) {
    if (parentEnv[key] !== undefined) out[key] = parentEnv[key]
  }
  if (overrides !== undefined) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete out[key]
      else out[key] = value
    }
  }
  return out
}

export function envAllowlistForDriver(driverId: string): readonly string[] | undefined {
  return DRIVER_ENV_ALLOWLIST[driverId]
}

/** Redacts bearer tokens, session headers, and common API key patterns before writing to logs. */
export function redactLogLine(line: string): string {
  return line
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/(x-folio-session\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[REDACTED]')
    .replace(/(authorization\s*[:=]\s*["']?)[^"',}]+/gi, '$1[REDACTED]')
    .replace(/((?:OPENAI_API_KEY|CODEX_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|api_key|apiKey)\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, 'sk-[REDACTED]')
}

export interface SpawnPlan {
  command: string
  args: string[]
  windowsVerbatimArguments?: boolean
}

/**
 * How to spawn `command`. A Windows `.cmd` / `.bat` cannot be the process image
 * (`spawn EINVAL`). Run it through `cmd.exe /d /s /c` with every argument quoted.
 * Callers that can see the script inside a cmd-shim should pass that script instead,
 * so the protocol stdin is not attached to cmd.exe.
 */
export function spawnPlan(
  command: string,
  args: readonly string[],
  options: { platform?: NodeJS.Platform; comspec?: string } = {},
): SpawnPlan {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32' || !BATCH_FILE.test(command)) return { command, args: [...args] }
  const parts = [command, ...args]
  if (parts.some(part => BATCH_UNSAFE.test(part))) {
    throw new Error('cannot start a Windows batch file: the path contains " % ^ & | < > !')
  }
  const line = parts.map(part => `"${part}"`).join(' ')
  const comspec = options.comspec ?? process.env['ComSpec']
  const file = comspec !== undefined && comspec !== '' ? comspec : 'cmd.exe'
  return { command: file, args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true }
}

/**
 * Runs the AI backend as a child process.
 *
 *  - `command` and `args` are passed to the OS as given, except a Windows batch file,
 *    which has to run through `cmd.exe` (see `spawnPlan`);
 *  - stdout is the protocol stream and is handed to the caller; stderr is captured
 *    line by line into a ring buffer (`logs()`) and emitted as `log` events;
 *  - `stop()` ends the backend the polite way first: closing its stdin is the shutdown
 *    signal (a backend must exit on EOF), then SIGTERM, then SIGKILL.
 *
 * Events: `log` (line), `exit` (BackendExit).
 */
export class BackendProcess extends EventEmitter<{ log: [string]; exit: [BackendExit] }> {
  readonly #options: Required<Pick<BackendProcessOptions, 'logLimit' | 'stopGraceMs' | 'killGraceMs'>> & BackendProcessOptions
  #child: ChildProcessWithoutNullStreams | undefined
  #closed: Promise<BackendExit> | undefined
  #stopRequested = false
  readonly #log: string[] = []

  constructor(options: BackendProcessOptions) {
    super()
    this.#options = { logLimit: 500, stopGraceMs: 2000, killGraceMs: 2000, ...options }
  }

  get running(): boolean {
    return this.#child !== undefined && this.#child.exitCode === null && this.#child.signalCode === null
  }

  get pid(): number | undefined {
    return this.running ? this.#child?.pid : undefined
  }

  /** Resolves when the current (or last) process has exited and its pipes are closed. */
  get exited(): Promise<BackendExit | undefined> {
    return this.#closed ?? Promise.resolve(undefined)
  }

  /** The most recent stderr lines, oldest first. */
  logs(limit = this.#options.logLimit): string[] {
    return this.#log.slice(-limit)
  }

  /** Replaces the command and environment used by the next `start()`. */
  configure(launch: { command: string; args: readonly string[]; env?: Record<string, string | undefined>; envAllowlist?: readonly string[]; cwd?: string }): void {
    this.#options.command = launch.command
    this.#options.args = launch.args
    this.#options.env = launch.env
    if (launch.envAllowlist !== undefined) this.#options.envAllowlist = launch.envAllowlist
    if (launch.cwd !== undefined) this.#options.cwd = launch.cwd
  }

  /** Spawns the process. Rejects if it cannot be started (for example the command does not exist). */
  async start(): Promise<ProcessHandle> {
    if (this.running) throw new Error('the backend process is already running')
    this.#stopRequested = false
    const { command, args, cwd, env, envAllowlist } = this.#options
    const plan = spawnPlan(command, args)
    const child = spawn(plan.command, plan.args, {
      cwd,
      env: buildChildEnv(process.env, env, envAllowlist),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(plan.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
    })
    // A dead child makes writes fail with EPIPE; that must not crash the server.
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', () => undefined)

    // `close` also follows a failed spawn (ENOENT); that is not an exit of a backend.
    let spawned = false
    this.#closed = new Promise<BackendExit>(resolve => {
      child.once('close', (code, signal) => {
        if (!spawned) return
        this.#flushStderr()
        const exit: BackendExit = { code, signal, requested: this.#stopRequested }
        resolve(exit)
        this.emit('exit', exit)
      })
    })

    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => {
        spawned = true
        resolve()
      })
      child.once('error', reject)
    }).catch(error => {
      this.#child = undefined
      this.#closed = undefined
      throw error
    })
    child.on('error', error => this.#record(`[backend process error] ${error.message}`))

    this.#child = child
    this.#wireStderr(child)
    return { pid: child.pid as number, stdin: child.stdin, stdout: child.stdout }
  }

  /** Stops the backend (stdin EOF, then SIGTERM, then SIGKILL) and resolves once it is gone. */
  async stop(): Promise<BackendExit | undefined> {
    const child = this.#child
    const closed = this.#closed
    if (child === undefined || closed === undefined || !this.running) return closed
    this.#stopRequested = true
    child.stdin.end()
    const exited = (ms: number): Promise<BackendExit | undefined> =>
      Promise.race([closed, new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), ms).unref())])
    let exit = await exited(this.#options.stopGraceMs)
    if (exit === undefined) {
      this.#record('[backend] did not exit after stdin closed; sending SIGTERM')
      child.kill('SIGTERM')
      exit = await exited(this.#options.killGraceMs)
    }
    if (exit === undefined) {
      this.#record('[backend] did not exit after SIGTERM; sending SIGKILL')
      child.kill('SIGKILL')
      exit = await closed
    }
    return exit
  }

  #stderrPending = ''

  #wireStderr(child: ChildProcessWithoutNullStreams): void {
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      this.#stderrPending += chunk
      let newline: number
      while ((newline = this.#stderrPending.indexOf('\n')) >= 0) {
        this.#record(this.#stderrPending.slice(0, newline).replace(/\r$/, ''))
        this.#stderrPending = this.#stderrPending.slice(newline + 1)
      }
      if (this.#stderrPending.length > MAX_LINE) {
        this.#record(this.#stderrPending)
        this.#stderrPending = ''
      }
    })
  }

  #flushStderr(): void {
    if (this.#stderrPending !== '') this.#record(this.#stderrPending)
    this.#stderrPending = ''
  }

  #record(line: string): void {
    if (line === '') return
    const redacted = redactLogLine(line)
    const text = redacted.length > MAX_LINE ? `${redacted.slice(0, MAX_LINE)}…` : redacted
    this.#log.push(text)
    if (this.#log.length > this.#options.logLimit) this.#log.splice(0, this.#log.length - this.#options.logLimit)
    this.emit('log', text)
  }
}
