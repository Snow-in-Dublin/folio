import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const PACKAGES = join(import.meta.dirname, '..', '..')
const SERVER_BIN = join(PACKAGES, 'server', 'src', 'bin.ts')
/** `FOLIO_E2E_WEB_ROOT` points at another e2e build, so two checkouts of the UI can be tested side by side. */
const WEB_ROOT = process.env['FOLIO_E2E_WEB_ROOT'] ?? join(PACKAGES, 'web', 'dist-e2e')
const FAKE_BACKEND = join(import.meta.dirname, 'fixtures', 'fake-acp-backend.ts')

function quoteCommandArg(arg: string): string {
  return /[\s"']/.test(arg) ? JSON.stringify(arg) : arg
}

export interface TestServer {
  /** `http://127.0.0.1:<port>/`: the URL the server prints. */
  url: string
  origin: string
  /** The workspace folder on disk. */
  dir: string
  /** Another empty folder next to the workspace, for opening a second one. */
  other: string
  /** Isolated user config directory (`FOLIO_CONFIG_DIR`). */
  configDir: string
  read(path: string): Promise<string>
  write(path: string, content: string): Promise<void>
  stop(options?: { keepFiles?: boolean }): Promise<void>
  killHard(options?: { keepFiles?: boolean }): Promise<void>
}

/**
 * Starts the real server (source checkout, mock AI backend, built web app) on a free port with a
 * temporary workspace, the way `pnpm dev:server` would, and waits for the URL it prints.
 */
export interface StartOptions {
  /** Let the mock backend really write `mock-note.md` when an edit is accepted. */
  applyEdits?: boolean
  /** True when the server should run in unbound Start-page mode. */
  /** Mock `_folio/models/list` returns no models. */
  emptyModels?: boolean
  /** Start mock without `_folio/*` extension to simulate external agents without model listing. */
  noWorkbench?: boolean
  /** Start mock without advertising `session.prompt.image` capability. */
  noImage?: boolean
  /** Extra environment variables passed to the server and mock backend process. */
  env?: Record<string, string>
  /** Reuse existing directories on disk (e.g. restart after stop or SIGKILL). */
  reuse?: { dir: string; other: string; configDir: string }
}

export async function startServer(files: Record<string, string> = {}, options: StartOptions = {}): Promise<TestServer> {
  const ownedBase = options.reuse === undefined ? await mkdtemp(join(tmpdir(), 'wb-e2e-')) : undefined
  const dir = options.reuse?.dir ?? join(ownedBase!, 'workspace')
  const other = options.reuse?.other ?? join(ownedBase!, 'other')
  const configDir = options.reuse?.configDir ?? join(ownedBase!, 'config')
  await mkdir(dir, { recursive: true })
  await mkdir(other, { recursive: true })
  await mkdir(configDir, { recursive: true })
  const write = async (path: string, content: string): Promise<void> => {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }
  for (const [path, content] of Object.entries(files)) await write(path, content)

  const explicitBackend = process.env['FOLIO_E2E_BACKEND_COMMAND']
  const fakeArgs = [
    process.execPath,
    '--conditions=@folio/source',
    FAKE_BACKEND,
    ...(options.applyEdits === true ? ['--apply-edits'] : []),
    ...(options.emptyModels === true ? ['--empty-models'] : []),
    ...(options.noWorkbench === true ? ['--no-workbench'] : []),
    ...(options.noImage === true ? ['--no-image'] : []),
  ]
  const backendCommand = explicitBackend ?? fakeArgs.map(quoteCommandArg).join(' ')
  const backend = ['--backend-command', backendCommand]
  const child: ChildProcess = spawn(
    process.execPath,
    ['--conditions=@folio/source', SERVER_BIN, '--workspace', dir, '--port', '0', '--web-root', WEB_ROOT, ...backend],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...(options.env ?? {}),
        FOLIO_CONFIG_DIR: configDir,
        FOLIO_NATIVE_FOLDER_PICK: 'off',
      },
    },
  )
  let output = ''
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${output}`)), 30_000)
    const onData = (chunk: Buffer): void => {
      output += chunk.toString()
      const match = /^(?:Open in browser:|\s*url:\s+)\s*(http:\/\/127\.0\.0\.1:\d+\/)\r?\n/m.exec(output)
      if (match?.[1] !== undefined) {
        clearTimeout(timer)
        resolve(match[1])
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.once('exit', code => reject(new Error(`server exited early (${code}):\n${output}`)))
  })

  const terminate = async (signal: 'SIGTERM' | 'SIGKILL', keepFiles = false): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(signal)
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
          resolve()
        }, 5000)
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    if (!keepFiles && ownedBase !== undefined) {
      // Windows can briefly retain a handle after the mock backend exits.
      await rm(ownedBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }

  return {
    url,
    origin: new URL(url).origin,
    dir,
    other,
    configDir,
    read: path => readFile(join(dir, path), 'utf8'),
    write,
    stop: opts => terminate('SIGTERM', opts?.keepFiles === true),
    killHard: opts => terminate('SIGKILL', opts?.keepFiles === true),
  }
}
