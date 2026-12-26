import { sameStamp } from '../gateway/client.ts'
import { GatewayRequestError } from '../gateway/types.ts'
import type { FsChange, FsConflictData, GatewayMethod, GatewayParams, GatewayResult, WorkspaceStamp } from '../gateway/types.ts'
import { fileKind, isMediaKind, looksBinary, movePath } from '../lib/files.ts'
import type { FileKind } from '../lib/files.ts'
import { PresetStore } from '../presets/presetStore.ts'
import type { PresetDocMeta } from '../presets/presetStore.ts'
import { presetIdOfTab, presetTabId } from './editorGroups.ts'

export type { PresetDocMeta }

export type DocStatus = 'loading' | 'ready' | 'error'

/** How the file on disk differs from what the editor shows, while the user has unsaved edits. */
export type ExternalChange = 'none' | 'modified' | 'deleted'

export interface DocEntry {
  entryId: number
  path: string
  /** Becomes `binary` when an unknown extension turns out to hold NUL bytes. */
  kind: FileKind
  status: DocStatus
  errorCode: string | null
  errorMessage: string | null
  /** Text on disk as of the last load or save. The editor starts from it unless `draftOverride` is set. */
  text: string
  /** Unsaved draft restored after switching back to a previous workspace. */
  draftOverride?: string
  mtimeMs: number
  /** Bumped whenever `text` or `draftOverride` is replaced from disk/restore; editors then reset their document. */
  revision: number
  /** Monotonic counter bumped on EVERY buffer edit (even while already dirty), feeding autosave & frozen insert checks. */
  editSeq: number
  dirty: boolean
  saving: boolean
  external: ExternalChange
  /** True when disk content changed with an equal mtimeMs, so normal save must not bypass with expectedMtimeMs even after dismissExternal. */
  forceRequired?: boolean
  stamp: WorkspaceStamp | null
  conflictLatest: FsConflictData['latest'] | null
}

export interface CapturedDirtyDoc {
  entryId: number
  path: string
  text: string
  diskText: string
  mtimeMs: number
  stamp: WorkspaceStamp | null
}

export type SaveOutcome = { result: 'saved' | 'conflict' | 'noop' } | { result: 'error'; error: unknown }

export interface DocumentSavedEvent {
  readonly path: string
  readonly text: string
  readonly mtimeMs: number
  readonly reason: 'manual' | 'autosave' | 'ai' | 'restore'
}

/** The part of the gateway client the store needs. */
export interface DocumentClient {
  request<M extends GatewayMethod>(method: M, params: GatewayParams<M>): Promise<GatewayResult<M>>
}

type Snapshot = ReadonlyMap<string, DocEntry>

const CHANGE_DEBOUNCE_MS = 60

function isFileVersionConflict(data: unknown, path: string): data is FsConflictData {
  if (typeof data !== 'object' || data === null) return false
  const record = data as Partial<FsConflictData>
  if (record.kind !== 'file_version' || record.path !== path) return false
  if (typeof record.latest !== 'object' || record.latest === null) return false
  const latest = record.latest as { state?: unknown; size?: unknown; mtimeMs?: unknown; encoding?: unknown; content?: unknown }
  if (latest.state === 'missing') return true
  if (latest.state !== 'file') return false
  if (typeof latest.size !== 'number' || typeof latest.mtimeMs !== 'number') return false
  if (latest.encoding === undefined && latest.content === undefined) return true
  return latest.encoding === 'utf8' && typeof latest.content === 'string'
}

/**
 * Open files: what is on disk, whether the editor has unsaved edits, and conflicts with
 * outside changes. The live text stays in the CodeMirror state; the store reads it through
 * a getter the editor registers (`registerBuffer`).
 */
export class DocumentStore {
  readonly #client: DocumentClient
  #entries = new Map<string, DocEntry>()
  #snapshot: Snapshot = this.#entries
  readonly #listeners = new Set<() => void>()
  readonly #savedListeners = new Set<(event: DocumentSavedEvent) => void | Promise<void>>()
  readonly #buffers = new Map<string, { entryId: number | undefined; getter: () => string | undefined }>()
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>()
  readonly #readSeq = new Map<number, number>()
  readonly #saves = new Map<number, Promise<SaveOutcome>>()
  readonly #presetStore: PresetStore
  #workspaceStamp: WorkspaceStamp | null = null
  #instanceGen = 0
  #nextEntryId = 0

