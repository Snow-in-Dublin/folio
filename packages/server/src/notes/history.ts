import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import path from 'node:path'
import type { NoteHistoryVersion } from '@folio/protocol'
import { FOLIO_DIR, isPlainObject, sha256Hex } from '@folio/shared'
import { TEMP_PREFIX } from '../fs/atomic-write.ts'
import { assertNoSymlinkInside, writeFileInside, writeJsonInside } from '../fs/containment.ts'
import { isErrno } from '../fs/errno.ts'
import { KeyedQueue } from '../fs/keyed-queue.ts'
import { WorkspaceError } from '../workspace/workspace.ts'
import type { Workspace } from '../workspace/workspace.ts'
import { normalizeNotePath } from './note-path.ts'

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/
const HISTORY_BASE_REL = `${FOLIO_DIR}/notes/history`
const TRANSACTIONS_BASE_REL = `${FOLIO_DIR}/notes/transactions`
const DEFAULT_MAX_VERSIONS_PER_NOTE = 50
const DEFAULT_MAX_AUTOSAVE_VERSIONS = 20
const HISTORY_MESSAGES = { symlink: 'symlink is not allowed', outside: 'path leaves root' }

export type NoteTransactionPhase = 'prepared' | 'assets_published' | 'markdown_written' | 'completed'

export interface NoteTransactionRecord {
  txId: string
  noteId: string
  path: string
  oldDigest: string | null
  newDigest: string
  publishedAssets: string[]
  stagedDigests: string[]
  phase: NoteTransactionPhase
  createdAt: number
}

export interface NoteDraftSnapshot {
  windowId: string
  noteId: string
  path: string
  baseDigest: string | null
  text: string
  savedAt: number
}

interface HistoryIndexFile {
  schemaVersion: 1
  versions: NoteHistoryVersion[]
}

export interface NoteHistoryOptions {
  draftRootDir?: string
  workspaceId?: string
  maxVersionsPerNote?: number
  log?: (msg: string) => void
}

function assertSafeId(kind: string, value: string): string {
  if (!SAFE_ID_RE.test(value)) {
    throw new WorkspaceError('invalid_path', `invalid ${kind}: ${JSON.stringify(value.slice(0, 120))}`)
  }
  return value
}

function defaultDraftRoot(): string {
  const stateHome = process.env.XDG_STATE_HOME
  if (stateHome !== undefined && stateHome.trim() !== '') {
    return path.join(stateHome, 'folio', 'note-drafts')
  }
  return path.join(os.homedir(), '.local', 'state', 'folio', 'note-drafts')
}

function parseHistoryIndex(raw: unknown): NoteHistoryVersion[] {
  if (!isPlainObject(raw) || !Array.isArray(raw.versions)) return []
  const validReasons = new Set<NoteHistoryVersion['reason']>([
    'manual_save',
    'autosave',
    'ai_approve',
    'restore_backup',
    'restore',
    'draft_snapshot',
  ])
  const out: NoteHistoryVersion[] = []
  for (const item of raw.versions) {
    if (!isPlainObject(item)) continue
    if (
      typeof item.versionId !== 'string'
      || !SAFE_ID_RE.test(item.versionId)
      || typeof item.noteId !== 'string'
      || !SAFE_ID_RE.test(item.noteId)
      || typeof item.path !== 'string'
      || typeof item.digest !== 'string'
      || typeof item.size !== 'number'
      || !Number.isFinite(item.size)
      || typeof item.createdAt !== 'number'
      || !Number.isFinite(item.createdAt)
      || typeof item.reason !== 'string'
      || !validReasons.has(item.reason as NoteHistoryVersion['reason'])
    ) {
      continue
    }
    out.push({
      versionId: item.versionId,
      noteId: item.noteId,
      path: item.path,
      digest: item.digest,
      size: item.size,
      createdAt: item.createdAt,
      reason: item.reason as NoteHistoryVersion['reason'],
      ...(typeof item.label === 'string' ? { label: item.label } : {}),
    })
  }
  return out
}

