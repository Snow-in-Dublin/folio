import { constants } from 'node:fs'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import type { FileCandidate, FileCandidateKind } from '@folio/protocol'
import { FOLIO_DIR, isInsideWorkbenchDir, sha256Hex } from '@folio/shared'
import type { MaterialStore } from '../media/materials.ts'
import { WorkspaceError, parseRelativePath } from '../workspace/workspace.ts'
import type { Workspace } from '../workspace/workspace.ts'

const SCAN_PAGE_LIMIT = 2000
const DEFAULT_SUGGEST_LIMIT = 50
const MAX_SUGGEST_LIMIT = 500
const CURSOR_PREFIX = 'v1:'
const DEFAULT_WATCH_DEBOUNCE_MS = 150

const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown'])
const TEXT_EXTENSIONS = new Set(['.txt', '.csv', '.json', '.yml', '.yaml'])
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v'])
const SUBTITLE_EXTENSIONS = new Set(['.srt', '.vtt', '.ass'])
const PDF_EXTENSIONS = new Set(['.pdf'])
const EPUB_EXTENSIONS = new Set(['.epub'])

export interface FileCatalogOptions {
  /** Stable identifier for this workspace; defaults to a hash of `workspace.root`. */
  workspaceId?: string
  /** Optional material registry used solely to attach `materialId` metadata to registered videos. */
  materials?: Pick<MaterialStore, 'list'>
}

export interface FileSuggestParams {
  q?: string
  cursor?: string
  limit?: number
  recentPaths?: readonly string[]
  openPaths?: readonly string[]
  signal?: AbortSignal
}

export interface FileSuggestResult {
  rows: FileCandidate[]
  nextCursor?: string
  revision: number
}

export interface ResolveMentionInput {
  fileId: string
  relativePath: string
  sourceVersion: string
}

export type ResolveMentionReason = 'missing' | 'outside_workspace' | 'version_changed' | 'forbidden'

export type ResolveMentionResult =
  | { ok: true; candidate: FileCandidate }
  | { ok: false; reason: ResolveMentionReason; current?: FileCandidate }

interface IndexedFile {
  fileId: string
  relativePath: string
  sourceVersion: string
  kind: FileCandidateKind
  materialId?: string
  pathLower: string
  baseLower: string
  stemLower: string
  depth: number
}

interface ScanSnapshot {
  entries: IndexedFile[]
  materialIds: Map<string, string>
  nextIdOverrides: Map<string, string>
}

export function classifyFileKind(relativePath: string): FileCandidateKind | undefined {
  const base = path.posix.basename(relativePath)
  const ext = path.posix.extname(base).toLowerCase()
  if (MARKDOWN_EXTENSIONS.has(ext)) return 'markdown'
  if (TEXT_EXTENSIONS.has(ext)) return 'text'
  if (VIDEO_EXTENSIONS.has(ext)) return 'video'
  if (SUBTITLE_EXTENSIONS.has(ext)) return 'subtitle'
  if (PDF_EXTENSIONS.has(ext)) return 'pdf'
  if (EPUB_EXTENSIONS.has(ext)) return 'epub'
  return undefined
}

export function isExcludedCatalogPath(relativePath: string): boolean {
  if (relativePath === '' || isInsideWorkbenchDir(relativePath)) return true
  const segments = relativePath.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return true
    if (segment.startsWith('.')) return true
    const lower = segment.toLowerCase()
    if (lower === FOLIO_DIR || lower === 'node_modules') return true
  }
  return false
}

export function sourceVersionOf(size: number, mtimeMs: number): string {
  return `${size}:${mtimeMs}`
}

export function computeFileId(workspaceId: string, relativePath: string): string {
  return `f_${sha256Hex(Buffer.from(`${workspaceId}\0${relativePath}`, 'utf8')).slice(0, 24)}`
}

export function encodeRevisionCursor(revision: number, offset: number): string {
  return `${CURSOR_PREFIX}${revision}:${offset}`
}

export function decodeRevisionCursor(cursor: string | undefined, expectedRevision: number): number {
  if (cursor === undefined || !cursor.startsWith(CURSOR_PREFIX)) return 0
  const body = cursor.slice(CURSOR_PREFIX.length)
  const sep = body.indexOf(':')
  if (sep <= 0) return 0
  const revPart = body.slice(0, sep)
  const offsetPart = body.slice(sep + 1)
  if (!/^\d+$/.test(revPart) || !/^\d+$/.test(offsetPart)) return 0
  if (Number(revPart) !== expectedRevision) return 0
  return Number(offsetPart)
}

