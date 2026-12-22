import { randomBytes } from 'node:crypto'
import type { Stats } from 'node:fs'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { MAX_COMPANION_DOCS } from '@folio/protocol'
import type { NoteBindingView, NoteSearchRow } from '@folio/protocol'
import { FOLIO_DIR, sha256Hex } from '@folio/shared'
import { WorkspaceError, parseRelativePath } from '../workspace/workspace.ts'
import type { Workspace, WorkspaceErrorCode } from '../workspace/workspace.ts'

const CATALOG_REL = `${FOLIO_DIR}/notes/catalog.json`
const CATALOG_SCHEMA_VERSION = 1
const LIST_PAGE_LIMIT = 2000
const DEFAULT_SEARCH_LIMIT = 50
const MAX_SEARCH_LIMIT = 500
const MARKDOWN_EXT_RE = /\.(?:md|markdown)$/i
const TEMP_PREFIX = '.folio-tmp-'

export interface NoteCatalogDoc {
  docId: string
  path: string
  title: string
  mtimeMs: number
  size: number
  lastDigest?: string
  missing?: boolean
  ambiguous?: boolean
}

interface NoteCatalogBinding {
  defaultNoteId: string | null
  companionDocIds: string[]
  version: number
}

interface NoteCatalogFile {
  schemaVersion: number
  revision: number
  docs: Record<string, NoteCatalogDoc>
  bindings: Record<string, NoteCatalogBinding>
}

interface CatalogStamp {
  dev: number
  ino: number
  size: number
  mtimeMs: number
  ctimeMs: number
}

export interface NoteCatalogOptions {
  log?: (msg: string) => void
}

function emptyCatalog(): NoteCatalogFile {
  return {
    schemaVersion: CATALOG_SCHEMA_VERSION,
    revision: 0,
    docs: {},
    bindings: {},
  }
}

function isErrno(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && codes.includes(String((error as NodeJS.ErrnoException).code))
}

function sameStamp(a: CatalogStamp | undefined, b: CatalogStamp | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
}

function stampOf(stat: Stats): CatalogStamp {
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs }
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
  const stripped = base.replace(MARKDOWN_EXT_RE, '')
  return stripped.length > 0 ? stripped : base
}

function isHiddenOrWorkbenchPath(relPath: string): boolean {
  const parts = relPath.split('/')
  return parts.some(part => part.startsWith('.'))
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

async function assertNoSymlinkInside(root: string, relPath: string): Promise<string> {
  const segments = relPath.split('/')
  let current = root
  for (const segment of segments) {
    current = path.join(current, segment)
    const stat = await fs.lstat(current).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    })
    if (stat?.isSymbolicLink()) {
      throw new WorkspaceError('outside_workspace', `symlink is not allowed for note metadata: ${relPath}`)
    }
  }
  const parent = path.dirname(current)
  const parentStat = await fs.realpath(parent).catch((error: unknown) => {
    if (isErrno(error, 'ENOENT')) return undefined
    throw error
  })
  if (parentStat !== undefined && !isInsideRoot(root, parentStat)) {
    throw new WorkspaceError('outside_workspace', `note metadata leaves workspace: ${relPath}`)
  }
  return current
}

