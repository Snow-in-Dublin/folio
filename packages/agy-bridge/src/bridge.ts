import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import {
  client as v1Client,
  ndJsonStream as v1NdJsonStream,
  PROTOCOL_VERSION as V1_PROTOCOL_VERSION,
  RequestError as V1RequestError,
  type AgentCapabilities as V1AgentCapabilities,
  type AvailableCommand as V1AvailableCommand,
  type ClientConnection as V1ClientConnection,
  type ContentBlock as V1ContentBlock,
  type Diff as V1Diff,
  type InitializeResponse as V1InitializeResponse,
  type McpServer as V1McpServer,
  type PermissionOption as V1PermissionOption,
  type RequestPermissionRequest as V1RequestPermissionRequest,
  type RequestPermissionResponse as V1RequestPermissionResponse,
  type SessionConfigOption as V1SessionConfigOption,
  type SessionConfigSelectGroup as V1SessionConfigSelectGroup,
  type SessionConfigSelectOption as V1SessionConfigSelectOption,
  type SessionUpdate as V1SessionUpdate,
  type SetSessionConfigOptionRequest as V1SetSessionConfigOptionRequest,
  type StopReason as V1StopReason,
  type ToolCall as V1ToolCall,
  type ToolCallContent as V1ToolCallContent,
  type ToolCallUpdate as V1ToolCallUpdate,
} from '@agentclientprotocol/sdk'
import {
  agent as v2Agent,
  assertSupportedMcpServers,
  methods as v2Methods,
  PROTOCOL_VERSION as V2_PROTOCOL_VERSION,
  RequestError as V2RequestError,
  type AgentCapabilities as V2AgentCapabilities,
  type AgentConnection as V2AgentConnection,
  type AvailableCommand as V2AvailableCommand,
  type ContentBlock as V2ContentBlock,
  type IdleStateUpdate as V2IdleStateUpdate,
  type InitializeRequest as V2InitializeRequest,
  type InitializeResponse as V2InitializeResponse,
  type McpCapabilities as V2McpCapabilities,
  type PromptCapabilities as V2PromptCapabilities,
  type PromptResponse as V2PromptResponse,
  type RequestPermissionRequest as V2RequestPermissionRequest,
  type RequestPermissionResponse as V2RequestPermissionResponse,
  type SessionCapabilities as V2SessionCapabilities,
  type SessionConfigOption as V2SessionConfigOption,
  type SessionConfigSelectGroup as V2SessionConfigSelectGroup,
  type SessionConfigSelectOption as V2SessionConfigSelectOption,
  type SessionUpdate as V2SessionUpdate,
  type Stream as V2Stream,
  type SystemPrompt as V2SystemPrompt,
  type ToolCallContent as V2ToolCallContent,
  type ToolCallUpdate as V2ToolCallUpdate,
} from '@agentclientprotocol/sdk/experimental/v2'
import { BridgeIndexStore } from './index-store.ts'
import { formatDiagnostic, redactSecrets } from './redact.ts'

export const DEFAULT_AGY_COMMAND = 'agy'
export const DEFAULT_AGY_ARGS = ['acp', '--process-per-session', '--disable-telemetry', '--sandbox'] as const

const BRIDGE_INFO = {
  name: 'folio-agy-bridge',
  title: 'Folio Antigravity Bridge',
  version: '0.1.0',
} as const

const KNOWN_PERMISSION_KINDS = new Set(['allow_once', 'allow_always', 'reject_once', 'reject_always'])

const SAFE_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'USER',
  'LOGNAME',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'DISABLE_TELEMETRY',
  'NO_BROWSER',
  'FOLIO_PRIVACY_SESSION_LOG',
  'FOLIO_PRIVACY_PLUGIN_INVENTORY',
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
])

const SAFE_ENV_PREFIXES = ['XDG_', 'GEMINI_', 'GOOGLE_'] as const

export const NEEDS_RECONCILE_ERROR_CODE = -32009

export interface AgyBridgeOptions {
  /** Official Antigravity executable (defaults to `'agy'`). */
  command?: string
  /** Args passed to downstream binary (defaults to `DEFAULT_AGY_ARGS`). */
  args?: readonly string[]
  /** Extra environment variables merged onto the safe allowlist. */
  env?: Record<string, string | undefined>
  /** Parent environment source (defaults to `process.env`). */
  parentEnv?: NodeJS.ProcessEnv
  /** Working directory for the downstream child process. */
  cwd?: string
  /** Private persistent directory for `index.json`. */
  stateDir?: string
  /**
   * Explicit opt-in hook for `systemPrompt.append`.
   * Off by default because official `agy acp` `_meta` shape is unverified.
   * When enabled, forwards `systemPrompt.content` under `_meta.antigravity.systemPrompt.append`.
   */
  enableSystemPromptAppend?: boolean
  /** Grace period before SIGKILL when terminating downstream child (ms). */
  killGraceMs?: number
  /** Timeout for downstream `initialize` handshake (ms). */
  initTimeoutMs?: number
  /** Timeout for downstream `session/close` before terminating child (ms). */
  closeTimeoutMs?: number
  /** Diagnostic stderr sink. Output is always redacted. */
  stderr?: (line: string) => void
}

export interface AgyBridge {
  /** Connects the upstream ACP v2 stream to this bridge instance. */
  connect(stream: V2Stream): V2AgentConnection
  /** Shuts down upstream & downstream connections and terminates the child process. */
  close(): Promise<void>
  /** PID of the spawned downstream child process, if running. */
  readonly childPid: number | undefined
}

interface PendingPermission {
  cancel: () => void
}

interface ActiveTurn {
  messageId: string
  idempotencyKey?: string
  cancelledAfterInsert: boolean
  suppressUserEcho: boolean
  lastKind: 'user' | 'agent' | 'thought' | null
  agentSeq: number
  thoughtSeq: number
  currentAgentMessageId: string | null
  currentThoughtMessageId: string | null
  settled: boolean
}

interface QueuedPrompt {
  messageId: string
  prompt: V2ContentBlock[]
  idempotencyKey?: string
  meta?: Record<string, unknown> | null
  cancelled: boolean
  resolveInserted: (response: V2PromptResponse) => void
  rejectInserted: (error: unknown) => void
}

interface ReplayCursor {
  userSeq: number
  agentSeq: number
  thoughtSeq: number
  toolSeq: number
  planSeq: number
  lastKind: 'user' | 'agent' | 'thought' | null
  currentUserMessageId: string | null
  currentAgentMessageId: string | null
  currentThoughtMessageId: string | null
  emittedUpserts: Set<string>
}

type KnownIdleStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled' | 'error'

interface SessionState {
  sessionId: string
  cwd: string
  closed: boolean
  foreground: 'idle' | 'running' | 'requires_action'
  lastStopReason: KnownIdleStopReason | null
  configOptions: V2SessionConfigOption[]
  availableCommands: V2AvailableCommand[]
  activeTurn: ActiveTurn | null
  startingTurn: boolean
  promptQueue: QueuedPrompt[]
  inFlightByKey: Map<string, Promise<V2PromptResponse>>
  pendingPermissions: Map<string, PendingPermission>
  tools: Map<string, V2ToolCallUpdate>
  toolSeq: number
  planSeq: number
  liveMessageSeq: number
  replaying: boolean
  replay: ReplayCursor | null
  suppressUpdates: boolean
}

/** Builds a minimal allowlisted environment for the downstream `agy` child process. */
export function buildSafeChildEnv(
  parentEnv: NodeJS.ProcessEnv,
  overrides?: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(parentEnv)) {
    if (value === undefined) continue
    if (SAFE_ENV_KEYS.has(key) || SAFE_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      out[key] = value
    }
  }
  if (overrides !== undefined) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete out[key]
      else out[key] = value
    }
  }
  return out
}

