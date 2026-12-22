import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import type { NoteBacklinkHit, NoteSourceHit } from '@folio/protocol'
import { FOLIO_DIR, anchorMatchesTimeQuery, scanMarkdownCitations } from '@folio/shared'
import type { Anchor, ScannedMarkdownLink, TranscriptSegment } from '@folio/shared'
import type { MaterialStore, RegisteredMaterial } from '../media/materials.ts'
import { WorkspaceError, parseRelativePath } from '../workspace/workspace.ts'
import type { Workspace } from '../workspace/workspace.ts'
import type { NoteCatalogStore } from './catalog.ts'

const INDEX_REL = `${FOLIO_DIR}/cache/note-refs/index.json`
const INDEX_SCHEMA_VERSION = 1
const MAX_SNIPPET_CHARS = 180
const DEFAULT_POSSIBLE_LIMIT = 10
const MAX_POSSIBLE_LIMIT = 50
const TEMP_PREFIX = '.folio-tmp-'

interface StoredLink {
  kind: 'anchor' | 'relative_doc'
  raw: string
  from: number
  to: number
  line: number
  heading?: string
  anchor?: Anchor
  relTarget?: string
  docFragment?: string
  snippet: string
}

interface StoredFileRef {
  path: string
  links: StoredLink[]
}

interface RefIndexFile {
  schemaVersion: number
  scanned: number
  pending: number
  skipped: number
  broken: number
  truncated: boolean
  files: Record<string, StoredFileRef>
}

