import * as fs from 'node:fs/promises'
import path from 'node:path'
import { MAX_GLOBAL_HISTORY_FILES } from '@folio/protocol'
import type { FileHistoryEntry, HistoryEdit, HistoryQuery, WorkspaceHistoryEntry } from '@folio/protocol'
import { isPlainObject } from '@folio/shared'
import { writePrivateFileAtomic } from '../fs/atomic-write.ts'
import { isErrno } from '../fs/errno.ts'
import { readAfterUpdates, updateFileExclusively } from '../fs/exclusive-update.ts'
import { samePath, type WorkspaceRegistry } from './workspace-registry.ts'
import { workspaceIdForRoot } from './workspace-switch.ts'

export const HISTORY_FILE = 'history.json'

interface HistoryFileData {
  version: 1
  revision: number
  migratedFromRegistry: boolean
  lastActiveId: string | null
  workspaces: WorkspaceHistoryEntry[]
  files: FileHistoryEntry[]
  /** Recent requestIds for idempotent deduplication (bounded). */
  appliedRequestIds: string[]
}

const MAX_REQUEST_IDS = 100

function emptyHistory(): HistoryFileData {
  return {
    version: 1,
    revision: 0,
    migratedFromRegistry: false,
    lastActiveId: null,
    workspaces: [],
    files: [],
    appliedRequestIds: [],
  }
}

function parseHistory(text: string): HistoryFileData {
  const json: unknown = JSON.parse(text)
  if (!isPlainObject(json) || json['version'] !== 1) throw new Error('history.json 版本或格式无法识别')
  const workspaces: WorkspaceHistoryEntry[] = []
  if (Array.isArray(json['workspaces'])) {
    for (const row of json['workspaces']) {
      if (
        !isPlainObject(row)
        || typeof row['workspaceId'] !== 'string'
        || typeof row['canonicalPath'] !== 'string'
        || typeof row['displayName'] !== 'string'
        || typeof row['lastOpened'] !== 'number'
      ) continue
      workspaces.push({
        workspaceId: row['workspaceId'],
        canonicalPath: row['canonicalPath'],
        displayName: row['displayName'],
        addedAt: typeof row['addedAt'] === 'number' ? row['addedAt'] : row['lastOpened'],
        lastOpened: row['lastOpened'],
        pinned: row['pinned'] === true,
      })
    }
  }
  const files: FileHistoryEntry[] = []
  if (Array.isArray(json['files'])) {
    for (const row of json['files']) {
      if (
        !isPlainObject(row)
        || typeof row['workspaceId'] !== 'string'
        || typeof row['relativePath'] !== 'string'
        || (row['kind'] !== 'markdown' && row['kind'] !== 'text' && row['kind'] !== 'video')
        || typeof row['sourceVersion'] !== 'string'
        || typeof row['lastOpened'] !== 'number'
      ) continue
      files.push({
        workspaceId: row['workspaceId'],
        relativePath: row['relativePath'],
        kind: row['kind'],
        sourceVersion: row['sourceVersion'],
        lastOpened: row['lastOpened'],
        ...(typeof row['lastLine'] === 'number' && row['lastLine'] > 0 ? { lastLine: Math.trunc(row['lastLine']) } : {}),
        ...(typeof row['time'] === 'number' && Number.isFinite(row['time']) && row['time'] >= 0 ? { time: row['time'] } : {}),
        ...(typeof row['duration'] === 'number' && Number.isFinite(row['duration']) && row['duration'] >= 0 ? { duration: row['duration'] } : {}),
      })
    }
  }
  const appliedRequestIds = Array.isArray(json['appliedRequestIds'])
    ? json['appliedRequestIds'].filter((id): id is string => typeof id === 'string').slice(-MAX_REQUEST_IDS)
    : []
  return {
    version: 1,
    revision: typeof json['revision'] === 'number' && Number.isInteger(json['revision']) && json['revision'] >= 0 ? json['revision'] : 0,
    migratedFromRegistry: json['migratedFromRegistry'] === true,
    lastActiveId: typeof json['lastActiveId'] === 'string' ? json['lastActiveId'] : null,
    workspaces,
    files,
    appliedRequestIds,
  }
}