function isAbsoluteValidPath(value: string): boolean {
  if (value.length === 0 || value.includes('\0')) return false
  return path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

function redactErrorData(data: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (typeof data === 'string') return redactSecrets(data)
  if (data === null || typeof data !== 'object') return data
  if (depth >= 16 || seen.has(data)) return '[Circular]'
  seen.add(data)
  if (Array.isArray(data)) return data.map(item => redactErrorData(item, seen, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    out[k] = redactErrorData(v, seen, depth + 1)
  }
  return out
}

function toV2RequestError(error: unknown, fallbackMessage: string): V2RequestError {
  if (error instanceof V2RequestError) {
    return new V2RequestError(error.code, redactSecrets(error.message), redactErrorData(error.data))
  }
  if (error instanceof V1RequestError) {
    return new V2RequestError(error.code, redactSecrets(error.message), redactErrorData(error.data))
  }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'number' && Number.isInteger(code)) {
      return new V2RequestError(code, redactSecrets(error.message), redactErrorData((error as { data?: unknown }).data))
    }
    return V2RequestError.internalError(
      typeof code === 'string' ? { code } : undefined,
      redactSecrets(error.message),
    )
  }
  return V2RequestError.internalError(undefined, redactSecrets(fallbackMessage))
}

function formatUnifiedDiff(filePath: string, oldText: string | null, newText: string): string {
  const oldLines = oldText === null || oldText.length === 0 ? [] : oldText.split('\n')
  const newLines = newText.length === 0 ? [] : newText.split('\n')
  const header = [
    `--- ${oldText === null ? '/dev/null' : `a/${filePath}`}`,
    `+++ b/${filePath}`,
    `@@ -${oldLines.length === 0 ? 0 : 1},${oldLines.length} +${newLines.length === 0 ? 0 : 1},${newLines.length} @@`,
  ]
  const body = [...oldLines.map((line) => `-${line}`), ...newLines.map((line) => `+${line}`)]
  return [...header, ...body].join('\n')
}

function mapV1DiffToV2(diff: V1Diff): Extract<V2ToolCallContent, { type: 'diff' }> {
  const oldText = diff.oldText ?? null
  const meta: Record<string, unknown> = {
    ...(diff._meta ?? {}),
    folioV1Diff: {
      path: diff.path,
      oldText,
      newText: diff.newText,
    },
  }
  const change =
    oldText === null
      ? { operation: 'add' as const, path: diff.path }
      : { operation: 'modify' as const, path: diff.path }
  return {
    type: 'diff',
    changes: [change],
    patch: {
      format: 'git_patch',
      text: formatUnifiedDiff(diff.path, oldText, diff.newText),
    },
    _meta: meta,
  }
}

function mapV1ToolContentToV2(items: readonly V1ToolCallContent[]): V2ToolCallContent[] {
  return items.map((item): V2ToolCallContent => {
    if (item.type === 'diff') return mapV1DiffToV2(item)
    return item as unknown as V2ToolCallContent
  })
}

function isV1SelectGroup(entry: V1SessionConfigSelectOption | V1SessionConfigSelectGroup): entry is V1SessionConfigSelectGroup {
  return 'group' in entry && Array.isArray(entry.options)
}

function mapV1ConfigOptionToV2(option: V1SessionConfigOption): V2SessionConfigOption {
  const base = {
    configId: option.id,
    name: option.name,
    ...(option.description !== undefined ? { description: option.description } : {}),
    ...(option.category !== undefined ? { category: option.category } : {}),
    ...(option._meta !== undefined ? { _meta: option._meta } : {}),
  }
  if (option.type === 'boolean') {
    return { ...base, type: 'boolean', currentValue: option.currentValue }
  }
  const rawOptions = option.options
  const mappedOptions = rawOptions.some((entry) => isV1SelectGroup(entry))
    ? (rawOptions as V1SessionConfigSelectGroup[]).map((group): V2SessionConfigSelectGroup => ({
        groupId: group.group,
        name: group.name,
        options: group.options.map((opt) => ({
          value: opt.value,
          name: opt.name,
          ...(opt.description !== undefined ? { description: opt.description } : {}),
          ...(opt._meta !== undefined ? { _meta: opt._meta } : {}),
        })),
        ...(group._meta !== undefined ? { _meta: group._meta } : {}),
      }))
    : (rawOptions as V1SessionConfigSelectOption[]).map((opt) => ({
        value: opt.value,
        name: opt.name,
        ...(opt.description !== undefined ? { description: opt.description } : {}),
        ...(opt._meta !== undefined ? { _meta: opt._meta } : {}),
      }))
  return {
    ...base,
    type: 'select',
    currentValue: option.currentValue,
    options: mappedOptions,
  }
}

function mapV1ConfigOptionsToV2(options: readonly V1SessionConfigOption[] | null | undefined): V2SessionConfigOption[] {
  if (!options) return []
  return options.map(mapV1ConfigOptionToV2)
}

function mapV1AvailableCommandsToV2(commands: readonly V1AvailableCommand[] | null | undefined): V2AvailableCommand[] {
  if (!commands) return []
  return commands.map((cmd): V2AvailableCommand => {
    const input =
      cmd.input === undefined
        ? undefined
        : cmd.input === null
          ? null
          : ({ hint: cmd.input.hint, ...(cmd.input._meta !== undefined ? { _meta: cmd.input._meta } : {}) } as V2AvailableCommand extends { input?: infer I } ? I : never)
    return {
      type: 'command',
      name: cmd.name,
      description: cmd.description,
      ...(input !== undefined ? { input } : {}),
      ...(cmd._meta !== undefined ? { _meta: cmd._meta } : {}),
    }
  })
}

function mapToolUpdateFields(
  existing: V2ToolCallUpdate | undefined,
  incoming: V1ToolCall | V1ToolCallUpdate,
  resolvedToolCallId: string,
): V2ToolCallUpdate {
  const merged: V2ToolCallUpdate = {
    ...(existing ?? {}),
    toolCallId: resolvedToolCallId,
  }
  if ('title' in incoming && incoming.title !== undefined) merged.title = incoming.title
  if ('name' in incoming && incoming.name !== undefined) merged.name = incoming.name
  if ('kind' in incoming && incoming.kind !== undefined) merged.kind = incoming.kind
  if ('status' in incoming && incoming.status !== undefined) merged.status = incoming.status
  if ('content' in incoming && incoming.content !== undefined) {
    merged.content = incoming.content === null ? null : mapV1ToolContentToV2(incoming.content)
  }
  if ('locations' in incoming && incoming.locations !== undefined) {
    merged.locations = incoming.locations === null ? null : incoming.locations.map((loc) => ({ ...loc }))
  }
  if ('rawInput' in incoming && incoming.rawInput !== undefined) merged.rawInput = incoming.rawInput
  if ('rawOutput' in incoming && incoming.rawOutput !== undefined) merged.rawOutput = incoming.rawOutput
  if ('_meta' in incoming && incoming._meta !== undefined) {
    merged._meta =
      incoming._meta === null
        ? null
        : {
            ...(existing?._meta ?? {}),
            ...incoming._meta,
          }
  }
  return merged
}

function mapStopReasonToIdle(stopReason: V1StopReason | string): V2IdleStateUpdate {
  switch (stopReason) {
    case 'end_turn':
      return { stopReason: 'end_turn' }
    case 'max_tokens':
      return { stopReason: 'max_tokens' }
    case 'max_turn_requests':
      return { stopReason: 'max_turn_requests' }
    case 'refusal':
      return { stopReason: 'refusal' }
    case 'cancelled':
      return { stopReason: 'cancelled' }
    default:
      return {
        stopReason: 'error',
        error: { code: -32603, message: redactSecrets(`Unexpected downstream stopReason: ${stopReason}`) },
      }
  }
}

function knownStopReasonOf(update: V2IdleStateUpdate): KnownIdleStopReason | null {
  switch (update.stopReason) {
    case 'end_turn':
    case 'max_tokens':
    case 'max_turn_requests':
    case 'refusal':
    case 'cancelled':
    case 'error':
      return update.stopReason
    default:
      return null
  }
}

function isTurnCancelledAfterInsert(session: SessionState): boolean {
  return session.activeTurn?.cancelledAfterInsert === true
}

function currentIdleSnapshot(session: SessionState): V2IdleStateUpdate {
  switch (session.lastStopReason) {
    case 'end_turn':
      return { stopReason: 'end_turn' }
    case 'max_tokens':
      return { stopReason: 'max_tokens' }
    case 'max_turn_requests':
      return { stopReason: 'max_turn_requests' }
    case 'refusal':
      return { stopReason: 'refusal' }
    case 'cancelled':
      return { stopReason: 'cancelled' }
    case 'error':
      return { stopReason: 'error' }
    default:
      return {}
  }
}

