import { mkdtemp, mkdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { WebSocketServer } from 'ws'
import { FOLIO_METHODS, enabledFeatures } from '@folio/protocol'
import { FOLIO_DIR } from '@folio/shared'
import { Authenticator, generateToken, sessionOwnerKey } from './auth.ts'
import { AiBackend } from '../agent/ai-backend.ts'
import { createDefaultDriverRegistry } from '../agent/agent-driver.ts'
import type { AgentDriverRegistry } from '../agent/agent-driver.ts'
import { buildChildEnv, envAllowlistForDriver } from '../agent/backend-process.ts'
import { HostRuntime } from '../host/index.ts'
import {
  buildBwrapLaunch,
  collectDriverReadOnlyPaths,
  probeIsolation,
  resolveDriverWritableDirs,
  verifyReadOnlyWorkspaceMount,
} from '../agent/isolation.ts'
import type { IsolationProbeResult } from '../agent/isolation.ts'
import { WORKSPACE_PRESET_KINDS, loadPresetEntries, parseSettings, toPresetOverrides, type PresetFile } from '@folio/shared'
import { ContextPackService, LearningService } from '../learning/index.ts'
import type { ContextPackSnippet } from '../learning/index.ts'
import { IsolatedAcpV2LearningRunner } from '../learning/learning-runner.ts'
import { LISTEN_HOST, DEFAULT_PORT } from './config.ts'
import type { ServerConfig } from './config.ts'
import { SettingsStore, userSettingsPath } from '../settings/settings-store.ts'
import type { GatewayResult } from '../gateway.ts'
import { GATEWAY_PATH } from '../gateway.ts'
import { createRequestHandler, guard, upgradeRefusal } from '../transport/http.ts'
import type { HttpDeps } from '../transport/http.ts'
import { createMcpService } from '../mcp/mcp.ts'
import { HistoryStore } from '../workspace/history-store.ts'
import { HistoryService } from '../workspace/history-service.ts'
import { ConversationService, ConversationStore } from '../conversations/service.ts'
import { FileCatalogService } from '../search/catalog.ts'
import { WorkspaceSearchService } from '../search/content.ts'
import { UploadService } from '../uploads/service.ts'
import { NotesService } from '../notes/service.ts'
import { resolveWorkspaceRoot } from '../workspace/workspace-switch.ts'
import { ReaderStateStore } from '../mcp/reader-state.ts'
import { MaterialStore } from '../media/materials.ts'
import { Gateway } from '../transport/ws-gateway.ts'
import { Workspace, WorkspaceError } from '../workspace/workspace.ts'
import { WorkspaceRegistry, samePath, workspacesFile } from '../workspace/workspace-registry.ts'
import { WORKSPACE_STATE_DIR, WorkspaceStateStore, workspaceStateDir } from '../workspace/workspace-state.ts'
import { PluginManager } from '../plugins/manager.ts'
import { userConfigDir } from '../settings/settings-store.ts'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'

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
}

