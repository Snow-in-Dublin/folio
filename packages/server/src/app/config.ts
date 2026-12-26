import { existsSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { parseArgs } from 'node:util'

export const DEFAULT_PORT = 18787
/** The server listens on loopback only. This is not configurable. */
export const LISTEN_HOST = '127.0.0.1'

export interface BackendCommand {
  command: string
  args: string[]
  env?: Record<string, string | undefined>
}

export type LaunchMode = 'explicit' | 'resume' | 'home'

export interface ServerConfig {
  /** Folder shown as the workspace; optional when `launchMode` is `'resume'` or `'home'` (true unbound startup). */
  workspaceRoot?: string
  /** Startup mode: `'explicit'` (CLI/embedded workspace), `'resume'` (try `lastActiveId` else Start page), `'home'` (always Start page). */
  launchMode?: LaunchMode
  /** Create `workspaceRoot` if it does not exist. */
  createWorkspace?: boolean
  /** TCP port on 127.0.0.1. 0 picks a free one. Default 18787. */
  port?: number
  /** How to start the AI backend (explicit command override). */
  backend?: BackendCommand
  /** Optional pluggable backend driver id (`codex` default, or `agy`). */
  driverId?: string
  /** Optional user-installed `agy` binary path for the `agy` driver. */
  agyPath?: string
  /** Internal bearer for programmatic clients. Not used for opening the browser. */
  token?: string
  /**
   * The folder named by `--workspace` is trusted: the user asked for it, the same as a
   * command-line open in VS Code. The launcher's default folder follows this too. Default true.
   */
  trustInitialWorkspace?: boolean
  /**
   * Folder with the built web app (`packages/web/dist`), served at `/` on loopback.
   * Without it `/` shows a placeholder page. `bin.ts` fills in `defaultWebRoot()`.
   */
  webRoot?: string
}

/**
 * `packages/web/dist` of this checkout, next to `packages/server` whether the server runs from
 * `src/` (with `--conditions=@folio/source`) or from `dist/`.
 */
export function defaultWebRoot(): string {
  return fileURLToPath(new URL('../../../web/dist', import.meta.url))
}

/**
 * Discovers shipped built-in plugins containing a `folio-plugin.json`.
 * Checks both the monorepo `<repo>/plugins` directory and the packaged release `<release>/plugins`
 * layout (plus optional `FOLIO_BUILTIN_PLUGINS_DIR` override).
 * Code plugins stay `inactive_untrusted` until the user explicitly trusts & enables them.
 */
export function defaultBuiltinPluginDirs(candidateRoots?: readonly string[]): string[] {
  const envRoot = process.env['FOLIO_BUILTIN_PLUGINS_DIR']?.trim()
  const roots = candidateRoots ?? [
    ...(envRoot ? [path.resolve(envRoot)] : []),
    fileURLToPath(new URL('../../../../plugins', import.meta.url)),
    fileURLToPath(new URL('../../../plugins', import.meta.url)),
  ]
  const pluginsRoot = roots.find(root => existsSync(root))
  if (pluginsRoot === undefined) return []
  try {
    const entries = readdirSync(pluginsRoot, { withFileTypes: true })
    const dirs: string[] = []
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue
      const candidate = path.join(pluginsRoot, ent.name)
      if (existsSync(path.join(candidate, 'folio-plugin.json'))) {
        dirs.push(candidate)
      }
    }
    return dirs.sort()
  } catch {
    return []
  }
}

