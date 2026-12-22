import { constants } from 'node:fs'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { searchIndex } from '@folio/pipeline'
import type { FileCandidateKind, SearchHit } from '@folio/protocol'
import { sha256Hex } from '@folio/shared'
import { MaterialStoreError } from '../media/materials.ts'
import type { MaterialStore } from '../media/materials.ts'
import { WorkspaceError, parseRelativePath } from '../workspace/workspace.ts'
import type { Workspace } from '../workspace/workspace.ts'
import {
  FileCatalogService,
  classifyFileKind,
  decodeRevisionCursor,
  encodeRevisionCursor,
  isExcludedCatalogPath,
} from './catalog.ts'

const DEFAULT_MAX_FILE_BYTES = 4 * 1024 * 1024
const DEFAULT_SEARCH_LIMIT = 50
const MAX_SEARCH_LIMIT = 500
const MAX_HITS_PER_FILE = 100
const BINARY_SNIFF_BYTES = 8192
const EXCERPT_RADIUS = 60

export interface WorkspaceSearchOptions {
  catalog?: FileCatalogService
  materials?: Pick<MaterialStore, 'list' | 'readTranscript'> & Partial<Pick<MaterialStore, 'readIndex'>>
  /** Maximum file size in bytes read during search. Default 4 MiB. */
  maxFileBytes?: number
}

export interface WorkspaceSearchParams {
  q: string
  cursor?: string
  limit?: number
  revision?: number
  /** In-memory unsaved editor buffers keyed by workspace-relative path. Take precedence over disk. */
  overlays?: ReadonlyMap<string, string>
  signal?: AbortSignal
}

export interface WorkspaceSearchSkipped {
  relativePath: string
  reason: 'too_large' | 'binary' | 'unreadable'
  size?: number
  note: string
}

export interface WorkspaceSearchResult {
  hits: SearchHit[]
  nextCursor?: string
  revision: number
  skipped: WorkspaceSearchSkipped[]
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function isErrno(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && codes.includes(String((error as NodeJS.ErrnoException).code))
}

function isSearchableDiskKind(kind: FileCandidateKind): boolean {
  return kind === 'markdown' || kind === 'text'
}

function isSearchableOverlayKind(kind: FileCandidateKind): boolean {
  return kind === 'markdown' || kind === 'text' || kind === 'subtitle'
}

function normalizeOverlayPath(input: string): string | undefined {
  try {
    const segments = parseRelativePath(input)
    if (segments.length === 0) return undefined
    return segments.join('/')
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === 'invalid_path') return undefined
    throw error
  }
}