function mapMcpServersToV1(
  servers: readonly { type: string; name: string; [key: string]: unknown }[] | null | undefined,
  advertisedMcp: V2McpCapabilities | null | undefined,
): V1McpServer[] {
  assertSupportedMcpServers(servers as never, advertisedMcp)
  if (!servers || servers.length === 0) return []
  const result: V1McpServer[] = []
  for (const server of servers) {
    if (server.type === 'http') {
      const url = typeof server.url === 'string' ? server.url : ''
      const rawHeaders = Array.isArray(server.headers) ? server.headers : []
      const headers = rawHeaders.map((header) => {
        const h = header as { name?: unknown; value?: unknown }
        return { name: String(h.name ?? ''), value: String(h.value ?? '') }
      })
      const meta = server._meta !== undefined ? (server._meta as Record<string, unknown> | null) : undefined
      result.push({
        type: 'http',
        name: server.name,
        url,
        headers,
        ...(meta !== undefined ? { _meta: meta } : {}),
      })
    }
  }
  return result
}

function prepareSystemPromptMeta(
  systemPrompt: V2SystemPrompt | null | undefined,
  baseMeta: Record<string, unknown> | null | undefined,
  enabled: boolean,
): Record<string, unknown> | undefined {
  if (systemPrompt === undefined || systemPrompt === null) {
    return baseMeta ?? undefined
  }
  if (!enabled) {
    throw V2RequestError.invalidParams(
      undefined,
      'systemPrompt is not advertised or enabled on this bridge',
    )
  }
  if (systemPrompt.mode !== 'append') {
    throw V2RequestError.invalidParams(
      { mode: systemPrompt.mode },
      'Only systemPrompt mode "append" is supported when explicitly enabled',
    )
  }
  if (!Array.isArray(systemPrompt.content) || systemPrompt.content.length === 0) {
    throw V2RequestError.invalidParams(undefined, 'systemPrompt.content must not be empty')
  }
  const existingAntigravity =
    baseMeta !== null &&
    baseMeta !== undefined &&
    typeof baseMeta.antigravity === 'object' &&
    baseMeta.antigravity !== null
      ? (baseMeta.antigravity as Record<string, unknown>)
      : {}
  const existingSp =
    typeof existingAntigravity.systemPrompt === 'object' && existingAntigravity.systemPrompt !== null
      ? (existingAntigravity.systemPrompt as Record<string, unknown>)
      : {}
  return {
    ...(baseMeta ?? {}),
    antigravity: {
      ...existingAntigravity,
      systemPrompt: {
        ...existingSp,
        append: systemPrompt.content,
      },
    },
  }
}

/** Checks whether an error indicates an ambiguous transport/crash outcome where resending is unsafe. */
function isAmbiguousExecutionError(error: unknown): boolean {
  if (error instanceof V1RequestError || error instanceof V2RequestError) {
    // Explicit pre-execution protocol errors such as auth required or invalid params are unambiguous.
    if (error.code === -32000 || error.code === -32600 || error.code === -32601 || error.code === -32602 || error.code === -32002) {
      return false
    }
    return true
  }
  return true
}

function defaultStderr(line: string): void {
  process.stderr.write(`${line}\n`)
}