/** Splits a command line into arguments. Understands single quotes, double quotes and backslash escapes; no shell features. */
export function splitCommandLine(input: string): string[] {
  const out: string[] = []
  let current = ''
  let started = false
  let quote: '"' | "'" | undefined
  for (let i = 0; i < input.length; i++) {
    const c = input[i] as string
    if (quote !== undefined) {
      if (c === quote) quote = undefined
      else if (c === '\\' && quote === '"' && i + 1 < input.length && '"\\'.includes(input[i + 1] as string)) current += input[++i]
      else current += c
    } else if (c === '"' || c === "'") {
      quote = c
      started = true
    } else if (/\s/.test(c)) {
      if (started || current !== '') out.push(current)
      current = ''
      started = false
    } else if (c === '\\' && i + 1 < input.length && /[\s"'\\]/.test(input[i + 1] as string)) {
      current += input[++i]
      started = true
    } else {
      current += c
      started = true
    }
  }
  if (quote !== undefined) throw new Error('unterminated quote in command line')
  if (started || current !== '') out.push(current)
  return out
}

export const USAGE = `Usage: folio-server [--workspace <folder>] [options]

  -w, --workspace <folder>      Workspace folder (env FOLIO_WORKSPACE; omit for Start page)
      --launch-mode <mode>      Startup mode: explicit, resume, or home (env FOLIO_LAUNCH_MODE)
      --create-workspace        Create the folder if it does not exist
  -p, --port <n>                Port on 127.0.0.1, 0 = any free port (env FOLIO_PORT, default ${DEFAULT_PORT})
      --driver <id>             Agent driver: codex (default) or agy (experimental) (env FOLIO_DRIVER)
      --agy-path <path>         Path to user-installed agy binary (env FOLIO_AGY_PATH)
      --backend-command <cmd>   Explicit override command for tests/debugging (env FOLIO_BACKEND_COMMAND)
      --web-root <folder>       Built web app to serve at / (env FOLIO_WEB_ROOT)
                                Default: packages/web/dist
  -h, --help                    Show this help
`

export class ConfigError extends Error {
  override readonly name = 'ConfigError'
}

export interface ParsedCli {
  help: boolean
  config?: ServerConfig
}

/** Builds a `ServerConfig` from command-line arguments and the environment. Throws `ConfigError`. */
export function parseCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): ParsedCli {
  let values: ReturnType<typeof parseArgs>['values']
  try {
    values = parseArgs({
      args: [...argv],
      options: {
        workspace: { type: 'string', short: 'w' },
        'launch-mode': { type: 'string' },
        'create-workspace': { type: 'boolean' },
        port: { type: 'string', short: 'p' },
        driver: { type: 'string' },
        'agy-path': { type: 'string' },
        'backend-command': { type: 'string' },
        'web-root': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
    }).values
  } catch (error) {
    throw new ConfigError((error as Error).message)
  }
  if (values['help'] === true) return { help: true }

  const workspace = (values['workspace'] as string | undefined) ?? env['FOLIO_WORKSPACE']
  const modeText = (values['launch-mode'] as string | undefined) ?? env['FOLIO_LAUNCH_MODE']
  let launchMode: LaunchMode
  if (modeText !== undefined && modeText.trim() !== '') {
    const normalized = modeText.trim()
    if (normalized !== 'explicit' && normalized !== 'resume' && normalized !== 'home') {
      throw new ConfigError(`invalid launch-mode "${normalized}": expected explicit, resume, or home`)
    }
    launchMode = normalized
  } else {
    launchMode = workspace !== undefined && workspace !== '' ? 'explicit' : 'resume'
  }
  if (launchMode === 'explicit' && (workspace === undefined || workspace === '')) {
    throw new ConfigError('a workspace folder is required for launch-mode=explicit (--workspace or FOLIO_WORKSPACE)')
  }

  const portText = (values['port'] as string | undefined) ?? env['FOLIO_PORT']
  let port = DEFAULT_PORT
  if (portText !== undefined) {
    port = /^\d{1,5}$/.test(portText) ? Number(portText) : -1
    if (port < 0 || port > 65535) throw new ConfigError(`invalid port: ${portText}`)
  }

  const driverText = (values['driver'] as string | undefined) ?? env['FOLIO_DRIVER']
  let driverId: string | undefined
  if (driverText !== undefined && driverText.trim() !== '') {
    const normalized = driverText.trim()
    if (normalized !== 'codex' && normalized !== 'agy') {
      throw new ConfigError(`unknown driver "${normalized}": expected codex or agy`)
    }
    driverId = normalized
  }

  const agyPathText = (values['agy-path'] as string | undefined) ?? env['FOLIO_AGY_PATH']
  const agyPath = agyPathText !== undefined && agyPathText.trim() !== '' ? agyPathText.trim() : undefined

  const commandText = (values['backend-command'] as string | undefined) ?? env['FOLIO_BACKEND_COMMAND']
  let backend: BackendCommand | undefined
  if (commandText !== undefined && commandText.trim() !== '') {
    let parts: string[]
    try {
      parts = splitCommandLine(commandText)
    } catch (error) {
      throw new ConfigError(`invalid backend command: ${(error as Error).message}`)
    }
    const [command, ...args] = parts
    if (command === undefined) throw new ConfigError('the backend command is empty')
    backend = { command, args }
  }

  const webRoot = (values['web-root'] as string | undefined) ?? env['FOLIO_WEB_ROOT']

  const root = workspace !== undefined && workspace !== '' ? path.resolve(cwd, workspace) : undefined
  return {
    help: false,
    config: {
      ...(root === undefined ? {} : { workspaceRoot: root }),
      launchMode,
      ...(values['create-workspace'] === true ? { createWorkspace: true } : {}),
      port,
      ...(driverId === undefined ? {} : { driverId }),
      ...(agyPath === undefined ? {} : { agyPath }),
      ...(backend === undefined ? {} : { backend }),
      ...(webRoot === undefined || webRoot === '' ? {} : { webRoot: path.resolve(cwd, webRoot) }),
    },
  }
}