function encodeCursor(revision: number, querySig: string, offset: number): string {
  return Buffer.from(JSON.stringify({ r: revision, s: querySig, o: offset }), 'utf8').toString('base64url')
}

function decodeCursor(cursor: string, revision: number, querySig: string): number | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { r?: unknown; s?: unknown; o?: unknown }
    if (parsed.r !== revision || parsed.s !== querySig || typeof parsed.o !== 'number' || !Number.isInteger(parsed.o) || parsed.o < 0) {
      return null
    }
    return parsed.o
  } catch {
    return null
  }
}

export class HistoryConflictError extends Error {
  override readonly name = 'HistoryConflictError'
  readonly currentRevision: number
  constructor(message: string, currentRevision: number) {
    super(message)
    this.currentRevision = currentRevision
  }
}

export class HistoryCorruptError extends Error {
  override readonly name = 'HistoryCorruptError'
}

export interface HistoryListResult {
  revision: number
  rows: (WorkspaceHistoryEntry | FileHistoryEntry)[]
  total: number
  nextCursor?: string
  corrupt?: boolean
  error?: string
  lastActiveId: string | null
}

/**
 * Single authoritative store for global workspace history (NO 20-item truncation!)
 * and recent files (100 global cap) persisted at `<userConfigDir>/history.json` (S1 / C5).
 *
 * Strictly separate from trust (`workspaces.json.trusted`). Clearing history never touches
 * workspace files, tabs, playback recovery, or trust permissions.
 */
export class HistoryStore {
  readonly #file: string
  readonly #registry: WorkspaceRegistry
  readonly #platform: NodeJS.Platform
  readonly #now: () => number
  readonly #maxFiles: number
  readonly #inFlight = new Set<Promise<void>>()

  constructor(options: {
    file: string
    registry: WorkspaceRegistry
    platform?: NodeJS.Platform
    now?: () => number
    maxFiles?: number
  }) {
    this.#file = options.file
    this.#registry = options.registry
    this.#platform = options.platform ?? process.platform
    this.#now = options.now ?? Date.now
    this.#maxFiles = options.maxFiles ?? MAX_GLOBAL_HISTORY_FILES
  }

