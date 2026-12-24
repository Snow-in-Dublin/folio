import { AcpV2SessionAdapter } from '../agent/acp-v2-adapter.ts'
import type { AgentSessionPort } from '../agent/session-port.ts'
import { McpBridgeService } from '../mcp/mcp-bridge-service.ts'
import type { RequestPermissionRequest, RequestPermissionResponse, SessionNotification } from '@agentclientprotocol/sdk'
import { WebSocket } from 'ws'
import { DEFAULT_TOOL_POLICY, FOLIO_METHODS, resolveToolAction } from '@folio/protocol'
import { WORKSPACE_PRESET_KINDS, loadPresetEntries, toPresetOverrides, type PresetFile, type Settings } from '@folio/shared'
import type { CompleteDelta, MessageAbandoned, TaskProgress, WbParams, WbResult } from '@folio/protocol'
import type { AcpClientHooks } from '../agent/acp-v2-client.ts'
import type { AiBackend } from '../agent/ai-backend.ts'
import { BackendUnavailableError, UnsupportedError } from '../app/errors.ts'
import type { IsolationProbeResult } from '../agent/isolation.ts'
import type { HistoryService } from '../workspace/history-service.ts'
import type { ConversationService } from '../conversations/service.ts'
import type { FileCatalogService } from '../search/catalog.ts'
import type { WorkspaceSearchService } from '../search/content.ts'
import type { UploadService } from '../uploads/service.ts'
import type { NotesService } from '../notes/service.ts'
import type { PluginManager } from '../plugins/manager.ts'
import type { ContextPackService, LearningPort } from '../learning/index.ts'
import { ReviewService } from '../mcp/review-service.ts'
import { extractSessionModelCatalog } from '../agent/session-config.ts'
import type { SessionModelCatalog } from '../agent/session-config.ts'
import {
  GATEWAY_PROTOCOL_VERSION,
  clientMessageSchema,
  gatewayRequestSchemas,
} from '../gateway.ts'
import type {
  BackendState,
  ClientMessage,
  GatewayError,
  GatewayErrorCode,
  GatewayMethod,
  GatewayParams,
  GatewayResult,
  ServerMessage,
} from '../gateway.ts'
import type { NoteJobSnapshot, UploadStatus } from '@folio/protocol'
import type { McpService } from '../mcp/mcp.ts'
import type { SettingsStore } from '../settings/settings-store.ts'
import { WorkspaceError, type Workspace } from '../workspace/workspace.ts'
import { WorkspaceCoordinator, type CoordinatorOptions } from '../host/workspace-coordinator.ts'
import type { HostRuntime } from '../host/index.ts'
import { MaterialService } from '../media/material-service.ts'
import { PreprocessRoutes } from '../media/preprocess-routes.ts'
import { InvalidParamsError, CancelledError } from './service-routes.ts'
import { toGatewayError } from './gateway-errors.ts'
import type { GatewayConnection } from './routes/types.ts'
import { createNotesAndHistoryRoutes } from './routes/notes-and-history-routes.ts'
import { createConversationSearchUploadRoutes } from './routes/conversation-search-upload-routes.ts'
import { createPluginsAndWorkspaceRoutes } from './routes/plugins-and-workspace-routes.ts'
import { createAiAndReviewRoutes } from './routes/ai-and-review-routes.ts'
export type { WorkspaceBinding } from '../host/workspace-coordinator.ts'
export { UNTRUSTED_TRANSCRIPT } from '../media/material-service.ts'
export { toGatewayError }

/** A request the AI backend cannot serve because the capability is missing. */
export { UnsupportedError }

type StreamingMethod = typeof FOLIO_METHODS.complete | typeof FOLIO_METHODS.task | typeof FOLIO_METHODS.transcribe
type Connection = GatewayConnection

interface PendingPermission {
  readonly sessionId: string
  readonly isMcpTool: boolean
  readonly approvalKey: string
  readonly persistableToolKey?: string
  readonly recipients: Set<Connection>
  readonly options: ReadonlyArray<{ readonly optionId: string; readonly kind: string }>
  readonly optionIds: ReadonlySet<string>
  finish(outcome: 'selected' | 'cancelled', optionId?: string): void
}

