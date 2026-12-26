import { rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { WebSocketServer } from 'ws'
import { enabledFeatures } from '@folio/protocol'
import { WORKSPACE_PRESET_KINDS, loadPresetEntries, toPresetOverrides } from '@folio/shared'
import type { PresetFile, Settings } from '@folio/shared'
import { createDefaultDriverRegistry } from '../agent/agent-driver.ts'
import type { AgentDriverRegistry } from '../agent/agent-driver.ts'
import { AiBackend } from '../agent/ai-backend.ts'
import { DriverLauncher } from '../agent/driver-launch.ts'
import { probeIsolation } from '../agent/isolation.ts'
import { sendModelRoles } from '../agent/role-sync.ts'
import { ConversationService, ConversationStore } from '../conversations/service.ts'
import type { GatewayResult } from '../gateway.ts'
import { HostRuntime } from '../host/index.ts'
import { ContextPackService, LearningService } from '../learning/index.ts'
import { IsolatedAcpV2LearningRunner } from '../learning/learning-runner.ts'
import { loadWorkspaceSnippets } from '../learning/workspace-snippets.ts'
import { createMcpService } from '../mcp/mcp.ts'
import { ReaderStateStore } from '../mcp/reader-state.ts'
import { MaterialStore } from '../media/materials.ts'
import { PREPROCESS_QUEUES_DIR, PreprocessQueueStore } from '../media/preprocess-queue-store.ts'
import { PluginManager } from '../plugins/manager.ts'
import { SettingsStore, userSettingsPath } from '../settings/settings-store.ts'
import { createRequestHandler } from '../transport/http.ts'
import type { HttpDeps } from '../transport/http.ts'
import { createUpgradeHandler } from '../transport/upgrade.ts'
import { Gateway } from '../transport/ws-gateway.ts'
import { HistoryService } from '../workspace/history-service.ts'
import { HISTORY_FILE, HistoryStore } from '../workspace/history-store.ts'
import { WorkspaceRegistry, workspacesFile } from '../workspace/workspace-registry.ts'
import { WORKSPACE_STATE_DIR, WorkspaceStateStore } from '../workspace/workspace-state.ts'
import { resolveWorkspaceRoot } from '../workspace/workspace-switch.ts'
import { Workspace, WorkspaceError } from '../workspace/workspace.ts'
import { Authenticator, generateToken } from './auth.ts'
import { DEFAULT_PORT, LISTEN_HOST, defaultBuiltinPluginDirs } from './config.ts'
import type { ServerConfig } from './config.ts'
import { resolveStartupWorkspace } from './startup-workspace.ts'
import { WorkspaceServices } from './workspace-services.ts'

const MAX_WS_PAYLOAD = 32 * 1024 * 1024

export interface RunningServer {
  host: typeof LISTEN_HOST
  /** The address the socket is actually bound to. Always `127.0.0.1`. */
  boundAddress: string
  port: number
  /** `http://127.0.0.1:<port>` */
  origin: string
  /** Internal bearer for programmatic clients only. Never printed or included in the URL. */
  token: string
  /** Local browser entry, without credentials. */
  url: string
}

export interface WorkbenchServer {
  /** The folder being served. Changes when `workspace/open` succeeds. */
  get workspace(): Workspace
  /** True while started in unbound Start-page mode (no workspace bound yet). */
  get unbound(): boolean
  /** The material store of the folder being served. */
  get materials(): MaterialStore
  /** MCP bearer token lives here; it is not a browser credential. */
  readonly mcpToken: string
  readonly backend: AiBackend
  /** Two-layer Cordis host (`rootCtx -> workspaceScope`). */
  readonly host: HostRuntime
  /** Pluggable AI backend driver registry (codex, agy, or custom). */
  readonly drivers: AgentDriverRegistry
  /** The browser gateway. Exposed for tests and embedding; the web app talks to it over the WebSocket. */
  readonly gateway: Gateway
  start(): Promise<RunningServer>
  /** Closes the gateway and HTTP server, stops the AI backend and the file watcher. Safe to call twice. */
  stop(): Promise<void>
}

export interface CreateServerOptions {
  /** Diagnostics sink. Default: silent. */
  log?: (message: string) => void
  /** Overrides the AI backend's stderr/exit grace times (tests). */
  backendTimings?: { stopGraceMs?: number; killGraceMs?: number; initializeTimeoutMs?: number }
  /** User-level `settings.yml`. Default: `userSettingsPath()` (`FOLIO_CONFIG_DIR` or the platform config dir). */
  userSettingsFile?: string
  /** Recent folders and trust. Default: `workspaces.json` next to the user settings file. */
  workspacesFile?: string
  /** Workspace recovery state directory. Default: `workspace-state` beside `workspacesFile` or under `userConfigDir()`. */
  workspaceStateDir?: string
  /** Workspace preprocess queue directory. Default: `preprocess-queues` beside `workspacesFile` or under `userConfigDir()`. */
  preprocessQueueDir?: string
  /** Optional override for built-in plugin directories. Default: auto-discovered `<repo>/plugins/*`. */
  builtinPluginDirs?: readonly string[]
}

/** Wires workspace, AI backend, auth, HTTP and the WebSocket gateway together. Does not listen until `start()`. */
export async function createWorkbenchServer(config: ServerConfig, options: CreateServerOptions = {}): Promise<WorkbenchServer> {
  const log = options.log ?? ((): void => undefined)
  const launchMode = config.launchMode ?? (config.workspaceRoot !== undefined ? 'explicit' : 'resume')
  const userSettingsFile = options.userSettingsFile ?? userSettingsPath()
  const recentFile = options.workspacesFile ?? workspacesFile()
  /** User-scoped data next to `workspaces.json`. */
  const userDataDir = path.dirname(recentFile)

  // Created further down, but referenced by callbacks of what is created before them.
  const late: { gateway?: Gateway; backend?: AiBackend; plugins?: PluginManager; services?: WorkspaceServices } = {}

  const registry = new WorkspaceRegistry({ file: recentFile })
  const historyStore = new HistoryStore({ file: path.join(userDataDir, HISTORY_FILE), registry })
  const conversationService = new ConversationService({ store: new ConversationStore({ configDir: userDataDir }) })
  const stopConvEvents = conversationService.onChanged(rev => late.gateway?.broadcastConversationChanged(rev))

  const startup = await resolveStartupWorkspace(config, launchMode, { userSettingsFile, history: historyStore, registry })
  let isUnbound = startup.unbound
  const historyService = new HistoryService({
    store: historyStore,
    registry,
    getActiveWorkspaceId: () => (isUnbound ? undefined : late.gateway?.stamp.workspaceId),
    broadcastChanged: rev => late.gateway?.broadcastHistoryChanged(rev),
  })

  const workspace = await Workspace.open(startup.root)
  const materials = MaterialStore.for(workspace)
  const auth = new Authenticator(config.token)
  const host = new HostRuntime()
  const drivers = createDefaultDriverRegistry()
  const reader = new ReaderStateStore()
  let binding = { workspace, materials }
  let effectiveSettings: Settings | undefined

  const mcp = createMcpService({
    token: generateToken(),
    workspace,
    reader,
    materials,
    current: () => binding,
    expectedScope: () => {
      if (late.gateway === undefined) return undefined
      return { ...late.gateway.stamp, ...(late.backend === undefined ? {} : { generation: late.backend.generation }) }
    },
    reviews: () => late.gateway?.reviews,
    requireSessionHeader: true,
    getPluginTools: () => late.plugins?.listMcpTools() ?? [],
  })

  const fallback = { command: 'codex', args: [] as string[] }
  const settings = new SettingsStore({
    workspace,
    userFile: userSettingsFile,
    ...(config.backend === undefined ? {} : { cli: { command: config.backend.command, args: config.backend.args } }),
    ...(config.driverId === undefined ? {} : { cliDriver: config.driverId }),
    ...(config.agyPath === undefined ? {} : { cliAgyPath: config.agyPath }),
    fallback,
  })

  const launcher = new DriverLauncher({
    settings,
    drivers,
    ...(config.driverId === undefined ? {} : { driverId: config.driverId }),
    ...(config.backend?.env === undefined ? {} : { env: config.backend.env }),
    stateDir: path.dirname(options.userSettingsFile ?? recentFile),
    workspaceRoot: () => binding.workspace.root,
    onEffectiveSettings: effective => {
      effectiveSettings = effective
    },
  })

  // `gateway` is created right after the backend; the hooks only run once the backend is started.
  const backend: AiBackend = new AiBackend({
    command: fallback.command,
    args: fallback.args,
    cwd: workspace.root,
    drivers,
    ...(config.driverId === undefined ? {} : { driverId: config.driverId }),
    protocolVersion: 2,
    ...(config.backend?.env === undefined ? {} : { env: config.backend.env }),
    ...options.backendTimings,
    resolveLaunch: () => launcher.resolveBackend(),
    onReady: async client => {
      if (enabledFeatures(client.capabilities).roles !== true) return
      const view = await settings.view()
      effectiveSettings = view.effective
      await sendModelRoles(client, backend.state().driverId, view, settings, log)
    },
    hooks: {
      sessionUpdate: n => gateway.sessionUpdate(n),
      requestPermission: (p, s) => gateway.requestPermission(p, s),
      completeDelta: d => gateway.completeDelta(d),
      taskProgress: p => gateway.taskProgress(p),
      messageAbandoned: m => gateway.messageAbandoned(m),
    },
  })
  late.backend = backend
  backend.onState(state => log(`backend ${state.status}${state.error === undefined ? '' : `: ${state.error}`}`))

  const loadContextSnippets = () => loadWorkspaceSnippets(binding.workspace)
  const contextPacks = new ContextPackService({
    workspaceId: () => late.gateway?.stamp.workspaceId ?? binding.workspace.root,
    loadSnippets: loadContextSnippets,
  })
  const learningRunner = new IsolatedAcpV2LearningRunner({
    backend,
    getIsolation: () => launcher.isolation,
    sandboxBaseDir: path.join(launcher.sandboxBaseDir, 'tasks'),
    resolveLaunch: () => launcher.resolveTask(),
  })
  let cachedPresetOverrides: ReturnType<typeof toPresetOverrides> = []
  const refreshPresetOverrides = async () => {
    try {
      const pluginFiles = (await late.plugins?.readContributedPresetFiles(WORKSPACE_PRESET_KINDS)) ?? []
      const workspaceFiles = late.gateway !== undefined && !late.gateway.trusted
        ? []
        : await binding.workspace.readPresetFiles(WORKSPACE_PRESET_KINDS)
      const { entries } = loadPresetEntries([...pluginFiles, ...(workspaceFiles as PresetFile[])])
      cachedPresetOverrides = toPresetOverrides(entries)
    } catch {
      cachedPresetOverrides = []
    }
  }
  const learning = new LearningService({
    getRunner: () => learningRunner,
    getSettings: () => effectiveSettings,
    getPresetOverrides: () => cachedPresetOverrides,
    getWorkspaceRoot: () => binding.workspace.root,
    getWorkspaceId: () => late.gateway?.stamp.workspaceId ?? binding.workspace.root,
    contextPacks,
    loadContextSnippets,
    log,
  })

  const background = new Set<Promise<void>>()
  const track = (work: Promise<unknown>): void => {
    const tracked = work.then(() => undefined, () => undefined).finally(() => {
      background.delete(tracked)
    })
    background.add(tracked)
  }

  let http: Server | undefined
  const port = (): number => (http?.address() as AddressInfo | null)?.port ?? config.port ?? DEFAULT_PORT
  let homeBindInFlight: Promise<GatewayResult<'home/open'>> | undefined
  const pluginManager = new PluginManager({
    host,
    configDir: userDataDir,
    builtinDirs: options.builtinPluginDirs ?? defaultBuiltinPluginDirs(),
    log,
    getWorkspace: () => ({
      workspace: isUnbound ? undefined : binding.workspace,
      materials: isUnbound ? undefined : binding.materials,
      notes: late.services?.notes,
      trusted: !isUnbound && late.gateway !== undefined && late.gateway.trusted,
    }),
    getWorkspaceDisabledPlugins: async () => {
      if (isUnbound || late.gateway === undefined || !late.gateway.trusted) return []
      const effective = effectiveSettings ?? (await settings.view().catch(() => undefined))?.effective
      const raw = (effective as Record<string, unknown> | undefined)?.['disabledPlugins']
      return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : []
    },
    onChange: () => {
      track(refreshPresetOverrides())
      late.gateway?.broadcastPluginsChanged(pluginManager.revision)
    },
  })
  late.plugins = pluginManager

  const gateway = new Gateway({
    workspace,
    backend,
    reader,
    host,
    mcp,
    port,
    log,
    settings,
    materials,
    learning,
    contextPacks,
    history: historyService,
    notes: () => late.services?.notes,
    conversations: conversationService,
    fileCatalog: () => late.services?.fileCatalog,
    workspaceSearch: () => late.services?.search,
    uploads: () => late.services?.uploads,
    plugins: pluginManager,
    isUnbound: () => isUnbound,
    launchMode,
    ...(startup.unboundReason === undefined ? {} : { unboundReason: startup.unboundReason }),
    onHomeOpen: async params => {
      if (homeBindInFlight !== undefined) {
        throw new WorkspaceError('conflict', '正在绑定初始工作区，请稍候')
      }
      if (params.backendInstanceId !== gateway.stamp.backendInstanceId) {
        throw new WorkspaceError('stale_workspace', '服务实例已变化，请刷新页面后重试')
      }
      const run = (async (): Promise<GatewayResult<'home/open'>> => {
        const real = await resolveWorkspaceRoot(params.path)
        const recorded = await registry.read().catch(() => undefined)
        const view = await settings.view().catch(() => undefined)
        const defaultTrust = view?.user.workspace?.defaultTrust === true
        const trusted = (recorded !== undefined && registry.isTrusted(recorded.data, real)) || defaultTrust
        const opened = await gateway.bindInitialFromHome(real, trusted)
        await historyService.recordWorkspaceOpened(real)
        if (trusted) {
          void backend.restart().catch(error => log(`backend start failed after home/open: ${String(error)}`))
        } else {
          backend.markUntrusted()
        }
        gateway.broadcastHello()
        return opened
      })()
      homeBindInFlight = run
      try {
        return await run
      } finally {
        homeBindInFlight = undefined
      }
    },
    isolation: () => launcher.isolation,
    onSettingsChanged: effective => {
      effectiveSettings = effective
    },
    registry,
    stateStore: new WorkspaceStateStore({
      dir: options.workspaceStateDir ?? path.join(userDataDir, WORKSPACE_STATE_DIR),
    }),
    preprocessQueueStore: new PreprocessQueueStore({
      dir: options.preprocessQueueDir ?? path.join(userDataDir, PREPROCESS_QUEUES_DIR),
    }),
    trustInitialWorkspace: startup.trusted,
    onRebind: next => {
      isUnbound = false
      binding = next
      launcher.workspaceChanged()
      contextPacks.invalidate()
      track(refreshPresetOverrides())
      services.mount(next)
      track(pluginManager.handleWorkspaceChanged().catch(error => log(`plugin workspace change failed: ${String(error)}`)))
      track(historyService.recordWorkspaceOpened(next.workspace.root).catch(error => log(`history record failed: ${String(error)}`)))
    },
  })
  late.gateway = gateway
  const services = new WorkspaceServices({ gateway, backend, learning, runner: learningRunner })
  late.services = services
  if (!isUnbound) services.mount(binding)
  if (!startup.trusted) backend.markUntrusted()
  const deps: HttpDeps = {
    auth,
    get materials() {
      return isUnbound ? undefined : binding.materials
    },
    get uploads() {
      return isUnbound ? undefined : services.uploads
    },
    plugins: pluginManager,
    get workspaceRoot() {
      return isUnbound ? undefined : binding.workspace.root
    },
    readStagedNoteImage: digest => services.notes?.attachments.readStaged(digest) ?? Promise.resolve(undefined),
    port,
    ...(config.webRoot === undefined ? {} : { web: { root: config.webRoot } }),
    mcp,
    status: () => {
      const state = backend.state()
      return { ok: true, workspace: isUnbound ? null : binding.workspace.name, unbound: isUnbound, backend: { status: state.status, error: state.error ?? null, features: state.features } }
    },
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD })
  let stopPromise: Promise<void> | undefined

  return {
    get workspace() {
      return binding.workspace
    },
    get unbound() {
      return isUnbound
    },
    get materials() {
      return binding.materials
    },
    mcpToken: mcp.token,
    backend,
    host,
    drivers,
    gateway,

    async start() {
      const server = createServer(createRequestHandler(deps))
      http = server
      server.on('upgrade', createUpgradeHandler(deps, wss, gateway))
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        // Loopback only: never 0.0.0.0, never ::.
        server.listen({ host: LISTEN_HOST, port: config.port ?? DEFAULT_PORT }, resolve)
      })
      server.on('error', error => log(`http server error: ${error.message}`))
      // Probe OS-level read-only isolation once at startup before starting any agent subprocess.
      launcher.setIsolation(await probeIsolation())
      track(pluginManager.start().catch(error => log(`plugin start failed: ${String(error)}`)))
      if (!isUnbound) {
        await refreshPresetOverrides()
        await historyService.recordWorkspaceOpened(binding.workspace.root).catch(error => log(`history record failed on start: ${String(error)}`))
        // The AI backend starts in the background: a missing or broken backend must not stop Folio.
        // An untrusted initial folder does not start it.
        if (startup.trusted) void backend.start().catch(error => log(`backend start failed: ${String(error)}`))
      }
      const bound = server.address() as AddressInfo
      const actualPort = bound.port
      const origin = `http://${LISTEN_HOST}:${actualPort}`
      return { host: LISTEN_HOST, boundAddress: bound.address, port: actualPort, origin, token: auth.token, url: `${origin}/` }
    },

    async stop() {
      if (stopPromise !== undefined) return stopPromise
      stopPromise = (async () => {
        stopConvEvents()
        conversationService.dispose()
        await pluginManager.dispose()
        await services.close()
        gateway.close()
        await gateway.drain()
        await gateway.preprocessClosed
        await mcp.close()
        for (const client of wss.clients) client.terminate()
        wss.close()
        const server = http
        if (server?.listening === true) {
          await new Promise<void>(resolve => {
            server.close(() => resolve())
            server.closeAllConnections()
          })
        }
        // Drain background history/plugin/preset tasks and queued config writes before releasing directories.
        while (background.size > 0) {
          await Promise.allSettled([...background])
        }
        await Promise.allSettled([historyStore.flush(), registry.flush()])
        await backend.stop()
        await host.stop()
        binding.workspace.close()
        MaterialStore.release(binding.workspace)
        if (startup.placeholderDir !== undefined) {
          await rm(startup.placeholderDir, { recursive: true, force: true }).catch(() => undefined)
        }
      })()
      return stopPromise
    },
  }
}
