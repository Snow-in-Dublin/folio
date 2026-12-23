import { parseReaderContextBlock } from '@folio/protocol'
import type { ReaderContext } from '@folio/protocol'
import { sameWorkspaceStamp } from '../gateway.ts'

/** Request header that tells the MCP endpoint which ACP session a backend's MCP client belongs to. */
export const MCP_SESSION_HEADER = 'x-folio-session'

/** Default caps on reading values, active session bindings, and evicted-key tombstones. */
const DEFAULT_MAX_VALUES = 256
const DEFAULT_MAX_BINDINGS = 512
const DEFAULT_MAX_TOMBSTONES = 1024
const DEFAULT_BINDING_TTL_MS = 24 * 60 * 60 * 1000

/** Why `getByKey` has no reader position. */
export type ReaderLookup =
  | { status: 'found'; reader: ReaderContext }
  | { status: 'none' }
  | { status: 'expired' }

export interface ReaderStateOptions {
  /** Max reading values retained across sessions (LRU). Default 256. */
  maxValues?: number
  /** Optional TTL for reading values (ms). Default unlimited until LRU/clear. */
  valueTtlMs?: number
  /** Max MCP-key -> session bindings retained (LRU). Default 512. */
  maxBindings?: number
  /** TTL for MCP-key -> session bindings (ms). Default 24 hours. */
  bindingTtlMs?: number
  /** Max evicted-key tombstones retained to distinguish `expired` from `none`. Default 1024. */
  maxTombstones?: number
  /** Clock function (injectable for deterministic tests). */
  now?: () => number
}

interface ValueEntry {
  reader: ReaderContext | undefined
  updatedAt: number
}

export interface McpBindingScope {
  readonly workspaceId: string
  readonly workspaceEpoch: number
  readonly backendInstanceId: string
  readonly driverId: string
  readonly generation: number
  readonly allowedTools?: ReadonlySet<string>
}

interface BindingEntry {
  sessionId: string
  boundAt: number
  expiresAt: number
  scope?: McpBindingScope
}

function touch<K, V>(map: Map<K, V>, key: K): V | undefined {
  if (!map.has(key)) return undefined
  const value = map.get(key) as V
  map.delete(key)
  map.set(key, value)
  return value
}

/**
 * Separates two distinct lifecycles:
 *  1. **Reading values** (`#values`): latest `folio://context/reader` snapshot per ACP session, bounded LRU (+ optional TTL).
 *  2. **MCP key bindings** (`#bindings`): `MCP_SESSION_HEADER -> sessionId`, with independent LRU, TTL, explicit unbind,
 *     and a bounded tombstone set (`#tombstones`) so memory stays strictly bounded even across thousands of sessions.
 */
export class ReaderStateStore {
  readonly #maxValues: number
  readonly #valueTtlMs: number | undefined
  readonly #maxBindings: number
  readonly #bindingTtlMs: number
  readonly #maxTombstones: number
  readonly #now: () => number

  readonly #values = new Map<string, ValueEntry>()
  readonly #bindings = new Map<string, BindingEntry>()
  readonly #keysBySession = new Map<string, Set<string>>()
  readonly #tombstones = new Set<string>()

  constructor(options: ReaderStateOptions = {}) {
    this.#maxValues = Math.max(1, options.maxValues ?? DEFAULT_MAX_VALUES)
    this.#valueTtlMs = options.valueTtlMs
    this.#maxBindings = Math.max(1, options.maxBindings ?? DEFAULT_MAX_BINDINGS)
    this.#bindingTtlMs = Math.max(1, options.bindingTtlMs ?? DEFAULT_BINDING_TTL_MS)
    this.#maxTombstones = Math.max(1, options.maxTombstones ?? DEFAULT_MAX_TOMBSTONES)
    this.#now = options.now ?? Date.now
  }