export function createAgyBridge(options: AgyBridgeOptions = {}): AgyBridge {
  const command = options.command ?? DEFAULT_AGY_COMMAND
  const args = options.args ?? DEFAULT_AGY_ARGS
  const parentEnv = options.parentEnv ?? process.env
  const enableSystemPromptAppend = options.enableSystemPromptAppend === true
  const killGraceMs = options.killGraceMs ?? 2000
  const initTimeoutMs = options.initTimeoutMs ?? 15_000
  const closeTimeoutMs = options.closeTimeoutMs ?? 2000
  const rawStderr = options.stderr ?? defaultStderr
  const log = (line: string): void => {
    rawStderr(redactSecrets(line))
  }

  const indexStore = new BridgeIndexStore({ stateDir: options.stateDir, log })
  const sessions = new Map<string, SessionState>()

  let upstreamConnection: V2AgentConnection | null = null
  let child: ChildProcessWithoutNullStreams | null = null
  let downstreamConnection: V1ClientConnection | null = null
  let downstreamInit: V1InitializeResponse | null = null
  let downstreamCaps: V1AgentCapabilities = {}
  let advertisedCaps: V2AgentCapabilities = {}
  let downstreamExited = false
  let downstreamStartPromise: Promise<V1InitializeResponse> | null = null
  let closing = false
  let permCounter = 0

  function emitUpdate(session: SessionState, update: V2SessionUpdate): void {
    if (session.closed || session.suppressUpdates) return
    const conn = upstreamConnection
    if (conn === null || conn.signal.aborted) return
    void conn.client
      .notify(v2Methods.client.session.update, {
        sessionId: session.sessionId,
        update,
      })
      .catch(() => {})
  }

  function emitState(session: SessionState, state: V2IdleStateUpdate | { state: 'running' } | { state: 'requires_action' }): void {
    if ('state' in state) {
      if (state.state === 'running') {
        emitUpdate(session, { sessionUpdate: 'state_update', state: 'running' })
      } else {
        emitUpdate(session, { sessionUpdate: 'state_update', state: 'requires_action' })
      }
    } else {
      emitUpdate(session, { sessionUpdate: 'state_update', state: 'idle', ...state })
    }
  }

  function cancelAllPendingPermissions(session: SessionState): void {
    for (const [id, entry] of session.pendingPermissions.entries()) {
      session.pendingPermissions.delete(id)
      entry.cancel()
    }
  }

  function rejectQueuedPrompts(session: SessionState, error: unknown): void {
    while (session.promptQueue.length > 0) {
      const item = session.promptQueue.shift()!
      item.rejectInserted(error)
    }
  }

  async function terminateChild(): Promise<void> {
    const proc = child
    if (proc === null) return
    child = null
    if (proc.exitCode !== null || proc.signalCode !== null) return
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        resolve()
      }
      proc.once('exit', finish)
      proc.once('close', finish)
      try {
        proc.stdin.end()
      } catch {
        // Ignore broken stdin pipe.
      }
      try {
        proc.kill('SIGTERM')
      } catch {
        finish()
        return
      }
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          try {
            proc.kill('SIGKILL')
          } catch {
            // Ignore already-exited race.
          }
          const finalTimer = setTimeout(finish, 500)
          finalTimer.unref?.()
        } else {
          finish()
        }
      }, killGraceMs)
      killTimer.unref?.()
    })
  }

  function handleDownstreamGone(reason: string): void {
    if (downstreamExited) return
    downstreamExited = true
    downstreamStartPromise = null
    downstreamInit = null
    log(`[agy-bridge] downstream exited: ${reason}`)
    for (const session of sessions.values()) {
      cancelAllPendingPermissions(session)
      rejectQueuedPrompts(
        session,
        V2RequestError.internalError({ reason: redactSecrets(reason) }, 'Downstream agy process exited'),
      )
      const turn = session.activeTurn
      if (turn !== null && !turn.settled) {
        turn.settled = true
        session.activeTurn = null
        session.foreground = 'idle'
        const status = turn.cancelledAfterInsert ? 'completed' : 'unknown'
        const idleUpdate: V2IdleStateUpdate = turn.cancelledAfterInsert
          ? { stopReason: 'cancelled' }
          : {
              stopReason: 'error',
              error: { code: -32603, message: redactSecrets(`Downstream agy process exited: ${reason}`) },
            }
        session.lastStopReason = knownStopReasonOf(idleUpdate)
        const persistPromise =
          turn.idempotencyKey !== undefined
            ? indexStore.setPrompt(session.sessionId, turn.idempotencyKey, {
                messageId: turn.messageId,
                status,
              })
            : indexStore.save()
        void persistPromise.finally(() => {
          if (!session.closed && !session.replaying) {
            emitState(session, idleUpdate)
          }
        })
      }
    }
    const conn = downstreamConnection
    downstreamConnection = null
    if (conn !== null) {
      conn.close(new Error(redactSecrets(reason)))
    }
  }

  function getOrCreateSession(sessionId: string, cwd: string): SessionState {
    let session = sessions.get(sessionId)
    if (session === undefined) {
      session = {
        sessionId,
        cwd,
        closed: false,
        foreground: 'idle',
        lastStopReason: null,
        configOptions: [],
        availableCommands: [],
        activeTurn: null,
        startingTurn: false,
        promptQueue: [],
        inFlightByKey: new Map(),
        pendingPermissions: new Map(),
        tools: new Map(),
        toolSeq: 0,
        planSeq: 0,
        liveMessageSeq: 0,
        replaying: false,
        replay: null,
        suppressUpdates: false,
      }
      sessions.set(sessionId, session)
    } else {
      session.cwd = cwd
      session.closed = false
    }
    return session
  }

  function requireActiveSession(sessionId: string): SessionState {
    const session = sessions.get(sessionId)
    if (session === undefined || session.closed) {
      throw V2RequestError.sessionNotFound(sessionId)
    }
    return session
  }

  function handleDownstreamUpdate(sessionId: string, update: V1SessionUpdate): void {
    const session = sessions.get(sessionId)
    if (session === undefined || session.closed || session.suppressUpdates) return

    const replaying = session.replaying && session.replay !== null
    const replay = session.replay
    const turn = session.activeTurn

    // Discard late turn-scoped updates after cancel.
    if (!replaying && turn?.cancelledAfterInsert === true) {
      if (
        update.sessionUpdate === 'user_message_chunk' ||
        update.sessionUpdate === 'agent_message_chunk' ||
        update.sessionUpdate === 'agent_thought_chunk' ||
        update.sessionUpdate === 'tool_call' ||
        update.sessionUpdate === 'tool_call_update' ||
        update.sessionUpdate === 'plan' ||
        update.sessionUpdate === 'plan_update' ||
        update.sessionUpdate === 'plan_removed'
      ) {
        return
      }
    }

    switch (update.sessionUpdate) {
      case 'user_message_chunk': {
        if (replaying && replay !== null) {
          let messageId: string
          if (typeof update.messageId === 'string' && update.messageId.length > 0) {
            messageId = indexStore.getOrCreateEntityId(sessionId, `v1msg:${update.messageId}`, 'msg')
            replay.currentUserMessageId = messageId
          } else if (replay.lastKind === 'user' && replay.currentUserMessageId !== null) {
            messageId = replay.currentUserMessageId
          } else {
            const idx = replay.userSeq
            replay.userSeq += 1
            messageId = indexStore.getOrCreateEntityId(sessionId, `replay:user:${idx}`, 'msg')
            replay.currentUserMessageId = messageId
          }
          replay.lastKind = 'user'
          if (!replay.emittedUpserts.has(messageId)) {
            replay.emittedUpserts.add(messageId)
            emitUpdate(session, { sessionUpdate: 'user_message', messageId, content: [] })
          }
          emitUpdate(session, {
            sessionUpdate: 'user_message_chunk',
            messageId,
            content: update.content as unknown as V2ContentBlock,
            ...(update._meta !== undefined ? { _meta: update._meta } : {}),
          })
          return
        }
        // Live turn echo suppression: bridge already emitted `user_message`.
        if (turn?.suppressUserEcho === true) return
        const messageId =
          typeof update.messageId === 'string' && update.messageId.length > 0
            ? indexStore.getOrCreateEntityId(sessionId, `v1msg:${update.messageId}`, 'msg')
            : indexStore.getOrCreateEntityId(sessionId, `live:user:${session.liveMessageSeq++}`, 'msg')
        emitUpdate(session, {
          sessionUpdate: 'user_message_chunk',
          messageId,
          content: update.content as unknown as V2ContentBlock,
          ...(update._meta !== undefined ? { _meta: update._meta } : {}),
        })
        return
      }

      case 'agent_message_chunk': {
        if (replaying && replay !== null) {
          let messageId: string
          if (typeof update.messageId === 'string' && update.messageId.length > 0) {
            messageId = indexStore.getOrCreateEntityId(sessionId, `v1msg:${update.messageId}`, 'msg')
            replay.currentAgentMessageId = messageId
          } else if (replay.lastKind === 'agent' && replay.currentAgentMessageId !== null) {
            messageId = replay.currentAgentMessageId
          } else {
            const idx = replay.agentSeq
            replay.agentSeq += 1
            messageId = indexStore.getOrCreateEntityId(sessionId, `replay:agent:${idx}`, 'msg')
            replay.currentAgentMessageId = messageId
          }
          replay.lastKind = 'agent'
          if (!replay.emittedUpserts.has(messageId)) {
            replay.emittedUpserts.add(messageId)
            emitUpdate(session, { sessionUpdate: 'agent_message', messageId, content: [] })
          }
          emitUpdate(session, {
            sessionUpdate: 'agent_message_chunk',
            messageId,
            content: update.content as unknown as V2ContentBlock,
            ...(update._meta !== undefined ? { _meta: update._meta } : {}),
          })
          return
        }
        let messageId: string
        if (typeof update.messageId === 'string' && update.messageId.length > 0) {
          messageId = indexStore.getOrCreateEntityId(sessionId, `v1msg:${update.messageId}`, 'msg')
          if (turn !== null) {
            turn.currentAgentMessageId = messageId
            turn.lastKind = 'agent'
          }
        } else if (turn !== null) {
          if (turn.lastKind === 'agent' && turn.currentAgentMessageId !== null) {
            messageId = turn.currentAgentMessageId
          } else {
            const idx = turn.agentSeq
            turn.agentSeq += 1
            messageId = indexStore.getOrCreateEntityId(sessionId, `live:agent:${turn.messageId}:${idx}`, 'msg')
            turn.currentAgentMessageId = messageId
          }
          turn.lastKind = 'agent'
        } else {
          messageId = indexStore.getOrCreateEntityId(sessionId, `live:agent:idle:${session.liveMessageSeq++}`, 'msg')
        }
        emitUpdate(session, {
          sessionUpdate: 'agent_message_chunk',
          messageId,
          content: update.content as unknown as V2ContentBlock,
          ...(update._meta !== undefined ? { _meta: update._meta } : {}),
        })
        return
      }

      case 'agent_thought_chunk': {
        if (replaying && replay !== null) {
          let messageId: string
          if (typeof update.messageId === 'string' && update.messageId.length > 0) {
            messageId = indexStore.getOrCreateEntityId(sessionId, `v1msg:${update.messageId}`, 'thought')
            replay.currentThoughtMessageId = messageId
          } else if (replay.lastKind === 'thought' && replay.currentThoughtMessageId !== null) {
            messageId = replay.currentThoughtMessageId
          } else {
            const idx = replay.thoughtSeq
            replay.thoughtSeq += 1
            messageId = indexStore.getOrCreateEntityId(sessionId, `replay:thought:${idx}`, 'thought')
            replay.currentThoughtMessageId = messageId
          }
          replay.lastKind = 'thought'
          if (!replay.emittedUpserts.has(messageId)) {
            replay.emittedUpserts.add(messageId)
            emitUpdate(session, { sessionUpdate: 'agent_thought', messageId, content: [] })
          }
          emitUpdate(session, {
            sessionUpdate: 'agent_thought_chunk',
            messageId,
            content: update.content as unknown as V2ContentBlock,
            ...(update._meta !== undefined ? { _meta: update._meta } : {}),
          })
          return
        }
        let messageId: string
        if (typeof update.messageId === 'string' && update.messageId.length > 0) {
          messageId = indexStore.getOrCreateEntityId(sessionId, `v1msg:${update.messageId}`, 'thought')
          if (turn !== null) {
            turn.currentThoughtMessageId = messageId
            turn.lastKind = 'thought'
          }
        } else if (turn !== null) {
          if (turn.lastKind === 'thought' && turn.currentThoughtMessageId !== null) {
            messageId = turn.currentThoughtMessageId
          } else {
            const idx = turn.thoughtSeq
            turn.thoughtSeq += 1
            messageId = indexStore.getOrCreateEntityId(sessionId, `live:thought:${turn.messageId}:${idx}`, 'thought')
            turn.currentThoughtMessageId = messageId
          }
          turn.lastKind = 'thought'
        } else {
          messageId = indexStore.getOrCreateEntityId(sessionId, `live:thought:idle:${session.liveMessageSeq++}`, 'thought')
        }
        emitUpdate(session, {
          sessionUpdate: 'agent_thought_chunk',
          messageId,
          content: update.content as unknown as V2ContentBlock,
          ...(update._meta !== undefined ? { _meta: update._meta } : {}),
        })
        return
      }

      case 'tool_call':
      case 'tool_call_update': {
        const rawToolId = typeof update.toolCallId === 'string' ? update.toolCallId : ''
        const resolvedToolId =
          rawToolId.length > 0
            ? rawToolId
            : replaying && replay !== null
              ? indexStore.getOrCreateEntityId(sessionId, `replay:tool:${replay.toolSeq++}`, 'tool')
              : indexStore.getOrCreateEntityId(sessionId, `live:tool:${session.toolSeq++}`, 'tool')
        const merged = mapToolUpdateFields(session.tools.get(resolvedToolId), update, resolvedToolId)
        session.tools.set(resolvedToolId, merged)
        if (replaying && replay !== null) replay.lastKind = null
        else if (turn !== null) turn.lastKind = null
        emitUpdate(session, { sessionUpdate: 'tool_call_update', ...merged })
        return
      }

      case 'plan': {
        const slotKey = replaying && replay !== null ? `replay:plan:${replay.planSeq++}` : `live:plan:${session.planSeq}`
        const planId = indexStore.getOrCreateEntityId(sessionId, slotKey, 'plan')
        emitUpdate(session, {
          sessionUpdate: 'plan_update',
          plan: {
            type: 'items',
            planId,
            entries: update.entries,
            ...(update._meta !== undefined ? { _meta: update._meta } : {}),
          },
        })
        return
      }

      case 'plan_update': {
        emitUpdate(session, {
          sessionUpdate: 'plan_update',
          plan: update.plan as never,
          ...(update._meta !== undefined ? { _meta: update._meta } : {}),
        })
        return
      }

      case 'plan_removed': {
        emitUpdate(session, {
          sessionUpdate: 'plan_removed',
          planId: update.planId,
          ...(update._meta !== undefined ? { _meta: update._meta } : {}),
        })
        return
      }

      case 'config_option_update': {
        const mapped = mapV1ConfigOptionsToV2(update.configOptions)
        session.configOptions = mapped
        emitUpdate(session, {
          sessionUpdate: 'config_option_update',
          configOptions: mapped,
          ...(update._meta !== undefined ? { _meta: update._meta } : {}),
        })
        return
      }

      case 'available_commands_update': {
        const mapped = mapV1AvailableCommandsToV2(update.availableCommands)
        session.availableCommands = mapped
        emitUpdate(session, {
          sessionUpdate: 'available_commands_update',
          availableCommands: mapped,
          ...(update._meta !== undefined ? { _meta: update._meta } : {}),
        })
        return
      }

      case 'session_info_update': {
        emitUpdate(session, {
          sessionUpdate: 'session_info_update',
          ...(update.title !== undefined ? { title: update.title } : {}),
          ...(update.updatedAt !== undefined ? { updatedAt: update.updatedAt } : {}),
          ...(update._meta !== undefined ? { _meta: update._meta } : {}),
        })
        return
      }

      case 'usage_update': {
        emitUpdate(session, {
          sessionUpdate: 'usage_update',
          used: update.used,
          size: update.size,
          ...(update.cost !== undefined ? { cost: update.cost } : {}),
          ...(update._meta !== undefined ? { _meta: update._meta } : {}),
        })
        return
      }

      case 'notice': {
        emitUpdate(session, update as unknown as V2SessionUpdate)
        return
      }

      default:
        // Unmapped v1-only updates such as current_mode_update are intentionally skipped.
        return
    }
  }

  async function handleDownstreamPermission(
    params: V1RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<V1RequestPermissionResponse> {
    const cancelled: V1RequestPermissionResponse = { outcome: { outcome: 'cancelled' } }
    const session = sessions.get(params.sessionId)
    if (session === undefined || session.closed || session.replaying || session.suppressUpdates) {
      return cancelled
    }
    if (session.activeTurn?.cancelledAfterInsert === true) {
      return cancelled
    }
    const conn = upstreamConnection
    if (conn === null || conn.signal.aborted) {
      return cancelled
    }
    if (!Array.isArray(params.options) || params.options.length === 0) {
      return cancelled
    }

    const offeredById = new Map<string, V1PermissionOption>()
    for (const option of params.options) {
      offeredById.set(option.optionId, option)
    }

    const rawToolId = typeof params.toolCall.toolCallId === 'string' ? params.toolCall.toolCallId : ''
    const resolvedToolId =
      rawToolId.length > 0 ? rawToolId : indexStore.getOrCreateEntityId(params.sessionId, `live:tool:${session.toolSeq++}`, 'tool')
    const mergedTool = mapToolUpdateFields(session.tools.get(resolvedToolId), params.toolCall, resolvedToolId)
    session.tools.set(resolvedToolId, mergedTool)

    const v2Request: V2RequestPermissionRequest = {
      sessionId: params.sessionId,
      title: mergedTool.title ?? mergedTool.name ?? `Tool call ${resolvedToolId}`,
      subject: {
        type: 'tool_call',
        toolCall: mergedTool,
      },
      options: params.options.map((option) => ({
        optionId: option.optionId,
        name: option.name,
        kind: option.kind,
        ...(option._meta !== undefined ? { _meta: option._meta } : {}),
      })),
      ...(params._meta !== undefined ? { _meta: params._meta } : {}),
    }

    permCounter += 1
    const permKey = `perm-${permCounter}`
    const ac = new AbortController()
    const onExternalAbort = () => ac.abort()
    signal.addEventListener('abort', onExternalAbort, { once: true })
    if (signal.aborted) ac.abort()

    session.pendingPermissions.set(permKey, { cancel: () => ac.abort() })
    if (session.foreground !== 'requires_action' && !session.closed && !session.replaying) {
      session.foreground = 'requires_action'
      emitState(session, { state: 'requires_action' })
    }

    try {
      const response = (await conn.client.request(
        v2Methods.client.session.requestPermission,
        v2Request,
        { cancellationSignal: ac.signal, stopWaitingOnCancel: true },
      )) as V2RequestPermissionResponse
      if (
        ac.signal.aborted ||
        session.closed ||
        session.replaying ||
        isTurnCancelledAfterInsert(session)
      ) {
        return cancelled
      }
      if (response.outcome.outcome === 'selected') {
        const optionId = typeof response.outcome.optionId === 'string' ? response.outcome.optionId : undefined
        if (optionId === undefined) return cancelled
        const offered = offeredById.get(optionId)
        if (offered === undefined || !KNOWN_PERMISSION_KINDS.has(offered.kind)) {
          return cancelled
        }
        const rawOutcomeMeta = response.outcome._meta
        const outcomeMeta: Record<string, unknown> | null | undefined =
          rawOutcomeMeta === null || rawOutcomeMeta === undefined
            ? rawOutcomeMeta
            : typeof rawOutcomeMeta === 'object'
              ? (rawOutcomeMeta as Record<string, unknown>)
              : undefined
        return {
          outcome: {
            outcome: 'selected',
            optionId,
            ...(outcomeMeta !== undefined ? { _meta: outcomeMeta } : {}),
          },
        }
      }
      return cancelled
    } catch {
      return cancelled
    } finally {
      signal.removeEventListener('abort', onExternalAbort)
      session.pendingPermissions.delete(permKey)
      if (
        session.pendingPermissions.size === 0 &&
        !session.closed &&
        !session.replaying &&
        session.activeTurn !== null &&
        !session.activeTurn.cancelledAfterInsert &&
        session.foreground === 'requires_action'
      ) {
        session.foreground = 'running'
        emitState(session, { state: 'running' })
      }
    }
  }

  async function ensureDownstreamInitialized(upstreamInit: V2InitializeRequest): Promise<V1InitializeResponse> {
    if (downstreamInit !== null && !downstreamExited) {
      return downstreamInit
    }
    if (downstreamStartPromise !== null) {
      return downstreamStartPromise
    }

    const startPromise = (async () => {
      await indexStore.load()
      downstreamExited = false

      const env = buildSafeChildEnv(parentEnv, options.env)
      let spawnError: Error | null = null
      let proc: ChildProcessWithoutNullStreams
      try {
        proc = spawn(command, [...args], {
          cwd: options.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
        })
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error))
        log(`[agy-bridge] failed to spawn downstream "${command}": ${formatDiagnostic(err)}`)
        throw toV2RequestError(err, `Failed to spawn ${command}`)
      }

      child = proc

      // Guard against unhandled EPIPE / ENOENT stream errors.
      proc.stdin.on('error', () => {})

      let stderrBuffer = ''
      proc.stderr.on('data', (chunk: Buffer) => {
        stderrBuffer += chunk.toString('utf8')
        let newlineIdx = stderrBuffer.indexOf('\n')
        while (newlineIdx !== -1) {
          const line = stderrBuffer.slice(0, newlineIdx)
          stderrBuffer = stderrBuffer.slice(newlineIdx + 1)
          if (line.length > 0) log(line)
          newlineIdx = stderrBuffer.indexOf('\n')
        }
      })
      proc.stderr.on('end', () => {
        if (stderrBuffer.length > 0) {
          log(stderrBuffer)
          stderrBuffer = ''
        }
      })

      const spawnRejectPromise = new Promise<never>((_resolve, reject) => {
        proc.once('error', (err) => {
          spawnError = err
          log(`[agy-bridge] downstream spawn error for "${command}": ${formatDiagnostic(err)}`)
          handleDownstreamGone(err.message)
          reject(toV2RequestError(err, `Failed to spawn ${command}`))
        })
        proc.once('exit', (code, signal) => {
          if (spawnError === null) {
            handleDownstreamGone(`exit code=${String(code)} signal=${String(signal)}`)
          }
          if (downstreamInit === null) {
            reject(
              V2RequestError.internalError(
                { exitCode: code, signal },
                redactSecrets(`Downstream agy exited before initialize completed (code=${String(code)}, signal=${String(signal)})`),
              ),
            )
          }
        })
      })
      // Avoid unhandled rejection if init fails via another branch first.
      spawnRejectPromise.catch(() => {})

      const stream = v1NdJsonStream(
        Writable.toWeb(proc.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>,
      )

      const app = v1Client()
        .onNotification('session/update', (ctx) => {
          handleDownstreamUpdate(ctx.params.sessionId, ctx.params.update)
        })
        .onRequest('session/request_permission', async (ctx) => {
          return handleDownstreamPermission(ctx.params, ctx.signal)
        })

      const conn = app.connect(stream)
      downstreamConnection = conn

      let timer: ReturnType<typeof setTimeout> | undefined
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(V2RequestError.internalError(undefined, `Downstream initialize timed out after ${initTimeoutMs}ms`))
        }, initTimeoutMs)
        timer.unref?.()
      })

      let initResponse: V1InitializeResponse
      try {
        initResponse = await Promise.race([
          conn.agent.request('initialize', {
            protocolVersion: V1_PROTOCOL_VERSION,
            clientInfo: {
              name: upstreamInit.info.name,
              ...(upstreamInit.info.title !== undefined && upstreamInit.info.title !== null
                ? { title: upstreamInit.info.title }
                : {}),
              version: upstreamInit.info.version,
            },
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
          }),
          spawnRejectPromise,
          timeoutPromise,
        ])
      } catch (error) {
        await terminateChild()
        downstreamConnection?.close(error)
        downstreamConnection = null
        throw toV2RequestError(error, 'Downstream initialize failed')
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }

      if (initResponse.protocolVersion !== V1_PROTOCOL_VERSION) {
        log(`[agy-bridge] unsupported downstream protocol version: ${String(initResponse.protocolVersion)} (expected 1)`)
        await terminateChild()
        downstreamConnection?.close(new Error('Unsupported downstream protocol version'))
        downstreamConnection = null
        throw V2RequestError.unsupportedProtocolVersion(initResponse.protocolVersion, [V1_PROTOCOL_VERSION])
      }

      downstreamInit = initResponse
      downstreamCaps = initResponse.agentCapabilities ?? {}

      const promptCaps: V2PromptCapabilities = {
        ...(downstreamCaps.promptCapabilities?.image === true ? { image: {} } : {}),
        ...(downstreamCaps.promptCapabilities?.audio === true ? { audio: {} } : {}),
        ...(downstreamCaps.promptCapabilities?.embeddedContext === true ? { embeddedContext: {} } : {}),
      }
      const mcpCaps: V2McpCapabilities = {
        ...(downstreamCaps.mcpCapabilities?.http === true ? { http: {} } : {}),
      }
      const sessionCaps: V2SessionCapabilities = {
        prompt: promptCaps,
        ...(Object.keys(mcpCaps).length > 0 ? { mcp: mcpCaps } : {}),
        ...(enableSystemPromptAppend ? { systemPrompt: {} } : {}),
      }
      advertisedCaps = {
        session: sessionCaps,
        _meta: {
          folioBridge: {
            downstreamProtocolVersion: initResponse.protocolVersion,
            downstreamAgentInfo: initResponse.agentInfo ?? null,
          },
        },
      }
      return initResponse
    })()

    downstreamStartPromise = startPromise
    try {
      return await startPromise
    } catch (error) {
      downstreamStartPromise = null
      throw error
    }
  }

  function requireDownstream(): V1ClientConnection {
    if (downstreamConnection === null || downstreamExited) {
      throw V2RequestError.internalError(undefined, 'Downstream agy connection is not active')
    }
    return downstreamConnection
  }

  async function pumpQueue(session: SessionState): Promise<void> {
    if (
      session.closed ||
      downstreamExited ||
      session.replaying ||
      session.startingTurn ||
      session.activeTurn !== null ||
      session.promptQueue.length === 0
    ) {
      return
    }

    const item = session.promptQueue.shift()!
    if (item.cancelled) {
      item.rejectInserted(V2RequestError.requestCancelled())
      void pumpQueue(session)
      return
    }

    session.startingTurn = true
    try {
      if (item.idempotencyKey !== undefined) {
        await indexStore.setPrompt(session.sessionId, item.idempotencyKey, {
          messageId: item.messageId,
          status: 'unknown',
        })
      }

      if (item.cancelled || session.closed || downstreamExited) {
        if (item.idempotencyKey !== undefined) {
          await indexStore.deletePrompt(session.sessionId, item.idempotencyKey)
        }
        item.rejectInserted(
          downstreamExited && !item.cancelled && !session.closed
            ? V2RequestError.internalError(undefined, 'Downstream agy exited before prompt dispatch')
            : V2RequestError.requestCancelled(),
        )
        return
      }

      const downstream = requireDownstream()
      const turn: ActiveTurn = {
        messageId: item.messageId,
        ...(item.idempotencyKey !== undefined ? { idempotencyKey: item.idempotencyKey } : {}),
        cancelledAfterInsert: false,
        suppressUserEcho: true,
        lastKind: 'user',
        agentSeq: 0,
        thoughtSeq: 0,
        currentAgentMessageId: null,
        currentThoughtMessageId: null,
        settled: false,
      }
      session.activeTurn = turn
      session.foreground = 'running'

      emitUpdate(session, {
        sessionUpdate: 'user_message',
        messageId: item.messageId,
        content: item.prompt,
      })
      emitState(session, { state: 'running' })

      const downstreamPromptPromise = downstream.agent.request('session/prompt', {
        sessionId: session.sessionId,
        prompt: item.prompt as unknown as V1ContentBlock[],
        ...(item.meta !== undefined ? { _meta: item.meta } : {}),
      })
      let earlyRejection: { rejected: boolean; error?: unknown } = { rejected: false }
      const settleGuard = downstreamPromptPromise.then(
        value => ({ ok: true as const, value }),
        error => {
          earlyRejection = { rejected: true, error }
          return { ok: false as const, error }
        },
      )

      if (item.idempotencyKey !== undefined) {
        await indexStore.setPrompt(session.sessionId, item.idempotencyKey, {
          messageId: item.messageId,
          status: 'inserted',
        })
      }

      if (earlyRejection.rejected && !isAmbiguousExecutionError(earlyRejection.error)) {
        turn.settled = true
        cancelAllPendingPermissions(session)
        session.activeTurn = null
        session.foreground = 'idle'
        if (item.idempotencyKey !== undefined) {
          await indexStore.deletePrompt(session.sessionId, item.idempotencyKey)
        }
        const idleUpdate: V2IdleStateUpdate = {
          stopReason: 'error',
          error: {
            code: earlyRejection.error instanceof V1RequestError ? earlyRejection.error.code : -32603,
            message: formatDiagnostic(earlyRejection.error),
          },
        }
        session.lastStopReason = knownStopReasonOf(idleUpdate)
        if (!session.closed && !session.replaying) {
          emitState(session, idleUpdate)
        }
        throw earlyRejection.error
      }

      // Resolve upstream session/prompt RPC immediately after insertion.
      item.resolveInserted({ messageId: item.messageId })

      void settleGuard.then(
        async (outcome) => {
          if (turn.settled || session.activeTurn !== turn) return
          if (!outcome.ok) {
            const error: unknown = outcome.error
            turn.settled = true
            cancelAllPendingPermissions(session)
            session.activeTurn = null
            session.foreground = 'idle'
            const cancelled = turn.cancelledAfterInsert || (error instanceof V1RequestError && error.code === -32800)
            const ambiguous = !cancelled && isAmbiguousExecutionError(error)
            if (turn.idempotencyKey !== undefined) {
              await indexStore.setPrompt(session.sessionId, turn.idempotencyKey, {
                messageId: turn.messageId,
                status: ambiguous ? 'unknown' : 'completed',
              })
            }
            const idleUpdate: V2IdleStateUpdate = cancelled
              ? { stopReason: 'cancelled' }
              : {
                  stopReason: 'error',
                  error: {
                    code: error instanceof V1RequestError ? error.code : -32603,
                    message: formatDiagnostic(error),
                  },
                }
            session.lastStopReason = knownStopReasonOf(idleUpdate)
            if (!session.closed && !session.replaying) {
              emitState(session, idleUpdate)
            }
            void pumpQueue(session)
            return
          }
          const response = outcome.value
          turn.settled = true
          cancelAllPendingPermissions(session)
          session.activeTurn = null
          session.foreground = 'idle'
          const mappedStop = mapStopReasonToIdle(response.stopReason)
          session.lastStopReason = knownStopReasonOf(mappedStop)
          if (turn.idempotencyKey !== undefined) {
            await indexStore.setPrompt(session.sessionId, turn.idempotencyKey, {
              messageId: turn.messageId,
              status: 'completed',
            })
          } else {
            await indexStore.save()
          }
          if (!session.closed && !session.replaying) {
            emitState(session, mappedStop)
          }
          void pumpQueue(session)
        },
      )
    } catch (error) {
      if (item.idempotencyKey !== undefined && session.activeTurn === null) {
        await indexStore.deletePrompt(session.sessionId, item.idempotencyKey)
      }
      item.rejectInserted(toV2RequestError(error, 'Failed to dispatch prompt downstream'))
    } finally {
      session.startingTurn = false
      void pumpQueue(session)
    }
  }

  function buildUpstreamApp() {
    return v2Agent()
      .onRequest(v2Methods.agent.initialize, async (ctx): Promise<V2InitializeResponse> => {
        if (closing) {
          throw V2RequestError.internalError(undefined, 'Bridge is closing')
        }
        await ensureDownstreamInitialized(ctx.params)
        return {
          protocolVersion: V2_PROTOCOL_VERSION,
          info: { ...BRIDGE_INFO },
          capabilities: advertisedCaps,
        }
      })
      .onRequest(v2Methods.agent.session.new, async (ctx) => {
        if (!isAbsoluteValidPath(ctx.params.cwd)) {
          throw V2RequestError.invalidParams({ cwd: ctx.params.cwd }, 'cwd must be a valid absolute path')
        }
        const meta = prepareSystemPromptMeta(ctx.params.systemPrompt, ctx.params._meta, enableSystemPromptAppend)
        const mcpServers = mapMcpServersToV1(ctx.params.mcpServers as never, advertisedCaps.session?.mcp)
        const downstream = requireDownstream()
        try {
          const response = await downstream.agent.request('session/new', {
            cwd: ctx.params.cwd,
            mcpServers,
            ...(meta !== undefined ? { _meta: meta } : {}),
          })
          const session = getOrCreateSession(response.sessionId, ctx.params.cwd)
          session.configOptions = mapV1ConfigOptionsToV2(response.configOptions)
          return {
            sessionId: response.sessionId,
            configOptions: session.configOptions,
          }
        } catch (error) {
          throw toV2RequestError(error, 'Failed to create session')
        }
      })
      .onRequest(v2Methods.agent.session.list, async (ctx) => {
        if (downstreamCaps.sessionCapabilities?.list == null) {
          throw V2RequestError.methodNotFound(v2Methods.agent.session.list)
        }
        if (ctx.params.cwd !== undefined && ctx.params.cwd !== null && !isAbsoluteValidPath(ctx.params.cwd)) {
          throw V2RequestError.invalidParams({ cwd: ctx.params.cwd }, 'cwd must be a valid absolute path')
        }
        const downstream = requireDownstream()
        try {
          const response = await downstream.agent.request('session/list', {
            ...(ctx.params.cwd !== undefined ? { cwd: ctx.params.cwd } : {}),
            ...(ctx.params.cursor !== undefined ? { cursor: ctx.params.cursor } : {}),
          })
          return {
            sessions: response.sessions.map((info) => ({
              sessionId: info.sessionId,
              cwd: info.cwd,
              ...(info.additionalDirectories !== undefined ? { additionalDirectories: info.additionalDirectories } : {}),
              ...(info.title !== undefined ? { title: info.title } : {}),
              ...(info.updatedAt !== undefined ? { updatedAt: info.updatedAt } : {}),
              ...(info._meta !== undefined ? { _meta: info._meta } : {}),
            })),
            ...(response.nextCursor !== undefined ? { nextCursor: response.nextCursor } : {}),
          }
        } catch (error) {
          throw toV2RequestError(error, 'Failed to list sessions')
        }
      })
      .onRequest(v2Methods.agent.session.setConfigOption, async (ctx) => {
        const session = requireActiveSession(ctx.params.sessionId)
        const downstream = requireDownstream()
        let v1Request: V1SetSessionConfigOptionRequest
        if (ctx.params.type === 'boolean' && typeof ctx.params.value === 'boolean') {
          v1Request = {
            sessionId: ctx.params.sessionId,
            configId: ctx.params.configId,
            type: 'boolean',
            value: ctx.params.value,
          }
        } else if (ctx.params.type === 'id' && typeof ctx.params.value === 'string') {
          v1Request = {
            sessionId: ctx.params.sessionId,
            configId: ctx.params.configId,
            value: ctx.params.value,
          }
        } else {
          throw V2RequestError.invalidParams(
            { type: (ctx.params as { type?: unknown }).type },
            'Unsupported config option value type',
          )
        }
        try {
          const response = await downstream.agent.request('session/set_config_option', v1Request)
          const mapped = mapV1ConfigOptionsToV2(response.configOptions)
          session.configOptions = mapped
          return { configOptions: mapped }
        } catch (error) {
          throw toV2RequestError(error, 'Failed to set config option')
        }
      })
      .onRequest(v2Methods.agent.session.prompt, async (ctx): Promise<V2PromptResponse> => {
        const session = requireActiveSession(ctx.params.sessionId)
        if (!Array.isArray(ctx.params.prompt) || ctx.params.prompt.length === 0) {
          throw V2RequestError.invalidParams(undefined, 'prompt must contain at least one content block')
        }
        await indexStore.load()

        const rawKey = ctx.params.idempotencyKey
        const idempotencyKey = typeof rawKey === 'string' && rawKey.length > 0 ? rawKey : undefined

        if (idempotencyKey !== undefined) {
          const inFlight = session.inFlightByKey.get(idempotencyKey)
          if (inFlight !== undefined) {
            return inFlight
          }
          const existing = indexStore.getPrompt(session.sessionId, idempotencyKey)
          if (existing !== undefined) {
            if (existing.status === 'unknown') {
              throw new V2RequestError(
                NEEDS_RECONCILE_ERROR_CODE,
                'Prompt outcome is unknown and needs reconciliation before retrying',
                { needsReconcile: true, messageId: existing.messageId, idempotencyKey },
              )
            }
            return { messageId: existing.messageId }
          }
        }

        const messageId = indexStore.allocateId(session.sessionId, 'msg')
        let resolveInserted!: (response: V2PromptResponse) => void
        let rejectInserted!: (error: unknown) => void
        const insertedPromise = new Promise<V2PromptResponse>((resolve, reject) => {
          resolveInserted = resolve
          rejectInserted = reject
        })

        const queued: QueuedPrompt = {
          messageId,
          prompt: ctx.params.prompt,
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
          ...(ctx.params._meta !== undefined ? { meta: ctx.params._meta } : {}),
          cancelled: false,
          resolveInserted,
          rejectInserted,
        }

        if (idempotencyKey !== undefined) {
          session.inFlightByKey.set(idempotencyKey, insertedPromise)
          void insertedPromise.finally(() => {
            if (session.inFlightByKey.get(idempotencyKey) === insertedPromise) {
              session.inFlightByKey.delete(idempotencyKey)
            }
          }).catch(() => {})
        }

        session.promptQueue.push(queued)
        void pumpQueue(session)
        return insertedPromise
      })
      .onRequest(v2Methods.agent.session.resume, async (ctx) => {
        if (!isAbsoluteValidPath(ctx.params.cwd)) {
          throw V2RequestError.invalidParams({ cwd: ctx.params.cwd }, 'cwd must be a valid absolute path')
        }
        const replayFrom = ctx.params.replayFrom
        let shouldReplay = false
        if (replayFrom !== undefined && replayFrom !== null) {
          if (typeof replayFrom === 'object' && replayFrom.type === 'start') {
            shouldReplay = true
          } else {
            throw V2RequestError.invalidParams({ replayFrom }, 'Unsupported replayFrom cursor')
          }
        }

        const meta = prepareSystemPromptMeta(ctx.params.systemPrompt, ctx.params._meta, enableSystemPromptAppend)
        const mcpServers = mapMcpServersToV1(ctx.params.mcpServers as never, advertisedCaps.session?.mcp)
        const downstream = requireDownstream()
        await indexStore.load()

        const session = getOrCreateSession(ctx.params.sessionId, ctx.params.cwd)
        // Always cancel pending permissions when resuming/replaying.
        cancelAllPendingPermissions(session)

        if (shouldReplay) {
          if (downstreamCaps.loadSession !== true) {
            throw V2RequestError.methodNotFound('session/load')
          }
          session.replaying = true
          session.suppressUpdates = false
          session.tools.clear()
          session.replay = {
            userSeq: 0,
            agentSeq: 0,
            thoughtSeq: 0,
            toolSeq: 0,
            planSeq: 0,
            lastKind: null,
            currentUserMessageId: null,
            currentAgentMessageId: null,
            currentThoughtMessageId: null,
            emittedUpserts: new Set(),
          }
          try {
            const response = await downstream.agent.request('session/load', {
              sessionId: ctx.params.sessionId,
              cwd: ctx.params.cwd,
              mcpServers,
              ...(meta !== undefined ? { _meta: meta } : {}),
            })
            const configOptions = mapV1ConfigOptionsToV2(response.configOptions)
            session.configOptions = configOptions
            await indexStore.save()
            // Emit replay_complete ONCE before current state snapshot.
            emitUpdate(session, { sessionUpdate: 'replay_complete' })
            session.replaying = false
            session.replay = null
            if (session.foreground === 'idle') {
              emitState(session, currentIdleSnapshot(session))
            } else {
              emitState(session, { state: session.foreground })
            }
            void pumpQueue(session)
            return { configOptions }
          } catch (error) {
            session.replaying = false
            session.replay = null
            throw toV2RequestError(error, 'Failed to replay session')
          }
        }

        // No replay requested: prefer downstream session/resume; fall back to loadSession with suppressed replay only if resume is absent.
        const hasResume = downstreamCaps.sessionCapabilities?.resume != null
        const hasLoad = downstreamCaps.loadSession === true
        if (!hasResume && !hasLoad) {
          throw V2RequestError.methodNotFound(v2Methods.agent.session.resume)
        }
        if (!hasResume) {
          session.suppressUpdates = true
        }
        try {
          const response = hasResume
            ? await downstream.agent.request('session/resume', {
                sessionId: ctx.params.sessionId,
                cwd: ctx.params.cwd,
                mcpServers,
                ...(meta !== undefined ? { _meta: meta } : {}),
              })
            : await downstream.agent.request('session/load', {
                sessionId: ctx.params.sessionId,
                cwd: ctx.params.cwd,
                mcpServers,
                ...(meta !== undefined ? { _meta: meta } : {}),
              })
          session.suppressUpdates = false
          const configOptions = mapV1ConfigOptionsToV2(response.configOptions)
          session.configOptions = configOptions
          if (session.foreground === 'idle') {
            emitState(session, currentIdleSnapshot(session))
          } else {
            emitState(session, { state: session.foreground })
          }
          void pumpQueue(session)
          return { configOptions }
        } catch (error) {
          session.suppressUpdates = false
          throw toV2RequestError(error, 'Failed to resume session')
        }
      })
      .onNotification(v2Methods.agent.session.cancel, async (ctx) => {
        const session = sessions.get(ctx.params.sessionId)
        if (session === undefined || session.closed) return

        // Cancel queued (uninserted) prompts immediately with -32800.
        while (session.promptQueue.length > 0) {
          const queued = session.promptQueue.shift()!
          queued.cancelled = true
          queued.rejectInserted(V2RequestError.requestCancelled())
        }

        // Cancel pending permissions for active foreground work.
        cancelAllPendingPermissions(session)

        // If a prompt is already inserted downstream, keep its RPC response and forward session/cancel.
        if (session.activeTurn !== null) {
          session.activeTurn.cancelledAfterInsert = true
        }
        if (downstreamConnection !== null && !downstreamExited) {
          try {
            await downstreamConnection.agent.notify('session/cancel', {
              sessionId: session.sessionId,
            })
          } catch {
            // Ignore write errors if downstream is exiting.
          }
        }
      })
      .onRequest(v2Methods.agent.session.close, async (ctx) => {
        const session = sessions.get(ctx.params.sessionId)
        if (session === undefined || session.closed) {
          return {}
        }
        session.closed = true
        cancelAllPendingPermissions(session)
        while (session.promptQueue.length > 0) {
          const queued = session.promptQueue.shift()!
          queued.cancelled = true
          queued.rejectInserted(V2RequestError.requestCancelled())
        }
        if (session.activeTurn !== null) {
          session.activeTurn.cancelledAfterInsert = true
          if (downstreamConnection !== null && !downstreamExited) {
            await downstreamConnection.agent
              .notify('session/cancel', { sessionId: session.sessionId })
              .catch(() => {})
          }
        }
        if (downstreamConnection !== null && !downstreamExited && downstreamCaps.sessionCapabilities?.close != null) {
          let closeTimer: ReturnType<typeof setTimeout> | undefined
          const timeoutPromise = new Promise<'timeout'>((resolve) => {
            closeTimer = setTimeout(() => resolve('timeout'), closeTimeoutMs)
            closeTimer.unref?.()
          })
          try {
            const outcome = await Promise.race([
              downstreamConnection.agent
                .request('session/close', { sessionId: session.sessionId })
                .then(() => 'ok' as const)
                .catch((error: unknown) => {
                  if (error instanceof V1RequestError && error.code === -32002) return 'ok' as const
                  log(`[agy-bridge] downstream session/close failed: ${formatDiagnostic(error)}`)
                  return 'error' as const
                }),
              timeoutPromise,
            ])
            if (outcome === 'timeout') {
              log(`[agy-bridge] downstream session/close timed out after ${closeTimeoutMs}ms; terminating child`)
              await terminateChild()
            }
          } finally {
            if (closeTimer !== undefined) clearTimeout(closeTimer)
          }
        }
        return {}
      })
  }

  return {
    get childPid(): number | undefined {
      return child?.pid
    },
    connect(stream: V2Stream): V2AgentConnection {
      const app = buildUpstreamApp()
      const conn = app.connect(stream)
      upstreamConnection = conn
      void conn.closed.then(() => {
        for (const session of sessions.values()) {
          cancelAllPendingPermissions(session)
        }
      })
      return conn
    },
    async close(): Promise<void> {
      if (closing) return
      closing = true
      for (const session of sessions.values()) {
        session.closed = true
        cancelAllPendingPermissions(session)
        rejectQueuedPrompts(session, V2RequestError.requestCancelled())
      }
      await terminateChild()
      downstreamConnection?.close()
      downstreamConnection = null
      upstreamConnection?.close()
      upstreamConnection = null
      await indexStore.flush()
    },
  }
}