interface PermissionToolInfo {
  readonly isMcpTool: boolean
  readonly rawName: string
  readonly mcpServer?: string
  readonly mcpTool?: string
  readonly approvalKey: string
  readonly persistableToolKey?: string
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function parseMcpToolInfo(tc: {
  name?: unknown
  title?: string | null
  rawInput?: unknown
  _meta?: unknown
}): PermissionToolInfo {
  const meta = asRecord(tc._meta)
  const rawInput = asRecord(tc.rawInput)
  const explicitName = nonEmptyString(tc.name)
  const title = nonEmptyString(tc.title)
  const rawName = explicitName ?? (title !== undefined ? (title.split(/\s+/)[0] ?? '') : '')

  let parsedServer: string | undefined
  let parsedTool: string | undefined
  if (rawName.startsWith('mcp__')) {
    const parts = rawName.split('__')
    if (parts.length >= 3 && parts[1] && parts[2]) {
      parsedServer = parts[1]
      parsedTool = parts.slice(2).join('__')
    }
  }
  const mcpServer =
    nonEmptyString(meta?.['mcpServer'])
    ?? nonEmptyString(meta?.['serverName'])
    ?? nonEmptyString(rawInput?.['server'])
    ?? nonEmptyString(rawInput?.['serverName'])
    ?? parsedServer
  const mcpTool =
    nonEmptyString(meta?.['toolName'])
    ?? nonEmptyString(rawInput?.['tool'])
    ?? nonEmptyString(rawInput?.['toolName'])
    ?? parsedTool
    ?? (explicitName?.startsWith('folio_') ? explicitName : undefined)
  const isMcpTool =
    meta?.['is_mcp_tool_approval'] === true
    || meta?.['is_mcp_tool_call'] === true
    || parsedServer !== undefined
    || mcpServer !== undefined
    || explicitName?.startsWith('folio_') === true
    || title === 'Run MCP tool?'
    || title === 'MCP tool call approval'

  const approvalKey = isMcpTool
    ? mcpTool !== undefined
      ? `mcp:${mcpServer ?? 'default'}:${mcpTool}`
      : mcpServer !== undefined
        ? `mcp:${mcpServer}`
        : 'mcp'
    : rawName
  const persistableToolKey = !isMcpTool
    ? undefined
    : mcpTool?.startsWith('folio_')
      ? mcpTool
      : mcpServer !== undefined && mcpTool !== undefined
        ? `mcp__${mcpServer}__${mcpTool}`
        : 'mcp'

  return {
    isMcpTool,
    rawName,
    ...(mcpServer === undefined ? {} : { mcpServer }),
    ...(mcpTool === undefined ? {} : { mcpTool }),
    approvalKey,
    ...(persistableToolKey === undefined ? {} : { persistableToolKey }),
  }
}

function resolvePermissionPolicyAction(policy: Readonly<Record<string, 'allow' | 'ask' | 'deny'>>, info: PermissionToolInfo): 'allow' | 'ask' | 'deny' {
  if (!info.isMcpTool) {
    return info.rawName !== '' ? resolveToolAction(policy, info.rawName) : 'ask'
  }
  if (info.rawName !== '' && Object.hasOwn(policy, info.rawName)) return policy[info.rawName]!
  if (info.mcpTool !== undefined && Object.hasOwn(policy, info.mcpTool)) return policy[info.mcpTool]!
  if (info.mcpTool !== undefined && (info.mcpServer === 'wb' || info.mcpServer === 'folio')) {
    const folioAlias = `mcp__folio__${info.mcpTool}`
    if (Object.hasOwn(policy, folioAlias)) return policy[folioAlias]!
  }
  if (info.mcpServer !== undefined && info.mcpTool !== undefined) {
    const qualified = `mcp__${info.mcpServer}__${info.mcpTool}`
    if (Object.hasOwn(policy, qualified)) return policy[qualified]!
  }
  if (Object.hasOwn(policy, 'mcp')) return policy['mcp']!
  return info.rawName !== '' ? resolveToolAction(policy, info.rawName) : 'ask'
}

function pickAutoAllowOptionId(options: ReadonlyArray<{ readonly optionId: string; readonly kind: string }>): string | undefined {
  return (
    options.find(o => o.kind === 'allow_once')?.optionId
    ?? options.find(o => o.kind === 'allow_always')?.optionId
  )
}

export interface GatewayOptions extends CoordinatorOptions {
  /** The workbench MCP endpoint, handed to backends that speak MCP over HTTP. */
  mcp: McpService
  /** The port the HTTP server is (or will be) listening on. */
  port(): number
  /** Interval of the WebSocket keep-alive ping. Default 30 s. */
  pingIntervalMs?: number
  /** Optional Folio LearningService context-pack service. */
  contextPacks?: ContextPackService
  /** Optional ReviewService for `folio_propose_note_edit` draft proposals. */
  reviews?: ReviewService
  /** Optional host OS isolation probe result reported in backend state. */
  isolation?: () => IsolationProbeResult | undefined
  /** Optional global Start-page HistoryService (local only, never exposed to agents/MCP). */
  history?: HistoryService
  /** Optional lazy getter for the active workspace's NotesService. */
  notes?: () => NotesService | undefined
  /** Optional global ConversationService (R3 per-video conversations). */
  conversations?: ConversationService
  /** Optional active workspace FileCatalogService (R4 @ mentions). */
  fileCatalog?: () => FileCatalogService | undefined
  /** Optional active workspace WorkspaceSearchService (R4 full-text search). */
  workspaceSearch?: () => WorkspaceSearchService | undefined
  /** Optional active workspace UploadService (R5 streaming drop uploads). */
  uploads?: () => UploadService | undefined
  /** Optional user-scoped PluginManager. */
  plugins?: PluginManager
  /** Called by `home/open` when starting in true unbound mode (no workspace bound yet). */
  onHomeOpen?: (params: { backendInstanceId: string; requestId: string; path: string }) => Promise<GatewayResult<'home/open'>>
  /** True when the server started without binding any workspace yet. */
  isUnbound?: () => boolean
  /** Startup launch mode metadata reported in `home/hello`. */
  launchMode?: 'explicit' | 'resume' | 'home'
  unboundReason?: string
  backendInstanceId?: string
  /** Called after `settings/set` updates effective settings so background services see fresh roles immediately. */
  onSettingsChanged?: (effective: Settings) => void
}

const raceAbort = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> => {
  if (signal.aborted) {
    promise.catch(() => undefined)
    return Promise.reject(new CancelledError())
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new CancelledError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

type Handlers = {
  [M in GatewayMethod]: (conn: Connection, params: GatewayParams<M>) => Promise<GatewayResult<M>>
}

const MAX_BUFFERED_BYTES = 64 * 1024 * 1024
const MAX_UNROUTED_UPDATES = 200
const MAX_ABANDONED_IDS = 1000

/**
 * The browser-facing side: one instance serves every WebSocket.
 *
 * It validates each message, routes workspace operations, forwards chat and `_folio/*`
 * calls to the AI backend, and routes what the backend pushes (session updates,
 * permission requests, streamed completions, ...) to the connections that asked for it.
 */
export class Gateway implements AcpClientHooks {
  /** Bearer token of this launch's MCP endpoint. Tests use it to check `session/new`. */
  get mcpToken(): string {
    return this.#bridge.token
  }

  readonly #scope: WorkspaceCoordinator
  readonly #materials: MaterialService
  get workspace(): Workspace {
    return this.#scope.binding.workspace
  }

  get trusted(): boolean {
    return this.#scope.binding.trusted
  }

  get stamp() {
    return this.#scope.stamp
  }

  get host(): HostRuntime {
    return this.#scope.host
  }

  readonly #backend: AiBackend
  readonly #bridge: McpBridgeService
  readonly #sessions: AgentSessionPort
  readonly #settings: SettingsStore | undefined
  readonly #learning: LearningPort | undefined
  readonly #contextPacks: ContextPackService | undefined
  readonly #reviews: ReviewService
  readonly #history: HistoryService | undefined
  readonly #notes: (() => NotesService | undefined) | undefined
  readonly #conversations: ConversationService | undefined
  readonly #fileCatalog: (() => FileCatalogService | undefined) | undefined
  readonly #workspaceSearch: (() => WorkspaceSearchService | undefined) | undefined
  readonly #uploads: (() => UploadService | undefined) | undefined
  readonly #plugins: PluginManager | undefined
  readonly #conversationInFlight = new Map<string, Promise<unknown>>()
  readonly #onHomeOpen: GatewayOptions['onHomeOpen']
  readonly #isUnbound: () => boolean
  readonly #launchMode: 'explicit' | 'resume' | 'home'
  readonly #unboundReason: string | undefined
  readonly #backendInstanceId: string | undefined
  readonly #isolation: (() => IsolationProbeResult | undefined) | undefined
  readonly #onSettingsChanged: ((effective: Settings) => void) | undefined
  readonly #sessionModels = new Map<string, SessionModelCatalog>()
  readonly #stopReviewEvents: () => void
  /** Review proposal service exposed to MCP `folio_propose_note_edit`. */
  get reviews(): ReviewService {
    return this.#reviews
  }
  /** Resolves after `close()` has stopped the pipeline runner. */
  get preprocessClosed(): Promise<void> {
    return this.#scope.preprocessClosed
  }
  readonly #log: (message: string) => void
  readonly #connections = new Set<Connection>()
  /** sessionId -> connections that receive its updates. */
  readonly #subscribers = new Map<string, Set<Connection>>()
  /** Backend-side request id -> who asked, for `_folio/*` streams. */
  readonly #streams = new Map<string, { conn: Connection; clientRequestId: string }>()
  readonly #permissions = new Map<string, PendingPermission>()
  /** Session-scoped MCP approvals remembered when the user selects "Allow for this session". */
  readonly #sessionApprovals = new Map<string, Set<string>>()
  /** Process-wide MCP approvals remembered when the user selects "Always allow" (also persisted to user settings). */
  readonly #alwaysApprovals = new Set<string>()
  readonly #pendingPolicyWrites = new Set<Promise<void>>()
  readonly #handlers: Handlers
  readonly #stopStateEffect: () => void
  readonly #stopPingEffect: () => void
  #nextConnectionId = 0
  #nextPermissionId = 0
  #lastBackendGeneration = 0
  /** While a `session/new` is in flight its first updates may arrive before we know who to send them to. */
  #newSessionsInFlight = 0
  #unrouted: SessionNotification[] = []
  /** Message ids the backend abandoned. Their chunks that are still on the way are dropped. */
  readonly #abandoned = new Set<string>()

  constructor(options: GatewayOptions) {
    this.#backend = options.backend
    this.#learning = options.learning
    this.#contextPacks = options.contextPacks
    this.#isolation = options.isolation
    this.#history = options.history
    this.#notes = options.notes
    this.#conversations = options.conversations
    this.#fileCatalog = options.fileCatalog
    this.#workspaceSearch = options.workspaceSearch
    this.#uploads = options.uploads
    this.#plugins = options.plugins
    this.#onHomeOpen = options.onHomeOpen
    this.#isUnbound = options.isUnbound ?? (() => false)
    this.#launchMode = options.launchMode ?? 'explicit'
    this.#unboundReason = options.unboundReason
    this.#backendInstanceId = options.backendInstanceId
    this.#onSettingsChanged = options.onSettingsChanged
    this.#bridge = new McpBridgeService(options.reader, options.mcp, options.port)
    this.#settings = options.settings
    this.#scope = new WorkspaceCoordinator(options, {
      broadcast: event => this.#broadcast(event),
      beforeSwitch: () => {
        this.#dropFsSubscriptions()
        this.#materials.cancel()
        this.#reviews.invalidateAll('工作区已切换，旧提议已失效')
        this.#contextPacks?.invalidate()
      },
      changed: () => {
        for (const conn of this.#connections) this.#hello(conn)
      },
    })
    this.#reviews = options.reviews ?? new ReviewService(this.#scope)
    this.#stopReviewEvents = this.#reviews.onEvent(({ type, proposal }) => {
      // Note-job proposals are workspace-owned and broadcast to all windows (even when chat is closed).
      if (proposal.owner?.kind === 'note') {
        for (const conn of this.#connections) this.#send(conn, { type: type === 'created' ? 'review/proposal' : 'review/resolved', proposal })
        return
      }
      const subs = this.#subscribers.get(proposal.sessionId)
      if (type === 'created') {
        if (subs === undefined || subs.size === 0) {
          void this.#reviews.decide(proposal.proposalId, 'reject', { currentStamp: this.#scope.stamp }).catch(() => undefined)
          return
        }
        for (const conn of subs) this.#send(conn, { type: 'review/proposal', proposal })
      } else {
        for (const conn of subs ?? this.#connections) this.#send(conn, { type: 'review/resolved', proposal })
      }
    })
    this.#materials = new MaterialService(this.#scope, event => this.#broadcast(event), options.backend, options.learning)
    this.#log = options.log ?? ((): void => undefined)
    this.#sessions = new AcpV2SessionAdapter(
      options.backend,
      this.#scope,
      this.#bridge,
      this.#log,
      options.settings,
      (driverId, configOptions) => this.#recordSessionModels(driverId, configOptions),
      () => this.#plugins?.readContributedPresetFiles(WORKSPACE_PRESET_KINDS) ?? Promise.resolve([]),
      () => this.#plugins?.listMcpTools().map(t => ({ fullName: t.fullName, riskLevel: t.riskLevel })) ?? [],
      () => this.#plugins?.listWidgetTemplates() ?? [],
    )
    this.#handlers = this.#createHandlers()
    this.#lastBackendGeneration = this.#backend.generation
    const unsubscribeState = this.#backend.onState(state => {
      const enriched = this.#enrichBackendState(state)
      this.#broadcast({ type: 'backend/status', backend: enriched })
      if (this.#backend.generation !== this.#lastBackendGeneration) {
        this.#bridge.revokeGeneration(this.#lastBackendGeneration)
        this.#lastBackendGeneration = this.#backend.generation
      }
      if (state.status !== 'running') {
        this.#cancelAllPermissions()
        this.#sessionApprovals.clear()
        this.#reviews.invalidateAll('Agent 后端已停止或重启，旧提议已失效')
      }
    })
    this.#stopStateEffect = this.#scope.host.registerRootEffect(unsubscribeState)
    this.#stopPingEffect = this.#scope.host.setRootInterval(() => this.#ping(), options.pingIntervalMs ?? 30_000)
  }

  #recordSessionModels(driverId: string, configOptions: readonly unknown[]): void {
    const catalog = extractSessionModelCatalog(driverId, configOptions)
    if (catalog.source === 'session') {
      this.#sessionModels.set(driverId, catalog)
      this.#broadcast({ type: 'backend/status', backend: this.#enrichBackendState(this.#backend.state()) })
    }
  }

  #enrichBackendState(state: BackendState): BackendState {
    const isolation = this.#isolation?.()
    const driverId = state.driverId ?? 'codex'
    const sessionModels = this.#sessionModels.get(driverId)
    return {
      ...state,
      ...(isolation === undefined ? {} : { isolation }),
      ...(sessionModels === undefined ? {} : { sessionModels }),
      ...(this.#learning === undefined
        ? {}
        : {
            singleTurnNoToolsVerified: this.#learning.singleTurnNoToolsVerified,
            ...(this.#learning.singleTurnNoToolsReason === undefined ? {} : { singleTurnNoToolsReason: this.#learning.singleTurnNoToolsReason }),
            learningTaskKinds: this.#learning.availableTaskKinds(),
            taskAvailability: this.#learning.taskAvailability(),
          }),
    }
  }

  // ───────────────────────── connections ─────────────────────────

  /** Takes over an authenticated, origin-checked WebSocket. */
  handleConnection(ws: WebSocket, ownerSessionKey = 'local-session'): void {
    const conn: Connection = {
      id: ++this.#nextConnectionId,
      ws,
      ownerSessionKey,
      sessions: new Set(),
      aiRequests: new Map(),
      searchAbort: undefined,
      unsubscribeFs: undefined,
      alive: true,
    }
    this.#connections.add(conn)
    ws.on('pong', () => (conn.alive = true))
    ws.on('message', (data, isBinary) => this.#onMessage(conn, data.toString(), isBinary))
    ws.on('close', () => this.#onClose(conn))
    ws.on('error', error => this.#log(`websocket ${conn.id} error: ${error.message}`))
    this.#hello(conn)
  }

  broadcastHistoryChanged(revision: number): void {
    this.#broadcast({ type: 'history/changed', revision })
  }

  broadcastNoteJob(job: NoteJobSnapshot): void {
    this.#broadcast({ type: 'notes/jobUpdated', ...(this.#isUnbound() ? {} : this.#scope.stamp), job })
  }

  broadcastPluginsChanged(revision: number): void {
    this.#broadcast({ type: 'plugins/changed', revision })
  }

  broadcastConversationChanged(revision: number): void {
    if (this.#isUnbound()) return
    this.#broadcast({ type: 'conversation/changed', ...this.#scope.stamp, revision })
  }

  broadcastUploadProgress(item: UploadStatus): void {
    if (this.#isUnbound()) return
    this.#broadcast({ type: 'uploads/progress', ...this.#scope.stamp, item })
  }

  bindInitialFromHome(real: string, trusted: boolean): Promise<GatewayResult<'workspace/open'>> {
    return this.#scope.bindInitial(real, trusted)
  }

  broadcastHello(): void {
    for (const conn of this.#connections) this.#hello(conn)
  }

  #hello(conn: Connection): void {
    if (this.#isUnbound()) {
      void (this.#history?.store.getSnapshot().then(s => s.revision).catch(() => 0) ?? Promise.resolve(0)).then(revision => {
        this.#send(conn, {
          type: 'home/hello',
          protocol: GATEWAY_PROTOCOL_VERSION,
          backendInstanceId: this.#backendInstanceId ?? this.#scope.stamp.backendInstanceId,
          revision,
          launchMode: this.#launchMode,
          ...(this.#unboundReason === undefined ? {} : { reason: this.#unboundReason }),
          connectionId: conn.id,
        })
      })
      return
    }
    this.#send(conn, {
      type: 'hello',
      protocol: GATEWAY_PROTOCOL_VERSION,
      ...this.#scope.stamp,
      connectionId: conn.id,
      workspace: this.workspace.name,
      workspacePath: this.workspace.root,
      trust: this.#scope.binding.trusted ? 'trusted' : 'untrusted',
      backend: this.#enrichBackendState(this.#backend.state()),
    })
  }

  /** Drops every file-watch subscription. A new `hello` makes each browser subscribe again. */
  #dropFsSubscriptions(): void {
    for (const conn of this.#connections) {
      conn.unsubscribeFs?.()
      conn.unsubscribeFs = undefined
    }
  }

  close(): void {
    this.#stopReviewEvents()
    this.#stopPingEffect()
    this.#stopStateEffect()
    this.#dropFsSubscriptions()
    this.#materials.cancel()
    this.#reviews.invalidateAll('服务器正在关闭，未审批提议已取消')
    this.#scope.close()
    this.#cancelAllPermissions()
    this.#sessionApprovals.clear()
    for (const conn of [...this.#connections]) conn.ws.close(1001, 'server shutting down')
  }

  async drain(): Promise<void> {
    while (this.#pendingPolicyWrites.size > 0) {
      await Promise.allSettled([...this.#pendingPolicyWrites])
    }
  }

  #onClose(conn: Connection): void {
    this.#materials.cancel(conn.id)
    this.#connections.delete(conn)
    conn.unsubscribeFs?.()
    conn.searchAbort?.abort()
    for (const controller of conn.aiRequests.values()) controller.abort()
    for (const sessionId of conn.sessions) {
      const subs = this.#subscribers.get(sessionId)
      subs?.delete(conn)
      if (subs?.size === 0) this.#subscribers.delete(sessionId)
    }
    // A permission request nobody can answer any more is refused, never granted.
    for (const pending of this.#permissions.values()) {
      pending.recipients.delete(conn)
      if (pending.recipients.size === 0) pending.finish('cancelled')
    }
  }

  #ping(): void {
    for (const conn of this.#connections) {
      if (!conn.alive) {
        conn.ws.terminate()
        continue
      }
      conn.alive = false
      conn.ws.ping()
    }
  }

  #send(conn: Connection, message: ServerMessage): void {
    if (conn.ws.readyState !== WebSocket.OPEN) return
    if (conn.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      conn.ws.close(1013, 'too slow')
      return
    }
    conn.ws.send(JSON.stringify(message))
  }

  #broadcast(message: ServerMessage): void {
    for (const conn of this.#connections) this.#send(conn, message)
  }

  // ───────────────────────── incoming messages ─────────────────────────

  #onMessage(conn: Connection, text: string, isBinary: boolean): void {
    const reject = (code: GatewayErrorCode, message: string): void => this.#send(conn, { type: 'error', error: { code, message } })
    if (isBinary) return reject('invalid_message', 'binary messages are not supported')
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      return reject('invalid_message', 'message is not valid JSON')
    }
    const parsed = clientMessageSchema.safeParse(json)
    if (!parsed.success) return reject('invalid_message', 'unknown or malformed message')
    const message = parsed.data as ClientMessage | { type: 'request'; id: string; method: string; params?: unknown }

    switch (message.type) {
      case 'ping':
        return this.#send(conn, { type: 'pong' })
      case 'permission/response':
        return this.#onPermissionResponse(conn, message.requestId, message.optionId)
      case 'session/cancel': {
        if (!conn.sessions.has(message.sessionId)) return reject('invalid_params', 'not subscribed to that session')
        try {
          void this.#sessions.cancel(message.sessionId).catch(() => undefined)
        } catch (error) {
          reject(toGatewayError(error).code, 'AI backend is not running')
        }
        return
      }
      case 'ai/cancel':
        conn.aiRequests.get(message.requestId)?.abort()
        return
      case 'request':
        void this.#onRequest(conn, message.id, message.method, message.params).catch(error => {
          this.#log(`request ${message.method} failed unexpectedly: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
        })
    }
  }

  async #onRequest(conn: Connection, id: string, method: string, params: unknown): Promise<void> {
    const respond = (error: GatewayError): void => this.#send(conn, { type: 'response', id, ok: false, error })
    if (!Object.hasOwn(gatewayRequestSchemas, method)) return respond({ code: 'unknown_method', message: `unknown method: ${method}` })
    const schema = gatewayRequestSchemas[method as GatewayMethod]
    const valid = schema.safeParse(params ?? {})
    if (!valid.success) {
      const issues = valid.error.issues.map(i => `${i.path.map(String).join('.') || '(params)'}: ${i.message}`)
      return respond({ code: 'invalid_params', message: issues.join('; '), data: { issues } })
    }
    try {
      if (this.#isUnbound()) {
        const allowedUnbound =
          method === 'home/open' ||
          method === 'history/list' ||
          method === 'history/update' ||
          method === 'history/recover' ||
          method === 'workspaces/trusted/list' ||
          method === 'workspace/browse' ||
          method === 'workspace/mkdir' ||
          method === 'workspace/createSample' ||
          method === 'workspace/pick' ||
          method === 'workspace/validate' ||
          method === 'workspace/recent' ||
          method === 'workspace/forget' ||
          method === 'workspace/untrust' ||
          method === 'settings/get' ||
          method === 'settings/set' ||
          method === 'backend/status' ||
          method === 'backend/logs' ||
          method === 'plugins/list' ||
          method === 'plugins/installLocal' ||
          method === 'plugins/setEnabled' ||
          method === 'plugins/reload' ||
          method === 'plugins/uninstall' ||
          method === 'plugins/storage/get' ||
          method === 'plugins/storage/set'
        if (!allowedUnbound) {
          throw new WorkspaceError('not_found', '尚未打开工作区')
        }
        if (method === 'settings/set' && (valid.data as { scope?: string }).scope === 'workspace') {
          throw new WorkspaceError('not_found', '尚未打开工作区，不能修改工作区设置')
        }
      }
      const handler = this.#handlers[method as GatewayMethod] as (conn: Connection, params: unknown) => Promise<unknown>
      const result = await handler(conn, valid.data)
      this.#send(conn, { type: 'response', id, ok: true, result })
    } catch (error) {
      const gatewayError = toGatewayError(error)
      if (gatewayError.code === 'internal') {
        const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
        this.#log(`internal error in ${method}: ${detail}`)
      }
      respond(gatewayError)
    }
  }

  // ───────────────────────── request handlers ─────────────────────────

  #createHandlers(): Handlers {
    return {
      ...createNotesAndHistoryRoutes({
        scope: this.#scope,
        isUnbound: this.#isUnbound,
        ...(this.#history === undefined ? {} : { history: this.#history }),
        ...(this.#notes === undefined ? {} : { notes: this.#notes }),
        ...(this.#fileCatalog === undefined ? {} : { fileCatalog: this.#fileCatalog }),
        ...(this.#onHomeOpen === undefined ? {} : { onHomeOpen: this.#onHomeOpen }),
      }),
      ...createConversationSearchUploadRoutes({
        scope: this.#scope,
        backend: this.#backend,
        sessions: this.#sessions,
        ...(this.#conversations === undefined ? {} : { conversations: this.#conversations }),
        ...(this.#fileCatalog === undefined ? {} : { fileCatalog: this.#fileCatalog }),
        ...(this.#workspaceSearch === undefined ? {} : { workspaceSearch: this.#workspaceSearch }),
        ...(this.#uploads === undefined ? {} : { uploads: this.#uploads }),
        conversationInFlight: this.#conversationInFlight,
        subscribers: this.#subscribers,
        hasPendingPermission: conn => [...this.#permissions.values()].some(p => p.recipients.has(conn)),
        subscribe: (conn, sessionId) => this.#subscribe(conn, sessionId),
        unsubscribe: (conn, sessionId) => this.#unsubscribe(conn, sessionId),
        onSessionDeleted: sessionId => {
          this.#bridge.revokeSession(sessionId)
          this.#reviews.invalidateSession(sessionId)
          const subs = this.#subscribers.get(sessionId)
          if (subs !== undefined) {
            for (const c of [...subs]) this.#unsubscribe(c, sessionId)
          }
        },
      }),
      ...createAiAndReviewRoutes({
        backend: this.#backend,
        sessions: this.#sessions,
        bridge: this.#bridge,
        reviews: this.#reviews,
        ...(this.#learning === undefined ? {} : { learning: this.#learning }),
        ...(this.#contextPacks === undefined ? {} : { contextPacks: this.#contextPacks }),
        ...(this.#notes === undefined ? {} : { notes: this.#notes }),
        ...(this.#fileCatalog === undefined ? {} : { fileCatalog: this.#fileCatalog }),
        sessionModels: this.#sessionModels,
        createSession: async (conn, params) => {
          this.#newSessionsInFlight++
          try {
            const response = await this.#sessions.create(params)
            this.#subscribe(conn, response.sessionId)
            for (const update of this.#unrouted.filter(n => n.sessionId === response.sessionId)) this.sessionUpdate(update)
            return response
          } finally {
            if (--this.#newSessionsInFlight === 0) this.#unrouted = []
          }
        },
        subscribe: (conn, sessionId) => this.#subscribe(conn, sessionId),
        unsubscribe: (conn, sessionId) => this.#unsubscribe(conn, sessionId),
        send: (conn, message) => this.#send(conn, message),
        broadcast: message => this.#broadcast(message),
        enrichBackendState: state => this.#enrichBackendState(state),
        workspacePresetOverrides: () => this.#workspacePresetOverrides(),
        requireFeature: (supported, what) => this.#requireFeature(supported, what),
        stream: (conn, method, params) => this.#stream(conn, method, params),
        streamLearningComplete: (conn, params) => this.#streamLearningComplete(conn, params),
        streamLearningTask: (conn, params) => this.#streamLearningTask(conn, params),
        onSessionPrompted: async sessionId => {
          if (this.#isUnbound() || this.#conversations === undefined) return
          const driverId = (this.#backend.state().driverId === 'agy' ? 'agy' : 'codex') as 'codex' | 'agy'
          await this.#conversations.recordSessionPrompted(this.#scope.stamp.workspaceId, sessionId, {
            driverId,
            profileKey: `${driverId}:default`,
            title: '新对话',
          })
        },
        log: message => this.#log(message),
      }),
      ...this.#scope.routes(),
      ...createPluginsAndWorkspaceRoutes({
        scope: this.#scope,
        backend: this.#backend,
        ...(this.#plugins === undefined ? {} : { plugins: this.#plugins }),
        ...(this.#notes === undefined ? {} : { notes: this.#notes }),
        ...(this.#history === undefined ? {} : { history: this.#history }),
        ...(this.#conversations === undefined ? {} : { conversations: this.#conversations }),
        ...(this.#fileCatalog === undefined ? {} : { fileCatalog: this.#fileCatalog }),
        settingsView: mutate => this.#settingsView(mutate),
        onSettingsChanged: effective => {
          this.#alwaysApprovals.clear()
          this.#onSettingsChanged?.(effective)
        },
        pushRoles: roles => this.#pushRoles(roles),
        enrichBackendState: state => this.#enrichBackendState(state),
        send: (conn, message) => this.#send(conn, message),
        log: message => this.#log(message),
      }),
      ...this.#materials.routes(),
      ...new PreprocessRoutes(this.#scope, event => this.#broadcast(event)).routes(),
    } satisfies Handlers
  }

  async #workspacePresetOverrides() {
    const pluginFiles = (await this.#plugins?.readContributedPresetFiles(WORKSPACE_PRESET_KINDS)) ?? []
    const workspaceFiles = this.#scope.binding.trusted
      ? await this.#scope.workspace.readPresetFiles(WORKSPACE_PRESET_KINDS)
      : []
    const { entries, errors } = loadPresetEntries([...pluginFiles, ...(workspaceFiles as PresetFile[])])
    for (const e of errors) this.#log(`ignoring preset ${e.kind}/${e.id}: ${e.message}`)
    return toPresetOverrides(entries)
  }

  async #streamLearningComplete(conn: Connection, params: WbParams<typeof FOLIO_METHODS.complete>): Promise<WbResult<typeof FOLIO_METHODS.complete>> {
    const learning = this.#learning
    if (learning === undefined) throw new UnsupportedError('completion service is not configured')
    const clientRequestId = params.requestId
    if (conn.aiRequests.has(clientRequestId)) throw new InvalidParamsError(`requestId is already in use: ${clientRequestId}`)
    const abort = new AbortController()
    conn.aiRequests.set(clientRequestId, abort)
    try {
      return await learning.complete(
        {
          ...(params.preset === undefined ? {} : { presetId: params.preset }),
          ...(params.presetOverride === undefined ? {} : { presetOverrides: [params.presetOverride] }),
          prefix: params.prefix,
          ...(params.suffix === undefined ? {} : { suffix: params.suffix }),
          ...(params.pack === undefined ? {} : { pack: params.pack }),
          ...(params.candidates === undefined ? {} : { candidates: params.candidates }),
          ...(params.maxTokens === undefined ? {} : { maxTokens: params.maxTokens }),
          ...(params.stop === undefined ? {} : { stop: params.stop }),
          ...(params.model === undefined ? {} : { model: params.model }),
          ...(params.reasoningEffort === undefined ? {} : { reasoningEffort: params.reasoningEffort }),
        },
        abort.signal,
        (index, text) => this.#send(conn, { type: 'complete/delta', requestId: clientRequestId, index, text }),
      )
    } finally {
      conn.aiRequests.delete(clientRequestId)
    }
  }

  async #streamLearningTask(conn: Connection, params: WbParams<typeof FOLIO_METHODS.task>): Promise<WbResult<typeof FOLIO_METHODS.task>> {
    const learning = this.#learning
    if (learning === undefined) throw new UnsupportedError(`task "${params.kind}" is not configured`)
    const clientRequestId = params.requestId
    if (conn.aiRequests.has(clientRequestId)) throw new InvalidParamsError(`requestId is already in use: ${clientRequestId}`)
    const abort = new AbortController()
    conn.aiRequests.set(clientRequestId, abort)
    try {
      const result = await learning.task(
        {
          kind: params.kind,
          ...(params.preset === undefined ? {} : { presetId: params.preset }),
          ...(params.presetOverride === undefined ? {} : { presetOverrides: [params.presetOverride] }),
          input: params.input,
          ...(params.model === undefined ? {} : { model: params.model }),
          ...(params.reasoningEffort === undefined ? {} : { reasoningEffort: params.reasoningEffort }),
          onProgress: p => this.#send(conn, { type: 'task/progress', requestId: clientRequestId, ...p }),
        },
        abort.signal,
      )
      return { output: result.output }
    } finally {
      conn.aiRequests.delete(clientRequestId)
    }
  }

  #requireSettings(): SettingsStore {
    const store = this.#settings
    if (store === undefined) throw new UnsupportedError('this server has no settings store')
    return store
  }

  async #settingsView(op?: (store: SettingsStore) => Promise<GatewayResult<'settings/get'>>): Promise<GatewayResult<'settings/get'>> {
    const store = this.#requireSettings()
    return op === undefined ? store.view() : op(store)
  }

  /** Pushes the effective role map after a settings change. A backend that does not track roles is left alone. */
  async #pushRoles(roles: Settings['modelRoles']): Promise<void> {
    if (roles === undefined || Object.keys(roles).length === 0) return
    if (this.#backend.state().features.roles !== true) return
    await this.#backend.transport().wb(FOLIO_METHODS.rolesSet, { roles })
  }

  #requireFeature(supported: boolean, what: string): void {
    if (!supported) {
      const state = this.#backend.state()
      if (!state.features.aiAvailable) throw new BackendUnavailableError(state.features.notes[0] ?? 'AI backend is not running')
      throw new UnsupportedError(`the AI backend does not support ${what}`)
    }
  }

  /**
   * A `_folio/*` call with streamed notifications. The backend sees a server-unique
   * `requestId`; the browser sees its own back in the events.
   */
  async #stream<M extends StreamingMethod>(conn: Connection, method: M, params: WbParams<M>): Promise<WbResult<M>> {
    const client = this.#backend.transport()
    const clientRequestId = params.requestId
    if (conn.aiRequests.has(clientRequestId)) throw new InvalidParamsError(`requestId is already in use: ${clientRequestId}`)
    const backendRequestId = `c${conn.id}.${clientRequestId}`
    const abort = new AbortController()
    conn.aiRequests.set(clientRequestId, abort)
    this.#streams.set(backendRequestId, { conn, clientRequestId })
    try {
      return await raceAbort(client.wb(method, { ...params, requestId: backendRequestId }, abort.signal), abort.signal)
    } finally {
      conn.aiRequests.delete(clientRequestId)
      this.#streams.delete(backendRequestId)
    }
  }

  // ───────────────────────── sessions ─────────────────────────

  #subscribe(conn: Connection, sessionId: string): void {
    conn.sessions.add(sessionId)
    let subs = this.#subscribers.get(sessionId)
    if (subs === undefined) this.#subscribers.set(sessionId, (subs = new Set()))
    subs.add(conn)
  }

  #unsubscribe(conn: Connection, sessionId: string): void {
    conn.sessions.delete(sessionId)
    const subs = this.#subscribers.get(sessionId)
    subs?.delete(conn)
    if (subs?.size === 0) this.#subscribers.delete(sessionId)
  }

  // ───────────────────────── AcpClientHooks: what the backend pushes ─────────────────────────

  sessionUpdate(notification: SessionNotification): void {
    // The ACP SDK handles different notification methods independently, so a chunk of a
    // message can arrive after the `_folio/message/abandoned` notice for it. Drop those.
    const update = notification.update
    if ((update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') && update.messageId != null && this.#abandoned.has(update.messageId)) return
    const subs = this.#subscribers.get(notification.sessionId)
    if (subs === undefined || subs.size === 0) {
      if (this.#newSessionsInFlight > 0 && this.#unrouted.length < MAX_UNROUTED_UPDATES) this.#unrouted.push(notification)
      return
    }
    for (const conn of subs) {
      this.#send(conn, { type: 'session/update', sessionId: notification.sessionId, update: notification.update })
    }
  }

  messageAbandoned(abandoned: MessageAbandoned): void {
    this.#abandoned.add(abandoned.messageId)
    if (this.#abandoned.size > MAX_ABANDONED_IDS) this.#abandoned.delete(this.#abandoned.values().next().value as string)
    for (const conn of this.#subscribers.get(abandoned.sessionId) ?? []) {
      this.#send(conn, {
        type: 'message/abandoned',
        sessionId: abandoned.sessionId,
        messageId: abandoned.messageId,
        ...(abandoned.reason === undefined ? {} : { reason: abandoned.reason }),
      })
    }
  }

  completeDelta(delta: CompleteDelta): void {
    const stream = this.#streams.get(delta.requestId)
    if (stream === undefined) return
    this.#send(stream.conn, { type: 'complete/delta', requestId: stream.clientRequestId, index: delta.index, text: delta.text })
  }

  taskProgress(progress: TaskProgress): void {
    const stream = this.#streams.get(progress.requestId)
    if (stream === undefined) return
    this.#send(stream.conn, {
      type: 'task/progress',
      requestId: stream.clientRequestId,
      ...(progress.stage === undefined ? {} : { stage: progress.stage }),
      ...(progress.progress === undefined ? {} : { progress: progress.progress }),
      ...(progress.message === undefined ? {} : { message: progress.message }),
    })
  }

  /**
   * `session/request_permission`: auto-allows safe read-only / explicitly allowed tools (including
   * default-allowed MCP tools) and rejects explicitly denied ones per effective policy. File writes,
   * edits, diffs, deletions, shell executions, and tools set to `ask` are forwarded to connected clients.
   */
  async requestPermission(params: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
    const tc = params.toolCall as unknown as {
      name?: unknown
      title?: string | null
      kind?: string | null
      rawInput?: unknown
      _meta?: unknown
      content?: readonly { type?: string }[] | null
    }
    const hasDiff = Array.isArray(tc.content) && tc.content.some(c => c?.type === 'diff')
    const info = parseMcpToolInfo(tc)
    const isMutatingKind = tc.kind === 'edit' || tc.kind === 'delete' || tc.kind === 'move' || tc.kind === 'execute'
    const looksMutating = /(?:^|[_:/.-])(?:write|edit|delete|remove|unlink|rm|bash|shell|exec|terminal|cmd|patch|rename|move|create|apply|commit|push|put|post|update|insert|append|replace|modify)(?:$|[_:/.-])/i.test(
      `${info.rawName} ${typeof tc.title === 'string' ? tc.title : ''}`,
    )

    let policy = DEFAULT_TOOL_POLICY
    if (this.#settings !== undefined) {
      try {
        const view = await this.#settings.view()
        if (view.effective.toolPolicy !== undefined) {
          policy = { ...DEFAULT_TOOL_POLICY, ...view.effective.toolPolicy }
        }
      } catch {
        // Fall back to DEFAULT_TOOL_POLICY safely
      }
    }
    const action = resolvePermissionPolicyAction(policy, info)

    if (action === 'deny') {
      return { outcome: { outcome: 'cancelled' } }
    }
    const sessionApproved = info.isMcpTool && (
      this.#sessionApprovals.get(params.sessionId)?.has(info.approvalKey) === true
      || (info.mcpServer !== undefined && this.#sessionApprovals.get(params.sessionId)?.has(`mcp:${info.mcpServer}`) === true)
    )
    const alwaysApproved = info.isMcpTool && (
      this.#alwaysApprovals.has(info.approvalKey)
      || (info.mcpServer !== undefined && this.#alwaysApprovals.has(`mcp:${info.mcpServer}`))
    )
    const canAutoAllow = info.isMcpTool
      ? !hasDiff && (action === 'allow' || sessionApproved || alwaysApproved)
      : !hasDiff && !isMutatingKind && !looksMutating && action === 'allow'
    if (canAutoAllow) {
      const optionId = pickAutoAllowOptionId(params.options)
      if (optionId !== undefined) {
        return { outcome: { outcome: 'selected', optionId } }
      }
    }

    const recipients = new Set(this.#subscribers.get(params.sessionId) ?? [])
    if (recipients.size === 0 || signal.aborted) return { outcome: { outcome: 'cancelled' } }
    return new Promise<RequestPermissionResponse>(resolve => {
      const requestId = `perm-${++this.#nextPermissionId}`
      const pending: PendingPermission = {
        sessionId: params.sessionId,
        isMcpTool: info.isMcpTool,
        approvalKey: info.approvalKey,
        ...(info.persistableToolKey === undefined ? {} : { persistableToolKey: info.persistableToolKey }),
        recipients,
        options: params.options.map(o => ({ optionId: o.optionId, kind: o.kind })),
        optionIds: new Set(params.options.map(o => o.optionId)),
        finish: (outcome, optionId) => {
          if (!this.#permissions.delete(requestId)) return
          signal.removeEventListener('abort', onAbort)
          for (const conn of recipients) {
            this.#send(conn, { type: 'permission/resolved', requestId, outcome, ...(optionId === undefined ? {} : { optionId }) })
          }
          resolve(outcome === 'selected' && optionId !== undefined ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } })
        },
      }
      const onAbort = (): void => pending.finish('cancelled')
      signal.addEventListener('abort', onAbort, { once: true })
      this.#permissions.set(requestId, pending)
      for (const conn of recipients) {
        this.#send(conn, { type: 'permission/request', requestId, sessionId: params.sessionId, toolCall: params.toolCall, options: params.options })
      }
    })
  }

  #rememberMcpApproval(pending: PendingPermission, optionId: string): void {
    if (!pending.isMcpTool) return
    const isSessionScope = optionId === 'allow_session' || optionId === 'allow_for_session' || optionId === 'allow_permissions_session'
    const isAlwaysScope = optionId === 'allow_always'
    if (!isSessionScope && !isAlwaysScope) return

    if (isSessionScope) {
      let set = this.#sessionApprovals.get(pending.sessionId)
      if (set === undefined) {
        set = new Set()
        this.#sessionApprovals.set(pending.sessionId, set)
      }
      set.add(pending.approvalKey)
    } else if (isAlwaysScope) {
      this.#alwaysApprovals.add(pending.approvalKey)
      if (this.#settings !== undefined && pending.persistableToolKey !== undefined) {
        const key = pending.persistableToolKey
        const write = this.#settings
          .set('user', { toolPolicy: { [key]: 'allow' } })
          .then(
            view => {
              this.#onSettingsChanged?.(view.effective)
            },
            error => {
              this.#log(`failed to persist always-allow MCP policy (${key}): ${String(error)}`)
            },
          )
          .finally(() => {
            this.#pendingPolicyWrites.delete(write)
          })
        this.#pendingPolicyWrites.add(write)
      }
    }

    // Also approve any concurrently queued MCP requests matching the newly approved scope.
    for (const other of [...this.#permissions.values()]) {
      if (!other.isMcpTool) continue
      if (isSessionScope && other.sessionId !== pending.sessionId) continue
      const matches =
        other.approvalKey === pending.approvalKey
        || (pending.approvalKey.split(':').length === 2 && other.approvalKey.startsWith(`${pending.approvalKey}:`))
      if (!matches) continue
      const autoOption = pickAutoAllowOptionId(other.options)
      if (autoOption !== undefined) other.finish('selected', autoOption)
    }
  }

  #onPermissionResponse(conn: Connection, requestId: string, optionId: string | undefined): void {
    const pending = this.#permissions.get(requestId)
    if (pending === undefined || !pending.recipients.has(conn)) return // already settled, or not asked
    if (optionId === undefined) return pending.finish('cancelled')
    if (!pending.optionIds.has(optionId)) {
      this.#send(conn, { type: 'error', error: { code: 'invalid_params', message: `unknown permission option: ${optionId}` } })
      return
    }
    pending.finish('selected', optionId)
    this.#rememberMcpApproval(pending, optionId)
  }

  #cancelAllPermissions(): void {
    for (const pending of [...this.#permissions.values()]) pending.finish('cancelled')
  }
}
