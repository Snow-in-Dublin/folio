import { enabledFeatures } from '@folio/protocol'
import type { AcpProtocolVersion, AgentCapabilitiesLike, BackendStatus, WbMethodName, WbParams, WbResult } from '@folio/protocol'
import { AcpV2Client } from './acp-v2-client.ts'
import type { AcpClientHooks, AcpV2Hooks } from './acp-v2-client.ts'
import type { AgentDriverRegistry } from './agent-driver.ts'
import { BackendProcess } from './backend-process.ts'
import type { BackendExit, BackendProcessOptions } from './backend-process.ts'
import { BackendUnavailableError } from '../app/errors.ts'
import type { BackendState } from '../gateway.ts'

function redactCommand(command: string, args: readonly string[]): string {
  const secretKeyRe = /(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/i
  const out: string[] = [command]
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    out.push(arg)
    if (arg === '--setenv' && i + 2 < args.length) {
      const key = args[i + 1]!
      const val = args[i + 2]!
      out.push(key, secretKeyRe.test(key) ? '[REDACTED]' : val)
      i += 2
    }
  }
  return out.join(' ')
}

/** Transport surface of `AcpV2Client` for `_folio/*` calls. */
export interface AcpWbTransport {
  readonly capabilities: AgentCapabilitiesLike | null
  wb<M extends WbMethodName>(method: M, params: WbParams<M>, signal?: AbortSignal): Promise<WbResult<M>>
}

export interface AiBackendLaunchSpec {
  command: string
  args: readonly string[]
  env?: Record<string, string | undefined>
  envAllowlist?: readonly string[]
  cwd?: string
  driverId?: string
  preferredProtocol?: AcpProtocolVersion | 'auto'
  strictV2?: boolean
}

export interface AiBackendOptions extends BackendProcessOptions {
  hooks: AcpClientHooks | AcpV2Hooks
  clientInfo?: { name: string; version: string }
  /** Preferred ACP protocol version: `2` (default for production drivers), `1`, or `'auto'` (explicit tests only). */
  protocolVersion?: AcpProtocolVersion | 'auto'
  /** Optional pluggable driver id recorded in backend state. */
  driverId?: string
  /** Optional pluggable driver registry. */
  drivers?: AgentDriverRegistry
  /** The backend must answer `initialize` within this time. Default 30 s. */
  initializeTimeoutMs?: number
  /**
   * Re-read on every start, including `restart()`. The command, driver, and environment
   * returned here replace the ones from construction for that launch.
   */
  resolveLaunch?: () => Promise<AiBackendLaunchSpec>
  /** Runs after a successful `initialize` (role sync, for example). A throw here crashes the start. */
  onReady?: (client: AcpWbTransport) => Promise<void>
}

const describeExit = (exit: BackendExit): string =>
  exit.signal !== null ? `backend was killed by ${exit.signal}` : `backend exited with code ${exit.code}`

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms).unref())

function formatStartupError(driverId: string | undefined, error: unknown): { message: string; authRequired?: boolean } {
  const raw = error instanceof Error ? error.message : String(error)
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT' || /ENOENT/i.test(raw)) {
    if (driverId === 'agy') return { message: '未找到官方 agy 命令。请先安装 Antigravity CLI 并加入 PATH，或在设置中指定 agy 路径。' }
    return { message: `找不到 Agent 启动命令：${raw}` }
  }
  if (/-32000|Authentication required|unauthorized|not logged in/i.test(raw)) {
    const hint = driverId === 'agy' ? '请在终端运行 `agy acp --login` 或按官方方式登录后重试。' : '请在终端运行 `codex login` 或配置官方凭据后重试。'
    return { message: `Agent 尚未登录或登录已过期。${hint}`, authRequired: true }
  }
  if (/429|RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(raw)) {
    return { message: `Agent 配额不足或触发限流：${raw}` }
  }
  if (/incompatible ACP protocol version|downgrade/i.test(raw)) {
    return { message: `协议版本不匹配（Folio 仅接受 ACP v2）：${raw}` }
  }
  if (/"path":\s*\[\s*"(?:info|protocolVersion|capabilities)"\s*\]/.test(raw)) {
    return { message: '协议版本不匹配：后端未返回合法的 ACP v2 握手（可能是 ACP v1 后端），已停止连接。' }
  }
  return { message: `could not start the backend: ${raw}` }
}