function makeExcerpt(text: string, matchIndex: number, matchLength: number): string {
  const start = Math.max(0, matchIndex - EXCERPT_RADIUS)
  const end = Math.min(text.length, matchIndex + matchLength + EXCERPT_RADIUS)
  const prefix = start > 0 ? '...' : ''
  const suffix = end < text.length ? '...' : ''
  return `${prefix}${text.slice(start, end).trim()}${suffix}`
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function compareHits(a: SearchHit, b: SearchHit): number {
  const pathCmp = compareLex(a.relativePath, b.relativePath)
  if (pathCmp !== 0) return pathCmp
  const kindRankA = a.kind === 'subtitle' ? 1 : 0
  const kindRankB = b.kind === 'subtitle' ? 1 : 0
  if (kindRankA !== kindRankB) return kindRankA - kindRankB
  const lineCmp = (a.line ?? 0) - (b.line ?? 0)
  if (lineCmp !== 0) return lineCmp
  const colCmp = (a.column ?? 0) - (b.column ?? 0)
  if (colCmp !== 0) return colCmp
  return (a.seconds ?? 0) - (b.seconds ?? 0)
}

function searchTextLines(
  base: { fileId: string; relativePath: string; sourceVersion: string; kind: FileCandidateKind },
  text: string,
  queryLower: string,
  out: SearchHit[],
  signal?: AbortSignal,
): void {
  const lines = text.split(/\r?\n/)
  let fileHits = 0
  for (let i = 0; i < lines.length; i += 1) {
    if ((i & 511) === 0) signal?.throwIfAborted()
    const lineText = lines[i] as string
    const lineLower = lineText.toLowerCase()
    let fromIndex = 0
    while (fileHits < MAX_HITS_PER_FILE) {
      const idx = lineLower.indexOf(queryLower, fromIndex)
      if (idx < 0) break
      out.push({
        fileId: base.fileId,
        relativePath: base.relativePath,
        sourceVersion: base.sourceVersion,
        kind: base.kind,
        line: i + 1,
        column: idx + 1,
        excerpt: makeExcerpt(lineText, idx, queryLower.length),
      })
      fileHits += 1
      fromIndex = idx + queryLower.length
    }
    if (fileHits >= MAX_HITS_PER_FILE) break
  }
}

/**
 * Full-workspace content search strictly confined to the active workspace.
 * Excludes `.folio/`, `.git/`, `node_modules/`, dotfiles, raw video bytes, and files >4 MiB.
 */
export class WorkspaceSearchService {
  readonly #workspace: Workspace
  readonly #catalog: FileCatalogService
  readonly #materials?: Pick<MaterialStore, 'list' | 'readTranscript'> & Partial<Pick<MaterialStore, 'readIndex'>>
  readonly #maxFileBytes: number

  constructor(workspace: Workspace, options: WorkspaceSearchOptions = {}) {
    this.#workspace = workspace
    this.#catalog = options.catalog ?? new FileCatalogService(workspace, { materials: options.materials })
    this.#materials = options.materials
    this.#maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  }

  async search(params: WorkspaceSearchParams): Promise<WorkspaceSearchResult> {
    const { signal } = params
    signal?.throwIfAborted()

    const query = params.q.trim()
    if (query === '') {
      return { hits: [], revision: this.#catalog.revision, skipped: [] }
    }
    const queryLower = query.toLowerCase()
    const limit = Math.min(Math.max(1, Math.floor(params.limit ?? DEFAULT_SEARCH_LIMIT)), MAX_SEARCH_LIMIT)

    const { candidates, revision } = await this.#catalog.listCandidates(signal)
    signal?.throwIfAborted()

    const offset =
      params.revision !== undefined && params.revision !== revision
        ? 0
        : decodeRevisionCursor(params.cursor, revision)

    const normalizedOverlays = new Map<string, { content: string; kind: FileCandidateKind }>()
    if (params.overlays !== undefined) {
      for (const [rawPath, content] of params.overlays) {
        const norm = normalizeOverlayPath(rawPath)
        if (norm === undefined || isExcludedCatalogPath(norm)) continue
        const kind = classifyFileKind(norm)
        if (kind === undefined || !isSearchableOverlayKind(kind)) continue
        normalizedOverlays.set(norm, { content, kind })
      }
    }

    const hits: SearchHit[] = []
    const skipped: WorkspaceSearchSkipped[] = []
    const searchedPaths = new Set<string>()

    for (const candidate of candidates) {
      signal?.throwIfAborted()
      if (isExcludedCatalogPath(candidate.relativePath)) continue

      const overlay = normalizedOverlays.get(candidate.relativePath)
      if (overlay !== undefined) {
        searchedPaths.add(candidate.relativePath)
        const byteLength = Buffer.byteLength(overlay.content, 'utf8')
        if (byteLength > this.#maxFileBytes) {
          skipped.push({
            relativePath: candidate.relativePath,
            reason: 'too_large',
            size: byteLength,
            note: `skipped: overlay exceeds ${this.#maxFileBytes} byte search limit`,
          })
          continue
        }
        searchTextLines(
          {
            fileId: candidate.fileId,
            relativePath: candidate.relativePath,
            sourceVersion: `overlay:${sha256Hex(Buffer.from(overlay.content, 'utf8')).slice(0, 16)}`,
            kind: overlay.kind,
          },
          overlay.content,
          queryLower,
          hits,
          signal,
        )
        continue
      }

      if (!isSearchableDiskKind(candidate.kind)) continue
      searchedPaths.add(candidate.relativePath)
      const text = await this.#readSearchableFile(candidate.relativePath, skipped, signal)
      if (text === undefined) continue
      searchTextLines(candidate, text, queryLower, hits, signal)
    }

    // Search unsaved/new overlay files that do not exist in the catalog yet.
    for (const [relativePath, overlay] of normalizedOverlays) {
      signal?.throwIfAborted()
      if (searchedPaths.has(relativePath)) continue
      const byteLength = Buffer.byteLength(overlay.content, 'utf8')
      if (byteLength > this.#maxFileBytes) {
        skipped.push({
          relativePath,
          reason: 'too_large',
          size: byteLength,
          note: `skipped: overlay exceeds ${this.#maxFileBytes} byte search limit`,
        })
        continue
      }
      searchTextLines(
        {
          fileId: this.#catalog.fileIdFor(relativePath),
          relativePath,
          sourceVersion: `overlay:${sha256Hex(Buffer.from(overlay.content, 'utf8')).slice(0, 16)}`,
          kind: overlay.kind,
        },
        overlay.content,
        queryLower,
        hits,
        signal,
      )
    }

    await this.#searchMaterialSubtitles(queryLower, hits, signal)

    signal?.throwIfAborted()
    hits.sort(compareHits)

    const page = hits.slice(offset, offset + limit)
    const nextOffset = offset + page.length
    const nextCursor = nextOffset < hits.length ? encodeRevisionCursor(revision, nextOffset) : undefined

    return {
      hits: page,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      revision,
      skipped,
    }
  }

  async #readSearchableFile(
    relativePath: string,
    skipped: WorkspaceSearchSkipped[],
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    signal?.throwIfAborted()
    let realPath: string
    try {
      realPath = await this.#workspace.resolveFile(relativePath)
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error
      if (error instanceof WorkspaceError) {
        if (error.code === 'read_only') {
          skipped.push({ relativePath, reason: 'unreadable', note: 'skipped: file is not readable' })
        }
        return undefined
      }
      throw error
    }

    const realRel = path.relative(this.#workspace.root, realPath).split(path.sep).join('/')
    const realKind = classifyFileKind(realRel)
    if (isExcludedCatalogPath(realRel) || realKind === undefined || !isSearchableDiskKind(realKind)) {
      return undefined
    }

    let handle: fs.FileHandle
    try {
      handle = await fs.open(realPath, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0))
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error
      if (isErrno(error, 'ENOENT', 'ELOOP')) return undefined
      if (isErrno(error, 'EACCES', 'EPERM', 'EROFS')) {
        skipped.push({ relativePath, reason: 'unreadable', note: 'skipped: file is not readable' })
        return undefined
      }
      throw error
    }

    try {
      signal?.throwIfAborted()
      const before = await handle.stat()
      if (!before.isFile()) return undefined
      if (before.size > this.#maxFileBytes) {
        skipped.push({
          relativePath,
          reason: 'too_large',
          size: before.size,
          note: `skipped: exceeds ${this.#maxFileBytes} byte search limit`,
        })
        return undefined
      }

      const buffer = Buffer.allocUnsafe(before.size)
      let bytesOffset = 0
      while (bytesOffset < buffer.length) {
        signal?.throwIfAborted()
        const { bytesRead } = await handle.read(buffer, bytesOffset, buffer.length - bytesOffset, bytesOffset)
        if (bytesRead === 0) break
        bytesOffset += bytesRead
      }
      const data = bytesOffset === buffer.length ? buffer : buffer.subarray(0, bytesOffset)
      const sniffEnd = Math.min(BINARY_SNIFF_BYTES, data.length)
      if (data.subarray(0, sniffEnd).includes(0)) {
        skipped.push({
          relativePath,
          reason: 'binary',
          size: before.size,
          note: 'skipped: binary content detected',
        })
        return undefined
      }
      return data.toString('utf8')
    } finally {
      await handle.close()
    }
  }

  async #searchMaterialSubtitles(
    queryLower: string,
    hits: SearchHit[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.#materials === undefined) return
    signal?.throwIfAborted()

    let records: Awaited<ReturnType<MaterialStore['list']>>
    try {
      records = await this.#materials.list()
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error
      if (error instanceof MaterialStoreError) return
      throw error
    }

    for (const record of records) {
      signal?.throwIfAborted()
      const norm = normalizeOverlayPath(record.path)
      if (norm === undefined || isExcludedCatalogPath(norm)) continue

      const fileId = this.#catalog.fileIdFor(norm)
      let materialHits = 0

      // Prefer BM25 index (covers transcript, keyPoints, onScreenText, terms) when available.
      if (this.#materials.readIndex !== undefined) {
        try {
          const index = await this.#materials.readIndex(record.id)
          const bm25Hits = searchIndex(index, queryLower, MAX_HITS_PER_FILE)
          for (const item of bm25Hits) {
            const idx = item.text.toLowerCase().indexOf(queryLower)
            const sourcePrefix =
              item.source === 'keypoint'
                ? '[要点] '
                : item.source === 'onScreenText'
                  ? '[画面] '
                  : item.source === 'term'
                    ? '[术语] '
                    : ''
            hits.push({
              fileId,
              relativePath: norm,
              sourceVersion: record.fingerprint,
              kind: 'subtitle',
              materialId: record.id,
              seconds: Math.max(0, item.start),
              excerpt: `${sourcePrefix}${idx >= 0 ? makeExcerpt(item.text, idx, queryLower.length) : item.text}`,
            })
            materialHits += 1
            if (materialHits >= MAX_HITS_PER_FILE) break
          }
          if (materialHits > 0) continue
        } catch (error) {
          if (isAbortError(error) || signal?.aborted) throw error
          // Fall through to transcript substring scan when index is absent or unreadable.
        }
      }

      let transcript: Awaited<ReturnType<MaterialStore['readTranscript']>>
      try {
        transcript = await this.#materials.readTranscript(record.id)
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw error
        if (error instanceof MaterialStoreError) continue
        throw error
      }

      const rawRevision = transcript['revision']
      const sourceVersion = typeof rawRevision === 'string' && rawRevision.length > 0 ? rawRevision : record.fingerprint

      for (let i = 0; i < transcript.segments.length; i += 1) {
        if ((i & 511) === 0) signal?.throwIfAborted()
        const segment = transcript.segments[i]!
        const idx = segment.text.toLowerCase().indexOf(queryLower)
        if (idx < 0) continue
        hits.push({
          fileId,
          relativePath: norm,
          sourceVersion,
          kind: 'subtitle',
          materialId: record.id,
          seconds: Math.max(0, segment.start),
          excerpt: makeExcerpt(segment.text, idx, queryLower.length),
        })
        materialHits += 1
        if (materialHits >= MAX_HITS_PER_FILE) break
      }
    }
  }
}