  #recordTombstone(key: string): void {
    this.#tombstones.delete(key)
    this.#tombstones.add(key)
    while (this.#tombstones.size > this.#maxTombstones) {
      const oldest = this.#tombstones.values().next().value
      if (oldest === undefined) break
      this.#tombstones.delete(oldest)
    }
  }

  #unlinkKey(key: string, sessionId: string): void {
    const keys = this.#keysBySession.get(sessionId)
    if (keys === undefined) return
    keys.delete(key)
    if (keys.size === 0) this.#keysBySession.delete(sessionId)
  }

  #rememberValue(sessionId: string, reader: ReaderContext | undefined): void {
    const now = this.#now()
    if (this.#values.has(sessionId)) this.#values.delete(sessionId)
    this.#values.set(sessionId, { reader, updatedAt: now })
    while (this.#values.size > this.#maxValues) {
      const oldest = this.#values.keys().next().value
      if (oldest === undefined) break
      this.#values.delete(oldest)
    }
  }

  #valueExpired(entry: ValueEntry): boolean {
    if (this.#valueTtlMs === undefined) return false
    return this.#now() - entry.updatedAt > this.#valueTtlMs
  }

  /** Remembers the last `folio://context/reader` block of this prompt, if it has one, and marks the session recently used. */
  note(sessionId: string, prompt: readonly unknown[]): void {
    let reader: ReaderContext | undefined
    for (const block of prompt) {
      const parsed = parseReaderContextBlock(block)
      if (parsed !== undefined) reader = parsed
    }
    if (reader !== undefined) {
      this.#rememberValue(sessionId, reader)
    } else if (this.#values.has(sessionId)) {
      const existing = touch(this.#values, sessionId)
      if (existing !== undefined) existing.updatedAt = this.#now()
    } else {
      this.#rememberValue(sessionId, undefined)
    }
  }

  get(sessionId: string): ReaderContext | undefined {
    const entry = touch(this.#values, sessionId)
    if (entry === undefined) return undefined
    if (this.#valueExpired(entry)) {
      this.#values.delete(sessionId)
      return undefined
    }
    return entry.reader
  }

  /** Binds an MCP header key to an ACP session with its own independent TTL, LRU cap, and optional security scope. */
  bind(key: string, sessionId: string, scope?: McpBindingScope): void {
    const now = this.#now()
    this.#tombstones.delete(key)
    const previous = this.#bindings.get(key)
    if (previous !== undefined) {
      this.#unlinkKey(key, previous.sessionId)
      this.#bindings.delete(key)
    }
    this.#bindings.set(key, {
      sessionId,
      boundAt: now,
      expiresAt: now + this.#bindingTtlMs,
      ...(scope === undefined ? {} : { scope }),
    })
    let keys = this.#keysBySession.get(sessionId)
    if (keys === undefined) {
      keys = new Set<string>()
      this.#keysBySession.set(sessionId, keys)
    }
    keys.add(key)
    while (this.#bindings.size > this.#maxBindings) {
      const oldest = this.#bindings.entries().next().value as [string, BindingEntry] | undefined
      if (oldest === undefined) break
      this.#bindings.delete(oldest[0])
      this.#unlinkKey(oldest[0], oldest[1].sessionId)
      this.#recordTombstone(oldest[0])
    }
  }

  /**
   * Authorizes one MCP tool invocation against the binding's active workspace stamp,
   * backend generation, and allowed tool set.
   */
  authorizeCall(
    key: string | undefined,
    toolName: string,
    expected?: { workspaceId: string; workspaceEpoch: number; backendInstanceId: string; generation?: number },
  ): { ok: true; sessionId: string; scope?: McpBindingScope } | { ok: false; reason: string } {
    if (key === undefined || key === '') {
      return { ok: false, reason: 'missing x-folio-session header' }
    }
    const binding = touch(this.#bindings, key)
    if (binding === undefined) {
      return {
        ok: false,
        reason: this.#tombstones.has(key) ? 'MCP session authorization has been revoked or expired' : 'unknown MCP session authorization',
      }
    }
    if (this.#now() > binding.expiresAt) {
      this.#bindings.delete(key)
      this.#unlinkKey(key, binding.sessionId)
      this.#recordTombstone(key)
      return { ok: false, reason: 'MCP session authorization expired' }
    }
    if (binding.scope !== undefined) {
      if (expected !== undefined) {
        if (!sameWorkspaceStamp(binding.scope, expected)) {
          return { ok: false, reason: 'MCP authorization does not match the active workspace' }
        }
        if (expected.generation !== undefined && binding.scope.generation !== expected.generation) {
          return { ok: false, reason: 'MCP authorization belongs to an older backend process generation' }
        }
      }
      if (binding.scope.allowedTools !== undefined && !binding.scope.allowedTools.has(toolName)) {
        return { ok: false, reason: `tool "${toolName}" is not permitted in this session` }
      }
    }
    return { ok: true, sessionId: binding.sessionId, ...(binding.scope === undefined ? {} : { scope: binding.scope }) }
  }

  /** Revokes every MCP key binding from an older backend process generation. */
  revokeGeneration(generation: number): number {
    let removed = 0
    for (const [key, binding] of [...this.#bindings]) {
      if (binding.scope?.generation === generation) {
        if (this.unbindKey(key)) removed += 1
      }
    }
    return removed
  }

  /** Revokes one MCP key binding without deleting the session's reading value. */
  unbindKey(key: string): boolean {
    const existing = this.#bindings.get(key)
    if (existing === undefined) return false
    this.#bindings.delete(key)
    this.#unlinkKey(key, existing.sessionId)
    this.#recordTombstone(key)
    return true
  }

  /**
   * Refreshes TTL and security scope for existing active MCP key bindings of `sessionId`.
   * Returns true if at least one live binding was refreshed (so the session keeps its MCP key).
   */
  refreshSession(sessionId: string, scope?: McpBindingScope): boolean {
    const keys = this.#keysBySession.get(sessionId)
    if (keys === undefined || keys.size === 0) return false
    const now = this.#now()
    let refreshed = false
    for (const key of [...keys]) {
      const binding = this.#bindings.get(key)
      if (binding === undefined) {
        this.#unlinkKey(key, sessionId)
        continue
      }
      if (now > binding.expiresAt) {
        this.#bindings.delete(key)
        this.#unlinkKey(key, sessionId)
        this.#recordTombstone(key)
        continue
      }
      touch(this.#bindings, key)
      binding.expiresAt = now + this.#bindingTtlMs
      if (scope !== undefined) binding.scope = scope
      refreshed = true
    }
    return refreshed
  }

  /** Revokes every MCP key binding pointing to `sessionId`, keeping or dropping reading values separately. */
  unbindSession(sessionId: string): number {
    const keys = this.#keysBySession.get(sessionId)
    if (keys === undefined) return 0
    let removed = 0
    for (const key of [...keys]) {
      if (this.unbindKey(key)) removed += 1
    }
    return removed
  }

  /** Removes a session's stored reading value without altering bindings (or combine with `unbindSession`). */
  dropValue(sessionId: string): boolean {
    return this.#values.delete(sessionId)
  }

  /** Removes all expired bindings and expired reading values. */
  prune(): void {
    const now = this.#now()
    for (const [key, binding] of [...this.#bindings]) {
      if (now > binding.expiresAt) {
        this.#bindings.delete(key)
        this.#unlinkKey(key, binding.sessionId)
        this.#recordTombstone(key)
      }
    }
    if (this.#valueTtlMs !== undefined) {
      for (const [sessionId, entry] of [...this.#values]) {
        if (now - entry.updatedAt > this.#valueTtlMs) {
          this.#values.delete(sessionId)
        }
      }
    }
  }

  /** Drops every remembered position and binding. A workspace switch must not keep the previous folder's places. */
  clear(): void {
    this.#values.clear()
    this.#bindings.clear()
    this.#keysBySession.clear()
    this.#tombstones.clear()
  }

  /**
   * Reader state of the session bound to `key`.
   * - `none`: key was never bound, or session has no reader block yet.
   * - `expired`: key binding expired/was unbound/evicted, OR its session's reading value expired/was evicted.
   */
  getByKey(key: string): ReaderLookup {
    const binding = touch(this.#bindings, key)
    if (binding === undefined) {
      return this.#tombstones.has(key) ? { status: 'expired' } : { status: 'none' }
    }
    if (this.#now() > binding.expiresAt) {
      this.#bindings.delete(key)
      this.#unlinkKey(key, binding.sessionId)
      this.#recordTombstone(key)
      return { status: 'expired' }
    }
    const entry = touch(this.#values, binding.sessionId)
    if (entry === undefined) return { status: 'expired' }
    if (this.#valueExpired(entry)) {
      this.#values.delete(binding.sessionId)
      return { status: 'expired' }
    }
    if (entry.reader === undefined) return { status: 'none' }
    return { status: 'found', reader: entry.reader }
  }

  /** Bounded-memory counters for diagnostics and tests. */
  stats(): { values: number; bindings: number; tombstones: number } {
    return {
      values: this.#values.size,
      bindings: this.#bindings.size,
      tombstones: this.#tombstones.size,
    }
  }
}