function isErrno(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && codes.includes(String((error as NodeJS.ErrnoException).code))
}

function normalizeOptionalPath(input: string): string | undefined {
  try {
    const segments = parseRelativePath(input)
    if (segments.length === 0) return undefined
    return segments.join('/')
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === 'invalid_path') return undefined
    throw error
  }
}

function buildIndexedFile(
  fileId: string,
  relativePath: string,
  sourceVersion: string,
  kind: FileCandidateKind,
  materialId?: string,
): IndexedFile {
  const base = path.posix.basename(relativePath)
  const ext = path.posix.extname(base)
  const stem = ext.length > 0 ? base.slice(0, -ext.length) : base
  const pathLower = relativePath.toLowerCase()
  const depth = relativePath.split('/').length - 1
  return {
    fileId,
    relativePath,
    sourceVersion,
    kind,
    ...(materialId !== undefined ? { materialId } : {}),
    pathLower,
    baseLower: base.toLowerCase(),
    stemLower: stem.toLowerCase(),
    depth,
  }
}

function toCandidate(entry: IndexedFile): FileCandidate {
  return {
    fileId: entry.fileId,
    relativePath: entry.relativePath,
    sourceVersion: entry.sourceVersion,
    kind: entry.kind,
    ...(entry.materialId !== undefined ? { materialId: entry.materialId } : {}),
  }
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function matchTier(entry: IndexedFile, queryLower: string): number | undefined {
  if (entry.pathLower === queryLower) return 0
  if (entry.baseLower === queryLower) return 1
  if (entry.stemLower === queryLower) return 2
  if (entry.baseLower.startsWith(queryLower)) return 3
  if (entry.baseLower.includes(queryLower)) return 4
  if (entry.pathLower.endsWith(`/${queryLower}`) || entry.pathLower.startsWith(queryLower)) return 5
  if (entry.pathLower.includes(queryLower)) return 6
  return undefined
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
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

/**
 * Metadata-only workspace file catalog for `@` mention suggestions and resolution.
 * Never reads file contents and never invokes AI.
 */
export class FileCatalogService {
  readonly #workspace: Workspace
  readonly #workspaceId: string
  readonly #materials?: Pick<MaterialStore, 'list'>
  readonly #idOverrides = new Map<string, string>()
  #materialIds = new Map<string, string>()
  #entries: IndexedFile[] = []
  #dirty = true
  #revision = 1
  #scanGeneration = 0
  #inflightScan: Promise<void> | undefined
  #unsubscribeWatch: (() => void) | undefined
  #watchDebounceTimer: ReturnType<typeof setTimeout> | undefined
  #disposed = false

  constructor(workspace: Workspace, options: FileCatalogOptions = {}) {
    this.#workspace = workspace
    this.#workspaceId = options.workspaceId ?? sha256Hex(Buffer.from(workspace.root, 'utf8')).slice(0, 16)
    this.#materials = options.materials
    if (typeof workspace.onChange === 'function') {
      this.#unsubscribeWatch = workspace.onChange(changes => {
        if (this.#disposed) return
        if (!changes.some(change => !isExcludedCatalogPath(change.path))) return
        this.#scheduleWatchInvalidate()
      })
    }
  }

  #scheduleWatchInvalidate(): void {
    if (this.#watchDebounceTimer !== undefined) clearTimeout(this.#watchDebounceTimer)
    this.#watchDebounceTimer = setTimeout(() => {
      this.#watchDebounceTimer = undefined
      if (!this.#disposed) this.invalidate()
    }, DEFAULT_WATCH_DEBOUNCE_MS)
    this.#watchDebounceTimer.unref()
  }

  /** Stops watching workspace changes and clears any pending invalidation timer. */
  dispose(): void {
    this.#disposed = true
    if (this.#watchDebounceTimer !== undefined) {
      clearTimeout(this.#watchDebounceTimer)
      this.#watchDebounceTimer = undefined
    }
    this.#unsubscribeWatch?.()
    this.#unsubscribeWatch = undefined
  }

  get revision(): number {
    return this.#revision
  }

  /** Deterministic (or rename-preserved) opaque file ID for a normalized workspace-relative path. */
  fileIdFor(relativePath: string): string {
    return this.#idOverrides.get(relativePath) ?? computeFileId(this.#workspaceId, relativePath)
  }

  /** Marks the catalog dirty and advances revision so the next query rescans disk metadata. */
  invalidate(): void {
    if (this.#watchDebounceTimer !== undefined) {
      clearTimeout(this.#watchDebounceTimer)
      this.#watchDebounceTimer = undefined
    }
    this.#dirty = true
    this.#revision += 1
    this.#scanGeneration += 1
  }

  /** Updates cached entries and preserves opaque `fileId` across single-file or folder renames. */
  syncRename(from: string, to: string): void {
    const fromNorm = normalizeOptionalPath(from)
    const toNorm = normalizeOptionalPath(to)
    if (fromNorm === undefined || toNorm === undefined || fromNorm === toNorm) return

    const prefix = `${fromNorm}/`
    const movedOverrides: [string, string][] = []
    for (const [oldPath, id] of this.#idOverrides) {
      if (oldPath === fromNorm) {
        this.#idOverrides.delete(oldPath)
        movedOverrides.push([toNorm, id])
      } else if (oldPath.startsWith(prefix)) {
        this.#idOverrides.delete(oldPath)
        movedOverrides.push([`${toNorm}/${oldPath.slice(prefix.length)}`, id])
      }
    }
    for (const [newPath, id] of movedOverrides) {
      if (!isExcludedCatalogPath(newPath) && classifyFileKind(newPath) !== undefined) {
        this.#idOverrides.set(newPath, id)
      }
    }

    if (this.#entries.length > 0) {
      let matchedExisting = false
      const updated: IndexedFile[] = []
      for (const entry of this.#entries) {
        if (entry.relativePath === fromNorm || entry.relativePath.startsWith(prefix)) {
          matchedExisting = true
          const nextPath = entry.relativePath === fromNorm
            ? toNorm
            : `${toNorm}/${entry.relativePath.slice(prefix.length)}`
          if (isExcludedCatalogPath(nextPath)) continue
          const nextKind = classifyFileKind(nextPath)
          if (nextKind === undefined) continue
          this.#idOverrides.set(nextPath, entry.fileId)
          updated.push(buildIndexedFile(entry.fileId, nextPath, entry.sourceVersion, nextKind, entry.materialId))
        } else {
          updated.push(entry)
        }
      }
      if (matchedExisting) {
        updated.sort((a, b) => compareLex(a.relativePath, b.relativePath))
        this.#entries = updated
      } else if (movedOverrides.length === 0 && !isExcludedCatalogPath(toNorm) && classifyFileKind(toNorm) !== undefined) {
        this.#idOverrides.set(toNorm, computeFileId(this.#workspaceId, fromNorm))
        this.#dirty = true
      }
    } else if (movedOverrides.length === 0 && !isExcludedCatalogPath(toNorm) && classifyFileKind(toNorm) !== undefined) {
      this.#idOverrides.set(toNorm, computeFileId(this.#workspaceId, fromNorm))
    }

    if (this.#inflightScan !== undefined) this.#dirty = true
    this.#revision += 1
    this.#scanGeneration += 1
  }

  /** Removes a deleted file or folder prefix from the catalog cache and rename map. */
  syncDelete(relPath: string): void {
    const norm = normalizeOptionalPath(relPath)
    if (norm === undefined) return
    const prefix = `${norm}/`

    for (const oldPath of [...this.#idOverrides.keys()]) {
      if (oldPath === norm || oldPath.startsWith(prefix)) this.#idOverrides.delete(oldPath)
    }
    for (const oldPath of [...this.#materialIds.keys()]) {
      if (oldPath === norm || oldPath.startsWith(prefix)) this.#materialIds.delete(oldPath)
    }
    if (this.#entries.length > 0) {
      this.#entries = this.#entries.filter(entry => entry.relativePath !== norm && !entry.relativePath.startsWith(prefix))
    }
    if (this.#inflightScan !== undefined) this.#dirty = true
    this.#revision += 1
    this.#scanGeneration += 1
  }

  /** Returns all indexed file candidates without re-sorting for query ranking. */
  async listCandidates(signal?: AbortSignal): Promise<{ candidates: FileCandidate[]; revision: number }> {
    signal?.throwIfAborted()
    await this.#ensureLoaded(signal)
    signal?.throwIfAborted()
    return {
      candidates: this.#entries.map(toCandidate),
      revision: this.#revision,
    }
  }

  /** Paginated metadata-only file suggestions prioritizing open/recent, then basename, then relative path. */
  async suggest(params: FileSuggestParams = {}): Promise<FileSuggestResult> {
    const { signal } = params
    signal?.throwIfAborted()
    await this.#ensureLoaded(signal)
    signal?.throwIfAborted()

    const revision = this.#revision
    const queryLower = (params.q ?? '').trim().toLowerCase().replaceAll('\\', '/')
    const limit = Math.min(Math.max(1, Math.floor(params.limit ?? DEFAULT_SUGGEST_LIMIT)), MAX_SUGGEST_LIMIT)
    const offset = decodeRevisionCursor(params.cursor, revision)

    const openSet = new Set<string>()
    for (const raw of params.openPaths ?? []) {
      const norm = normalizeOptionalPath(raw)
      if (norm !== undefined) openSet.add(norm)
    }
    const recentRank = new Map<string, number>()
    let rankIndex = 0
    for (const raw of params.recentPaths ?? []) {
      const norm = normalizeOptionalPath(raw)
      if (norm !== undefined && !recentRank.has(norm)) {
        recentRank.set(norm, rankIndex)
        rankIndex += 1
      }
    }

    const scored: { entry: IndexedFile; contextBucket: number; recentIdx: number; tier: number }[] = []
    for (let i = 0; i < this.#entries.length; i += 1) {
      if ((i & 511) === 0) signal?.throwIfAborted()
      const entry = this.#entries[i] as IndexedFile
      let tier = 0
      if (queryLower !== '') {
        const matched = matchTier(entry, queryLower)
        if (matched === undefined) continue
        tier = matched
      }
      const isOpen = openSet.has(entry.relativePath)
      const recentIdx = recentRank.get(entry.relativePath)
      const contextBucket = isOpen ? 0 : recentIdx !== undefined ? 1 : 2
      scored.push({
        entry,
        contextBucket,
        recentIdx: recentIdx ?? Number.MAX_SAFE_INTEGER,
        tier,
      })
    }

    signal?.throwIfAborted()
    scored.sort((a, b) => {
      if (a.contextBucket !== b.contextBucket) return a.contextBucket - b.contextBucket
      if (a.contextBucket === 1 && a.recentIdx !== b.recentIdx) return a.recentIdx - b.recentIdx
      if (a.tier !== b.tier) return a.tier - b.tier
      if (a.entry.depth !== b.entry.depth) return a.entry.depth - b.entry.depth
      return compareLex(a.entry.relativePath, b.entry.relativePath)
    })

    const slice = scored.slice(offset, offset + limit)
    const nextOffset = offset + slice.length
    const nextCursor = nextOffset < scored.length ? encodeRevisionCursor(revision, nextOffset) : undefined

    return {
      rows: slice.map(item => toCandidate(item.entry)),
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      revision,
    }
  }

  /** Verifies a mention candidate against the real workspace filesystem without reading file contents. */
  async resolveMention(candidate: ResolveMentionInput): Promise<ResolveMentionResult> {
    let segments: string[]
    try {
      segments = parseRelativePath(candidate.relativePath)
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === 'invalid_path') {
        return { ok: false, reason: 'outside_workspace' }
      }
      throw error
    }
    if (segments.length === 0) return { ok: false, reason: 'forbidden' }

    const normalized = segments.join('/')
    if (isExcludedCatalogPath(normalized)) return { ok: false, reason: 'forbidden' }
    const kind = classifyFileKind(normalized)
    if (kind === undefined) return { ok: false, reason: 'forbidden' }

    let realPath: string
    try {
      realPath = await this.#workspace.resolveFile(normalized)
    } catch (error) {
      if (error instanceof WorkspaceError) {
        if (error.code === 'outside_workspace' || error.code === 'invalid_path') {
          return { ok: false, reason: 'outside_workspace' }
        }
        if (error.code === 'read_only') return { ok: false, reason: 'forbidden' }
        if (error.code === 'not_found' || error.code === 'not_a_file' || error.code === 'not_a_directory') {
          return { ok: false, reason: 'missing' }
        }
      }
      throw error
    }

    const realRel = path.relative(this.#workspace.root, realPath).split(path.sep).join('/')
    if (isExcludedCatalogPath(realRel) || classifyFileKind(realRel) === undefined) {
      return { ok: false, reason: 'forbidden' }
    }

    let handle: fs.FileHandle
    try {
      handle = await fs.open(realPath, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0))
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return { ok: false, reason: 'missing' }
      if (isErrno(error, 'ELOOP')) return { ok: false, reason: 'outside_workspace' }
      if (isErrno(error, 'EACCES', 'EPERM', 'EROFS')) return { ok: false, reason: 'forbidden' }
      throw error
    }

    let stat: Awaited<ReturnType<fs.FileHandle['stat']>>
    try {
      stat = await handle.stat()
    } finally {
      await handle.close()
    }
    if (!stat.isFile()) return { ok: false, reason: 'missing' }

    const materialId = this.#materialIds.get(normalized)
    const current: FileCandidate = {
      fileId: this.fileIdFor(normalized),
      relativePath: normalized,
      sourceVersion: sourceVersionOf(stat.size, stat.mtimeMs),
      kind,
      ...(materialId !== undefined ? { materialId } : {}),
    }

    if (current.sourceVersion !== candidate.sourceVersion || current.fileId !== candidate.fileId) {
      return { ok: false, reason: 'version_changed', current }
    }
    return { ok: true, candidate: current }
  }

  async #ensureLoaded(signal?: AbortSignal): Promise<void> {
    while (this.#dirty) {
      if (this.#inflightScan === undefined) {
        const generation = this.#scanGeneration
        const overridesSnapshot = new Map(this.#idOverrides)
        const scanPromise = this.#scan(overridesSnapshot).then(snapshot => {
          if (generation !== this.#scanGeneration) return
          this.#entries = snapshot.entries
          this.#materialIds = snapshot.materialIds
          this.#idOverrides.clear()
          for (const [k, v] of snapshot.nextIdOverrides) this.#idOverrides.set(k, v)
          this.#dirty = false
        })
        this.#inflightScan = scanPromise
        void scanPromise.finally(() => {
          if (this.#inflightScan === scanPromise) this.#inflightScan = undefined
        })
      }
      await awaitWithSignal(this.#inflightScan, signal)
    }
  }

  async #loadMaterialIds(): Promise<Map<string, string>> {
    const map = new Map<string, string>()
    if (this.#materials === undefined) return map
    try {
      const records = await this.#materials.list()
      for (const record of records) {
        const norm = normalizeOptionalPath(record.path)
        if (norm !== undefined && !isExcludedCatalogPath(norm)) {
          map.set(norm, record.id)
        }
      }
    } catch {
      // Metadata enrichment is best-effort; unreadable registry must not break catalog scanning.
    }
    return map
  }

  async #scan(overridesSnapshot: Map<string, string>): Promise<ScanSnapshot> {
    const materialIds = await this.#loadMaterialIds()
    const entries: IndexedFile[] = []
    const seenPaths = new Set<string>()
    const queue: string[] = ['']

    while (queue.length > 0) {
      const dir = queue.shift() as string
      let offset = 0
      for (;;) {
        let page: Awaited<ReturnType<Workspace['list']>>
        try {
          page = await this.#workspace.list(dir, {
            recursive: false,
            includeHidden: false,
            offset,
            limit: SCAN_PAGE_LIMIT,
          })
        } catch (error) {
          if (error instanceof WorkspaceError && (error.code === 'not_found' || error.code === 'read_only' || error.code === 'not_a_directory')) {
            break
          }
          throw error
        }

        for (const entry of page.entries) {
          if (isExcludedCatalogPath(entry.path)) continue
          if (entry.type === 'dir') {
            queue.push(entry.path)
            continue
          }
          if (entry.type === 'file') {
            const kind = classifyFileKind(entry.path)
            if (kind === undefined || seenPaths.has(entry.path)) continue
            seenPaths.add(entry.path)
            const fileId = overridesSnapshot.get(entry.path) ?? computeFileId(this.#workspaceId, entry.path)
            entries.push(buildIndexedFile(fileId, entry.path, sourceVersionOf(entry.size, entry.mtimeMs), kind, materialIds.get(entry.path)))
            continue
          }
          if (entry.type === 'symlink') {
            const kind = classifyFileKind(entry.path)
            if (kind === undefined || seenPaths.has(entry.path)) continue
            let realPath: string
            try {
              realPath = await this.#workspace.resolveFile(entry.path)
            } catch (error) {
              if (error instanceof WorkspaceError) continue
              throw error
            }
            const realRel = path.relative(this.#workspace.root, realPath).split(path.sep).join('/')
            if (isExcludedCatalogPath(realRel) || classifyFileKind(realRel) === undefined) continue
            const stat = await fs.stat(realPath).catch(() => undefined)
            if (stat === undefined || !stat.isFile()) continue
            seenPaths.add(entry.path)
            const fileId = overridesSnapshot.get(entry.path) ?? computeFileId(this.#workspaceId, entry.path)
            entries.push(buildIndexedFile(fileId, entry.path, sourceVersionOf(stat.size, stat.mtimeMs), kind, materialIds.get(entry.path)))
          }
        }

        if (page.nextOffset === undefined) break
        offset = page.nextOffset
      }
    }

    entries.sort((a, b) => compareLex(a.relativePath, b.relativePath))
    const nextIdOverrides = new Map<string, string>()
    for (const [relPath, id] of overridesSnapshot) {
      if (seenPaths.has(relPath)) nextIdOverrides.set(relPath, id)
    }

    return { entries, materialIds, nextIdOverrides }
  }
}
