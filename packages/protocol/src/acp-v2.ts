/**
 * ACP v2 protocol negotiation, structured entity upsert, metadata patching,
 * and `session/resume` replay boundary semantics.
 *
 * Follows the ACP v2 specification:
 *  - Top-level `_meta` on upsert updates patches stored metadata by key:
 *    omission leaves it unchanged, `null` clears it, null-valued keys are removed,
 *    and other values replace their key whole without nested merging. `{}` does nothing.
 *    Metadata on chunks, content items, snapshots, and `plan_update` is NOT an entity patch.
 *  - `state_update` is an aggregate foreground snapshot (`running` | `idle` | `requires_action`),
 *    not a per-prompt completion counter. Repeated `idle` snapshots are idempotent.
 *  - Every successful `session/resume` sends a current `state_update` snapshot after any
 *    replayed history and before its response, closing the replay boundary without
 *    re-activating historical permission prompts or incrementing completion counts.
 */

export type AcpProtocolVersion = 1 | 2

export const ACP_PROTOCOL_VERSIONS = [2, 1] as const

export interface AcpNegotiationResult {
  readonly accepted: boolean
  readonly version?: AcpProtocolVersion
  readonly downgraded: boolean
  readonly reason?: string
}

/**
 * Negotiates ACP wire version between client preference and agent response.
 * Supports automatic v2 -> v1 fallback when the client prefers v2 but the agent only speaks v1.
 */
export function negotiateAcpProtocol(
  preferred: AcpProtocolVersion,
  advertised: number,
  options: { allowDowngrade?: boolean } = {},
): AcpNegotiationResult {
  const allowDowngrade = options.allowDowngrade !== false
  if (advertised === preferred) {
    return { accepted: true, version: preferred, downgraded: false }
  }
  if (preferred === 2 && advertised === 1 && allowDowngrade) {
    return {
      accepted: true,
      version: 1,
      downgraded: true,
      reason: 'agent advertised ACP v1; downgraded from v2 to v1',
    }
  }
  return {
    accepted: false,
    downgraded: false,
    reason: `incompatible ACP protocol version: preferred ${preferred}, agent advertised ${advertised}`,
  }
}

/**
 * Applies ACP v2 top-level `_meta` patch rules:
 *  - `patch === undefined`: leaves stored metadata unchanged.
 *  - `patch === null`: clears stored metadata (`undefined`).
 *  - `patch` is `{}`: leaves stored metadata unchanged.
 *  - key set to `null`: removes key from stored metadata.
 *  - any other value: replaces key whole (no nested object merge).
 */
export function applyMetaPatch(
  existing: Record<string, unknown> | undefined,
  patch: Record<string, unknown> | null | undefined,
): Record<string, unknown> | undefined {
  if (patch === undefined) return existing
  if (patch === null) return undefined
  const entries = Object.entries(patch)
  if (entries.length === 0) return existing
  const next: Record<string, unknown> = existing === undefined ? {} : { ...existing }
  for (const [key, value] of entries) {
    if (value === null) delete next[key]
    else next[key] = value
  }
  return Object.keys(next).length === 0 ? undefined : next
}

export interface AcpV2ContentBlock {
  type: string
  text?: string
  [key: string]: unknown
}

export interface AcpV2MessageEntity {
  readonly messageId: string
  readonly role: 'user' | 'agent' | 'thought'
  content: AcpV2ContentBlock[]
  meta?: Record<string, unknown>
}

export interface AcpV2ToolCallEntity {
  readonly toolCallId: string
  name?: string
  title?: string
  kind?: string
  status?: string
  rawInput?: unknown
  rawOutput?: unknown
  locations?: unknown[]
  content: unknown[]
  meta?: Record<string, unknown>
}

export type AcpV2ForegroundState = 'idle' | 'running' | 'requires_action'

export type AcpV2SessionUpdateLike =
  | { sessionUpdate: 'user_message' | 'agent_message' | 'agent_thought'; messageId: string; content?: AcpV2ContentBlock[] | null; _meta?: Record<string, unknown> | null }
  | { sessionUpdate: 'user_message_chunk' | 'agent_message_chunk' | 'agent_thought_chunk'; messageId: string; content: AcpV2ContentBlock; _meta?: Record<string, unknown> | null }
  | {
      sessionUpdate: 'tool_call_update'
      toolCallId: string
      name?: string | null
      title?: string | null
      kind?: string | null
      status?: string | null
      rawInput?: unknown
      rawOutput?: unknown
      locations?: unknown[] | null
      content?: unknown[] | null
      _meta?: Record<string, unknown> | null
    }
  | { sessionUpdate: 'tool_call_content_chunk'; toolCallId: string; content: unknown; _meta?: Record<string, unknown> | null }
  | { sessionUpdate: 'state_update'; state: AcpV2ForegroundState | string; stopReason?: string | null; _meta?: Record<string, unknown> | null }
  | { sessionUpdate: 'replay_complete'; _meta?: Record<string, unknown> | null }
  | { sessionUpdate: 'plan_update'; entries?: unknown[]; _meta?: Record<string, unknown> | null }
  | { sessionUpdate: string; [key: string]: unknown }

