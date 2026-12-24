import type { Readable, Writable } from 'node:stream'
import { Readable as NodeReadable, Writable as NodeWritable } from 'node:stream'
import type {
  RequestPermissionRequest as V1PermissionRequest,
  RequestPermissionResponse as V1PermissionResponse,
  SessionNotification as V1SessionNotification,
} from '@agentclientprotocol/sdk'
import {
  client as createV2Client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
} from '@agentclientprotocol/sdk/experimental/v2'
import type {
  ClientConnection,
  InitializeRequest,
  InitializeResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  RequestPermissionRequest as V2PermissionRequest,
  RequestPermissionResponse as V2PermissionResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionTitleRequest,
  SetSessionTitleResponse,
  UpdateSessionNotification,
} from '@agentclientprotocol/sdk/experimental/v2'
import {
  AcpV2ReplayGuard,
  FOLIO_NOTIFICATIONS,
  agentCapabilitiesSchema,
  applyAcpV2Update,
  completeDeltaSchema,
  createAcpV2EntityState,
  messageAbandonedSchema,
  negotiateAcpProtocol,
  taskProgressSchema,
  wbMethodSchemas,
} from '@folio/protocol'
import type {
  AcpProtocolVersion,
  AcpV2EntityState,
  AcpV2SessionUpdateLike,
  AgentCapabilitiesLike,
  CompleteDelta,
  MessageAbandoned,
  TaskProgress,
  WbMethodName,
  WbParams,
  WbResult,
} from '@folio/protocol'
import { BackendProtocolError, BackendUnavailableError } from '../app/errors.ts'

/** What the backend sends us unprompted. */
export interface AcpClientHooks {
  sessionUpdate(notification: V1SessionNotification): void
  /** Must answer; `signal` aborts when the backend withdraws the request or the connection closes. */
  requestPermission(params: V1PermissionRequest, signal: AbortSignal): Promise<V1PermissionResponse>
  completeDelta(delta: CompleteDelta): void
  taskProgress(progress: TaskProgress): void
  messageAbandoned(abandoned: MessageAbandoned): void
}

export interface AgentInfo {
  name: string
  title?: string | null
  version: string
}

/** Raised when an ACP v2 `initialize` handshake receives an ACP v1 response and downgrade is negotiated. */
export class AcpDowngradeRequiredError extends Error {
  override readonly name = 'AcpDowngradeRequiredError'
  readonly targetVersion: AcpProtocolVersion
  constructor(targetVersion: AcpProtocolVersion, message: string) {
    super(message)
    this.targetVersion = targetVersion
  }
}

export interface AcpV2Hooks extends AcpClientHooks {
  /** Optional raw ACP v2 notification observer (structured entity upserts + state snapshots). */
  v2SessionUpdate?(notification: UpdateSessionNotification): void
}

/** Normalizes ACP v2 `InitializeResponse.capabilities` into the shared `AgentCapabilitiesLike` shape for feature gating. */
export function normalizeV2Capabilities(raw: InitializeResponse['capabilities']): AgentCapabilitiesLike {
  if (raw === undefined || raw === null) return {}
  const candidate: Record<string, unknown> = {}
  const session = raw.session
  if (session !== undefined && session !== null) {
    // In ACP v2, supplying `session: {}` advertises the baseline session methods including `session/list` and `session/resume`.
    candidate['loadSession'] = true
    candidate['sessionCapabilities'] = {
      list: {},
      resume: {},
      ...(session.delete !== undefined && session.delete !== null ? { delete: {} } : {}),
    }
    if (session.prompt !== undefined && session.prompt !== null) {
      candidate['promptCapabilities'] = {
        ...(session.prompt.image !== undefined && session.prompt.image !== null ? { image: true } : {}),
        ...(session.prompt.audio !== undefined && session.prompt.audio !== null ? { audio: true } : {}),
        ...(session.prompt.embeddedContext !== undefined && session.prompt.embeddedContext !== null ? { embeddedContext: true } : {}),
      }
    }
    if (session.mcp !== undefined && session.mcp !== null) {
      candidate['mcpCapabilities'] = {
        ...(session.mcp.http !== undefined && session.mcp.http !== null ? { http: true } : {}),
      }
    }
  }
  const meta: Record<string, unknown> = raw._meta !== undefined && raw._meta !== null ? { ...raw._meta } : {}
  if (session?.systemPrompt !== undefined && session.systemPrompt !== null) {
    meta['systemPromptAppend'] = true
  }
  if (Object.keys(meta).length > 0) candidate['_meta'] = meta
  const parsed = agentCapabilitiesSchema.safeParse(candidate)
  return parsed.success ? parsed.data : {}
}

