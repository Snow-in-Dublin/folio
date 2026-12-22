import { chmod, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { formatDiagnostic } from './redact.ts'

export type PromptRecordStatus = 'inserted' | 'unknown' | 'completed'

export interface PromptIndexRecord {
  messageId: string
  status: PromptRecordStatus
  updatedAt: string
}

export interface SessionIndexData {
  prompts: Record<string, PromptIndexRecord>
  entityIds: Record<string, string>
  nextSeq: number
}

interface PersistedIndexFile {
  version: 1
  sessions: Record<string, SessionIndexData>
}

export interface BridgeIndexStoreOptions {
  /** Private directory holding `index.json`. Created with mode `0o700`. */
  stateDir?: string
  /** Optional stderr logger (already redacted by caller). */
  log?: (line: string) => void
}

const INDEX_FILE_NAME = 'index.json'

/** Default private user data directory for persistent bridge state. */
export function defaultBridgeStateDir(): string {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'folio-agy-bridge')
  }
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local')
    return path.join(base, 'folio-agy-bridge')
  }
  const xdg = process.env.XDG_DATA_HOME
  if (xdg !== undefined && xdg.trim() !== '') {
    return path.join(xdg, 'folio-agy-bridge')
  }
  return path.join(os.homedir(), '.local', 'share', 'folio-agy-bridge')
}

function emptySession(): SessionIndexData {
  return { prompts: Object.create(null) as Record<string, PromptIndexRecord>, entityIds: Object.create(null) as Record<string, string>, nextSeq: 1 }
}

function isValidStatus(value: unknown): value is PromptRecordStatus {
  return value === 'inserted' || value === 'unknown' || value === 'completed'
}

/**
 * Minimal persistent JSON index (private `0o700` directory, `0o600` file,
 * atomic write) storing per-session:
 * - `idempotencyKey -> { messageId, status: 'inserted' | 'unknown' | 'completed' }`
 * - stable synthetic entity IDs keyed by structural slot (never message text).
 */
export class BridgeIndexStore {
  readonly stateDir: string
  readonly filePath: string
  readonly #log: (line: string) => void
  readonly #sessions = new Map<string, SessionIndexData>()
  #loaded = false
  #writeChain: Promise<void> = Promise.resolve()
  #writeCounter = 0

  constructor(options: BridgeIndexStoreOptions = {}) {
    this.stateDir = path.resolve(options.stateDir ?? defaultBridgeStateDir())
    this.filePath = path.join(this.stateDir, INDEX_FILE_NAME)
    this.#log = options.log ?? (() => {})
  }

  async load(): Promise<void> {
    if (this.#loaded) return
    await this.#ensureDir()
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedIndexFile>
      if (parsed.version === 1 && parsed.sessions !== null && typeof parsed.sessions === 'object') {
        for (const [sessionId, data] of Object.entries(parsed.sessions)) {
          if (data === null || typeof data !== 'object') continue
          const session = emptySession()
          const rawSeq = (data as { nextSeq?: unknown }).nextSeq
          session.nextSeq = typeof rawSeq === 'number' && Number.isInteger(rawSeq) && rawSeq > 0 ? rawSeq : 1
          const rawPrompts = (data as { prompts?: unknown }).prompts
          if (rawPrompts !== null && typeof rawPrompts === 'object') {
            for (const [key, rec] of Object.entries(rawPrompts as Record<string, unknown>)) {
              if (rec === null || typeof rec !== 'object') continue
              const r = rec as Partial<PromptIndexRecord>
              if (typeof r.messageId === 'string' && r.messageId.length > 0 && isValidStatus(r.status)) {
                session.prompts[key] = {
                  messageId: r.messageId,
                  status: r.status,
                  updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : new Date().toISOString(),
                }
              }
            }
          }
          const rawEntities = (data as { entityIds?: unknown }).entityIds
          if (rawEntities !== null && typeof rawEntities === 'object') {
            for (const [slotKey, entityId] of Object.entries(rawEntities as Record<string, unknown>)) {
              if (typeof entityId === 'string' && entityId.length > 0) {
                session.entityIds[slotKey] = entityId
              }
            }
          }
          this.#sessions.set(sessionId, session)
        }
      }
    } catch (error) {
      const code = (error as { code?: unknown }).code
      if (code !== 'ENOENT') {
        this.#log(`[agy-bridge] failed to read index store, starting fresh: ${formatDiagnostic(error)}`)
      }
    }
    this.#loaded = true
  }