export interface AcpV2EntityState {
  readonly messages: Map<string, AcpV2MessageEntity>
  readonly thoughts: Map<string, AcpV2MessageEntity>
  readonly toolCalls: Map<string, AcpV2ToolCallEntity>
  foreground: AcpV2ForegroundState
  lastStopReason: string | undefined
  replaying: boolean
  replayCompletedSnapshots: number
  replayCompleteCount: number
  completionCount: number
  planEntries: unknown[]
}

export function createAcpV2EntityState(): AcpV2EntityState {
  return {
    messages: new Map(),
    thoughts: new Map(),
    toolCalls: new Map(),
    foreground: 'idle',
    lastStopReason: undefined,
    replaying: false,
    replayCompletedSnapshots: 0,
    replayCompleteCount: 0,
    completionCount: 0,
    planEntries: [],
  }
}

export interface AcpV2ApplyResult {
  /** True when a `state_update` closed an active `session/resume` replay window. */
  readonly closedReplay: boolean
  /** True when a live foreground turn transitioned from active (`running`/`requires_action`) to `idle`. */
  readonly completedTurn: boolean
  /** Present and true when a `replay_complete` notification was processed. */
  readonly replayComplete?: boolean
}

function patchField<T>(current: T | undefined, incoming: T | null | undefined): T | undefined {
  if (incoming === undefined) return current
  if (incoming === null) return undefined
  return incoming
}

/** Applies one ACP v2 `session/update` payload onto `state` with full upsert, `_meta` patch, and replay boundary semantics. */
export function applyAcpV2Update(state: AcpV2EntityState, update: AcpV2SessionUpdateLike): AcpV2ApplyResult {
  switch (update.sessionUpdate) {
    case 'user_message':
    case 'agent_message':
    case 'agent_thought': {
      const msg = update as Extract<AcpV2SessionUpdateLike, { sessionUpdate: 'user_message' | 'agent_message' | 'agent_thought' }>
      const role = msg.sessionUpdate === 'user_message' ? 'user' : msg.sessionUpdate === 'agent_message' ? 'agent' : 'thought'
      const store = role === 'thought' ? state.thoughts : state.messages
      let entity = store.get(msg.messageId)
      if (entity === undefined) {
        entity = { messageId: msg.messageId, role, content: [] }
        store.set(msg.messageId, entity)
      }
      if (msg.content === null) entity.content = []
      else if (Array.isArray(msg.content)) entity.content = [...msg.content]
      const nextMeta = applyMetaPatch(entity.meta, msg._meta)
      if (nextMeta === undefined) delete entity.meta
      else entity.meta = nextMeta
      return { closedReplay: false, completedTurn: false }
    }

    case 'user_message_chunk':
    case 'agent_message_chunk':
    case 'agent_thought_chunk': {
      const chunk = update as Extract<AcpV2SessionUpdateLike, { sessionUpdate: 'user_message_chunk' | 'agent_message_chunk' | 'agent_thought_chunk' }>
      const role = chunk.sessionUpdate === 'user_message_chunk' ? 'user' : chunk.sessionUpdate === 'agent_message_chunk' ? 'agent' : 'thought'
      const store = role === 'thought' ? state.thoughts : state.messages
      let entity = store.get(chunk.messageId)
      if (entity === undefined) {
        entity = { messageId: chunk.messageId, role, content: [] }
        store.set(chunk.messageId, entity)
      }
      // Chunk `_meta` is chunk-scoped and NEVER patches entity metadata.
      entity.content.push(chunk.content)
      return { closedReplay: false, completedTurn: false }
    }

    case 'tool_call_update': {
      const tc = update as Extract<AcpV2SessionUpdateLike, { sessionUpdate: 'tool_call_update' }>
      let entity = state.toolCalls.get(tc.toolCallId)
      if (entity === undefined) {
        entity = { toolCallId: tc.toolCallId, content: [] }
        state.toolCalls.set(tc.toolCallId, entity)
      }
      const name = patchField(entity.name, tc.name)
      const title = patchField(entity.title, tc.title)
      const kind = patchField(entity.kind, tc.kind)
      const status = patchField(entity.status, tc.status)
      const locations = patchField(entity.locations, tc.locations)
      if (name === undefined) delete entity.name
      else entity.name = name
      if (title === undefined) delete entity.title
      else entity.title = title
      if (kind === undefined) delete entity.kind
      else entity.kind = kind
      if (status === undefined) delete entity.status
      else entity.status = status
      if (locations === undefined) delete entity.locations
      else entity.locations = [...locations]
      if (tc.rawInput !== undefined) {
        if (tc.rawInput === null) delete entity.rawInput
        else entity.rawInput = tc.rawInput
      }
      if (tc.rawOutput !== undefined) {
        if (tc.rawOutput === null) delete entity.rawOutput
        else entity.rawOutput = tc.rawOutput
      }
      if (tc.content === null) entity.content = []
      else if (Array.isArray(tc.content)) entity.content = [...tc.content]
      const nextMeta = applyMetaPatch(entity.meta, tc._meta)
      if (nextMeta === undefined) delete entity.meta
      else entity.meta = nextMeta
      return { closedReplay: false, completedTurn: false }
    }

    case 'tool_call_content_chunk': {
      const chunk = update as Extract<AcpV2SessionUpdateLike, { sessionUpdate: 'tool_call_content_chunk' }>
      let entity = state.toolCalls.get(chunk.toolCallId)
      if (entity === undefined) {
        entity = { toolCallId: chunk.toolCallId, content: [] }
        state.toolCalls.set(chunk.toolCallId, entity)
      }
      entity.content.push(chunk.content)
      return { closedReplay: false, completedTurn: false }
    }

    case 'plan_update': {
      const plan = update as Extract<AcpV2SessionUpdateLike, { sessionUpdate: 'plan_update' }>
      if (Array.isArray(plan.entries)) state.planEntries = [...plan.entries]
      return { closedReplay: false, completedTurn: false }
    }

    case 'replay_complete': {
      state.replayCompleteCount += 1
      return { closedReplay: false, completedTurn: false, replayComplete: true }
    }

    case 'state_update': {
      const st = update as Extract<AcpV2SessionUpdateLike, { sessionUpdate: 'state_update' }>
      const nextState: AcpV2ForegroundState =
        st.state === 'running' || st.state === 'requires_action' || st.state === 'idle' ? st.state : state.foreground
      const prevState = state.foreground
      state.foreground = nextState
      if (nextState === 'idle') {
        if (typeof st.stopReason === 'string' && st.stopReason.length > 0) state.lastStopReason = st.stopReason
        else if (st.stopReason === null) state.lastStopReason = undefined
      }
      if (state.replaying) {
        state.replaying = false
        state.replayCompletedSnapshots += 1
        // Replay snapshot synchronizes foreground state without counting as a new turn completion.
        return { closedReplay: true, completedTurn: false }
      }
      const completedTurn = prevState !== 'idle' && nextState === 'idle'
      if (completedTurn) state.completionCount += 1
      return { closedReplay: false, completedTurn }
    }

    default:
      return { closedReplay: false, completedTurn: false }
  }
}