function isErrno(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && codes.includes(String((error as NodeJS.ErrnoException).code))
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeRel(relPath: string): string {
  const segments = parseRelativePath(relPath)
  if (segments.length === 0) {
    throw new WorkspaceError('invalid_path', 'note path cannot be empty')
  }
  return segments.join('/')
}

function titleOf(relPath: string): string {
  const base = path.posix.basename(relPath)
  const stripped = base.replace(/\.(?:md|markdown)$/i, '')
  return stripped.length > 0 ? stripped : base
}

function resolveRelativeTarget(sourceRel: string, relTarget: string): string | undefined {
  const normalizedTarget = relTarget.replaceAll('\\', '/')
  if (normalizedTarget.startsWith('/')) return undefined
  const baseDir = path.posix.dirname(sourceRel)
  const joined = baseDir === '.' ? normalizedTarget : `${baseDir}/${normalizedTarget}`
  const resolved = path.posix.normalize(joined)
  if (resolved === '' || resolved === '.' || resolved === '..' || resolved.startsWith('../') || path.posix.isAbsolute(resolved)) {
    return undefined
  }
  try {
    return normalizeRel(resolved)
  } catch {
    return undefined
  }
}

function snippetForLine(text: string, lineStarts: readonly number[], line: number): string {
  const start = lineStarts[line - 1] ?? 0
  const nextStart = lineStarts[line]
  const raw = nextStart === undefined ? text.slice(start) : text.slice(start, nextStart - 1)
  const trimmed = raw.replace(/\r$/, '').trim()
  if (trimmed.length <= MAX_SNIPPET_CHARS) return trimmed
  return `${trimmed.slice(0, MAX_SNIPPET_CHARS - 1)}…`
}

function lineStartsOf(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

function toStoredLinks(text: string, scanned: readonly ScannedMarkdownLink[]): StoredLink[] {
  const starts = lineStartsOf(text)
  return scanned.map(link => ({
    kind: link.kind,
    raw: link.raw,
    from: link.from,
    to: link.to,
    line: link.line,
    ...(link.heading !== undefined ? { heading: link.heading } : {}),
    ...(link.anchor !== undefined ? { anchor: link.anchor } : {}),
    ...(link.relTarget !== undefined ? { relTarget: link.relTarget } : {}),
    ...(link.docFragment !== undefined ? { docFragment: link.docFragment } : {}),
    snippet: snippetForLine(text, starts, link.line),
  }))
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

async function assertNoSymlinkInside(root: string, relPath: string): Promise<string> {
  const segments = relPath.split('/').filter(s => s.length > 0)
  let current = root
  for (const segment of segments) {
    current = path.join(current, segment)
    const stat = await fs.lstat(current).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    })
    if (stat?.isSymbolicLink()) {
      throw new WorkspaceError('outside_workspace', `symlink is not allowed for note reference index: ${relPath}`)
    }
  }
  const parent = path.dirname(current)
  const realParent = await fs.realpath(parent).catch((error: unknown) => {
    if (isErrno(error, 'ENOENT')) return undefined
    throw error
  })
  if (realParent !== undefined && !isInsideRoot(root, realParent)) {
    throw new WorkspaceError('outside_workspace', `note reference index leaves workspace: ${relPath}`)
  }
  return current
}

async function atomicWriteJson(root: string, relPath: string, payload: unknown): Promise<void> {
  const target = await assertNoSymlinkInside(root, relPath)
  const dir = path.dirname(target)
  await fs.mkdir(dir, { recursive: true })
  const realDir = await fs.realpath(dir)
  if (!isInsideRoot(root, realDir)) {
    throw new WorkspaceError('outside_workspace', `note reference index leaves workspace: ${relPath}`)
  }
  const temp = path.join(realDir, `${TEMP_PREFIX}${randomBytes(12).toString('hex')}`)
  let ownsTemp = false
  try {
    const handle = await fs.open(temp, 'wx', 0o600)
    ownsTemp = true
    try {
      await handle.writeFile(Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8'))
      await handle.chmod(0o600)
    } finally {
      await handle.close()
    }
    await fs.rename(temp, target)
    ownsTemp = false
  } finally {
    if (ownsTemp) await fs.rm(temp, { force: true }).catch(() => undefined)
  }
}

function emptyIndex(): RefIndexFile {
  return {
    schemaVersion: INDEX_SCHEMA_VERSION,
    scanned: 0,
    pending: 0,
    skipped: 0,
    broken: 0,
    truncated: false,
    files: {},
  }
}

function parseStoredAnchor(raw: unknown): Anchor | undefined {
  if (!isPlainObject(raw) || typeof raw.materialId !== 'string' || raw.materialId.length === 0) return undefined
  if (raw.kind === 'time' && typeof raw.t === 'number' && Number.isFinite(raw.t)) {
    return typeof raw.end === 'number' && Number.isFinite(raw.end)
      ? { kind: 'time', materialId: raw.materialId, t: raw.t, end: raw.end }
      : { kind: 'time', materialId: raw.materialId, t: raw.t }
  }
  if (raw.kind === 'page' && typeof raw.page === 'number' && Number.isInteger(raw.page)) {
    return typeof raw.end === 'number' && Number.isInteger(raw.end)
      ? { kind: 'page', materialId: raw.materialId, page: raw.page, end: raw.end }
      : { kind: 'page', materialId: raw.materialId, page: raw.page }
  }
  if (raw.kind === 'cfi' && typeof raw.cfi === 'string' && raw.cfi.length > 0) {
    return typeof raw.end === 'string'
      ? { kind: 'cfi', materialId: raw.materialId, cfi: raw.cfi, end: raw.end }
      : { kind: 'cfi', materialId: raw.materialId, cfi: raw.cfi }
  }
  return undefined
}

function parseRefIndex(raw: unknown): RefIndexFile | undefined {
  if (!isPlainObject(raw)) return undefined
  if (raw.schemaVersion !== INDEX_SCHEMA_VERSION) return undefined
  if (!isPlainObject(raw.files)) return undefined
  const files: Record<string, StoredFileRef> = {}
  for (const [key, value] of Object.entries(raw.files)) {
    if (!isPlainObject(value) || typeof value.path !== 'string' || !Array.isArray(value.links)) continue
    let normPath: string
    try {
      normPath = normalizeRel(value.path)
    } catch {
      continue
    }
    const links: StoredLink[] = []
    for (const item of value.links) {
      if (!isPlainObject(item)) continue
      if (item.kind !== 'anchor' && item.kind !== 'relative_doc') continue
      if (
        typeof item.raw !== 'string'
        || typeof item.from !== 'number'
        || typeof item.to !== 'number'
        || typeof item.line !== 'number'
        || typeof item.snippet !== 'string'
      ) {
        continue
      }
      const anchor = parseStoredAnchor(item.anchor)
      links.push({
        kind: item.kind,
        raw: item.raw,
        from: item.from,
        to: item.to,
        line: item.line,
        ...(typeof item.heading === 'string' ? { heading: item.heading } : {}),
        ...(anchor !== undefined ? { anchor } : {}),
        ...(typeof item.relTarget === 'string' ? { relTarget: item.relTarget } : {}),
        ...(typeof item.docFragment === 'string' ? { docFragment: item.docFragment } : {}),
        snippet: item.snippet,
      })
    }
    files[key] = { path: normPath, links }
  }
  return {
    schemaVersion: INDEX_SCHEMA_VERSION,
    scanned: typeof raw.scanned === 'number' && Number.isInteger(raw.scanned) && raw.scanned >= 0 ? raw.scanned : Object.keys(files).length,
    pending: 0,
    skipped: typeof raw.skipped === 'number' && Number.isInteger(raw.skipped) && raw.skipped >= 0 ? raw.skipped : 0,
    broken: typeof raw.broken === 'number' && Number.isInteger(raw.broken) && raw.broken >= 0 ? raw.broken : 0,
    truncated: raw.truncated === true,
    files,
  }
}

function tokenizeQuery(input: string): string[] {
  const normalized = input.toLowerCase().trim()
  if (normalized === '') return []
  const tokens = new Set<string>()
  for (const match of normalized.matchAll(/[a-z0-9_]+/g)) {
    if (match[0].length >= 2) tokens.add(match[0])
  }
  for (const match of normalized.matchAll(/[\p{Script=Han}]+/gu)) {
    const run = match[0]
    if (run.length === 1) {
      tokens.add(run)
      continue
    }
    for (let i = 0; i < run.length - 1; i++) {
      tokens.add(run.slice(i, i + 2))
    }
  }
  return [...tokens]
}

function scoreSegment(normalizedQuery: string, queryTokens: readonly string[], text: string): number {
  const haystack = text.toLowerCase().trim()
  if (haystack === '') return 0
  let hits = 0
  for (const token of queryTokens) {
    if (haystack.includes(token)) hits += 1
  }
  const exactSubstring = normalizedQuery.length >= 2 && haystack.includes(normalizedQuery)
  if (hits === 0 && !exactSubstring) return 0
  const coverage = queryTokens.length === 0 ? 0 : hits / queryTokens.length
  const bonus = exactSubstring ? 0.5 : 0
  return Math.min(1, Number((coverage * 0.7 + bonus).toFixed(4)))
}

function findTranscriptExcerpt(segments: readonly TranscriptSegment[], tSec: number): string | undefined {
  for (const seg of segments) {
    if (tSec >= seg.start && tSec < seg.end) {
      return seg.text.trim().slice(0, MAX_SNIPPET_CHARS)
    }
  }
  let closest: TranscriptSegment | undefined
  let bestDelta = Infinity
  for (const seg of segments) {
    const delta = Math.abs(seg.start - tSec)
    if (delta < bestDelta && delta <= 2) {
      closest = seg
      bestDelta = delta
    }
  }
  return closest?.text.trim().slice(0, MAX_SNIPPET_CHARS)
}

function matchesTimeQuery(anchor: Anchor, query: { tSec?: number; fromSec?: number; toSec?: number }): boolean {
  if (query.tSec === undefined && query.fromSec === undefined && query.toSec === undefined) {
    return true
  }
  if (anchor.kind !== 'time') return false
  if (query.tSec !== undefined || (query.fromSec !== undefined && query.toSec !== undefined)) {
    return anchorMatchesTimeQuery(anchor, query)
  }
  const aStart = anchor.t
  const aEnd = anchor.end
  if (query.fromSec !== undefined) {
    return aEnd === undefined ? aStart >= query.fromSec : aEnd > query.fromSec
  }
  if (query.toSec !== undefined) {
    return aStart < query.toSec
  }
  return true
}

export class NoteReferenceIndex {
  readonly #workspace: Workspace
  readonly #materials: MaterialStore
  readonly #catalog: NoteCatalogStore
  #queue: Promise<unknown> = Promise.resolve()
  #state: RefIndexFile = emptyIndex()
  #ready = false
  #loaded = false
  #pending = 0

  constructor(workspace: Workspace, materials: MaterialStore, catalog: NoteCatalogStore) {
    this.#workspace = workspace
    this.#materials = materials
    this.#catalog = catalog
  }

  #run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(fn, fn)
    this.#queue = next.then(() => undefined, () => undefined)
    return next
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) return
    this.#loaded = true
    const target = await assertNoSymlinkInside(this.#workspace.root, INDEX_REL).catch(() => undefined)
    if (target === undefined) return
    const text = await fs.readFile(target, 'utf8').catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    })
    if (text === undefined) return
    try {
      const parsed = parseRefIndex(JSON.parse(text))
      if (parsed !== undefined) {
        this.#state = parsed
        this.#ready = true
      }
    } catch {
      // leave empty index in memory until rebuild()
    }
  }

  async #materialMap(): Promise<Map<string, RegisteredMaterial>> {
    const list = await this.#materials.list()
    return new Map(list.map(material => [material.id, material]))
  }

  async #fileExists(relPath: string): Promise<boolean> {
    try {
      await this.#workspace.resolveFile(relPath)
      return true
    } catch (error) {
      if (error instanceof WorkspaceError && (error.code === 'not_found' || error.code === 'not_a_file' || error.code === 'outside_workspace')) {
        return false
      }
      throw error
    }
  }

  async #countBroken(
    files: Record<string, StoredFileRef>,
    materials: ReadonlyMap<string, RegisteredMaterial>,
    knownPaths?: ReadonlySet<string>,
  ): Promise<number> {
    const existenceCache = new Map<string, boolean>()
    let broken = 0
    for (const entry of Object.values(files)) {
      for (const link of entry.links) {
        if (link.kind === 'anchor') {
          if (link.anchor === undefined || !materials.has(link.anchor.materialId)) broken += 1
          continue
        }
        if (link.relTarget === undefined) {
          broken += 1
          continue
        }
        const resolved = resolveRelativeTarget(entry.path, link.relTarget)
        if (resolved === undefined) {
          broken += 1
          continue
        }
        if (knownPaths !== undefined && knownPaths.has(resolved)) continue
        let exists = existenceCache.get(resolved)
        if (exists === undefined) {
          exists = await this.#fileExists(resolved)
          existenceCache.set(resolved, exists)
        }
        if (!exists) broken += 1
      }
    }
    return broken
  }

  async rebuild(): Promise<{ scanned: number; pending: number; skipped: number; broken: number; truncated: boolean }> {
    return this.#run(async () => {
      const { paths, truncated } = await this.#catalog.listAllMarkdownPaths()
      const knownPaths = new Set(paths)
      const materials = await this.#materialMap()
      const files: Record<string, StoredFileRef> = {}
      let scanned = 0
      let skipped = 0
      this.#pending = paths.length
      try {
        for (const rel of paths) {
          let content: string
          try {
            const file = await this.#workspace.read(rel, 'utf8')
            content = file.content
          } catch (error) {
            if (error instanceof WorkspaceError) {
              skipped += 1
              this.#pending = Math.max(0, this.#pending - 1)
              continue
            }
            throw error
          }
          const scannedLinks = scanMarkdownCitations(content)
          files[rel] = {
            path: rel,
            links: toStoredLinks(content, scannedLinks),
          }
          scanned += 1
          this.#pending = Math.max(0, this.#pending - 1)
        }
        const broken = await this.#countBroken(files, materials, knownPaths)
        const next: RefIndexFile = {
          schemaVersion: INDEX_SCHEMA_VERSION,
          scanned,
          pending: 0,
          skipped,
          broken,
          truncated,
          files,
        }
        await atomicWriteJson(this.#workspace.root, INDEX_REL, next)
        this.#state = next
        this.#loaded = true
        this.#ready = true
        this.#pending = 0
        return { scanned, pending: 0, skipped, broken, truncated }
      } finally {
        this.#pending = 0
      }
    })
  }

  async updateFile(relPath: string, content: string): Promise<void> {
    const normPath = normalizeRel(relPath)
    return this.#run(async () => {
      await this.#ensureLoaded()
      const scannedLinks = scanMarkdownCitations(content)
      const files: Record<string, StoredFileRef> = {
        ...this.#state.files,
        [normPath]: {
          path: normPath,
          links: toStoredLinks(content, scannedLinks),
        },
      }
      const materials = await this.#materialMap()
      const broken = await this.#countBroken(files, materials)
      const next: RefIndexFile = {
        schemaVersion: INDEX_SCHEMA_VERSION,
        scanned: Object.keys(files).length,
        pending: 0,
        skipped: this.#state.skipped,
        broken,
        truncated: this.#state.truncated,
        files,
      }
      await atomicWriteJson(this.#workspace.root, INDEX_REL, next)
      this.#state = next
      this.#ready = true
    })
  }

  async removeFile(relPath: string): Promise<void> {
    const normPath = normalizeRel(relPath)
    const prefix = `${normPath}/`
    return this.#run(async () => {
      await this.#ensureLoaded()
      const keysToDrop = Object.keys(this.#state.files).filter(k => k === normPath || k.startsWith(prefix))
      if (keysToDrop.length === 0) return
      const files = { ...this.#state.files }
      for (const k of keysToDrop) delete files[k]
      const materials = await this.#materialMap()
      const broken = await this.#countBroken(files, materials)
      const next: RefIndexFile = {
        schemaVersion: INDEX_SCHEMA_VERSION,
        scanned: Object.keys(files).length,
        pending: 0,
        skipped: this.#state.skipped,
        broken,
        truncated: this.#state.truncated,
        files,
      }
      await atomicWriteJson(this.#workspace.root, INDEX_REL, next)
      this.#state = next
    })
  }

  status(): { scanned: number; pending: number; skipped: number; broken: number; truncated: boolean; ready: boolean } {
    return {
      scanned: this.#state.scanned,
      pending: this.#pending,
      skipped: this.#state.skipped,
      broken: this.#state.broken,
      truncated: this.#state.truncated,
      ready: this.#ready,
    }
  }

  async querySources(params: {
    path: string
    line?: number
    heading?: string
    overlayText?: string
  }): Promise<NoteSourceHit[]> {
    const normPath = normalizeRel(params.path)
    await this.#run(() => this.#ensureLoaded())

    let links: StoredLink[]
    if (params.overlayText !== undefined) {
      // Strictly local to this call; never written into #state or disk.
      links = toStoredLinks(params.overlayText, scanMarkdownCitations(params.overlayText))
    } else {
      const stored = this.#state.files[normPath]
      if (stored !== undefined) {
        links = stored.links
      } else {
        try {
          const file = await this.#workspace.read(normPath, 'utf8')
          links = toStoredLinks(file.content, scanMarkdownCitations(file.content))
        } catch (error) {
          if (error instanceof WorkspaceError && (error.code === 'not_found' || error.code === 'not_a_file')) {
            return []
          }
          throw error
        }
      }
    }

    const headingQuery = params.heading?.trim().toLowerCase()
    const filtered = links.filter(link => {
      if (params.line !== undefined && link.line !== params.line) return false
      if (headingQuery !== undefined && headingQuery !== '') {
        if (link.heading === undefined || link.heading.trim().toLowerCase() !== headingQuery) return false
      }
      return true
    })

    if (filtered.length === 0) return []
    const materials = await this.#materialMap()
    const transcriptCache = new Map<string, readonly TranscriptSegment[] | null>()
    const hits: NoteSourceHit[] = []

    for (const link of filtered) {
      if (link.kind === 'anchor' && link.anchor !== undefined) {
        const material = materials.get(link.anchor.materialId)
        let status: NoteSourceHit['status'] = 'ok'
        if (material === undefined) status = 'missing'
        else if (material.stale) status = 'stale'

        let excerpt: string | undefined
        if (material !== undefined && link.anchor.kind === 'time') {
          let segments = transcriptCache.get(material.id)
          if (segments === undefined) {
            try {
              segments = (await this.#materials.readTranscript(material.id)).segments
            } catch {
              segments = null
            }
            transcriptCache.set(material.id, segments)
          }
          if (segments !== null) {
            excerpt = findTranscriptExcerpt(segments, link.anchor.t)
          }
        }

        hits.push({
          kind: 'video',
          targetId: link.anchor.materialId,
          title: material?.title ?? link.anchor.materialId,
          ...(material !== undefined ? { path: material.path } : {}),
          ...(link.anchor.kind === 'time'
            ? {
                startSec: link.anchor.t,
                ...(link.anchor.end !== undefined ? { endSec: link.anchor.end } : {}),
              }
            : {}),
          ...(link.heading !== undefined ? { heading: link.heading } : {}),
          line: link.line,
          rawLink: link.raw,
          ...(excerpt !== undefined ? { excerpt } : {}),
          status,
          from: link.from,
          to: link.to,
        })
        continue
      }

      if (link.kind === 'relative_doc' && link.relTarget !== undefined) {
        const resolved = resolveRelativeTarget(normPath, link.relTarget)
        if (resolved === undefined) {
          hits.push({
            kind: 'doc',
            targetId: link.relTarget,
            title: titleOf(link.relTarget),
            ...(link.docFragment !== undefined ? { heading: link.docFragment } : link.heading !== undefined ? { heading: link.heading } : {}),
            line: link.line,
            rawLink: link.raw,
            status: 'missing',
            from: link.from,
            to: link.to,
          })
          continue
        }
        const exists = await this.#fileExists(resolved)
        const doc = await this.#catalog.getDocByPath(resolved)
        const heading = link.docFragment ?? link.heading
        hits.push({
          kind: 'doc',
          targetId: doc?.docId ?? resolved,
          title: doc?.title ?? titleOf(resolved),
          path: resolved,
          ...(heading !== undefined ? { heading } : {}),
          line: link.line,
          rawLink: link.raw,
          status: exists ? 'ok' : 'missing',
          from: link.from,
          to: link.to,
        })
      }
    }

    return hits
  }

  async queryBacklinks(params: {
    materialId?: string
    docPath?: string
    tSec?: number
    fromSec?: number
    toSec?: number
    overlay?: { path: string; text: string }
  }): Promise<NoteBacklinkHit[]> {
    await this.#run(() => this.#ensureLoaded())
    const overlayNormPath = params.overlay !== undefined ? normalizeRel(params.overlay.path) : undefined
    const targetDocNorm = params.docPath !== undefined ? normalizeRel(params.docPath) : undefined
    const timeQuery = {
      ...(params.tSec !== undefined ? { tSec: params.tSec } : {}),
      ...(params.fromSec !== undefined ? { fromSec: params.fromSec } : {}),
      ...(params.toSec !== undefined ? { toSec: params.toSec } : {}),
    }

    const candidates: Array<{ filePath: string; links: StoredLink[]; isDraft: boolean }> = []
    const filesSnapshot = { ...this.#state.files }
    for (const entry of Object.values(filesSnapshot)) {
      if (overlayNormPath !== undefined && entry.path === overlayNormPath) continue
      candidates.push({ filePath: entry.path, links: entry.links, isDraft: false })
    }
    if (params.overlay !== undefined && overlayNormPath !== undefined) {
      // Strictly local overlay; never stored in #state or persisted.
      candidates.push({
        filePath: overlayNormPath,
        links: toStoredLinks(params.overlay.text, scanMarkdownCitations(params.overlay.text)),
        isDraft: true,
      })
    }

    const matched: Array<{ hit: NoteBacklinkHit; from: number }> = []
    for (const candidate of candidates) {
      let docMeta: { docId: string; title: string } | undefined
      let docMetaLoaded = false
      for (const link of candidate.links) {
        if (targetDocNorm !== undefined) {
          if (link.kind !== 'relative_doc' || link.relTarget === undefined) continue
          const resolved = resolveRelativeTarget(candidate.filePath, link.relTarget)
          if (resolved !== targetDocNorm) continue
          if (!docMetaLoaded) {
            docMeta = await this.#catalog.getDocByPath(candidate.filePath)
            docMetaLoaded = true
          }
          matched.push({
            from: link.from,
            hit: {
              noteId: docMeta?.docId ?? candidate.filePath,
              path: candidate.filePath,
              title: docMeta?.title ?? titleOf(candidate.filePath),
              ...(link.heading !== undefined ? { heading: link.heading } : {}),
              line: link.line,
              snippet: link.snippet,
              isDraft: candidate.isDraft,
              matchKind: 'link',
            },
          })
          continue
        }
        if (params.materialId === undefined) continue
        if (link.kind !== 'anchor' || link.anchor === undefined) continue
        if (link.anchor.materialId !== params.materialId) continue
        if (!matchesTimeQuery(link.anchor, timeQuery)) continue
        if (!docMetaLoaded) {
          docMeta = await this.#catalog.getDocByPath(candidate.filePath)
          docMetaLoaded = true
        }
        matched.push({
          from: link.from,
          hit: {
            noteId: docMeta?.docId ?? candidate.filePath,
            path: candidate.filePath,
            title: docMeta?.title ?? titleOf(candidate.filePath),
            ...(link.heading !== undefined ? { heading: link.heading } : {}),
            line: link.line,
            ...(link.anchor.kind === 'time'
              ? {
                  startSec: link.anchor.t,
                  ...(link.anchor.end !== undefined ? { endSec: link.anchor.end } : {}),
                }
              : {}),
            snippet: link.snippet,
            isDraft: candidate.isDraft,
            matchKind: 'link',
          },
        })
      }
    }

    matched.sort((a, b) => (
      a.hit.path.localeCompare(b.hit.path)
      || a.hit.line - b.hit.line
      || a.from - b.from
    ))
    return matched.map(item => item.hit)
  }

  async findPossibleSources(params: {
    queryText: string
    materialId?: string
    limit?: number
  }): Promise<NoteBacklinkHit[]> {
    const normalizedQuery = params.queryText.toLowerCase().trim()
    const queryTokens = tokenizeQuery(normalizedQuery)
    if (normalizedQuery === '' || (queryTokens.length === 0 && normalizedQuery.length < 2)) {
      return []
    }
    const limit = Math.min(Math.max(1, params.limit ?? DEFAULT_POSSIBLE_LIMIT), MAX_POSSIBLE_LIMIT)
    const allMaterials = await this.#materials.list()
    const targets = params.materialId !== undefined
      ? allMaterials.filter(material => material.id === params.materialId)
      : allMaterials

    const hits: NoteBacklinkHit[] = []
    for (const material of targets) {
      let transcript
      try {
        transcript = await this.#materials.readTranscript(material.id)
      } catch {
        continue
      }
      for (let i = 0; i < transcript.segments.length; i++) {
        const seg = transcript.segments[i]!
        const score = scoreSegment(normalizedQuery, queryTokens, seg.text)
        if (score <= 0) continue
        const trimmed = seg.text.trim()
        hits.push({
          noteId: material.id,
          path: material.path,
          title: material.title,
          line: i + 1,
          startSec: seg.start,
          endSec: seg.end,
          snippet: trimmed.length <= MAX_SNIPPET_CHARS ? trimmed : `${trimmed.slice(0, MAX_SNIPPET_CHARS - 1)}…`,
          isDraft: false,
          matchKind: 'possible',
          score,
        })
      }
    }

    hits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.path.localeCompare(b.path) || a.line - b.line)
    return hits.slice(0, limit)
  }
}