/** Wires workspace, AI backend, auth, HTTP and the WebSocket gateway together. Does not listen until `start()`. */
export async function createWorkbenchServer(config: ServerConfig, options: CreateServerOptions = {}): Promise<WorkbenchServer> {
  const log = options.log ?? ((): void => undefined)
  const launchMode = config.launchMode ?? (config.workspaceRoot !== undefined ? 'explicit' : 'resume')
  const registry = new WorkspaceRegistry({ file: options.workspacesFile ?? workspacesFile() })
  const historyFile = path.join(path.dirname(options.workspacesFile ?? workspacesFile()), 'history.json')
  const historyStore = new HistoryStore({ file: historyFile, registry })
  let gatewayRef: Gateway | undefined
  let backendRef: AiBackend | undefined
  let notesService: NotesService | undefined
  let stopNoteEvents: (() => void) | undefined
  let fileCatalogService: FileCatalogService | undefined
  let workspaceSearchService: WorkspaceSearchService | undefined
  let uploadService: UploadService | undefined
  let stopUploadEvents: (() => void) | undefined
  const conversationsDir = path.join(path.dirname(options.workspacesFile ?? workspacesFile()), 'conversations')
  const conversationStore = new ConversationStore({ configDir: path.dirname(conversationsDir) })
  const conversationService = new ConversationService({ store: conversationStore })
  const stopConvEvents = conversationService.onChanged((rev, _wsId) => gatewayRef?.broadcastConversationChanged(rev))
  const historyService = new HistoryService({
    store: historyStore,
    registry,
    getActiveWorkspaceId: () => (isUnbound ? undefined : gatewayRef?.stamp.workspaceId),
    broadcastChanged: rev => gatewayRef?.broadcastHistoryChanged(rev),
  })

  // Resolve initial workspace root:
  // - explicit: use config.workspaceRoot directly (existing CLI/dev/test behavior)
  // - resume: try lastActiveId from history.json if user startup.mode !== 'home' (NEVER auto-trusts!)
  // - home: true unbound startup (ZERO dummy folder created, ZERO agent started)
  let initialRoot = config.workspaceRoot
  let initialTrust = config.trustInitialWorkspace !== false
  let isUnbound = false
  let unboundReason: string | undefined
  let placeholderDir: string | undefined

  if (initialRoot !== undefined) {
    if (config.createWorkspace === true) await mkdir(initialRoot, { recursive: true })
  } else if (launchMode === 'resume') {
    let startupMode: 'resume' | 'home' | undefined
    let defaultTrust = false
    try {
      const rawUserSettings = await readFile(options.userSettingsFile ?? userSettingsPath(), 'utf8')
      const parsed = parseSettings(rawUserSettings).settings
      startupMode = parsed.startup?.mode
      defaultTrust = parsed.workspace?.defaultTrust === true
    } catch {
      startupMode = undefined
    }
    if (startupMode === 'home') {
      isUnbound = true
      unboundReason = '已设为启动时显示开始页'
    } else {
      const last = await historyStore.getLastActiveWorkspace()
      if (last !== undefined) {
        try {
          const st = await stat(last.canonicalPath)
          if (st.isDirectory()) {
            initialRoot = await resolveWorkspaceRoot(last.canonicalPath)
            const recorded = await registry.read().catch(() => undefined)
            initialTrust = (recorded !== undefined && registry.isTrusted(recorded.data, initialRoot)) || defaultTrust
          } else {
            isUnbound = true
            unboundReason = `上次工作区不可用：${last.canonicalPath}`
          }
        } catch {
          isUnbound = true
          unboundReason = `上次工作区不可访问：${last.canonicalPath}`
        }
      } else {
        isUnbound = true
      }
    }
  } else {
    isUnbound = true
  }

  // Keep an internal empty scratch anchor ONLY for Coordinator construction while unbound.
  // Never exposed to browser, never registered in history, never trusted, never starts Agent.
  if (isUnbound) {
    placeholderDir = await mkdtemp(path.join(tmpdir(), 'folio-unbound-'))
    initialRoot = placeholderDir
    initialTrust = false
  }

  const workspace = await Workspace.open(initialRoot!)
  const materials = MaterialStore.for(workspace)
  const auth = new Authenticator(config.token)
  const host = new HostRuntime()
  const drivers = createDefaultDriverRegistry()
  const reader = new ReaderStateStore()
  let binding = { workspace, materials }
  let isolationState: IsolationProbeResult | undefined
  let cachedEffectiveSettings: Awaited<ReturnType<SettingsStore['view']>>['effective'] | undefined
  let verifiedWorkspaceRoot: string | undefined
  const sandboxBaseDir = path.join(path.dirname(options.userSettingsFile ?? workspacesFile()), 'agent-sandbox-home')

  const wrapLaunchIfIsolated = async (
    driverId: string,
    command: string,
    args: readonly string[],
    env: Record<string, string | undefined>,
    envAllowlist: readonly string[] | undefined,
    extraWritable: readonly string[] = [],
  ): Promise<{ command: string; args: readonly string[]; env: Record<string, string | undefined>; isolated: boolean }> => {
    const canIsolate =
      isolationState?.supported === true &&
      (driverId === 'codex' || driverId === 'agy') &&
      command !== '/usr/bin/bwrap'
    if (!canIsolate) {
      if (isolationState !== undefined) {
        isolationState = { ...isolationState, active: false }
      }
      return { command, args, env, isolated: false }
    }
    const wsRoot = binding.workspace.root
    const childEnv = buildChildEnv(process.env, env, envAllowlist ?? envAllowlistForDriver(driverId))
    const { writableHomeDir, extraWritableDirs } = resolveDriverWritableDirs(driverId, sandboxBaseDir, wsRoot, childEnv)
    const allExtra = [...extraWritableDirs, ...extraWritable.filter(d => path.resolve(d) !== wsRoot)]
    const wrapped = buildBwrapLaunch({
      command,
      args,
      workspaceRoot: wsRoot,
      writableHomeDir,
      extraWritableDirs: allExtra,
      readOnlyPaths: collectDriverReadOnlyPaths(command, args, childEnv),
      env: childEnv,
      cwd: wsRoot,
    })
    let verified = isolationState?.verified === true && verifiedWorkspaceRoot === wsRoot
    let verifyReason = isolationState?.verifyReason
    if (verifiedWorkspaceRoot !== wsRoot) {
      const check = await verifyReadOnlyWorkspaceMount(wsRoot, writableHomeDir)
      verified = check.verified
      verifyReason = check.reason
      verifiedWorkspaceRoot = wsRoot
    }
    isolationState = {
      ...isolationState!,
      active: wrapped.isolated,
      verified,
      ...(verifyReason === undefined ? {} : { verifyReason }),
    }
    return { command: wrapped.command, args: wrapped.args, env: childEnv, isolated: true }
  }

  const mcp = createMcpService({
    token: generateToken(),
    workspace,
    reader,
    materials,
    current: () => binding,
    expectedScope: () => {
      if (gatewayRef === undefined) return undefined
      return { ...gatewayRef.stamp, ...(backendRef === undefined ? {} : { generation: backendRef.generation }) }
    },
    reviews: () => gatewayRef?.reviews,
    requireSessionHeader: true,
    getPluginTools: () => pluginManagerRef?.listMcpTools() ?? [],
  })

  const fallback = { command: 'codex', args: [] as string[] }
  const settings = new SettingsStore({
    workspace,
    ...(options.userSettingsFile === undefined ? {} : { userFile: options.userSettingsFile }),
    ...(config.backend === undefined ? {} : { cli: { command: config.backend.command, args: config.backend.args } }),
    ...(config.driverId === undefined ? {} : { cliDriver: config.driverId }),
    ...(config.agyPath === undefined ? {} : { cliAgyPath: config.agyPath }),
    fallback,
  })

  const resolveDriverLaunch = async () => {
    const launch = await settings.launch()
    const view = await settings.view()
    cachedEffectiveSettings = view.effective
    settings.noteApplied(launch.applied)
    if (launch.explicitCommand !== undefined) {
      const driverId = config.driverId ?? 'custom'
      const rawEnv = { ...config.backend?.env, ...launch.env }
      const allowlist = driverId === 'codex' || driverId === 'agy' ? envAllowlistForDriver(driverId) : undefined
      const wrapped = await wrapLaunchIfIsolated(driverId, launch.explicitCommand.command, launch.explicitCommand.args, rawEnv, allowlist)
      return {
        command: wrapped.command,
        args: wrapped.args,
        env: wrapped.env,
        envAllowlist: allowlist,
        cwd: binding.workspace.root,
        driverId,
        preferredProtocol: 2 as const,
        strictV2: true,
      }
    }
    const driver = drivers.select(launch.driverId)
    const bridgeStateDir = path.join(
      path.dirname(options.userSettingsFile ?? workspacesFile()),
      'agy-bridge-state',
    )
    const spec = await driver.resolveLaunch({
      cwd: binding.workspace.root,
      env: { ...config.backend?.env, ...launch.env },
      ...(launch.agyPath === undefined ? {} : { agyPath: launch.agyPath }),
      bridgeStateDir,
      preferredProtocol: 2 as const,
    })
    const wrapped = await wrapLaunchIfIsolated(
      spec.driverId,
      spec.command,
      spec.args,
      spec.env ?? {},
      spec.envAllowlist,
      spec.driverId === 'agy' ? [bridgeStateDir] : [],
    )
    return {
      command: wrapped.command,
      args: wrapped.args,
      env: wrapped.env,
      envAllowlist: spec.envAllowlist,
      cwd: spec.cwd ?? binding.workspace.root,
      driverId: spec.driverId,
      preferredProtocol: spec.preferredProtocol,
      strictV2: spec.strictV2 ?? (spec.driverId === 'codex' || spec.driverId === 'agy'),
    }
  }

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
    resolveLaunch: resolveDriverLaunch,
    onReady: async client => {
      if (enabledFeatures(client.capabilities).roles !== true) return
      const view = await settings.view()
      cachedEffectiveSettings = view.effective
      const activeDriverId = backend.state().driverId
      const driverRoles = activeDriverId === undefined ? undefined : view.effective.driverRoles?.[activeDriverId]
      const roles = { ...view.effective.modelRoles, ...driverRoles }
      if (Object.keys(roles).length === 0) return
      try {
        await client.wb(FOLIO_METHODS.rolesSet, { roles })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const listed = Object.entries(roles)
          .map(([role, model]) => `${role}=${model}`)
          .join(', ')
        const scope =
          view.workspace.driverRoles?.[activeDriverId ?? ''] !== undefined || view.workspace.modelRoles !== undefined
            ? 'workspace'
            : 'user'
        log(`model roles rejected (${listed}): ${message}`)
        settings.noteRoleError({ scope, message: `模型角色无法应用（${listed}）：${message}` })
      }
    },
    hooks: {
      sessionUpdate: n => gateway.sessionUpdate(n),
      requestPermission: (p, s) => gateway.requestPermission(p, s),
      completeDelta: d => gateway.completeDelta(d),
      taskProgress: p => gateway.taskProgress(p),
      messageAbandoned: m => gateway.messageAbandoned(m),
    },
  })
  backendRef = backend
  backend.onState(state => log(`backend ${state.status}${state.error === undefined ? '' : `: ${state.error}`}`))

  const loadContextSnippets = async (): Promise<readonly ContextPackSnippet[]> => {
    const snippets: ContextPackSnippet[] = []
    try {
      const listing = await binding.workspace.list('', { recursive: true })
      for (const entry of listing.entries.slice(0, 40)) {
        if (entry.type !== 'file' || !/\.(?:md|markdown)$/i.test(entry.path)) continue
        if (entry.path.startsWith(`${FOLIO_DIR}/`)) continue
        try {
          const file = await binding.workspace.read(entry.path, 'utf8')
          snippets.push({ source: entry.path, text: file.content.slice(0, 1200) })
        } catch {
          // ignore unreadable files
        }
      }
    } catch {
      // ignore listing errors
    }
    return snippets
  }

  const contextPacks = new ContextPackService({
    workspaceId: () => gatewayRef?.stamp.workspaceId ?? binding.workspace.root,
    loadSnippets: loadContextSnippets,
  })
  const learningRunner = new IsolatedAcpV2LearningRunner({
    backend,
    getIsolation: () => isolationState,
    sandboxBaseDir: path.join(sandboxBaseDir, 'tasks'),
    resolveLaunch: async () => {
      const launch = await settings.launch()
      const view = await settings.view()
      cachedEffectiveSettings = view.effective
      if (launch.explicitCommand !== undefined) {
        const driverId = config.driverId ?? 'custom'
        return {
          driverId,
          launch: {
            driverId,
            command: launch.explicitCommand.command,
            args: launch.explicitCommand.args,
            env: { ...config.backend?.env, ...launch.env },
            envAllowlist: driverId === 'codex' || driverId === 'agy' ? envAllowlistForDriver(driverId) : undefined,
            preferredProtocol: 2 as const,
            strictV2: true,
          },
        }
      }
      const driver = drivers.select(launch.driverId)
      const bridgeStateDir = path.join(path.dirname(options.userSettingsFile ?? workspacesFile()), 'agy-bridge-state')
      const spec = await driver.resolveLaunch({
        cwd: binding.workspace.root,
        env: { ...config.backend?.env, ...launch.env },
        ...(launch.agyPath === undefined ? {} : { agyPath: launch.agyPath }),
        bridgeStateDir,
        purpose: 'task',
      })
      return { driverId: spec.driverId, launch: spec }
    },
  })
  let cachedPresetOverrides: ReturnType<typeof toPresetOverrides> = []
  let pluginManagerRef: PluginManager | undefined
  const refreshPresetOverrides = async () => {
    try {
      const pluginFiles = (await pluginManagerRef?.readContributedPresetFiles(WORKSPACE_PRESET_KINDS)) ?? []
      const workspaceFiles = gatewayRef !== undefined && !gatewayRef.trusted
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
    getSettings: () => cachedEffectiveSettings,
    getPresetOverrides: () => cachedPresetOverrides,
    getWorkspaceRoot: () => binding.workspace.root,
    getWorkspaceId: () => gatewayRef?.stamp.workspaceId ?? binding.workspace.root,
    contextPacks,
    loadContextSnippets,
    log,
  })

  let http: Server | undefined
  const port = (): number => (http?.address() as AddressInfo | null)?.port ?? config.port ?? DEFAULT_PORT
  const mountNotesFor = (nextBinding: { workspace: Workspace; materials: MaterialStore }) => {
    stopNoteEvents?.()
    notesService?.close()
    stopUploadEvents?.()
    void uploadService?.dispose().catch(() => undefined)
    fileCatalogService?.dispose()
    if (isUnbound || gatewayRef === undefined) {
      notesService = undefined
      fileCatalogService = undefined
      workspaceSearchService = undefined
      uploadService = undefined
      return
    }
    fileCatalogService = new FileCatalogService(nextBinding.workspace, {
      workspaceId: gatewayRef.stamp.workspaceId,
      materials: nextBinding.materials,
    })
    workspaceSearchService = new WorkspaceSearchService(nextBinding.workspace, {
      catalog: fileCatalogService,
      materials: nextBinding.materials,
    })
    uploadService = new UploadService({
      workspaceRoot: nextBinding.workspace.root,
      getActiveStamp: () => {
        if (gatewayRef === undefined) throw new Error('gateway is not initialized')
        return gatewayRef.stamp
      },
    })
    stopUploadEvents = uploadService.onProgress(item => gatewayRef?.broadcastUploadProgress(item))
    void uploadService.sweepStaging().catch(() => undefined)
    const svc = new NotesService({
      workspace: nextBinding.workspace,
      materials: nextBinding.materials,
      learning,
      reviews: gatewayRef.reviews,
      getGeneration: () => backend.generation,
      runPrompt: async req => {
        const res = await learningRunner.runPrompt(
          {
            purpose: 'task',
            systemPrompt: req.systemPrompt,
            content: [
              { type: 'text', text: req.userText },
              ...(req.images ?? []).map(img => ({ type: 'image' as const, data: img.data, mimeType: img.mimeType })),
            ],
            ...(req.model === undefined ? {} : { model: req.model }),
            ...(req.reasoningEffort === undefined ? {} : { reasoningEffort: req.reasoningEffort as never }),
            disableTools: true,
          },
          req.signal,
        )
        return { text: res.text, ...(req.model === undefined ? {} : { model: req.model }) }
      },
    })
    stopNoteEvents = svc.onJobEvent(job => gatewayRef?.broadcastNoteJob(job))
    notesService = svc
    void svc.recoverTransactions().catch(() => undefined)
  }

  let homeBindInFlight: Promise<GatewayResult<'home/open'>> | undefined
  const pluginConfigDir = options.workspacesFile !== undefined ? path.dirname(options.workspacesFile) : userConfigDir()
  const pluginManager = new PluginManager({
    host,
    configDir: pluginConfigDir,
    builtinDirs: [],
    log,
    getWorkspace: () => ({
      workspace: isUnbound ? undefined : binding.workspace,
      materials: isUnbound ? undefined : binding.materials,
      notes: notesService,
      trusted: !isUnbound && gatewayRef !== undefined && gatewayRef.trusted,
    }),
    getWorkspaceDisabledPlugins: async () => {
      if (isUnbound || gatewayRef === undefined || !gatewayRef.trusted) return []
      const effective = cachedEffectiveSettings ?? (await settings.view().catch(() => undefined))?.effective
      const raw = (effective as Record<string, unknown> | undefined)?.['disabledPlugins']
      return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : []
    },
    onChange: () => {
      void refreshPresetOverrides()
      gatewayRef?.broadcastPluginsChanged(pluginManager.revision)
    },
  })
  pluginManagerRef = pluginManager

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
    notes: () => notesService,
    conversations: conversationService,
    fileCatalog: () => fileCatalogService,
    workspaceSearch: () => workspaceSearchService,
    uploads: () => uploadService,
    plugins: pluginManager,
    isUnbound: () => isUnbound,
    launchMode,
    ...(unboundReason === undefined ? {} : { unboundReason }),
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
    isolation: () => isolationState,
    onSettingsChanged: effective => {
      cachedEffectiveSettings = effective
    },
    registry,
    stateStore: new WorkspaceStateStore({
      dir: options.workspaceStateDir ?? (options.workspacesFile !== undefined ? path.join(path.dirname(options.workspacesFile), WORKSPACE_STATE_DIR) : workspaceStateDir()),
    }),
    trustInitialWorkspace: initialTrust,
    onRebind: next => {
      isUnbound = false
      binding = next
      verifiedWorkspaceRoot = undefined
      contextPacks.invalidate()
      void refreshPresetOverrides()
      mountNotesFor(next)
      void pluginManager.handleWorkspaceChanged().catch(error => log(`plugin workspace change failed: ${String(error)}`))
      void historyService.recordWorkspaceOpened(next.workspace.root).catch(error => log(`history record failed: ${String(error)}`))
    },
  })
  gatewayRef = gateway
  if (!isUnbound) mountNotesFor(binding)
  if (!initialTrust) backend.markUntrusted()
  const deps: HttpDeps = {
    auth,
    get materials() {
      return isUnbound ? undefined : binding.materials
    },
    get uploads() {
      return isUnbound ? undefined : uploadService
    },
    plugins: pluginManager,
    get workspaceRoot() {
      return isUnbound ? undefined : binding.workspace.root
    },
    readStagedNoteImage: digest => notesService?.attachments.readStaged(digest) ?? Promise.resolve(undefined),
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
      server.on('upgrade', (req, socket, head) => {
        const refuse = (status: 401 | 403 | 404): void => {
          socket.end(upgradeRefusal(status))
        }
        socket.on('error', () => undefined)
        const refusal = guard(deps, req)
        if (refusal !== undefined) return refuse(refusal.status)
        const rawUrl = req.url ?? '/'
        if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) return refuse(404)
        let pathname: string
        try {
          pathname = new URL(rawUrl, 'http://localhost').pathname
        } catch {
          return refuse(404)
        }
        if (pathname !== GATEWAY_PATH) return refuse(404)
        wss.handleUpgrade(req, socket, head, ws => {
          const ownerKey = sessionOwnerKey(req)
          gateway.handleConnection(ws, ownerKey)
        })
      })
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        // Loopback only: never 0.0.0.0, never ::.
        server.listen({ host: LISTEN_HOST, port: config.port ?? DEFAULT_PORT }, resolve)
      })
      server.on('error', error => log(`http server error: ${error.message}`))
      // Probe OS-level read-only isolation once at startup before starting any agent subprocess.
      isolationState = await probeIsolation()
      void pluginManager.start().catch(error => log(`plugin start failed: ${String(error)}`))
      if (!isUnbound) {
        await refreshPresetOverrides()
        await historyService.recordWorkspaceOpened(binding.workspace.root).catch(error => log(`history record failed on start: ${String(error)}`))
        // The AI backend starts in the background: a missing or broken backend must not stop Folio.
        // An untrusted initial folder does not start it.
        if (initialTrust) void backend.start().catch(error => log(`backend start failed: ${String(error)}`))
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
        stopUploadEvents?.()
        await uploadService?.dispose()
        fileCatalogService?.dispose()
        await pluginManager.dispose()
        stopNoteEvents?.()
        await notesService?.flush()
        notesService?.close()
        gateway.close()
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
        await backend.stop()
        await host.stop()
        binding.workspace.close()
        MaterialStore.release(binding.workspace)
        if (placeholderDir !== undefined) {
          await rm(placeholderDir, { recursive: true, force: true }).catch(() => undefined)
        }
      })()
      return stopPromise
    },
  }
}