/** Normalizes ACP v2 `configOptions` (preserving `configId`, `category`, groups, boolean, and unknown options). */
export function normalizeV2ConfigOptions(options: readonly unknown[] | undefined | null): unknown[] {
  if (!Array.isArray(options)) return []
  return options.map(raw => {
    if (typeof raw !== 'object' || raw === null) return raw
    const rec = raw as Record<string, unknown>
    const id = typeof rec['configId'] === 'string' ? rec['configId'] : typeof rec['id'] === 'string' ? rec['id'] : undefined
    if (id === undefined) return raw
    return {
      ...rec,
      id,
      configId: id,
    }
  })
}

/**
 * Converts an ACP v2 session update into ONE Gateway-compatible notification.
 * Full message updates (`user_message`/`agent_message`/`agent_thought`) are forwarded
 * intact so the frontend replaces by `messageId` instead of turning replacements into appends.
 */
function bridgeV2UpdateToGateway(sessionId: string, update: AcpV2SessionUpdateLike): V1SessionNotification[] {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk':
    case 'user_message_chunk':
    case 'agent_message':
    case 'agent_thought':
    case 'user_message':
    case 'notice':
    case 'state_update':
    case 'replay_complete':
      return [{ sessionId, update: update as unknown as V1SessionNotification['update'] }]

    case 'config_option_update': {
      const cfg = update as { sessionUpdate: 'config_option_update'; configOptions?: readonly unknown[] }
      return [
        {
          sessionId,
          update: {
            ...cfg,
            configOptions: normalizeV2ConfigOptions(cfg.configOptions),
          } as unknown as V1SessionNotification['update'],
        },
      ]
    }

    case 'tool_call':
    case 'tool_call_update': {
      const tc = update as Extract<AcpV2SessionUpdateLike, { sessionUpdate: 'tool_call_update' }> & { sessionUpdate: 'tool_call' | 'tool_call_update' }
      return [
        {
          sessionId,
          update: {
            sessionUpdate: tc.sessionUpdate,
            toolCallId: tc.toolCallId,
            ...(tc.name !== undefined ? { name: tc.name } : {}),
            ...(tc.title !== undefined ? { title: tc.title } : {}),
            ...(tc.kind !== undefined ? { kind: tc.kind } : {}),
            ...(tc.status !== undefined ? { status: tc.status } : {}),
            ...(tc.rawInput !== undefined ? { rawInput: tc.rawInput } : {}),
            ...(tc.rawOutput !== undefined ? { rawOutput: tc.rawOutput } : {}),
            ...(tc.locations !== undefined ? { locations: tc.locations } : {}),
            ...(tc.content !== undefined ? { content: tc.content } : {}),
            ...(tc._meta !== undefined && tc._meta !== null ? { _meta: tc._meta } : {}),
          } as unknown as V1SessionNotification['update'],
        },
      ]
    }

    default:
      return []
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function parseMcpQualifiedName(name: string): { server: string; tool: string } | undefined {
  if (!name.startsWith('mcp__')) return undefined
  const parts = name.split('__')
  if (parts.length < 3 || !parts[1] || !parts[2]) return undefined
  return { server: parts[1], tool: parts.slice(2).join('__') }
}

function parseServerToolTitle(title: string | undefined): { server: string; tool: string } | undefined {
  if (title === undefined) return undefined
  const match = /^([A-Za-z0-9_.-]+):\s*([A-Za-z0-9_.:/-]+)$/.exec(title.trim())
  if (match === null || !match[1] || !match[2]) return undefined
  return { server: match[1], tool: match[2] }
}

function parseDescriptionToolName(description: string | undefined): string | undefined {
  if (description === undefined) return undefined
  const match = /\btool\s+["'`]?([A-Za-z0-9_.:-]+)["'`]?/i.exec(description)
  return match?.[1]
}

function bridgeV2PermissionToV1(params: V2PermissionRequest, state?: AcpV2EntityState): V1PermissionRequest {
  const subject = params.subject
  const subjectRecord = subject !== undefined && subject !== null ? (subject as Record<string, unknown>) : undefined
  const tc =
    subjectRecord?.['type'] === 'tool_call' && typeof subjectRecord['toolCall'] === 'object' && subjectRecord['toolCall'] !== null
      ? (subjectRecord['toolCall'] as Record<string, unknown>)
      : undefined
  const toolCallId =
    tc !== undefined && typeof tc['toolCallId'] === 'string' && tc['toolCallId'] !== ''
      ? tc['toolCallId']
      : `perm-${Date.now()}`
  const existing = state?.toolCalls.get(toolCallId)
  const tcContent = Array.isArray(tc?.['content']) ? tc['content'] : existing?.content
  const commandText =
    subjectRecord?.['type'] === 'command' && typeof subjectRecord['command'] === 'string' ? subjectRecord['command'] : undefined
  const descriptionParts: string[] = []
  if (typeof params.description === 'string' && params.description !== '') descriptionParts.push(params.description)
  if (commandText !== undefined && commandText !== '') descriptionParts.push(`命令：\`${commandText}\``)
  const content =
    tcContent !== undefined && tcContent.length > 0
      ? tcContent
      : descriptionParts.length > 0
        ? [{ type: 'content', content: { type: 'text', text: descriptionParts.join('\n\n') } }]
        : undefined
  const rawInput = tc?.['rawInput'] ?? existing?.rawInput ?? (commandText !== undefined ? { command: commandText } : undefined)
  const locations = Array.isArray(tc?.['locations']) ? tc['locations'] : existing?.locations
  const kind = (typeof tc?.['kind'] === 'string' ? tc['kind'] : existing?.kind) ?? (subjectRecord?.['type'] === 'command' ? 'execute' : undefined)
  const title = params.title || (typeof tc?.['title'] === 'string' ? tc['title'] : existing?.title ?? '')

  // Correlate MCP tool identity from the prior `tool_call_update` entity (`McpToolReporter`
  // populates `title: "<server>: <tool>"`, `rawInput: { server, tool }`, `_meta.is_mcp_tool_call`)
  // and from `params._meta.is_mcp_tool_approval` so policy resolution and PermissionCard see it.
  const rawInputRec = asRecord(rawInput)
  const paramsMeta = asRecord(params._meta)
  const existingMeta = asRecord(existing?.meta)
  const tcName = nonEmptyString(tc?.['name']) ?? nonEmptyString(existing?.name)
  const parsedName = tcName !== undefined ? parseMcpQualifiedName(tcName) : undefined
  const fromTitle = parseServerToolTitle(nonEmptyString(existing?.title) ?? nonEmptyString(tc?.['title']))
  const mcpServer =
    nonEmptyString(rawInputRec?.['server'])
    ?? nonEmptyString(rawInputRec?.['serverName'])
    ?? parsedName?.server
    ?? fromTitle?.server
  const mcpTool =
    nonEmptyString(rawInputRec?.['tool'])
    ?? nonEmptyString(rawInputRec?.['toolName'])
    ?? parsedName?.tool
    ?? fromTitle?.tool
    ?? parseDescriptionToolName(nonEmptyString(rawInputRec?.['description']) ?? nonEmptyString(params.description))
  const isMcpApproval =
    paramsMeta?.['is_mcp_tool_approval'] === true
    || existingMeta?.['is_mcp_tool_call'] === true
    || parsedName !== undefined
    || mcpServer !== undefined
    || title.trim() === 'Run MCP tool?'
  const rawName =
    tcName
    ?? (mcpServer !== undefined && mcpTool !== undefined ? `mcp__${mcpServer}__${mcpTool}` : mcpTool)
  const mergedMeta: Record<string, unknown> = {
    ...(existingMeta ?? {}),
    ...(paramsMeta ?? {}),
    ...(mcpServer === undefined ? {} : { mcpServer }),
    ...(mcpTool === undefined ? {} : { toolName: mcpTool }),
    ...(isMcpApproval ? { is_mcp_tool_approval: true } : {}),
  }

  const toolCall: V1PermissionRequest['toolCall'] & { name?: string; _meta?: Record<string, unknown> } = {
    toolCallId,
    title,
    ...(rawName === undefined ? {} : { name: rawName }),
    ...(kind === undefined ? {} : { kind: kind as V1PermissionRequest['toolCall']['kind'] }),
    ...(locations === undefined ? {} : { locations: locations as V1PermissionRequest['toolCall']['locations'] }),
    ...(rawInput === undefined ? {} : { rawInput }),
    ...(content === undefined ? {} : { content: content as V1PermissionRequest['toolCall']['content'] }),
    ...(Object.keys(mergedMeta).length === 0 ? {} : { _meta: mergedMeta }),
  }
  return {
    sessionId: params.sessionId,
    toolCall,
    options: params.options.map(opt => ({
      optionId: opt.optionId,
      name: opt.name,
      kind: opt.kind as V1PermissionRequest['options'][number]['kind'],
    })),
  }
}

/**
 * Real ACP v2 client over stdio using `@agentclientprotocol/sdk/experimental/v2`.
 *
 * Maintains structured entity state per session (upserts + `_meta` key-patch rules),
 * enforces the `session/resume` replay boundary (suppressing replayed permissions and
 * verifying post-replay `state_update` snapshots), and negotiates protocol version with
 * explicit v2 -> v1 downgrade signaling.
 */
export class AcpV2Client {
  readonly protocolVersion: AcpProtocolVersion = 2
  readonly #connection: ClientConnection
  readonly #entities = new Map<string, AcpV2EntityState>()
  readonly #replayGuard = new AcpV2ReplayGuard()
  readonly #idleWaiters = new Map<string, Array<{ resolve(stopReason: string): void; reject(error: Error): void }>>()
  #capabilities: AgentCapabilitiesLike | null = null
  #agentInfo: AgentInfo | undefined
  #downstreamVersion: number | undefined
  #downstreamAgentInfo: AgentInfo | undefined
  #supportsSystemPrompt = false
  #supportsSessionTitle = false
  #supportsSessionDelete = false

  private constructor(connection: ClientConnection) {
    this.#connection = connection
    void connection.closed.then(() => {
      for (const [sessionId, waiters] of [...this.#idleWaiters]) {
        this.#idleWaiters.delete(sessionId)
        for (const waiter of waiters) waiter.reject(new BackendUnavailableError('the AI backend connection closed'))
      }
    })
  }

  static connect(io: { stdin: Writable; stdout: Readable }, hooks: AcpV2Hooks): AcpV2Client {
    const stream = ndJsonStream(
      NodeWritable.toWeb(io.stdin) as WritableStream<Uint8Array>,
      NodeReadable.toWeb(io.stdout) as ReadableStream<Uint8Array>,
    )
    const guard = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A): void => {
      try {
        fn(...args)
      } catch {
        // dropped on purpose
      }
    }
    const app = createV2Client({ name: 'folio-server-v2' })
      .onNotification(methods.client.session.update, ({ params }) => {
        instance.#handleSessionUpdate(params, hooks)
      })
      .onNotification(FOLIO_NOTIFICATIONS.completeDelta, completeDeltaSchema, ({ params }) => guard(hooks.completeDelta)(params))
      .onNotification(FOLIO_NOTIFICATIONS.taskProgress, taskProgressSchema, ({ params }) => guard(hooks.taskProgress)(params))
      .onNotification(FOLIO_NOTIFICATIONS.messageAbandoned, messageAbandonedSchema, ({ params }) => guard(hooks.messageAbandoned)(params))
      .onRequest(methods.client.session.requestPermission, async ({ params, signal }): Promise<V2PermissionResponse> => {
        // Replay boundary rule: historical permission prompts inside `session/resume` replay MUST NOT re-activate.
        if (instance.#replayGuard.isReplaying(params.sessionId)) {
          return { outcome: { outcome: 'cancelled' } }
        }
        const v1Req = bridgeV2PermissionToV1(params, instance.#entities.get(params.sessionId))
        const v1Res = await hooks.requestPermission(v1Req, signal)
        if (v1Res.outcome.outcome === 'selected') {
          return { outcome: { outcome: 'selected', optionId: v1Res.outcome.optionId } }
        }
        return { outcome: { outcome: 'cancelled' } }
      })

    const instance: AcpV2Client = new AcpV2Client(app.connect(stream))
    return instance
  }

  #entityOf(sessionId: string): AcpV2EntityState {
    let state = this.#entities.get(sessionId)
    if (state === undefined) {
      state = createAcpV2EntityState()
      this.#entities.set(sessionId, state)
    }
    return state
  }

  #handleSessionUpdate(notification: UpdateSessionNotification, hooks: AcpV2Hooks): void {
    const state = this.#entityOf(notification.sessionId)
    const update = notification.update as unknown as AcpV2SessionUpdateLike
    const result = applyAcpV2Update(state, update)
    this.#replayGuard.observe(notification.sessionId, result)

    if (hooks.v2SessionUpdate !== undefined) {
      try {
        hooks.v2SessionUpdate(notification)
      } catch {
        // dropped
      }
    }

    for (const bridged of bridgeV2UpdateToGateway(notification.sessionId, update)) {
      try {
        hooks.sessionUpdate(bridged)
      } catch {
        // dropped
      }
    }

    if (result.completedTurn) {
      const waiters = this.#idleWaiters.get(notification.sessionId)
      if (waiters !== undefined && waiters.length > 0) {
        this.#idleWaiters.delete(notification.sessionId)
        const stopReason = state.lastStopReason ?? 'end_turn'
        for (const waiter of waiters) waiter.resolve(stopReason)
      }
    }
  }

  /** Performs ACP v2 `initialize` and negotiates protocol version (strictly rejects v1 unless `allowDowngrade: true`). */
  async initialize(clientInfo: { name: string; version: string }, options: { allowDowngrade?: boolean } = {}): Promise<InitializeResponse> {
    const request: InitializeRequest = {
      protocolVersion: PROTOCOL_VERSION,
      info: clientInfo,
      capabilities: {},
    }
    const response = await this.#connection.agent.request(methods.agent.initialize, request)
    const negotiated = negotiateAcpProtocol(2, response.protocolVersion, { allowDowngrade: options.allowDowngrade === true })
    if (!negotiated.accepted) {
      throw new BackendProtocolError(negotiated.reason ?? `unsupported ACP version ${response.protocolVersion}`)
    }
    if (negotiated.downgraded && negotiated.version !== undefined) {
      throw new AcpDowngradeRequiredError(negotiated.version, negotiated.reason ?? 'downgrade to ACP v1')
    }
    this.#capabilities = normalizeV2Capabilities(response.capabilities)
    this.#supportsSystemPrompt = response.capabilities?.session?.systemPrompt != null
    this.#supportsSessionTitle = response.capabilities?.session?.title != null
    this.#supportsSessionDelete = response.capabilities?.session?.delete != null
    const bridgeMeta = (response.capabilities?._meta as Record<string, unknown> | null | undefined)?.['folioBridge']
    if (typeof bridgeMeta === 'object' && bridgeMeta !== null) {
      const rec = bridgeMeta as Record<string, unknown>
      if (typeof rec['downstreamProtocolVersion'] === 'number') this.#downstreamVersion = rec['downstreamProtocolVersion']
      const dInfo = rec['downstreamAgentInfo']
      if (typeof dInfo === 'object' && dInfo !== null && typeof (dInfo as Record<string, unknown>)['name'] === 'string') {
        const info = dInfo as Record<string, unknown>
        this.#downstreamAgentInfo = {
          name: info['name'] as string,
          title: typeof info['title'] === 'string' ? info['title'] : null,
          version: typeof info['version'] === 'string' ? info['version'] : '',
        }
      }
    }
    this.#agentInfo = {
      name: response.info.name,
      title: response.info.title ?? null,
      version: response.info.version,
    }
    return response
  }

  get capabilities(): AgentCapabilitiesLike | null {
    return this.#capabilities
  }

  get agentInfo(): AgentInfo | undefined {
    return this.#agentInfo
  }

  get downstreamVersion(): number | undefined {
    return this.#downstreamVersion
  }

  get downstreamAgentInfo(): AgentInfo | undefined {
    return this.#downstreamAgentInfo
  }

  get supportsSystemPrompt(): boolean {
    return this.#supportsSystemPrompt
  }

  get supportsSessionTitle(): boolean {
    return this.#supportsSessionTitle
  }

  get supportsSessionDelete(): boolean {
    return this.#supportsSessionDelete
  }

  get closed(): Promise<void> {
    return this.#connection.closed
  }

  close(): void {
    this.#connection.close()
  }

  /** Returns the current structured entity state of a session (for diagnostics & verification). */
  entityState(sessionId: string): AcpV2EntityState | undefined {
    return this.#entities.get(sessionId)
  }

  async #guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      if (error instanceof RequestError || error instanceof BackendProtocolError || error instanceof AcpDowngradeRequiredError) throw error
      const closed = await Promise.race([
        this.#connection.closed.then(() => true),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 100).unref()),
      ])
      if (closed || this.#connection.signal.aborted) throw new BackendUnavailableError('the AI backend connection closed')
      throw error
    }
  }

  newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    return this.#guard(() => this.#connection.agent.request(methods.agent.session.new, params))
  }

  listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
    return this.#guard(() => this.#connection.agent.request(methods.agent.session.list, params))
  }

  /**
   * Resumes a session with an explicit ACP v2 replay boundary:
   * marks the session replaying until the agent's post-replay `state_update` snapshot arrives.
   * When `replayFrom` is provided, also checks for a `replay_complete` marker.
   */
  async resumeSession(
    params: ResumeSessionRequest,
  ): Promise<ResumeSessionResponse & { receivedSnapshot: boolean; receivedReplayComplete?: boolean; truncated?: boolean; hasHistory?: boolean }> {
    const state = this.#entityOf(params.sessionId)
    const beforeMessages = state.messages.size
    this.#replayGuard.begin(params.sessionId, state, {
      expectReplayComplete: params.replayFrom !== undefined && params.replayFrom !== null,
    })
    try {
      const response = await this.#guard(() => this.#connection.agent.request(methods.agent.session.resume, params))
      const boundary = this.#replayGuard.finish(params.sessionId, state)
      return {
        ...response,
        ...boundary,
        ...(state.messages.size > beforeMessages || state.messages.size > 0 ? { hasHistory: true } : {}),
      }
    } catch (error) {
      this.#replayGuard.finish(params.sessionId, state)
      throw error
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    this.#rejectWaiters(sessionId, new BackendUnavailableError('session closed'))
    try {
      await this.#guard(() => this.#connection.agent.request(methods.agent.session.close, { sessionId }))
    } catch (error) {
      // ACP v2 spec: `-32002` (session not found / not active) counts as a successful close.
      if (error instanceof RequestError && error.code === -32002) return
      throw error
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.#rejectWaiters(sessionId, new BackendUnavailableError('session deleted'))
    try {
      await this.#guard(() => this.#connection.agent.request(methods.agent.session.delete, { sessionId }))
    } catch (error) {
      // ACP v2 spec: `-32002` (session not found) means the session is already absent on the backend.
      if (error instanceof RequestError && error.code === -32002) return
      throw error
    }
  }

  #removeWaiter(sessionId: string, waiter: { resolve(stopReason: string): void; reject(error: Error): void }): void {
    const list = this.#idleWaiters.get(sessionId)
    if (list === undefined) return
    const idx = list.indexOf(waiter)
    if (idx >= 0) list.splice(idx, 1)
    if (list.length === 0) this.#idleWaiters.delete(sessionId)
  }

  #rejectWaiters(sessionId: string, error: Error): void {
    const list = this.#idleWaiters.get(sessionId)
    if (list === undefined) return
    this.#idleWaiters.delete(sessionId)
    for (const waiter of list) waiter.reject(error)
  }

  /**
   * Sends `session/prompt`, notifies `onAccepted(messageId)` immediately when acknowledged,
   * and waits for the live `state_update: idle` snapshot that ends foreground work.
   * Ensures waiters are ALWAYS removed on reject, early idle, abort, timeout, or close.
   */
  async prompt(
    params: PromptRequest,
    options: { onAccepted?: (messageId: string) => void; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<{ messageId: string; stopReason: string }> {
    const state = this.#entityOf(params.sessionId)
    const beforeCompletions = state.completionCount
    let settled = false
    let timer: NodeJS.Timeout | undefined
    let waiter!: { resolve(stopReason: string): void; reject(error: Error): void }
    const idlePromise = new Promise<string>((resolve, reject) => {
      waiter = {
        resolve: reason => {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          options.signal?.removeEventListener('abort', onAbort)
          this.#removeWaiter(params.sessionId, waiter)
          resolve(reason)
        },
        reject: err => {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          options.signal?.removeEventListener('abort', onAbort)
          this.#removeWaiter(params.sessionId, waiter)
          reject(err)
        },
      }
      let list = this.#idleWaiters.get(params.sessionId)
      if (list === undefined) {
        list = []
        this.#idleWaiters.set(params.sessionId, list)
      }
      list.push(waiter)
    })
    // Prevent unhandled rejections if abort, timeout, or close settles `idlePromise` while `prompt` RPC is still in flight.
    idlePromise.catch(() => undefined)
    const onAbort = (): void => {
      void this.cancel(params.sessionId).catch(() => undefined)
      waiter.reject(new DOMException('aborted', 'AbortError'))
    }
    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        waiter.reject(new DOMException('aborted', 'AbortError'))
        throw new DOMException('aborted', 'AbortError')
      }
      options.signal.addEventListener('abort', onAbort, { once: true })
    }
    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        void this.cancel(params.sessionId).catch(() => undefined)
        waiter.reject(new BackendProtocolError(`prompt timed out after ${options.timeoutMs} ms`))
      }, options.timeoutMs)
      timer.unref?.()
    }
    let response
    try {
      const promptRpc = this.#guard(() => this.#connection.agent.request(methods.agent.session.prompt, params))
      promptRpc.catch(() => undefined)
      const outcome = await Promise.race([
        promptRpc.then(value => ({ kind: 'rpc' as const, value })),
        idlePromise.then(value => ({ kind: 'idle' as const, value })),
      ])
      if (outcome.kind === 'idle') {
        return { messageId: '', stopReason: outcome.value }
      }
      response = outcome.value
    } catch (error) {
      waiter.reject(error instanceof Error ? error : new Error(String(error)))
      // Suppress unhandled rejection since we rethrow below.
      idlePromise.catch(() => undefined)
      throw error
    }
    try {
      options.onAccepted?.(response.messageId)
    } catch {
      // observer errors never abort the turn
    }
    if (state.completionCount > beforeCompletions && state.foreground === 'idle') {
      const stopReason = state.lastStopReason ?? 'end_turn'
      waiter.resolve(stopReason)
      return { messageId: response.messageId, stopReason }
    }
    const stopReason = await idlePromise
    return { messageId: response.messageId, stopReason }
  }

  setConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
    return this.#guard(() => this.#connection.agent.request(methods.agent.session.setConfigOption, params))
  }

  setSessionTitle(params: SetSessionTitleRequest): Promise<SetSessionTitleResponse> {
    return this.#guard(() => this.#connection.agent.request(methods.agent.session.setTitle, params))
  }

  cancel(sessionId: string): Promise<void> {
    return this.#connection.agent.notify(methods.agent.session.cancel, { sessionId })
  }

  async wb<M extends WbMethodName>(method: M, params: WbParams<M>, signal?: AbortSignal): Promise<WbResult<M>> {
    const raw = await this.#guard(() =>
      this.#connection.agent.request<unknown, WbParams<M>>(method, params, signal === undefined ? undefined : { cancellationSignal: signal }),
    )
    const parsed = wbMethodSchemas[method].result.safeParse(raw)
    if (!parsed.success) {
      throw new BackendProtocolError(`backend returned an invalid ${method} result: ${parsed.error.issues[0]?.message ?? 'unknown'}`)
    }
    return parsed.data
  }
}