async function atomicWriteJson(root: string, relPath: string, payload: unknown): Promise<CatalogStamp> {
  const target = await assertNoSymlinkInside(root, relPath)
  const dir = path.dirname(target)
  await fs.mkdir(dir, { recursive: true })
  const realDir = await fs.realpath(dir)
  if (!isInsideRoot(root, realDir)) {
    throw new WorkspaceError('outside_workspace', `note metadata leaves workspace: ${relPath}`)
  }
  const temp = path.join(realDir, `${TEMP_PREFIX}${randomBytes(12).toString('hex')}`)
  const data = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  let ownsTemp = false
  try {
    const handle = await fs.open(temp, 'wx', 0o600)
    ownsTemp = true
    try {
      await handle.writeFile(data)
      await handle.chmod(0o600)
    } finally {
      await handle.close()
    }
    await fs.rename(temp, target)
    ownsTemp = false
    const stat = await fs.stat(target)
    return stampOf(stat)
  } finally {
    if (ownsTemp) await fs.rm(temp, { force: true }).catch(() => undefined)
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseCatalog(raw: unknown): { catalog: NoteCatalogFile; unsupported: boolean } {
  if (!isPlainObject(raw)) {
    return { catalog: emptyCatalog(), unsupported: false }
  }
  const schemaVersion = typeof raw.schemaVersion === 'number' ? raw.schemaVersion : CATALOG_SCHEMA_VERSION
  if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
    return { catalog: emptyCatalog(), unsupported: false }
  }
  if (schemaVersion > CATALOG_SCHEMA_VERSION) {
    return { catalog: emptyCatalog(), unsupported: true }
  }
  const revision = typeof raw.revision === 'number' && Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0
  const docs: Record<string, NoteCatalogDoc> = {}
  if (isPlainObject(raw.docs)) {
    for (const [key, value] of Object.entries(raw.docs)) {
      if (!isPlainObject(value)) continue
      if (typeof value.docId !== 'string' || typeof value.path !== 'string') continue
      let normPath: string
      try {
        normPath = normalizeRel(value.path)
      } catch {
        continue
      }
      docs[key] = {
        docId: value.docId,
        path: normPath,
        title: typeof value.title === 'string' && value.title.length > 0 ? value.title : titleOf(normPath),
        mtimeMs: typeof value.mtimeMs === 'number' && Number.isFinite(value.mtimeMs) ? value.mtimeMs : 0,
        size: typeof value.size === 'number' && Number.isFinite(value.size) && value.size >= 0 ? value.size : 0,
        ...(typeof value.lastDigest === 'string' ? { lastDigest: value.lastDigest } : {}),
        ...(value.missing === true ? { missing: true } : {}),
        ...(value.ambiguous === true ? { ambiguous: true } : {}),
      }
    }
  }
  const bindings: Record<string, NoteCatalogBinding> = {}
  if (isPlainObject(raw.bindings)) {
    for (const [materialId, value] of Object.entries(raw.bindings)) {
      if (!isPlainObject(value)) continue
      const defaultNoteId = typeof value.defaultNoteId === 'string' ? value.defaultNoteId : null
      const companionDocIds = Array.isArray(value.companionDocIds)
        ? value.companionDocIds.filter((item): item is string => typeof item === 'string' && item.length > 0)
        : []
      const version = typeof value.version === 'number' && Number.isInteger(value.version) && value.version >= 0 ? value.version : 0
      bindings[materialId] = { defaultNoteId, companionDocIds, version }
    }
  }
  return {
    catalog: { schemaVersion: CATALOG_SCHEMA_VERSION, revision, docs, bindings },
    unsupported: false,
  }
}

export class NoteCatalogStore {
  readonly #workspace: Workspace
  readonly #log: ((msg: string) => void) | undefined
  #queue: Promise<unknown> = Promise.resolve()
  #loaded = false
  #stamp: CatalogStamp | undefined
  #catalog: NoteCatalogFile = emptyCatalog()
  #readOnly = false
  #unsupportedVersion: number | undefined

  constructor(workspace: Workspace, options?: NoteCatalogOptions) {
    this.#workspace = workspace
    this.#log = options?.log
  }

  #run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(fn, fn)
    this.#queue = next.then(() => undefined, () => undefined)
    return next
  }

  async #load(): Promise<NoteCatalogFile> {
    const target = await assertNoSymlinkInside(this.#workspace.root, CATALOG_REL)
    const stat = await fs.stat(target).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    })
    if (stat === undefined) {
      this.#catalog = emptyCatalog()
      this.#stamp = undefined
      this.#loaded = true
      this.#readOnly = false
      this.#unsupportedVersion = undefined
      return this.#catalog
    }
    if (!stat.isFile()) {
      throw new WorkspaceError('not_a_file', `note catalog is not a regular file: ${CATALOG_REL}`)
    }
    const currentStamp = stampOf(stat)
    if (this.#loaded && sameStamp(this.#stamp, currentStamp)) {
      return this.#catalog
    }
    const text = await fs.readFile(target, 'utf8')
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(text)
    } catch {
      this.#log?.(`[notes/catalog] corrupt ${CATALOG_REL}; starting from empty catalog`)
      this.#catalog = emptyCatalog()
      this.#stamp = currentStamp
      this.#loaded = true
      this.#readOnly = false
      this.#unsupportedVersion = undefined
      return this.#catalog
    }
    const { catalog, unsupported } = parseCatalog(parsedJson)
    if (unsupported) {
      const version = isPlainObject(parsedJson) && typeof parsedJson.schemaVersion === 'number'
        ? parsedJson.schemaVersion
        : undefined
      this.#readOnly = true
      this.#unsupportedVersion = version
      this.#catalog = emptyCatalog()
      this.#stamp = currentStamp
      this.#loaded = true
      this.#log?.(`[notes/catalog] schemaVersion ${String(version)} is newer than ${CATALOG_SCHEMA_VERSION}; read-only mode`)
      return this.#catalog
    }
    this.#catalog = catalog
    this.#stamp = currentStamp
    this.#loaded = true
    this.#readOnly = false
    this.#unsupportedVersion = undefined
    return this.#catalog
  }

  #assertWritable(): void {
    if (this.#readOnly) {
      throw new WorkspaceError(
        'unsupported',
        `note catalog schemaVersion ${String(this.#unsupportedVersion ?? '>1')} is newer than supported version ${CATALOG_SCHEMA_VERSION}; catalog is read-only`,
      )
    }
  }

  async #save(catalog: NoteCatalogFile): Promise<void> {
    this.#assertWritable()
    const nextStamp = await atomicWriteJson(this.#workspace.root, CATALOG_REL, catalog)
    this.#catalog = catalog
    this.#stamp = nextStamp
    this.#loaded = true
  }

  async #statWorkspaceFile(relPath: string): Promise<{ mtimeMs: number; size: number } | undefined> {
    try {
      const abs = await this.#workspace.resolveFile(relPath)
      const stat = await fs.stat(abs)
      return { mtimeMs: stat.mtimeMs, size: stat.size }
    } catch (error) {
      if (error instanceof WorkspaceError && (error.code === 'not_found' || error.code === 'not_a_file' || error.code === 'outside_workspace')) {
        return undefined
      }
      throw error
    }
  }

  #findDocByPathIn(catalog: NoteCatalogFile, normPath: string): NoteCatalogDoc | undefined {
    for (const doc of Object.values(catalog.docs)) {
      if (doc.path === normPath) return doc
    }
    return undefined
  }

  #newDocId(catalog: NoteCatalogFile): string {
    for (;;) {
      const candidate = `doc-${randomBytes(8).toString('hex')}`
      if (catalog.docs[candidate] === undefined) return candidate
    }
  }

  async #ensureDocIdLocked(catalog: NoteCatalogFile, normPath: string): Promise<{ doc: NoteCatalogDoc; dirty: boolean }> {
    const existing = this.#findDocByPathIn(catalog, normPath)
    const fileStat = await this.#statWorkspaceFile(normPath)
    if (existing !== undefined) {
      let dirty = false
      if (fileStat !== undefined) {
        if (existing.missing === true) {
          delete existing.missing
          dirty = true
        }
        if (existing.mtimeMs !== fileStat.mtimeMs || existing.size !== fileStat.size) {
          existing.mtimeMs = fileStat.mtimeMs
          existing.size = fileStat.size
          dirty = true
        }
      }
      return { doc: existing, dirty }
    }
    this.#assertWritable()
    const docId = this.#newDocId(catalog)
    const doc: NoteCatalogDoc = {
      docId,
      path: normPath,
      title: titleOf(normPath),
      mtimeMs: fileStat?.mtimeMs ?? 0,
      size: fileStat?.size ?? 0,
    }
    catalog.docs[docId] = doc
    return { doc, dirty: true }
  }

  async ensureDocId(relPath: string): Promise<{ docId: string; path: string }> {
    const normPath = normalizeRel(relPath)
    return this.#run(async () => {
      const catalog = await this.#load()
      const { doc, dirty } = await this.#ensureDocIdLocked(catalog, normPath)
      if (dirty) {
        this.#assertWritable()
        catalog.revision += 1
        await this.#save(catalog)
      }
      return { docId: doc.docId, path: doc.path }
    })
  }

  async getDocById(docId: string): Promise<{ docId: string; path: string; title: string; missing?: boolean } | undefined> {
    return this.#run(async () => {
      const catalog = await this.#load()
      const doc = catalog.docs[docId]
      if (doc === undefined) return undefined
      return {
        docId: doc.docId,
        path: doc.path,
        title: doc.title,
        ...(doc.missing === true ? { missing: true } : {}),
      }
    })
  }

  async getDocByPath(relPath: string): Promise<{ docId: string; path: string; title: string } | undefined> {
    const normPath = normalizeRel(relPath)
    return this.#run(async () => {
      const catalog = await this.#load()
      const doc = this.#findDocByPathIn(catalog, normPath)
      if (doc === undefined) return undefined
      return { docId: doc.docId, path: doc.path, title: doc.title }
    })
  }

  async #docStatus(doc: NoteCatalogDoc | undefined): Promise<'ok' | 'missing' | 'ambiguous'> {
    if (doc === undefined) return 'missing'
    if (doc.ambiguous === true) return 'ambiguous'
    if (doc.missing === true) return 'missing'
    const stat = await this.#statWorkspaceFile(doc.path)
    return stat === undefined ? 'missing' : 'ok'
  }

  async #buildBindingView(catalog: NoteCatalogFile, materialId: string): Promise<NoteBindingView> {
    const binding = catalog.bindings[materialId]
    if (binding === undefined) {
      return {
        materialId,
        defaultNoteId: null,
        defaultNotePath: null,
        defaultNoteStatus: 'none',
        companionDocIds: [],
        companions: [],
        version: 0,
      }
    }
    let defaultNotePath: string | null = null
    let defaultNoteStatus: NoteBindingView['defaultNoteStatus'] = 'none'
    if (binding.defaultNoteId !== null) {
      const doc = catalog.docs[binding.defaultNoteId]
      defaultNotePath = doc?.path ?? null
      defaultNoteStatus = await this.#docStatus(doc)
    }
    const companions: Array<{ docId: string; path: string; status: 'ok' | 'missing' | 'ambiguous' }> = []
    for (const docId of binding.companionDocIds) {
      const doc = catalog.docs[docId]
      companions.push({
        docId,
        path: doc?.path ?? '',
        status: await this.#docStatus(doc),
      })
    }
    return {
      materialId,
      defaultNoteId: binding.defaultNoteId,
      defaultNotePath,
      defaultNoteStatus,
      companionDocIds: [...binding.companionDocIds],
      companions,
      version: binding.version,
    }
  }

  async getBinding(materialId: string): Promise<NoteBindingView> {
    return this.#run(async () => {
      const catalog = await this.#load()
      return this.#buildBindingView(catalog, materialId)
    })
  }

  async setBinding(
    materialId: string,
    patch: {
      defaultNotePath?: string | null
      defaultNoteId?: string | null
      companionPaths?: string[]
      companionDocIds?: string[]
      expectedVersion?: number
    },
  ): Promise<NoteBindingView> {
    return this.#run(async () => {
      const catalog = await this.#load()
      this.#assertWritable()
      const current: NoteCatalogBinding = catalog.bindings[materialId] ?? {
        defaultNoteId: null,
        companionDocIds: [],
        version: 0,
      }
      if (patch.expectedVersion !== undefined && current.version !== patch.expectedVersion) {
        throw new WorkspaceError('conflict', `binding version mismatch for ${materialId}: expected ${patch.expectedVersion}, found ${current.version}`)
      }

      // Work on a clone so validation errors never leave partial mutations in memory.
      const working: NoteCatalogFile = {
        schemaVersion: catalog.schemaVersion,
        revision: catalog.revision,
        docs: Object.fromEntries(Object.entries(catalog.docs).map(([k, v]) => [k, { ...v }])),
        bindings: { ...catalog.bindings },
      }

      let nextDefaultNoteId: string | null = current.defaultNoteId
      if (patch.defaultNotePath === null || patch.defaultNoteId === null) {
        nextDefaultNoteId = null
      } else if (patch.defaultNotePath !== undefined) {
        const normPath = normalizeRel(patch.defaultNotePath)
        const { doc } = await this.#ensureDocIdLocked(working, normPath)
        nextDefaultNoteId = doc.docId
      } else if (patch.defaultNoteId !== undefined) {
        if (working.docs[patch.defaultNoteId] === undefined) {
          throw new WorkspaceError('not_found', `unknown note docId: ${patch.defaultNoteId}`)
        }
        nextDefaultNoteId = patch.defaultNoteId
      }

      let nextCompanions: string[] = [...current.companionDocIds]
      if (patch.companionPaths !== undefined || patch.companionDocIds !== undefined) {
        const seen = new Set<string>()
        const resolved: string[] = []
        for (const docId of patch.companionDocIds ?? []) {
          if (working.docs[docId] === undefined) {
            throw new WorkspaceError('not_found', `unknown companion docId: ${docId}`)
          }
          if (!seen.has(docId)) {
            seen.add(docId)
            resolved.push(docId)
          }
        }
        for (const relPath of patch.companionPaths ?? []) {
          const normPath = normalizeRel(relPath)
          const { doc } = await this.#ensureDocIdLocked(working, normPath)
          if (!seen.has(doc.docId)) {
            seen.add(doc.docId)
            resolved.push(doc.docId)
          }
        }
        if (resolved.length > MAX_COMPANION_DOCS) {
          throw new WorkspaceError('invalid_params' as WorkspaceErrorCode, '每个素材最多绑定 5 份伴随参考资料')
        }
        nextCompanions = resolved
      }

      working.bindings[materialId] = {
        defaultNoteId: nextDefaultNoteId,
        companionDocIds: nextCompanions,
        version: current.version + 1,
      }
      working.revision += 1
      await this.#save(working)
      return this.#buildBindingView(working, materialId)
    })
  }

  async syncRename(fromRel: string, toRel: string): Promise<{ updatedDocs: number }> {
    const normFrom = normalizeRel(fromRel)
    const normTo = normalizeRel(toRel)
    return this.#run(async () => {
      const catalog = await this.#load()
      this.#assertWritable()
      const prefix = `${normFrom}/`
      const targets: Array<{ doc: NoteCatalogDoc; nextPath: string }> = []
      for (const doc of Object.values(catalog.docs)) {
        if (doc.path === normFrom) {
          targets.push({ doc, nextPath: normTo })
        } else if (doc.path.startsWith(prefix)) {
          const suffix = doc.path.slice(prefix.length)
          targets.push({ doc, nextPath: `${normTo}/${suffix}` })
        }
      }
      if (targets.length === 0) return { updatedDocs: 0 }

      const updatedIds = new Set(targets.map(item => item.doc.docId))
      for (const { doc, nextPath } of targets) {
        const collision = Object.values(catalog.docs).find(
          other => !updatedIds.has(other.docId) && other.path === nextPath,
        )
        doc.path = nextPath
        doc.title = titleOf(nextPath)
        const stat = await this.#statWorkspaceFile(nextPath)
        if (stat !== undefined) {
          doc.mtimeMs = stat.mtimeMs
          doc.size = stat.size
          delete doc.missing
        }
        if (collision !== undefined) {
          doc.ambiguous = true
          collision.ambiguous = true
        }
      }
      catalog.revision += 1
      await this.#save(catalog)
      return { updatedDocs: targets.length }
    })
  }

  async syncDelete(relPath: string): Promise<{ markedMissing: number }> {
    const normRel = normalizeRel(relPath)
    return this.#run(async () => {
      const catalog = await this.#load()
      this.#assertWritable()
      const prefix = `${normRel}/`
      let markedMissing = 0
      for (const doc of Object.values(catalog.docs)) {
        if (doc.path === normRel || doc.path.startsWith(prefix)) {
          if (doc.missing !== true) {
            doc.missing = true
            markedMissing += 1
          }
        }
      }
      if (markedMissing > 0) {
        catalog.revision += 1
        await this.#save(catalog)
      }
      return { markedMissing }
    })
  }

  async #scanAllMarkdownEntries(): Promise<{ entries: Array<{ path: string; mtimeMs: number; size: number }>; truncated: boolean }> {
    const out: Array<{ path: string; mtimeMs: number; size: number }> = []
    let offset = 0
    let truncated = false
    for (;;) {
      const page = await this.#workspace.list('', {
        recursive: true,
        offset,
        limit: LIST_PAGE_LIMIT,
      })
      for (const entry of page.entries) {
        if (entry.type !== 'file') continue
        if (isHiddenOrWorkbenchPath(entry.path)) continue
        if (!MARKDOWN_EXT_RE.test(entry.name)) continue
        out.push({ path: entry.path, mtimeMs: entry.mtimeMs, size: entry.size })
      }
      if (page.nextOffset !== undefined && page.nextOffset > offset) {
        offset = page.nextOffset
        continue
      }
      if (page.truncated) {
        truncated = true
      }
      break
    }
    return { entries: out, truncated }
  }

  async listAllMarkdownPaths(): Promise<{ paths: string[]; truncated: boolean }> {
    const { entries, truncated } = await this.#scanAllMarkdownEntries()
    return { paths: entries.map(entry => entry.path), truncated }
  }

  async searchNotes(params: {
    q?: string
    limit?: number
    offset?: number
    boundMaterialId?: string
    recentPaths?: readonly string[]
  }): Promise<{ rows: NoteSearchRow[]; total: number; truncated: boolean }> {
    const [{ entries, truncated }, catalog] = await Promise.all([
      this.#scanAllMarkdownEntries(),
      this.#run(() => this.#load()),
    ])

    const docByPath = new Map<string, NoteCatalogDoc>()
    for (const doc of Object.values(catalog.docs)) {
      if (!docByPath.has(doc.path)) docByPath.set(doc.path, doc)
    }

    const boundByDocId = new Map<string, string[]>()
    for (const [materialId, binding] of Object.entries(catalog.bindings)) {
      const ids = new Set<string>()
      if (binding.defaultNoteId !== null) ids.add(binding.defaultNoteId)
      for (const id of binding.companionDocIds) ids.add(id)
      for (const id of ids) {
        const list = boundByDocId.get(id)
        if (list === undefined) boundByDocId.set(id, [materialId])
        else list.push(materialId)
      }
    }

    const recentRank = new Map<string, number>()
    if (params.recentPaths !== undefined) {
      params.recentPaths.forEach((rawPath, index) => {
        try {
          const norm = normalizeRel(rawPath)
          if (!recentRank.has(norm)) recentRank.set(norm, index)
        } catch {
          // skip malformed recent path entries
        }
      })
    }

    const query = params.q?.trim().toLowerCase() ?? ''
    const matched: Array<{ row: NoteSearchRow; recentIdx: number | undefined; boundTarget: boolean }> = []
    for (const entry of entries) {
      const doc = docByPath.get(entry.path)
      const docId = doc?.docId ?? `path-${sha256Hex(Buffer.from(entry.path, 'utf8')).slice(0, 16)}`
      const title = doc?.title ?? titleOf(entry.path)
      const rawDir = path.posix.dirname(entry.path)
      const dir = rawDir === '.' ? '' : rawDir
      const boundMaterialIds = doc === undefined ? [] : (boundByDocId.get(doc.docId) ?? [])
      const boundTarget = params.boundMaterialId !== undefined && boundMaterialIds.includes(params.boundMaterialId)
      if (params.boundMaterialId !== undefined && !boundTarget) continue
      if (query !== '') {
        const haystack = `${entry.path}\n${title}\n${dir}`.toLowerCase()
        if (!haystack.includes(query)) continue
      }
      const recentIdx = recentRank.get(entry.path)
      matched.push({
        row: {
          docId,
          path: entry.path,
          title,
          dir,
          mtimeMs: entry.mtimeMs,
          boundMaterialIds,
          ...(recentIdx !== undefined ? { isRecent: true } : {}),
        },
        recentIdx,
        boundTarget,
      })
    }

    matched.sort((a, b) => {
      if (a.boundTarget !== b.boundTarget) return a.boundTarget ? -1 : 1
      if (a.recentIdx !== undefined || b.recentIdx !== undefined) {
        if (a.recentIdx === undefined) return 1
        if (b.recentIdx === undefined) return -1
        return a.recentIdx - b.recentIdx
      }
      if (a.row.mtimeMs !== b.row.mtimeMs) return b.row.mtimeMs - a.row.mtimeMs
      return a.row.path.localeCompare(b.row.path)
    })

    const offset = Math.max(0, params.offset ?? 0)
    const limit = Math.min(Math.max(1, params.limit ?? DEFAULT_SEARCH_LIMIT), MAX_SEARCH_LIMIT)
    return {
      rows: matched.slice(offset, offset + limit).map(item => item.row),
      total: matched.length,
      truncated,
    }
  }
}