function parseDraftSnapshot(raw: unknown): NoteDraftSnapshot | undefined {
  if (!isPlainObject(raw)) return undefined
  if (
    typeof raw.windowId !== 'string'
    || !SAFE_ID_RE.test(raw.windowId)
    || typeof raw.noteId !== 'string'
    || !SAFE_ID_RE.test(raw.noteId)
    || typeof raw.path !== 'string'
    || (raw.baseDigest !== null && typeof raw.baseDigest !== 'string')
    || typeof raw.text !== 'string'
    || typeof raw.savedAt !== 'number'
    || !Number.isFinite(raw.savedAt)
  ) {
    return undefined
  }
  return {
    windowId: raw.windowId,
    noteId: raw.noteId,
    path: raw.path,
    baseDigest: raw.baseDigest,
    text: raw.text,
    savedAt: raw.savedAt,
  }
}

export class NoteHistoryStore {
  readonly #workspace: Workspace
  readonly #draftRootDir: string
  readonly #workspaceId: string
  readonly #maxVersionsPerNote: number
  readonly #log: ((msg: string) => void) | undefined
  readonly #queue = new KeyedQueue()

  constructor(workspace: Workspace, options?: NoteHistoryOptions) {
    this.#workspace = workspace
    this.#draftRootDir = path.resolve(options?.draftRootDir ?? defaultDraftRoot())
    const rawWorkspaceId = options?.workspaceId ?? sha256Hex(Buffer.from(workspace.root, 'utf8')).slice(0, 16)
    this.#workspaceId = assertSafeId('workspaceId', rawWorkspaceId)
    const maxVersions = options?.maxVersionsPerNote ?? DEFAULT_MAX_VERSIONS_PER_NOTE
    if (!Number.isInteger(maxVersions) || maxVersions < 1) {
      throw new WorkspaceError('invalid_path', `maxVersionsPerNote must be a positive integer: ${String(maxVersions)}`)
    }
    this.#maxVersionsPerNote = maxVersions
    this.#log = options?.log
  }