  #track<T>(work: Promise<T>): Promise<T> {
    const settled = work.then(() => undefined, () => undefined).finally(() => {
      this.#inFlight.delete(settled)
    })
    this.#inFlight.add(settled)
    return work
  }

  #read<T>(work: () => Promise<T>): Promise<T> {
    return this.#track((async () => {
      await this.#migrateOnce()
      return readAfterUpdates(this.#file, work)
    })())
  }

  #change<T>(work: () => Promise<T>): Promise<T> {
    return this.#track(updateFileExclusively(this.#file, work))
  }

  /** Waits until all in-flight and queued reads and writes for `history.json` have finished. */
  async flush(): Promise<void> {
    while (this.#inFlight.size > 0) {
      await Promise.allSettled([...this.#inFlight])
    }
    await readAfterUpdates(this.#file, async () => undefined)
  }

  async #load(): Promise<{ data: HistoryFileData; corrupt: boolean; error?: string; readError?: unknown }> {
    let raw: string
    try {
      raw = await fs.readFile(this.#file, 'utf8')
    } catch (error) {
      if (isErrno(error, 'ENOENT')) {
        return { data: await this.#fromRegistry(), corrupt: false }
      }
      return { data: emptyHistory(), corrupt: false, error: (error as Error).message, readError: error }
    }
    try {
      const data = parseHistory(raw)
      return { data, corrupt: false }
    } catch (error) {
      // Never resurrect cleared records from legacy cache when main history file is corrupt.
      return { data: emptyHistory(), corrupt: true, error: `history.json 损坏：${(error as Error).message}` }
    }
  }

  /** Writes the first `history.json` right away: `workspaces.json.recent` drops its oldest rows as more folders are opened. */
  async #migrateOnce(): Promise<void> {
    const missing = (): Promise<boolean> => fs.access(this.#file).then(() => false, (error: unknown) => isErrno(error, 'ENOENT'))
    if (!(await missing())) return
    await this.#change(async () => {
      if (await missing()) await this.#save(await this.#fromRegistry())
    })
  }

  /** `workspaces.json.recent` as a history. Never takes over `trusted`, to avoid resurrecting forgotten paths. */
  async #fromRegistry(): Promise<HistoryFileData> {
    const data = emptyHistory()
    data.migratedFromRegistry = true
    const legacy = await this.#registry.read()
    const seen = new Set<string>()
    for (const row of legacy.data.recent) {
      const norm = this.#platform === 'win32' ? row.path.toLowerCase() : row.path
      if (seen.has(norm)) continue
      seen.add(norm)
      const wsId = workspaceIdForRoot(row.path)
      data.workspaces.push({
        workspaceId: wsId,
        canonicalPath: row.path,
        displayName: path.basename(row.path) || row.path,
        addedAt: row.lastOpened,
        lastOpened: row.lastOpened,
        pinned: false,
      })
    }
    if (data.workspaces.length > 0) {
      const sorted = [...data.workspaces].sort((a, b) => b.lastOpened - a.lastOpened)
      data.lastActiveId = sorted[0]?.workspaceId ?? null
    }
    data.revision = 1
    return data
  }

  async #save(data: HistoryFileData): Promise<void> {
    await writePrivateFileAtomic(this.#file, `${JSON.stringify(data, null, 2)}\n`)
  }

  async getSnapshot(): Promise<{ revision: number; lastActiveId: string | null; workspaces: WorkspaceHistoryEntry[]; files: FileHistoryEntry[]; corrupt: boolean; error?: string }> {
    return this.#read(async () => {
      const loaded = await this.#load()
      return {
        revision: loaded.data.revision,
        lastActiveId: loaded.data.lastActiveId,
        workspaces: loaded.data.workspaces.map(w => ({ ...w })),
        files: loaded.data.files.map(f => ({ ...f })),
        corrupt: loaded.corrupt,
        ...(loaded.error === undefined ? {} : { error: loaded.error }),
      }
    })
  }

  async getLastActiveWorkspace(): Promise<WorkspaceHistoryEntry | undefined> {
    return this.#read(async () => {
      const loaded = await this.#load()
      if (loaded.corrupt || loaded.readError !== undefined || loaded.data.lastActiveId === null) return undefined
      return loaded.data.workspaces.find(w => w.workspaceId === loaded.data.lastActiveId)
    })
  }

  /** Lists workspaces or recent files with local metadata filtering and revision-bound cursor pagination. */
  async list(query: HistoryQuery): Promise<HistoryListResult> {
    return this.#read(async () => {
      const loaded = await this.#load()
      const data = loaded.data
      const q = (query.q ?? '').trim().replaceAll('\\', '/').toLowerCase()
      const querySig = JSON.stringify([query.list, query.order, query.workspaceId ?? '', q, query.limit])
      let offset = 0
      if (query.cursor !== undefined && query.cursor !== '') {
        const decoded = decodeCursor(query.cursor, data.revision, querySig)
        if (decoded === null) throw new HistoryConflictError('历史记录已更新，请重新读取列表', data.revision)
        offset = decoded
      }

      if (query.list === 'workspaces') {
        const reg = await this.#registry.read()
        const trustedSet = new Set(reg.data.trusted.map(p => (this.#platform === 'win32' ? p.toLowerCase() : p)))
        const filtered = data.workspaces
          .filter(w => {
            if (query.workspaceId !== undefined && w.workspaceId !== query.workspaceId) return false
            if (q === '') return true
            const hay = `${w.displayName}/${w.canonicalPath}`.replaceAll('\\', '/').toLowerCase()
            return hay.includes(q)
          })
          .sort((a, b) => {
            if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
            if (query.order === 'name') return a.displayName.localeCompare(b.displayName, 'zh-CN')
            return b.lastOpened - a.lastOpened
          })
          .map(w => ({
            ...w,
            trusted: trustedSet.has(this.#platform === 'win32' ? w.canonicalPath.toLowerCase() : w.canonicalPath),
          }))
        const page = filtered.slice(offset, offset + query.limit)
        const nextCursor = offset + page.length < filtered.length ? encodeCursor(data.revision, querySig, offset + page.length) : undefined
        return {
          revision: data.revision,
          rows: page,
          total: filtered.length,
          ...(nextCursor === undefined ? {} : { nextCursor }),
          ...(loaded.corrupt ? { corrupt: true } : {}),
          ...(loaded.error === undefined ? {} : { error: loaded.error }),
          lastActiveId: data.lastActiveId,
        }
      }

      // list === 'files'
      const wsById = new Map(data.workspaces.map(w => [w.workspaceId, w]))
      const filtered = data.files
        .filter(f => {
          if (query.workspaceId !== undefined && f.workspaceId !== query.workspaceId) return false
          const ws = wsById.get(f.workspaceId)
          if (q === '') return true
          const hay = `${ws?.displayName ?? ''}/${ws?.canonicalPath ?? ''}/${f.relativePath}`.replaceAll('\\', '/').toLowerCase()
          return hay.includes(q)
        })
        .sort((a, b) => {
          if (query.order === 'name') return path.posix.basename(a.relativePath).localeCompare(path.posix.basename(b.relativePath), 'zh-CN')
          return b.lastOpened - a.lastOpened
        })
        .map(f => {
          const ws = wsById.get(f.workspaceId)
          return {
            ...f,
            ...(ws === undefined ? {} : { workspaceName: ws.displayName, workspacePath: ws.canonicalPath }),
          }
        })
      const page = filtered.slice(offset, offset + query.limit)
      const nextCursor = offset + page.length < filtered.length ? encodeCursor(data.revision, querySig, offset + page.length) : undefined
      return {
        revision: data.revision,
        rows: page,
        total: filtered.length,
        ...(nextCursor === undefined ? {} : { nextCursor }),
        ...(loaded.corrupt ? { corrupt: true } : {}),
        ...(loaded.error === undefined ? {} : { error: loaded.error }),
        lastActiveId: data.lastActiveId,
      }
    })
  }

  /** Records a successful explicit workspace open/bind. Does NOT alter trust permissions. */
  async recordWorkspaceOpened(canonicalRoot: string): Promise<{ revision: number; workspaceId: string }> {
    return this.#change(async () => {
      const loaded = await this.#load()
      if (loaded.readError !== undefined) throw loaded.readError
      if (loaded.corrupt) throw new HistoryCorruptError(loaded.error ?? 'history.json 已损坏，请先执行恢复')
      const data = loaded.data
      const now = this.#now()
      const wsId = workspaceIdForRoot(canonicalRoot)
      const existing = data.workspaces.find(w => w.workspaceId === wsId || samePath(w.canonicalPath, canonicalRoot, this.#platform))
      if (existing !== undefined) {
        existing.canonicalPath = canonicalRoot
        existing.displayName = path.basename(canonicalRoot) || canonicalRoot
        existing.lastOpened = now
      } else {
        data.workspaces.push({
          workspaceId: wsId,
          canonicalPath: canonicalRoot,
          displayName: path.basename(canonicalRoot) || canonicalRoot,
          addedAt: now,
          lastOpened: now,
          pinned: false,
        })
      }
      data.lastActiveId = existing?.workspaceId ?? wsId
      data.revision += 1
      await this.#save(data)
      return { revision: data.revision, workspaceId: data.lastActiveId }
    })
  }

  /** Records a user-initiated successful file open (idempotent on `requestId`). */
  async recordFileOpened(input: {
    requestId: string
    workspaceId: string
    canonicalPath: string
    relativePath: string
    kind: FileHistoryEntry['kind']
    sourceVersion: string
    lastLine?: number
    time?: number
    duration?: number
  }): Promise<{ revision: number }> {
    return this.#change(async () => {
      const loaded = await this.#load()
      if (loaded.readError !== undefined) throw loaded.readError
      if (loaded.corrupt) throw new HistoryCorruptError(loaded.error ?? 'history.json 已损坏')
      const data = loaded.data
      if (data.appliedRequestIds.includes(input.requestId)) {
        return { revision: data.revision }
      }
      const now = this.#now()
      if (!data.workspaces.some(w => w.workspaceId === input.workspaceId)) {
        data.workspaces.push({
          workspaceId: input.workspaceId,
          canonicalPath: input.canonicalPath,
          displayName: path.basename(input.canonicalPath) || input.canonicalPath,
          addedAt: now,
          lastOpened: now,
          pinned: false,
        })
      }
      const normRel = input.relativePath.replaceAll('\\', '/')
      data.files = data.files.filter(f => !(f.workspaceId === input.workspaceId && f.relativePath === normRel))
      data.files.unshift({
        workspaceId: input.workspaceId,
        relativePath: normRel,
        kind: input.kind,
        sourceVersion: input.sourceVersion,
        lastOpened: now,
        ...(input.lastLine === undefined ? {} : { lastLine: input.lastLine }),
        ...(input.time === undefined ? {} : { time: input.time }),
        ...(input.duration === undefined ? {} : { duration: input.duration }),
      })
      if (data.files.length > this.#maxFiles) {
        data.files = data.files.slice(0, this.#maxFiles)
      }
      data.appliedRequestIds.push(input.requestId)
      if (data.appliedRequestIds.length > MAX_REQUEST_IDS) data.appliedRequestIds.splice(0, data.appliedRequestIds.length - MAX_REQUEST_IDS)
      data.revision += 1
      await this.#save(data)
      return { revision: data.revision }
    })
  }

  /** Updates cached position (`lastLine` / `time` / `duration`) without reordering `lastOpened`. */
  async updateFilePosition(input: {
    workspaceId: string
    relativePath: string
    sourceVersion: string
    lastLine?: number
    time?: number
    duration?: number
  }): Promise<void> {
    await this.#change(async () => {
      const loaded = await this.#load()
      if (loaded.corrupt || loaded.readError !== undefined) return
      const normRel = input.relativePath.replaceAll('\\', '/')
      const entry = loaded.data.files.find(f => f.workspaceId === input.workspaceId && f.relativePath === normRel)
      if (entry === undefined) return
      entry.sourceVersion = input.sourceVersion
      if (input.lastLine !== undefined) entry.lastLine = input.lastLine
      if (input.time !== undefined) entry.time = input.time
      if (input.duration !== undefined) entry.duration = input.duration
      loaded.data.revision += 1
      await this.#save(loaded.data)
    })
  }

  /** Handles successful file or parent-directory rename inside the active workspace. */
  async syncRename(workspaceId: string, fromRel: string, toRel: string): Promise<{ revision: number; changed: boolean }> {
    return this.#change(async () => {
      const loaded = await this.#load()
      if (loaded.corrupt || loaded.readError !== undefined) return { revision: loaded.data.revision, changed: false }
      const fromNorm = fromRel.replaceAll('\\', '/').replace(/\/+$/, '')
      const toNorm = toRel.replaceAll('\\', '/').replace(/\/+$/, '')
      let changed = false
      for (const f of loaded.data.files) {
        if (f.workspaceId !== workspaceId) continue
        if (f.relativePath === fromNorm) {
          f.relativePath = toNorm
          changed = true
        } else if (f.relativePath.startsWith(`${fromNorm}/`)) {
          f.relativePath = `${toNorm}${f.relativePath.slice(fromNorm.length)}`
          changed = true
        }
      }
      if (changed) {
        loaded.data.revision += 1
        await this.#save(loaded.data)
      }
      return { revision: loaded.data.revision, changed }
    })
  }

  /** Handles explicit deletion inside the active workspace (removes matching recent file entries). */
  async syncDelete(workspaceId: string, relPath: string): Promise<{ revision: number; changed: boolean }> {
    return this.#change(async () => {
      const loaded = await this.#load()
      if (loaded.corrupt || loaded.readError !== undefined) return { revision: loaded.data.revision, changed: false }
      const target = relPath.replaceAll('\\', '/').replace(/\/+$/, '')
      const before = loaded.data.files.length
      loaded.data.files = loaded.data.files.filter(f => {
        if (f.workspaceId !== workspaceId) return true
        return f.relativePath !== target && !f.relativePath.startsWith(`${target}/`)
      })
      const changed = loaded.data.files.length !== before
      if (changed) {
        loaded.data.revision += 1
        await this.#save(loaded.data)
      }
      return { revision: loaded.data.revision, changed }
    })
  }

  /** Applies an atomic, revision-checked user edit from the Start page. */
  async applyEdit(edit: HistoryEdit, activeWorkspaceId?: string): Promise<{ revision: number; affectedPath?: string }> {
    return this.#change(async () => {
      const loaded = await this.#load()
      if (loaded.readError !== undefined) throw loaded.readError
      if (loaded.corrupt) throw new HistoryCorruptError(loaded.error ?? 'history.json 已损坏，请先执行恢复')
      const data = loaded.data
      if (data.appliedRequestIds.includes(edit.requestId)) {
        return { revision: data.revision }
      }
      if (edit.baseRevision !== data.revision) {
        throw new HistoryConflictError('历史记录已被其他窗口修改，请刷新后重试', data.revision)
      }

      let affectedPath: string | undefined
      switch (edit.op) {
        case 'pin': {
          const entry = data.workspaces.find(w => w.workspaceId === edit.workspaceId)
          if (entry === undefined) throw new HistoryConflictError('找不到要置顶的工作区', data.revision)
          entry.pinned = edit.pinned
          break
        }
        case 'forgetWorkspace': {
          if (activeWorkspaceId !== undefined && edit.workspaceId === activeWorkspaceId) {
            throw new HistoryConflictError('当前打开的工作区需先切走再从列表移除', data.revision)
          }
          const target = data.workspaces.find(w => w.workspaceId === edit.workspaceId)
          affectedPath = target?.canonicalPath
          data.workspaces = data.workspaces.filter(w => w.workspaceId !== edit.workspaceId)
          data.files = data.files.filter(f => f.workspaceId !== edit.workspaceId)
          if (data.lastActiveId === edit.workspaceId) {
            data.lastActiveId = data.workspaces.sort((a, b) => b.lastOpened - a.lastOpened)[0]?.workspaceId ?? null
          }
          break
        }
        case 'forgetFile': {
          const normRel = edit.relativePath.replaceAll('\\', '/')
          data.files = data.files.filter(f => !(f.workspaceId === edit.workspaceId && f.relativePath === normRel))
          break
        }
        case 'clearFiles': {
          data.files = []
          break
        }
        case 'relocate': {
          const target = data.workspaces.find(w => w.workspaceId === edit.workspaceId)
          if (target === undefined) throw new HistoryConflictError('找不到要重新定位的工作区', data.revision)
          const newId = workspaceIdForRoot(edit.validatedPath)
          const duplicate = data.workspaces.find(w => w.workspaceId === newId && w.workspaceId !== edit.workspaceId)
          if (duplicate !== undefined) {
            // Merge into existing canonical entry; do NOT transfer trust permissions!
            duplicate.pinned = duplicate.pinned || target.pinned
            duplicate.lastOpened = Math.max(duplicate.lastOpened, target.lastOpened)
            data.workspaces = data.workspaces.filter(w => w.workspaceId !== edit.workspaceId)
          } else {
            target.workspaceId = newId
            target.canonicalPath = edit.validatedPath
            target.displayName = path.basename(edit.validatedPath) || edit.validatedPath
          }
          // Re-point recent file history entries to the relocated workspace id; trust stays untouched.
          for (const f of data.files) {
            if (f.workspaceId === edit.workspaceId) f.workspaceId = newId
          }
          if (data.lastActiveId === edit.workspaceId) data.lastActiveId = newId
          affectedPath = edit.validatedPath
          break
        }
      }

      data.appliedRequestIds.push(edit.requestId)
      if (data.appliedRequestIds.length > MAX_REQUEST_IDS) data.appliedRequestIds.splice(0, data.appliedRequestIds.length - MAX_REQUEST_IDS)
      data.revision += 1
      await this.#save(data)
      return { revision: data.revision, ...(affectedPath === undefined ? {} : { affectedPath }) }
    })
  }

  /** Backs up a corrupt `history.json` verbatim and initializes a clean empty file without reviving old cache. */
  async recoverCorrupt(): Promise<{ revision: number; backupPath?: string }> {
    return this.#change(async () => {
      let backupPath: string | undefined
      const candidate = `${this.#file}.corrupt-${this.#now()}`
      try {
        await fs.rename(this.#file, candidate)
        backupPath = candidate
      } catch (error) {
        if (!isErrno(error, 'ENOENT')) throw error
      }
      const fresh = emptyHistory()
      fresh.migratedFromRegistry = true
      fresh.revision = 1
      await this.#save(fresh)
      return { revision: fresh.revision, ...(backupPath === undefined ? {} : { backupPath }) }
    })
  }
}