  #getSession(sessionId: string): SessionIndexData {
    let session = this.#sessions.get(sessionId)
    if (session === undefined) {
      session = emptySession()
      this.#sessions.set(sessionId, session)
    }
    return session
  }

  getPrompt(sessionId: string, idempotencyKey: string): PromptIndexRecord | undefined {
    const session = this.#sessions.get(sessionId)
    if (session === undefined) return undefined
    const rec = Object.hasOwn(session.prompts, idempotencyKey) ? session.prompts[idempotencyKey] : undefined
    return rec === undefined ? undefined : { ...rec }
  }

  async setPrompt(
    sessionId: string,
    idempotencyKey: string,
    record: { messageId: string; status: PromptRecordStatus },
  ): Promise<void> {
    await this.load()
    const session = this.#getSession(sessionId)
    session.prompts[idempotencyKey] = {
      messageId: record.messageId,
      status: record.status,
      updatedAt: new Date().toISOString(),
    }
    await this.save()
  }

  async deletePrompt(sessionId: string, idempotencyKey: string): Promise<void> {
    await this.load()
    const session = this.#sessions.get(sessionId)
    if (session === undefined || !Object.hasOwn(session.prompts, idempotencyKey)) return
    delete session.prompts[idempotencyKey]
    await this.save()
  }

  /**
   * Allocates a monotonically increasing entity ID scoped to `sessionId`.
   * Does not derive IDs from message content.
   */
  allocateId(sessionId: string, prefix: string): string {
    const session = this.#getSession(sessionId)
    const seq = session.nextSeq
    session.nextSeq = seq + 1
    return `${prefix}-${seq}`
  }

  /**
   * Returns a stable entity ID for a structural slot key (for example
   * `replay:agent:0` or `v1tool:call_1`). Never pass message text as `slotKey`.
   */
  getOrCreateEntityId(sessionId: string, slotKey: string, prefix: string): string {
    const session = this.#getSession(sessionId)
    if (Object.hasOwn(session.entityIds, slotKey)) {
      const existing = session.entityIds[slotKey]
      if (existing !== undefined) return existing
    }
    const id = this.allocateId(sessionId, prefix)
    session.entityIds[slotKey] = id
    return id
  }

  /** Records an explicit mapping from a structural slot key to an entity ID. */
  setEntityId(sessionId: string, slotKey: string, entityId: string): void {
    const session = this.#getSession(sessionId)
    session.entityIds[slotKey] = entityId
  }

  /** Persists the current index atomically with `0o700` dir and `0o600` file permissions. */
  save(): Promise<void> {
    const snapshot = this.#serialize()
    this.#writeChain = this.#writeChain
      .then(() => this.#writeAtomic(snapshot))
      .catch((error) => {
        this.#log(`[agy-bridge] failed to persist index store: ${formatDiagnostic(error)}`)
      })
    return this.#writeChain
  }

  /** Waits for any queued writes to finish. */
  async flush(): Promise<void> {
    await this.#writeChain
  }

  #serialize(): string {
    const sessions: Record<string, SessionIndexData> = {}
    for (const [sessionId, data] of this.#sessions.entries()) {
      sessions[sessionId] = {
        prompts: { ...data.prompts },
        entityIds: { ...data.entityIds },
        nextSeq: data.nextSeq,
      }
    }
    const payload: PersistedIndexFile = { version: 1, sessions }
    return JSON.stringify(payload, null, 2) + '\n'
  }

  async #ensureDir(): Promise<void> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 })
    try {
      await chmod(this.stateDir, 0o700)
    } catch {
      // Ignore chmod failures on filesystems that do not support POSIX bits.
    }
  }

  async #writeAtomic(contents: string): Promise<void> {
    await this.#ensureDir()
    this.#writeCounter += 1
    const tmpPath = path.join(this.stateDir, `.index.json.tmp-${process.pid}-${this.#writeCounter}`)
    let written = false
    try {
      const handle = await open(tmpPath, 'w', 0o600)
      try {
        await handle.writeFile(contents, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(tmpPath, this.filePath)
      written = true
      try {
        await chmod(this.filePath, 0o600)
      } catch {
        // Ignore chmod failures on filesystems that do not support POSIX bits.
      }
    } finally {
      if (!written) {
        await unlink(tmpPath).catch(() => {})
      }
    }
  }
}