  #noteDirRel(noteId: string): string {
    return `${HISTORY_BASE_REL}/${noteId}`
  }

  #indexRel(noteId: string): string {
    return `${this.#noteDirRel(noteId)}/index.json`
  }

  #versionRel(noteId: string, versionId: string): string {
    return `${this.#noteDirRel(noteId)}/${versionId}.md`
  }

  async #readIndex(noteId: string): Promise<NoteHistoryVersion[]> {
    const rel = this.#indexRel(noteId)
    const target = await assertNoSymlinkInside(this.#workspace.root, rel, HISTORY_MESSAGES)
    const text = await fs.readFile(target, 'utf8').catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    })
    if (text === undefined) return []
    try {
      return parseHistoryIndex(JSON.parse(text))
    } catch {
      this.#log?.(`[notes/history] corrupt ${rel}; treating as empty`)
      return []
    }
  }

  async #writeIndex(noteId: string, versions: NoteHistoryVersion[]): Promise<void> {
    const body: HistoryIndexFile = { schemaVersion: 1, versions }
    await writeJsonInside(this.#workspace.root, this.#indexRel(noteId), body, HISTORY_MESSAGES)
  }

  async recordVersion(
    noteId: string,
    relPath: string,
    content: string,
    reason: NoteHistoryVersion['reason'],
    label?: string,
  ): Promise<NoteHistoryVersion> {
    assertSafeId('noteId', noteId)
    const normPath = normalizeNotePath(relPath)
    return this.#queue.run(`history:${noteId}`, async () => {
      const buf = Buffer.from(content, 'utf8')
      const digest = sha256Hex(buf)
      const versions = await this.#readIndex(noteId)
      const latest = versions[0]
      if (latest !== undefined && latest.digest === digest && latest.reason === reason && (reason === 'manual_save' || reason === 'autosave')) {
        return latest
      }
      const versionId = `${Date.now()}-${randomBytes(4).toString('hex')}`
      const meta: NoteHistoryVersion = {
        versionId,
        noteId,
        path: normPath,
        digest,
        size: buf.byteLength,
        createdAt: Date.now(),
        reason,
        ...(label !== undefined ? { label } : {}),
      }
      await writeFileInside(this.#workspace.root, this.#versionRel(noteId, versionId), buf, HISTORY_MESSAGES)
      const next = [meta, ...versions]
      const maxAutosaves = Math.min(DEFAULT_MAX_AUTOSAVE_VERSIONS, this.#maxVersionsPerNote)
      const kept: NoteHistoryVersion[] = []
      const pruned: NoteHistoryVersion[] = []
      let protectedCount = 0
      let autosaveCount = 0
      for (const entry of next) {
        if (entry.reason === 'autosave') {
          if (autosaveCount < maxAutosaves) {
            kept.push(entry)
            autosaveCount += 1
          } else {
            pruned.push(entry)
          }
        } else if (protectedCount < this.#maxVersionsPerNote) {
          kept.push(entry)
          protectedCount += 1
        } else {
          pruned.push(entry)
        }
      }
      await this.#writeIndex(noteId, kept)
      for (const old of pruned) {
        const oldTarget = await assertNoSymlinkInside(this.#workspace.root, this.#versionRel(noteId, old.versionId), HISTORY_MESSAGES).catch(() => undefined)
        if (oldTarget !== undefined) await fs.rm(oldTarget, { force: true }).catch(() => undefined)
      }
      return meta
    })
  }

  async listVersions(noteId: string): Promise<NoteHistoryVersion[]> {
    assertSafeId('noteId', noteId)
    return this.#queue.run(`history:${noteId}`, () => this.#readIndex(noteId))
  }

  async readVersion(noteId: string, versionId: string): Promise<{ meta: NoteHistoryVersion; content: string }> {
    assertSafeId('noteId', noteId)
    assertSafeId('versionId', versionId)
    return this.#queue.run(`history:${noteId}`, async () => {
      const versions = await this.#readIndex(noteId)
      const meta = versions.find(entry => entry.versionId === versionId)
      if (meta === undefined) {
        throw new WorkspaceError('not_found', `history version not found: ${noteId}/${versionId}`)
      }
      const target = await assertNoSymlinkInside(this.#workspace.root, this.#versionRel(noteId, versionId), HISTORY_MESSAGES)
      const content = await fs.readFile(target, 'utf8').catch((error: unknown) => {
        if (isErrno(error, 'ENOENT')) {
          throw new WorkspaceError('not_found', `history snapshot file missing: ${noteId}/${versionId}`)
        }
        throw error
      })
      return { meta, content }
    })
  }

  async clearHistory(noteId: string): Promise<{ removed: number }> {
    assertSafeId('noteId', noteId)
    return this.#queue.run(`history:${noteId}`, async () => {
      const versions = await this.#readIndex(noteId)
      const dir = await assertNoSymlinkInside(this.#workspace.root, this.#noteDirRel(noteId), HISTORY_MESSAGES)
      await fs.rm(dir, { recursive: true, force: true })
      return { removed: versions.length }
    })
  }

  #draftRel(windowId: string, noteId: string): string {
    return `${this.#workspaceId}/${windowId}-${noteId}.json`
  }

  async saveDraftSnapshot(input: {
    windowId: string
    noteId: string
    path: string
    baseDigest: string | null
    text: string
  }): Promise<{ savedAt: number }> {
    assertSafeId('windowId', input.windowId)
    assertSafeId('noteId', input.noteId)
    const normPath = normalizeNotePath(input.path)
    return this.#queue.run(`draft:${input.windowId}:${input.noteId}`, async () => {
      const savedAt = Date.now()
      const snapshot: NoteDraftSnapshot = {
        windowId: input.windowId,
        noteId: input.noteId,
        path: normPath,
        baseDigest: input.baseDigest,
        text: input.text,
        savedAt,
      }
      await writeJsonInside(this.#draftRootDir, this.#draftRel(input.windowId, input.noteId), snapshot, HISTORY_MESSAGES)
      return { savedAt }
    })
  }

  async listDraftSnapshots(windowId?: string): Promise<NoteDraftSnapshot[]> {
    if (windowId !== undefined) assertSafeId('windowId', windowId)
    const dir = await assertNoSymlinkInside(this.#draftRootDir, this.#workspaceId, HISTORY_MESSAGES)
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return []
      throw error
    })
    const out: NoteDraftSnapshot[] = []
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith(TEMP_PREFIX) || !entry.name.endsWith('.json')) continue
      const full = path.join(dir, entry.name)
      const stat = await fs.lstat(full).catch(() => undefined)
      if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) continue
      const text = await fs.readFile(full, 'utf8').catch(() => undefined)
      if (text === undefined) continue
      let parsed: NoteDraftSnapshot | undefined
      try {
        parsed = parseDraftSnapshot(JSON.parse(text))
      } catch {
        this.#log?.(`[notes/history] corrupt draft snapshot ${entry.name}; skipping`)
        continue
      }
      if (parsed === undefined) continue
      if (windowId !== undefined && parsed.windowId !== windowId) continue
      out.push(parsed)
    }
    out.sort((a, b) => b.savedAt - a.savedAt)
    return out
  }

  async clearDraftSnapshot(windowId: string, noteId: string): Promise<void> {
    assertSafeId('windowId', windowId)
    assertSafeId('noteId', noteId)
    return this.#queue.run(`draft:${windowId}:${noteId}`, async () => {
      const target = await assertNoSymlinkInside(this.#draftRootDir, this.#draftRel(windowId, noteId), HISTORY_MESSAGES)
      await fs.rm(target, { force: true }).catch((error: unknown) => {
        if (isErrno(error, 'ENOENT')) return
        throw error
      })
    })
  }

  #txRel(txId: string): string {
    return `${TRANSACTIONS_BASE_REL}/${txId}.json`
  }

  async writeTransaction(tx: NoteTransactionRecord): Promise<void> {
    assertSafeId('txId', tx.txId)
    assertSafeId('noteId', tx.noteId)
    const normPath = normalizeNotePath(tx.path)
    const record: NoteTransactionRecord = {
      txId: tx.txId,
      noteId: tx.noteId,
      path: normPath,
      oldDigest: tx.oldDigest,
      newDigest: tx.newDigest,
      publishedAssets: [...tx.publishedAssets],
      stagedDigests: [...tx.stagedDigests],
      phase: tx.phase,
      createdAt: tx.createdAt,
    }
    await this.#queue.run(`tx:${tx.txId}`, () =>
      writeJsonInside(this.#workspace.root, this.#txRel(tx.txId), record, HISTORY_MESSAGES),
    )
  }

  async listIncompleteTransactions(): Promise<Array<{
    txId: string
    noteId: string
    path: string
    oldDigest: string | null
    newDigest: string
    publishedAssets: string[]
    stagedDigests: string[]
    phase: string
    createdAt: number
  }>> {
    const dir = await assertNoSymlinkInside(this.#workspace.root, TRANSACTIONS_BASE_REL, HISTORY_MESSAGES)
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return []
      throw error
    })
    const out: Array<{
      txId: string
      noteId: string
      path: string
      oldDigest: string | null
      newDigest: string
      publishedAssets: string[]
      stagedDigests: string[]
      phase: string
      createdAt: number
    }> = []
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith(TEMP_PREFIX) || !entry.name.endsWith('.json')) continue
      const full = path.join(dir, entry.name)
      const stat = await fs.lstat(full).catch(() => undefined)
      if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) continue
      const text = await fs.readFile(full, 'utf8').catch(() => undefined)
      if (text === undefined) continue
      let raw: unknown
      try {
        raw = JSON.parse(text)
      } catch {
        this.#log?.(`[notes/history] corrupt transaction log ${entry.name}; skipping`)
        continue
      }
      if (!isPlainObject(raw)) continue
      if (
        typeof raw.txId !== 'string'
        || !SAFE_ID_RE.test(raw.txId)
        || typeof raw.noteId !== 'string'
        || !SAFE_ID_RE.test(raw.noteId)
        || typeof raw.path !== 'string'
        || (raw.oldDigest !== null && typeof raw.oldDigest !== 'string')
        || typeof raw.newDigest !== 'string'
        || !Array.isArray(raw.publishedAssets)
        || !Array.isArray(raw.stagedDigests)
        || typeof raw.phase !== 'string'
        || typeof raw.createdAt !== 'number'
      ) {
        continue
      }
      if (raw.phase === 'completed') continue
      out.push({
        txId: raw.txId,
        noteId: raw.noteId,
        path: raw.path,
        oldDigest: raw.oldDigest,
        newDigest: raw.newDigest,
        publishedAssets: raw.publishedAssets.filter((item): item is string => typeof item === 'string'),
        stagedDigests: raw.stagedDigests.filter((item): item is string => typeof item === 'string'),
        phase: raw.phase,
        createdAt: raw.createdAt,
      })
    }
    out.sort((a, b) => a.createdAt - b.createdAt)
    return out
  }

  async removeTransaction(txId: string): Promise<void> {
    assertSafeId('txId', txId)
    await this.#queue.run(`tx:${txId}`, async () => {
      const target = await assertNoSymlinkInside(this.#workspace.root, this.#txRel(txId), HISTORY_MESSAGES)
      await fs.rm(target, { force: true }).catch((error: unknown) => {
        if (isErrno(error, 'ENOENT')) return
        throw error
      })
    })
  }
}
