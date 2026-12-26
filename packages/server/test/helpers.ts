import { mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { get } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { WebSocket } from 'ws'
import type { RawData } from 'ws'
import type { BackendCommand } from '../src/app/config.ts'
import { GATEWAY_PATH, workspaceStampSchema } from '../src/gateway.ts'
import type { BackendState, ClientMessage, GatewayMethod, GatewayParams, ServerMessage, TypedResponse, WorkspaceStamp } from '../src/gateway.ts'
import { createWorkbenchServer } from '../src/app/server.ts'
import type { RunningServer, WorkbenchServer } from '../src/app/server.ts'
import { realTempDir } from './fs-fixtures.ts'

/** A backend command that runs a TypeScript file from this repo under the source condition. */
export function tsBackend(file: string, ...args: string[]): BackendCommand {
  return { command: process.execPath, args: ['--conditions=@folio/source', file, ...args] }
}

export const BROKEN_BACKEND: BackendCommand = { command: join(tmpdir(), 'wb-no-such-command-xyz'), args: [] }

export interface TestServer {
  server: WorkbenchServer
  running: RunningServer
  /** Real path of the workspace folder, as the server reports it. */
  dir: string
  /** A folder next to the workspace, for "outside" fixtures. */
  outside: string
  /** `Cookie` header value of an authenticated browser. */
  cookie: string
  connect(options?: { cookie?: string | null; origin?: string | null; path?: string }): Promise<TestClient>
  stop(): Promise<void>
}

export interface StartOptions {
  backend?: BackendCommand
  /** Reuse a workspace directory instead of creating one. */
  dir?: string
  log?: (message: string) => void
  /** Files to create in the workspace before starting (relative path -> content). */
  files?: Record<string, string>
  token?: string
  /** Folder with a built web app to serve at `/`. */
  webRoot?: string
  backendTimings?: { stopGraceMs?: number; killGraceMs?: number; initializeTimeoutMs?: number }
  /** User-level settings file. Default: a temp file that is removed with the workspace. */
  userSettingsFile?: string
  /** `workspaces.json`. Default: a temp file next to the user settings, never the real config dir. */
  workspacesFile?: string
  /** The folder named at startup is trusted unless this is false. */
  trustInitialWorkspace?: boolean
}

/** Starts a real server on an ephemeral port with a temp workspace. */
export async function startTestServer(options: StartOptions = {}): Promise<TestServer> {
  const base = options.dir === undefined ? await realTempDir('wb-server-') : dirname(options.dir)
  const requested = options.dir ?? join(base, 'workspace')
  const outside = join(base, 'outside')
  await mkdir(requested, { recursive: true })
  await mkdir(outside, { recursive: true })
  const dir = await realpath(requested)
  for (const [rel, content] of Object.entries(options.files ?? {})) {
    await mkdir(dirname(join(dir, rel)), { recursive: true })
    await writeFile(join(dir, rel), content)
  }
  const userSettingsFile = options.userSettingsFile ?? join(base, 'user-settings.yml')
  const workspacesFile = options.workspacesFile ?? join(base, 'workspaces.json')
  const server = await createWorkbenchServer(
    {
      workspaceRoot: dir,
      port: 0,
      backend: options.backend ?? BROKEN_BACKEND,
      ...(options.token === undefined ? {} : { token: options.token }),
      ...(options.webRoot === undefined ? {} : { webRoot: options.webRoot }),
      ...(options.trustInitialWorkspace === undefined ? {} : { trustInitialWorkspace: options.trustInitialWorkspace }),
    },
    {
      backendTimings: { stopGraceMs: 1500, killGraceMs: 1500, ...options.backendTimings },
      userSettingsFile,
      workspacesFile,
      ...(options.log === undefined ? {} : { log: options.log }),
    },
  )
  const running = await server.start()
  const cookie = await openBrowserSession(running)

  const testServer: TestServer = {
    server,
    running,
    dir,
    outside,
    cookie,
    connect: opts => TestClient.connect(running, { cookie, ...opts }),
    stop: async () => {
      await server.stop()
      if (options.dir === undefined) await rm(base, { recursive: true, force: true })
    },
  }
  return testServer
}

export const navigationHeaders = { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'none' }

/** Emulate direct document navigation, including in the missing-build fixture (503). */
export async function openBrowserSession(running: RunningServer): Promise<string> {
  return new Promise((resolve, reject) => {
    get(running.url, { headers: navigationHeaders }, response => {
      response.resume()
      const cookie = response.headers['set-cookie']?.[0]?.split(';')[0]
      if (!cookie || (response.statusCode !== 200 && response.statusCode !== 503)) {
        reject(new Error(`local browser entry failed: ${response.statusCode}`))
      } else resolve(cookie)
    }).on('error', reject)
  })
}

const boundMethods = new Set<GatewayMethod>([
  'fs/create',
  'fs/write',
  'fs/mkdir',
  'fs/delete',
  'fs/rename',
  'workspace/open',
  'workspace/trust',
  'workspace/state/set',
  'preprocess/batch/create',
  'preprocess/queue/control',
])
type WithOptionalStamp<T> = T extends WorkspaceStamp ? Omit<T, keyof WorkspaceStamp> & Partial<WorkspaceStamp> : T
type TestParams<M extends GatewayMethod> = WithOptionalStamp<GatewayParams<M>>

export class TestClient {
  readonly messages: ServerMessage[] = []
  readonly ws: WebSocket
  #waiters: { test: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void }[] = []
  #nextId = 0
  #stamp: WorkspaceStamp | undefined

  get stamp(): WorkspaceStamp {
    if (this.#stamp === undefined) throw new Error('hello has not arrived')
    return this.#stamp
  }

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.on('message', (data: RawData) => {
      const message = JSON.parse(data.toString()) as ServerMessage
      if (message.type === 'hello') this.#stamp = workspaceStampSchema.parse(message)
      this.messages.push(message)
      this.#waiters = this.#waiters.filter(w => {
        if (!w.test(message)) return true
        w.resolve(message)
        return false
      })
    })
  }

  /** Opens a WebSocket. Rejects with the HTTP status when the upgrade is refused. */
  static async connect(
    running: RunningServer,
    options: { cookie?: string | null; origin?: string | null; path?: string; bearer?: string } = {},
  ): Promise<TestClient> {
    const headers: Record<string, string> = {}
    if (options.cookie !== undefined && options.cookie !== null) headers['Cookie'] = options.cookie
    if (options.bearer !== undefined) headers['Authorization'] = `Bearer ${options.bearer}`
    if (options.origin !== null) headers['Origin'] = options.origin ?? running.origin
    const ws = new WebSocket(`ws://${running.host}:${running.port}${options.path ?? GATEWAY_PATH}`, { headers })
    const client = new TestClient(ws)
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('unexpected-response', (_req, res) => {
        res.resume()
        reject(Object.assign(new Error(`upgrade refused: ${res.statusCode}`), { status: res.statusCode }))
      })
      ws.once('error', reject)
    })
    return client
  }

  /** Resolves with the first message (already received or future, from `from` on) that matches. */
  waitFor<T extends ServerMessage = ServerMessage>(test: (m: ServerMessage) => m is T, options?: { from?: number; timeoutMs?: number }): Promise<T>
  waitFor(test: (m: ServerMessage) => boolean, options?: { from?: number; timeoutMs?: number }): Promise<ServerMessage>
  waitFor(test: (m: ServerMessage) => boolean, options: { from?: number; timeoutMs?: number } = {}): Promise<ServerMessage> {
    const existing = this.messages.slice(options.from ?? 0).find(test)
    if (existing !== undefined) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timed out waiting for a message; saw ${JSON.stringify(this.messages.slice(options.from ?? 0).map(m => m.type))}`)),
        options.timeoutMs ?? 10_000,
      )
      this.#waiters.push({
        test,
        resolve: m => {
          clearTimeout(timer)
          resolve(m)
        },
      })
    })
  }

  /** Waits until the backend reports `status` (in `hello` or a later `backend/status`). */
  async waitForBackend(status: BackendState['status'], options?: { from?: number }): Promise<BackendState> {
    const message = await this.waitFor(
      m => (m.type === 'hello' || m.type === 'backend/status') && m.backend.status === status,
      options,
    )
    return (message as { backend: BackendState }).backend
  }

  send(message: ClientMessage | Record<string, unknown>): void {
    this.ws.send(JSON.stringify(message))
  }

  sendRaw(data: string | Buffer): void {
    this.ws.send(data)
  }

  /** Sends a request and waits for its response (ok or error). */
  async request<M extends GatewayMethod>(method: M, params: TestParams<M>, timeoutMs = 10_000): Promise<TypedResponse<M>> {
    // Convenience for legacy fixtures. Wire-validation tests send a raw envelope instead.
    if (boundMethods.has(method) && this.#stamp === undefined) await this.waitFor(isType('hello'))
    const id = `t${++this.#nextId}`
    const pending = this.waitFor(m => m.type === 'response' && m.id === id, { timeoutMs })
    this.send({ type: 'request', id, method, params: boundMethods.has(method) ? { ...this.stamp, ...params } : params })
    return (await pending) as TypedResponse<M>
  }

  /** Like `request`, but throws unless the response is ok. */
  async call<M extends GatewayMethod>(method: M, params: TestParams<M>, timeoutMs?: number): Promise<Extract<TypedResponse<M>, { ok: true }>['result']> {
    const response = await this.request(method, params, timeoutMs)
    if (!response.ok) throw new Error(`${method} failed: ${response.error.code}: ${response.error.message}`)
    return response.result
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return
    await new Promise<void>(resolve => {
      this.ws.once('close', () => resolve())
      this.ws.close()
    })
  }
}

export const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

export function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

export function barrier(): { entered: Promise<void>; pause(): Promise<void>; release(): void } {
  const entered = deferred()
  const resumed = deferred()
  return {
    entered: entered.promise,
    async pause() {
      entered.resolve()
      await resumed.promise
    },
    release: resumed.resolve,
  }
}

/** Text of all `agent_message_chunk`s for a session seen by a client. */
export function chunkText(client: TestClient, sessionId: string, from = 0): string {
  return client.messages
    .slice(from)
    .flatMap(m =>
      m.type === 'session/update' && m.sessionId === sessionId && m.update.sessionUpdate === 'agent_message_chunk' && m.update.content.type === 'text'
        ? [m.update.content.text]
        : [],
    )
    .join('')
}

/** Type guard for `client.waitFor`: `waitFor(isType('permission/request'))`. */
export const isType =
  <T extends ServerMessage['type']>(type: T) =>
  (m: ServerMessage): m is Extract<ServerMessage, { type: T }> =>
    m.type === type