/**
 * Enforces the ACP v2 `session/resume` replay boundary (SDK 2.15.0):
 *  - Marks `state.replaying = true` before sending `session/resume`.
 *  - Rejects/cancels any replayed permission requests while inside the replay window.
 *  - When `expectReplayComplete` is true (`replayFrom` was sent), verifies `replay_complete`
 *    arrived once before the post-replay `state_update` snapshot and response.
 *  - Closes the replay window on the post-replay `state_update` snapshot (or on `finish`).
 */
export class AcpV2ReplayGuard {
  readonly #replaying = new Set<string>()
  readonly #snapshotSeen = new Set<string>()
  readonly #expectComplete = new Set<string>()
  readonly #completeSeen = new Set<string>()

  begin(sessionId: string, state: AcpV2EntityState, options: { expectReplayComplete?: boolean } = {}): void {
    this.#replaying.add(sessionId)
    this.#snapshotSeen.delete(sessionId)
    this.#completeSeen.delete(sessionId)
    if (options.expectReplayComplete === true) this.#expectComplete.add(sessionId)
    else this.#expectComplete.delete(sessionId)
    state.replaying = true
  }

  isReplaying(sessionId: string): boolean {
    return this.#replaying.has(sessionId)
  }

  observe(sessionId: string, result: AcpV2ApplyResult): void {
    if (result.replayComplete === true) {
      this.#completeSeen.add(sessionId)
    }
    if (result.closedReplay) {
      this.#replaying.delete(sessionId)
      this.#snapshotSeen.add(sessionId)
    }
  }

  /** Called when `session/resume` returns. Reports snapshot and replay-marker completeness. */
  finish(sessionId: string, state: AcpV2EntityState): { receivedSnapshot: boolean; receivedReplayComplete?: boolean; truncated?: boolean } {
    const receivedSnapshot = this.#snapshotSeen.has(sessionId)
    const expectedComplete = this.#expectComplete.has(sessionId)
    const receivedReplayComplete = this.#completeSeen.has(sessionId)
    this.#replaying.delete(sessionId)
    this.#snapshotSeen.delete(sessionId)
    this.#expectComplete.delete(sessionId)
    this.#completeSeen.delete(sessionId)
    state.replaying = false
    if (!expectedComplete) return { receivedSnapshot }
    return {
      receivedSnapshot,
      receivedReplayComplete,
      truncated: !receivedReplayComplete || !receivedSnapshot,
    }
  }
}