/**
 * The AI backend as the rest of the server sees it: a process plus an ACP v1/v2
 * client plus a status.
 *
 * Status: `stopped` -> `starting` -> `running`; `crashed` when it cannot start,
 * fails `initialize`, or goes away unexpectedly. Nothing restarts it behind the
 * user's back: `restart()` is explicit (the status bar offers it, §3.6).
 * Lifecycle calls are serialized.
 */
export class AiBackend {
  readonly #process: BackendProcess
  readonly #hooks: AcpV2Hooks
  readonly #options: AiBackendOptions
  readonly #listeners = new Set<(state: BackendState) => void>()
  #clientV2: AcpV2Client | undefined
  readonly #protocolVersion: AcpProtocolVersion = 2
  #activeDriverId: string | undefined
  #authRequired = false
  #status: BackendStatus = 'stopped'
  #error: string | undefined
  #generation = 0
  #starts = 0
  #queue: Promise<unknown> = Promise.resolve()

  constructor(options: AiBackendOptions) {
    this.#options = options
    this.#hooks = options.hooks
    this.#activeDriverId = options.driverId
    this.#process = new BackendProcess(options)
    this.#process.on('exit', exit => {
      if (!exit.requested) this.#crash(this.#generation, describeExit(exit))
    })
  }

  // ───────────────────────── state ─────────────────────────

  get protocolVersion(): AcpProtocolVersion {
    return this.#protocolVersion
  }

  get generation(): number {
    return this.#generation
  }

  state(): BackendState {
    const active = this.#activeTransport()
    const capabilities = this.#status === 'running' ? (active?.capabilities ?? null) : null
    const agentInfo = this.#status === 'running' ? this.#clientV2?.agentInfo : undefined
    const downstreamVersion = this.#status === 'running' ? this.#clientV2?.downstreamVersion : undefined
    const downstreamAgentInfo = this.#status === 'running' ? this.#clientV2?.downstreamAgentInfo : undefined
    const pid = this.#process.pid
    return {
      status: this.#status,
      features: enabledFeatures(capabilities, this.#status),
      capabilities,
      ...(agentInfo === undefined ? {} : { agentInfo }),
      ...(downstreamVersion === undefined ? {} : { downstreamVersion }),
      ...(downstreamAgentInfo === undefined ? {} : { downstreamAgentInfo }),
      ...(this.#authRequired ? { authRequired: true } : {}),
      ...(this.#error === undefined ? {} : { error: this.#error }),
      ...(pid === undefined ? {} : { pid }),
      starts: this.#starts,
      command: redactCommand(this.#options.command, this.#options.args),
      protocolVersion: this.#protocolVersion,
      ...(this.#activeDriverId === undefined ? {} : { driverId: this.#activeDriverId }),
    }
  }

  /** Calls `listener` on every status change. Returns `unsubscribe`. */
  onState(listener: (state: BackendState) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #set(status: BackendStatus, error?: string): void {
    this.#status = status
    this.#error = error
    const state = this.state()
    for (const listener of this.#listeners) {
      try {
        listener(state)
      } catch {
        // a broken listener must not affect the others
      }
    }
  }

  /**
   * Folder the next `start()` runs in. A hot switch sets this before starting;
   * a running process keeps the directory it was launched with.
   */
  setCwd(cwd: string): void {
    this.#options.cwd = cwd
    this.#process.configure({ command: this.#options.command, args: this.#options.args, cwd })
  }

  /** Marks the backend as deliberately off (an untrusted folder). Does not start or stop a process. */
  markUntrusted(): void {
    if (this.#status === 'running' || this.#status === 'starting') return
    this.#error = undefined
    this.#set('untrusted')
  }

  /** A workspace has been published, but its backend lifecycle transition failed. */
  reportLifecycleFailure(): void {
    this.#generation++
    this.#closeClients()
    this.#set('crashed', 'could not transition the AI backend to the current workspace')
  }

  #activeTransport(): AcpWbTransport | undefined {
    return this.#clientV2
  }

  #closeClients(): void {
    const v2 = this.#clientV2
    this.#clientV2 = undefined
    v2?.close()
  }

  #unavailableError(): BackendUnavailableError {
    return new BackendUnavailableError(
      this.#status === 'crashed' ? `AI backend is not available: ${this.#error ?? 'crashed'}` : `AI backend is ${this.#status}`,
    )
  }

  /** Transport for `_folio/*` extension calls over ACP v2. */
  transport(): AcpWbTransport {
    const active = this.#activeTransport()
    if (this.#status !== 'running' || active === undefined) throw this.#unavailableError()
    return active
  }

  /** The ACP v2 client of a running backend; throws `BackendUnavailableError` otherwise. */
  clientV2(): AcpV2Client {
    if (this.#status !== 'running' || this.#clientV2 === undefined) throw this.#unavailableError()
    return this.#clientV2
  }

  /** Recent stderr lines of the backend, oldest first. */
  logs(limit?: number): string[] {
    return this.#process.logs(limit)
  }

  // ───────────────────────── lifecycle ─────────────────────────

  start(): Promise<BackendState> {
    return this.#enqueue(() => this.#start())
  }

  stop(): Promise<BackendState> {
    return this.#enqueue(() => this.#stop())
  }

  restart(): Promise<BackendState> {
    return this.#enqueue(async () => {
      await this.#stop()
      return this.#start()
    })
  }

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task)
    this.#queue = run.catch(() => undefined)
    return run
  }

  async #raceTimeout<T>(task: Promise<T>): Promise<T> {
    const timeoutMs = this.#options.initializeTimeoutMs ?? 30_000
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        task,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer to initialize within ${timeoutMs} ms`)), timeoutMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  async #connectV2(generation: number): Promise<AcpWbTransport> {
    const handle = await this.#process.start()
    const client = AcpV2Client.connect(handle, this.#hooks)
    this.#clientV2 = client
    void client.closed.then(() => this.#onConnectionClosed(generation))
    await this.#raceTimeout(client.initialize(this.#options.clientInfo ?? { name: 'folio', version: '0.0.0' }, { allowDowngrade: false }))
    return client
  }

  async #start(): Promise<BackendState> {
    if (this.#status === 'running') return this.state()
    const generation = ++this.#generation
    this.#starts++
    this.#authRequired = false
    this.#set('starting')

    let launch: AiBackendLaunchSpec | undefined
    try {
      if (this.#options.resolveLaunch !== undefined) {
        launch = await this.#options.resolveLaunch()
        this.#options.command = launch.command
        this.#options.args = launch.args
        this.#options.env = launch.env
        if (launch.cwd !== undefined) this.#options.cwd = launch.cwd
        if (launch.driverId !== undefined) this.#activeDriverId = launch.driverId
        this.#process.configure(launch)
      }

      const active = await this.#connectV2(generation)
      if (this.#options.onReady !== undefined) await this.#options.onReady(active)
    } catch (error) {
      const formatted = formatStartupError(this.#activeDriverId, error)
      this.#authRequired = formatted.authRequired === true
      this.#crash(generation, formatted.message)
      await this.#process.stop()
      return this.state()
    }
    if (generation === this.#generation && this.#status === 'starting') this.#set('running')
    return this.state()
  }

  async #stop(): Promise<BackendState> {
    this.#generation++ // late callbacks of the old process are ignored from here on
    this.#closeClients()
    await this.#process.stop()
    this.#set('stopped')
    return this.state()
  }

  async #onConnectionClosed(generation: number): Promise<void> {
    if (generation !== this.#generation) return
    // The connection ends when stdout does, usually because the process died. Prefer the exit code as the reason.
    const exit = await Promise.race([this.#process.exited, delay(300)])
    this.#crash(generation, exit === undefined ? 'backend closed the connection' : describeExit(exit))
    if (this.#process.running) await this.#process.stop()
  }

  #crash(generation: number, message: string): void {
    if (generation !== this.#generation) return
    if (this.#status !== 'running' && this.#status !== 'starting') return
    this.#closeClients()
    this.#set('crashed', message)
  }
}