  constructor(client: DocumentClient, initialStamp: WorkspaceStamp | null = null) {
    this.#client = client
    this.#workspaceStamp = initialStamp
    this.#presetStore = new PresetStore({
      client,
      getEntry: path => this.#entries.get(path),
      patchEntry: (path, patch) => this.#patch(path, patch),
      getText: path => this.getText(path),
      getWorkspaceStamp: () => this.#workspaceStamp,
      getInstanceGen: () => this.#instanceGen,
      nextReadSeq: entryId => {
        const seq = (this.#readSeq.get(entryId) ?? 0) + 1
        this.#readSeq.set(entryId, seq)
        return seq
      },
      isReadSeq: (entryId, seq) => this.#readSeq.get(entryId) === seq,
      isFileVersionConflict,
    })
  }

  get workspaceStamp(): WorkspaceStamp | null {
    return this.#workspaceStamp
  }

  onSaved(listener: (event: DocumentSavedEvent) => void | Promise<void>): () => void {
    this.#savedListeners.add(listener)
    return () => {
      this.#savedListeners.delete(listener)
    }
  }

  setWorkspaceStamp(stamp: WorkspaceStamp | null): void {
    this.#workspaceStamp = stamp
  }

  /** Captures live buffer text of every dirty document before resetting for a workspace switch. */
  captureDirty(): CapturedDirtyDoc[] {
    const captured: CapturedDirtyDoc[] = []
    for (const entry of this.#entries.values()) {
      if (!entry.dirty) continue
      const live = this.getText(entry.path)
      if (live === undefined) continue
      const presetId = presetIdOfTab(entry.path)
      if (presetId !== undefined) {
        const meta = this.#presetStore.get(presetId)
        if (meta === undefined || live.trim() === '') continue
        const serialized = this.#presetStore.serialize(meta, live.trim())
        captured.push({
          entryId: entry.entryId,
          path: meta.diskPath,
          text: serialized,
          diskText: meta.workspaceText ?? '',
          mtimeMs: entry.mtimeMs,
          stamp: entry.stamp ?? this.#workspaceStamp,
        })
        continue
      }
      captured.push({
        entryId: entry.entryId,
        path: entry.path,
        text: live,
        diskText: entry.text,
        mtimeMs: entry.mtimeMs,
        stamp: entry.stamp ?? this.#workspaceStamp,
      })
    }
    return captured
  }

  /** Synchronously isolates all open docs and timers when switching to another workspace. */
  resetWorkspace(nextStamp: WorkspaceStamp | null): void {
    this.#instanceGen += 1
    this.#workspaceStamp = nextStamp
    for (const timer of this.#timers.values()) clearTimeout(timer)
    this.#timers.clear()
    this.#buffers.clear()
    this.#readSeq.clear()
    this.#presetStore.clear()
    if (this.#entries.size > 0) this.#commit(new Map())
  }

  // ───────────── React external store ─────────────

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  getSnapshot = (): Snapshot => this.#snapshot

  get(path: string): DocEntry | undefined {
    return this.#entries.get(path)
  }

  #commit(next: Map<string, DocEntry>): void {
    this.#entries = next
    this.#snapshot = new Map(next)
    for (const listener of [...this.#listeners]) listener()
  }

  #patch(path: string, patch: Partial<DocEntry>): void {
    const entry = this.#entries.get(path)
    if (entry === undefined) return
    const next = new Map(this.#entries)
    next.set(path, { ...entry, ...patch })
    this.#commit(next)
  }

  // ───────────── editor hooks ─────────────

  /** The editor tells the store how to read its current text (live view, or cached state while hidden). */
  registerBuffer(path: string, getter: (() => string | undefined) | null, entryId?: number): void {
    if (entryId !== undefined && this.#entries.get(path)?.entryId !== entryId) return
    if (getter === null) this.#buffers.delete(path)
    else this.#buffers.set(path, { entryId, getter })
  }

  /** Current text of the editor buffer, or the restored draft / disk text when no editor mounted. */
  getText(path: string): string | undefined {
    const entry = this.#entries.get(path)
    const reg = this.#buffers.get(path)
    if (reg !== undefined && (reg.entryId === undefined || reg.entryId === entry?.entryId)) {
      const value = reg.getter()
      if (value !== undefined) return value
    }
    return entry?.draftOverride ?? entry?.text
  }

  setDirty(path: string, dirty: boolean): void {
    const entry = this.#entries.get(path)
    if (entry === undefined) return
    if (entry.dirty === dirty) {
      if (dirty) this.#patch(path, { editSeq: entry.editSeq + 1 })
      return
    }
    this.#patch(path, { dirty, ...(dirty ? { editSeq: entry.editSeq + 1 } : {}) })
  }

  /** Marks a document edited and bumps `editSeq` unconditionally so autosave debounces and stale captures abort. */
  bumpEdit(path: string): void {
    const entry = this.#entries.get(path)
    if (entry === undefined) return
    this.#patch(path, { dirty: true, editSeq: entry.editSeq + 1 })
  }

  /** Clears `draftOverride` once the editor view has initialized from it so subsequent edits/tab switches use `editorCache`. */
  consumeDraftOverride(path: string, entryId: number): void {
    const entry = this.#entries.get(path)
    if (entry === undefined || entry.entryId !== entryId || entry.draftOverride === undefined) return
    this.#patch(path, { draftOverride: undefined })
  }

  hasDirty(): boolean {
    for (const entry of this.#entries.values()) if (entry.dirty) return true
    return false
  }

  dirtyPaths(): string[] {
    return [...this.#entries.values()].filter(e => e.dirty).map(e => e.path)
  }

  // ───────────── loading & restoring ─────────────

  /** Starts loading a file once; media files need no content. */
  open(path: string): void {
    const existing = this.#entries.get(path)
    if (existing !== undefined && existing.status !== 'error') return
    const kind = fileKind(path)
    const entryId = ++this.#nextEntryId
    const next = new Map(this.#entries)
    next.set(path, {
      entryId,
      path,
      kind,
      status: isMediaKind(kind) ? 'ready' : 'loading',
      errorCode: null,
      errorMessage: null,
      text: '',
      mtimeMs: 0,
      revision: (existing?.revision ?? 0) + (existing?.status === 'error' ? 1 : 0),
      editSeq: 0,
      dirty: false,
      saving: false,
      external: 'none',
      stamp: this.#workspaceStamp,
      conflictLatest: null,
    })
    this.#commit(next)
    if (!isMediaKind(kind)) void this.#load(path, false, entryId)
  }

  /** Restores an isolated dirty draft back into the open workspace after switching back. */
  async restoreIsolatedDraft(path: string, draftText: string, prevDiskText: string, prevMtimeMs: number): Promise<boolean> {
    const gen = this.#instanceGen
    const targetStamp = this.#workspaceStamp
    if (targetStamp === null) return false
    const existing = this.#entries.get(path)
    const kind = fileKind(path)
    // A round trip may leave two independent unsaved versions of this path.
    if (isMediaKind(kind) || existing?.dirty || existing?.saving) return false
    const createdPlaceholder = existing === undefined
    const entryId = existing?.entryId ?? ++this.#nextEntryId
    const initialLiveText = existing !== undefined ? this.getText(path) : undefined
    if (createdPlaceholder) {
      const placeholder = new Map(this.#entries)
      placeholder.set(path, {
        entryId,
        path,
        kind,
        status: 'loading',
        errorCode: null,
        errorMessage: null,
        text: prevDiskText,
        mtimeMs: prevMtimeMs,
        revision: 0,
        editSeq: 0,
        dirty: false,
        saving: false,
        external: 'none',
        forceRequired: undefined,
        stamp: targetStamp,
        conflictLatest: null,
      })
      this.#commit(placeholder)
    }
    const seq = (this.#readSeq.get(entryId) ?? 0) + 1
    this.#readSeq.set(entryId, seq)

    let external: ExternalChange = 'none'
    let diskText = prevDiskText
    let diskMtimeMs = prevMtimeMs
    let conflictLatest: FsConflictData['latest'] | null = null

    try {
      const file = await this.#client.request('fs/read', { path, encoding: 'utf8' })
      if (gen !== this.#instanceGen || this.#readSeq.get(entryId) !== seq || this.#entries.get(path)?.entryId !== entryId) return false
      if (file.content !== prevDiskText) {
        // Keep the draft's original baseline (`prevDiskText` / `prevMtimeMs`) so a normal save still conflicts until resolved.
        external = 'modified'
        conflictLatest = { state: 'file', size: file.size, mtimeMs: file.mtimeMs, encoding: file.encoding, content: file.content }
      } else {
        diskText = file.content
        diskMtimeMs = file.mtimeMs
      }
    } catch (error) {
      if (gen !== this.#instanceGen || this.#readSeq.get(entryId) !== seq || this.#entries.get(path)?.entryId !== entryId) return false
      if (error instanceof GatewayRequestError && error.code === 'not_found') {
        external = 'deleted'
        conflictLatest = { state: 'missing' }
      } else {
        if (createdPlaceholder || this.#entries.get(path)?.status === 'loading') this.forget(path)
        return false
      }
    }

    const current = this.#entries.get(path)
    if (gen !== this.#instanceGen || this.#readSeq.get(entryId) !== seq || current?.entryId !== entryId) return false
    if (current.dirty || current.saving || (existing !== undefined && this.getText(path) !== initialLiveText)) {
      return false
    }
    const next = new Map(this.#entries)
    next.set(path, {
      entryId,
      path,
      kind,
      status: 'ready',
      errorCode: null,
      errorMessage: null,
      text: diskText,
      draftOverride: draftText,
      mtimeMs: diskMtimeMs,
      revision: (current?.revision ?? 0) + 1,
      editSeq: (current?.editSeq ?? 0) + 1,
      dirty: true,
      saving: false,
      external,
      forceRequired: external === 'modified' && conflictLatest?.state === 'file' && conflictLatest.mtimeMs === diskMtimeMs ? true : undefined,
      stamp: targetStamp,
      conflictLatest,
    })
    // Until the view adopts this revision, captureDirty must see the restored text.
    this.#buffers.delete(path)
    this.#commit(next)
    return true
  }

  /** Reads the file again, discarding the editor buffer. Returns true when reloaded from disk. */
  async reload(path: string): Promise<boolean> {
    const entry = this.#entries.get(path)
    if (entry === undefined) return false
    const presetId = presetIdOfTab(path)
    if (presetId !== undefined) return this.#presetStore.load(presetId, true, entry.entryId)
    return this.#load(path, true, entry.entryId)
  }

  // ───────────── preset delegation (implementation in presets/presetStore.ts) ─────────────

  getPreset(id: string): PresetDocMeta | undefined {
    return this.#presetStore.get(id)
  }

  /** Opens a chat preset in `DocumentStore`, preserving any open unsaved draft across tab switches. */
  openPreset(id: string): void {
    const key = presetTabId(id)
    const existing = this.#entries.get(key)
    if (existing !== undefined && existing.status !== 'error') return
    const entryId = ++this.#nextEntryId
    const next = new Map(this.#entries)
    next.set(key, {
      entryId,
      path: key,
      kind: 'markdown',
      status: 'loading',
      errorCode: null,
      errorMessage: null,
      text: '',
      mtimeMs: 0,
      revision: (existing?.revision ?? 0) + (existing?.status === 'error' ? 1 : 0),
      editSeq: 0,
      dirty: false,
      saving: false,
      external: 'none',
      stamp: this.#workspaceStamp,
      conflictLatest: null,
    })
    this.#commit(next)
    void this.#presetStore.load(id, false, entryId)
  }

  /** Updates the unsaved system-prompt draft of an open preset tab. */
  setPresetDraft(id: string, prompt: string): void {
    const key = presetTabId(id)
    const entry = this.#entries.get(key)
    if (entry === undefined || entry.status !== 'ready') return
    const dirty = prompt !== entry.text
    const draftOverride = dirty ? prompt : undefined
    if (entry.dirty === dirty && entry.draftOverride === draftOverride) return
    this.#patch(key, { draftOverride, dirty, editSeq: entry.editSeq + 1 })
  }

  /** Version-verified restore to built-in default: refuses to delete if another window wrote a newer override. */
  restorePreset(id: string, force = false): Promise<SaveOutcome> {
    return this.#presetStore.restore(id, force)
  }

  async #load(path: string, replace: boolean, entryId: number): Promise<boolean> {
    const gen = this.#instanceGen
    const targetStamp = this.#workspaceStamp
    const seq = (this.#readSeq.get(entryId) ?? 0) + 1
    this.#readSeq.set(entryId, seq)
    try {
      const file = await this.#client.request('fs/read', { path, encoding: 'utf8' })
      if (gen !== this.#instanceGen || this.#readSeq.get(entryId) !== seq) return false
      const entry = this.#entries.get(path)
      if (entry === undefined || entry.entryId !== entryId) return false
      if (looksBinary(file.content)) {
        this.#patch(path, {
          kind: 'binary',
          status: 'ready',
          text: '',
          draftOverride: undefined,
          mtimeMs: file.mtimeMs,
          stamp: targetStamp,
          conflictLatest: null,
        })
        return true
      }
      this.#patch(path, {
        status: 'ready',
        errorCode: null,
        errorMessage: null,
        text: file.content,
        draftOverride: undefined,
        mtimeMs: file.mtimeMs,
        revision: replace || entry.status !== 'ready' ? entry.revision + 1 : entry.revision,
        dirty: false,
        external: 'none',
        forceRequired: undefined,
        stamp: targetStamp,
        conflictLatest: null,
      })
      return true
    } catch (error) {
      if (gen !== this.#instanceGen || this.#readSeq.get(entryId) !== seq) return false
      const entry = this.#entries.get(path)
      if (entry === undefined || entry.entryId !== entryId) return false
      const failure = error instanceof GatewayRequestError ? error : new GatewayRequestError('internal', String(error))
      if (entry.dirty && failure.code === 'not_found') {
        this.#patch(path, { external: 'deleted', conflictLatest: { state: 'missing' } })
        return false
      }
      if (!entry.dirty) {
        this.#patch(path, { status: 'error', errorCode: failure.code, errorMessage: failure.message })
      }
      return false
    }
  }

  // ───────────── saving ─────────────

  /**
   * Writes the buffer. Without `force` the write fails with `conflict` when the file changed on
   * disk since we read it; the caller then offers "overwrite" (`force`) or "reload".
   */
  save(path: string, force = false, historyReason: 'manual' | 'autosave' | 'ai' | 'restore' = 'manual'): Promise<SaveOutcome> {
    const entry = this.#entries.get(path)
    if (!entry || entry.status !== 'ready') return Promise.resolve({ result: 'noop' })
    const pending = this.#saves.get(entry.entryId)
    if (pending) {
      if (!force) return pending
      // A forced save requested while a non-force save is in flight must re-run after it settles.
      return pending.then(() => this.save(path, true, historyReason))
    }
    // Publish the promise before notifying subscribers about the saving state.
    let finish!: (outcome: SaveOutcome) => void
    const saving = new Promise<SaveOutcome>(resolve => { finish = resolve })
    this.#saves.set(entry.entryId, saving)
    const complete = (outcome: SaveOutcome) => {
      this.#saves.delete(entry.entryId)
      finish(outcome)
    }
    void this.#write(path, force, historyReason).then(complete, error => complete({ result: 'error', error }))
    return saving
  }

  async #write(path: string, force: boolean, historyReason: 'manual' | 'autosave' | 'ai' | 'restore' = 'manual'): Promise<SaveOutcome> {
    const presetId = presetIdOfTab(path)
    if (presetId !== undefined) return this.#presetStore.write(presetId, force)
    const gen = this.#instanceGen
    const entry = this.#entries.get(path)
    const text = this.getText(path)
    if (entry === undefined || entry.status !== 'ready' || text === undefined || entry.saving) return { result: 'noop' }
    const entryId = entry.entryId
    const capturedEditSeq = entry.editSeq
    const activeStamp = this.#workspaceStamp
    if (activeStamp === null || (entry.stamp !== null && !sameStamp(activeStamp, entry.stamp))) {
      return { result: 'error', error: new GatewayRequestError('stale_workspace', 'workspace is not bound') }
    }
    if (!force && (entry.external === 'modified' || entry.forceRequired === true)) {
      if (entry.external !== 'modified') this.#patch(path, { external: 'modified' })
      return { result: 'conflict' }
    }
    const stamp = activeStamp
    this.#patch(path, { saving: true })
    const recreate = entry.external === 'deleted'
    try {
      const result = recreate
        ? await this.#client.request('fs/create', {
            ...stamp,
            path,
            content: text,
            encoding: 'utf8',
            createDirs: true,
          })
        : await this.#client.request('fs/write', {
            ...stamp,
            path,
            content: text,
            encoding: 'utf8',
            historyReason,
            ...(force ? { createDirs: true } : { expectedMtimeMs: entry.mtimeMs }),
          })
      if (gen !== this.#instanceGen || this.#entries.get(path)?.entryId !== entryId) {
        return { result: 'error', error: new GatewayRequestError('stale_workspace', 'workspace changed while saving') }
      }
      // A disk check started before this save completed can still return the old baseline.
      this.#readSeq.set(entryId, (this.#readSeq.get(entryId) ?? 0) + 1)
      // Edits made while the write was in flight keep `dirty: true` (checked via both editSeq and text).
      const liveEntry = this.#entries.get(path)
      const stillSame = liveEntry?.editSeq === capturedEditSeq && this.getText(path) === text
      this.#patch(path, {
        saving: false,
        text,
        draftOverride: stillSame ? undefined : this.getText(path),
        mtimeMs: result.mtimeMs,
        dirty: !stillSame,
        external: 'none',
        forceRequired: undefined,
        conflictLatest: null,
      })
      if (this.#savedListeners.size > 0) {
        const savedEvent: DocumentSavedEvent = { path, text, mtimeMs: result.mtimeMs, reason: historyReason }
        await Promise.allSettled([...this.#savedListeners].map(fn => Promise.resolve(fn(savedEvent))))
      }
      return { result: 'saved' }
    } catch (error) {
      if (gen !== this.#instanceGen || this.#entries.get(path)?.entryId !== entryId) {
        return { result: 'error', error: new GatewayRequestError('stale_workspace', 'workspace changed while saving') }
      }
      this.#patch(path, { saving: false })
      if (error instanceof GatewayRequestError && error.code === 'exists' && recreate) {
        this.#patch(path, { external: 'modified', conflictLatest: null })
        return { result: 'conflict' }
      }
      if (error instanceof GatewayRequestError && error.code === 'conflict') {
        if (isFileVersionConflict(error.data, path)) {
          if (error.data.latest.state === 'missing') {
            this.#patch(path, { external: 'deleted', conflictLatest: error.data.latest })
          } else {
            this.#patch(path, {
              external: 'modified',
              forceRequired: error.data.latest.mtimeMs === entry.mtimeMs ? true : entry.forceRequired,
              conflictLatest: error.data.latest,
            })
          }
          return { result: 'conflict' }
        }
        return { result: 'error', error }
      }
      return { result: 'error', error }
    }
  }

  // ───────────── outside changes ─────────────

  /** Feeds `fs/changed` batches. Changes of directories and of files nobody has open are ignored. */
  handleChanges(changes: readonly FsChange[]): void {
    for (const change of changes) {
      if (change.isDir === true) continue
      for (const meta of this.#presetStore.values()) {
        if (meta.diskPath !== change.path) continue
        const key = presetTabId(meta.id)
        const presetEntry = this.#entries.get(key)
        if (presetEntry === undefined || presetEntry.status !== 'ready') continue
        const pending = this.#timers.get(key)
        if (pending !== undefined) clearTimeout(pending)
        const targetEntryId = presetEntry.entryId
        const presetId = meta.id
        this.#timers.set(
          key,
          setTimeout(() => {
            this.#timers.delete(key)
            void this.#presetStore.checkDisk(presetId, targetEntryId)
          }, CHANGE_DEBOUNCE_MS),
        )
      }
      const entry = this.#entries.get(change.path)
      if (entry === undefined || entry.status !== 'ready' || isMediaKind(entry.kind)) continue
      const pending = this.#timers.get(change.path)
      if (pending !== undefined) clearTimeout(pending)
      const targetEntryId = entry.entryId
      this.#timers.set(
        change.path,
        setTimeout(() => {
          this.#timers.delete(change.path)
          void this.#checkDisk(change.path, false, targetEntryId)
        }, CHANGE_DEBOUNCE_MS),
      )
    }
  }

  async #checkDisk(path: string, forceContentCheck = false, expectedEntryId?: number): Promise<void> {
    const gen = this.#instanceGen
    const before = this.#entries.get(path)
    if (before === undefined || before.status !== 'ready') return
    const entryId = expectedEntryId ?? before.entryId
    if (before.entryId !== entryId) return
    const seq = (this.#readSeq.get(entryId) ?? 0) + 1
    this.#readSeq.set(entryId, seq)
    let file
    try {
      file = await this.#client.request('fs/read', { path, encoding: 'utf8' })
    } catch (error) {
      if (gen !== this.#instanceGen || this.#readSeq.get(entryId) !== seq) return
      const current = this.#entries.get(path)
      if (current === undefined || current.entryId !== entryId) return
      if (error instanceof GatewayRequestError && error.code === 'not_found') {
        this.#patch(path, { external: 'deleted', conflictLatest: { state: 'missing' } })
      }
      return
    }
    if (gen !== this.#instanceGen || this.#readSeq.get(entryId) !== seq) return
    const entry = this.#entries.get(path)
    if (entry === undefined || entry.entryId !== entryId) return
    if (!forceContentCheck && file.mtimeMs === entry.mtimeMs && entry.external !== 'deleted') return
    if (file.content === entry.text) {
      this.#patch(path, { mtimeMs: file.mtimeMs, external: 'none', conflictLatest: null })
      return
    }
    if (entry.dirty) {
      this.#patch(path, {
        external: 'modified',
        forceRequired: file.mtimeMs === entry.mtimeMs ? true : entry.forceRequired,
        conflictLatest: { state: 'file', size: file.size, mtimeMs: file.mtimeMs, encoding: file.encoding, content: file.content },
      })
      return
    }
    this.#patch(path, { text: file.content, draftOverride: undefined, mtimeMs: file.mtimeMs, revision: entry.revision + 1, external: 'none', conflictLatest: null })
  }

  /** The user keeps their buffer and ignores the outside change; the next save asks for confirmation again only on a new conflict. */
  dismissExternal(path: string): void {
    const entry = this.#entries.get(path)
    if (entry === undefined || entry.external === 'none') return
    this.#patch(path, { external: 'none', conflictLatest: null })
  }

  // ───────────── structure changes ─────────────

  /** A file or folder was renamed in the explorer: carry the open entries over. */
  rename(from: string, to: string): void {
    const next = new Map<string, DocEntry>()
    for (const [path, entry] of this.#entries) {
      const moved = movePath(path, from, to)
      next.set(moved, moved === path ? entry : { ...entry, path: moved, saving: false })
      if (moved !== path) {
        const buffer = this.#buffers.get(path)
        if (buffer !== undefined) {
          this.#buffers.delete(path)
          this.#buffers.set(moved, buffer)
        }
        const timer = this.#timers.get(path)
        if (timer !== undefined) {
          clearTimeout(timer)
          this.#timers.delete(path)
        }
      }
    }
    this.#commit(next)
  }

  /** Drops the entry of a closed tab (or of a deleted file and everything under it). */
  forget(path: string, includeChildren = false): void {
    const next = new Map(this.#entries)
    for (const [key, entry] of this.#entries) {
      if (key === path || (includeChildren && key.startsWith(`${path}/`))) {
        next.delete(key)
        this.#buffers.delete(key)
        this.#readSeq.delete(entry.entryId)
        const presetId = presetIdOfTab(key)
        if (presetId !== undefined) this.#presetStore.delete(presetId)
        const timer = this.#timers.get(key)
        if (timer !== undefined) clearTimeout(timer)
        this.#timers.delete(key)
      }
    }
    if (next.size !== this.#entries.size) this.#commit(next)
  }

  /** After a reconnect or watch degradation, re-check everything open (checking content even on equal mtime). */
  recheckAll(): void {
    for (const entry of this.#entries.values()) {
      if (entry.status !== 'ready' || isMediaKind(entry.kind)) continue
      const presetId = presetIdOfTab(entry.path)
      if (presetId !== undefined) void this.#presetStore.checkDisk(presetId, entry.entryId)
      else void this.#checkDisk(entry.path, true, entry.entryId)
    }
  }

  /**
   * Re-reads open files right away. Used after the agent finishes a write: the recursive watcher on
   * Linux can miss an in-place write to a file that an earlier save replaced by rename.
   */
  recheck(paths?: readonly string[]): void {
    if (paths === undefined) return this.recheckAll()
    for (const path of paths) {
      const entry = this.#entries.get(path)
      if (entry !== undefined && entry.status === 'ready' && !isMediaKind(entry.kind)) void this.#checkDisk(path, false, entry.entryId)
    }
  }
}
