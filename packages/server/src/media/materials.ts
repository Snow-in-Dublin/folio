import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import path from 'node:path'
import {
  MATERIALS_REGISTRY_FILE,
  FOLIO_DIR,
  pendingStage,
  MaterialParseError,
  MaterialVersionError,
  chunkFile,
  emptyManifest,
  emptyMaterialsRegistry,
  frameFile,
  isInsideWorkbenchDir,
  isVideoPath,
  materialDir,
  MATERIAL_FILES,
  materialFingerprint,
  materialIdFor,
  materialPath,
  parseChunkResult,
  parseFramesIndex,
  parseIndex,
  parseMaterialManifest,
  parseMaterialsRegistry,
  parseOutline,
  parseTranscript,
  sha256Hex,
} from '@folio/shared'
import type {
  ChunkResult,
  ChunkState,
  CommittedOperation,
  CorrectionSource,
  FramesIndex,
  MaterialIndex,
  MaterialManifest,
  MaterialRecord,
  MaterialsRegistry,
  Outline,
  PipelineStage,
  StagePreset,
  Transcript,
} from '@folio/shared'
import { isStrictlyInside } from '../fs/containment.ts'
import { corruptNameOf } from '../fs/corrupt-file.ts'
import { isErrno } from '../fs/errno.ts'
import { MaterialStoreError, withFileLock } from '../workspace/file-lock.ts'
import { sniffContainer } from '@folio/pipeline'
import { WorkspaceError } from '../workspace/workspace.ts'
import type { Workspace } from '../workspace/workspace.ts'

export { MaterialStoreError } from '../workspace/file-lock.ts'
export { readSubtitleFile, subtitleFormatOf } from './subtitle-encoding.ts'

/** Internal artifact reads (transcript, frames index, chunks, manifest). The browser `fs/read` limit stays 8 MiB. */
const ARTIFACT_MAX_BYTES = 64 * 1024 * 1024
const SUMMARY_MAX_BYTES = 1 * 1024 * 1024
const PROBE_TIMEOUT_MS = 10_000

export const REGISTRY_NEWER =
  '登记表由更新版本的工作台写入，当前版本只能读取'

const REGISTRY_LOCK_FILE = `${MATERIALS_REGISTRY_FILE}.lock`

export interface RegisteredMaterial extends MaterialRecord {
  /** True when the file's current fingerprint differs from the one stored at import. */
  stale: boolean
}

interface RegistryStamp {
  size: number
  mtimeMs: number
  ctimeMs: number
  ino: number
  /** sha256 of the file bytes. Size and mtime can both stay put across an external rewrite. */
  sha256: string
}

const FINGERPRINT_CONCURRENCY = 16

/**
 * Files deleted with a stage: that stage's artifacts plus every downstream stage's.
 *   probe         -> transcript, frames, frames.json, chunks, outline, summary, index
 *   subtitles     -> transcript, chunks, outline, summary, index
 *   frames        -> frames, frames.json, chunks, outline, summary, index
 *   chunks        -> chunks, outline, summary, index (also clears `manifest.chunks`)
 *   understanding -> chunks, outline, summary, index (windows stay; status goes back to pending)
 *   summary       -> outline, summary, index
 *   index         -> index
 */
const STAGE_RESET: Record<PipelineStage, { files: readonly (keyof typeof MATERIAL_FILES)[]; stages: readonly PipelineStage[] }> = {
  probe: { files: ['transcript', 'transcriptBackup', 'frames', 'framesIndex', 'chunks', 'outline', 'summary', 'index'], stages: ['probe', 'subtitles', 'frames', 'chunks', 'understanding', 'summary', 'index'] },
  subtitles: { files: ['transcript', 'transcriptBackup', 'chunks', 'outline', 'summary', 'index'], stages: ['subtitles', 'chunks', 'understanding', 'summary', 'index'] },
  frames: { files: ['frames', 'framesIndex', 'chunks', 'outline', 'summary', 'index'], stages: ['frames', 'chunks', 'understanding', 'summary', 'index'] },
  chunks: { files: ['chunks', 'outline', 'summary', 'index'], stages: ['chunks', 'understanding', 'summary', 'index'] },
  understanding: { files: ['chunks', 'outline', 'summary', 'index'], stages: ['understanding', 'summary', 'index'] },
  summary: { files: ['outline', 'summary', 'index'], stages: ['summary', 'index'] },
  index: { files: ['index'], stages: ['index'] },
}

/** `frames.json` and `index.json` can exceed the browser write limit. */
const LARGE_ARTIFACT_MAX_BYTES = 64 * 1024 * 1024

interface FingerprintCacheEntry {
  size: number
  mtimeMs: number
  fingerprint: string
}

const stores = new Map<string, MaterialStore>()

/**
 * Registry (`.folio/materials.json`) and the per-material JSON files.
 * Writes to the registry are serialized. A corrupt registry is renamed aside
 * and replaced by an empty one; a registry written by a newer build is left
 * untouched and the store goes read-only (`registryError`).
 * Removing a material deletes `.folio/materials/<id>/` first, then the row.
 *
 * Product code must use `MaterialStore.for(workspace)` so one workspace has one
 * instance. `new MaterialStore` is for tests only.
 */
export class MaterialStore {
  #queue: Promise<unknown> = Promise.resolve()
  #registry: MaterialsRegistry = emptyMaterialsRegistry()
  #loaded = false
  /** `stat` of the file the cache was read from. A mismatch forces a reload. */
  #stamp: RegistryStamp | undefined
  /** Set when the registry was unreadable, or written by a newer build. Cleared by the next successful write. */
  registryError: string | undefined
  /** True when `version` is newer than this build. Mutations are refused; the file is not renamed. */
  #readOnly = false
  readonly #fingerprints = new Map<string, FingerprintCacheEntry>()
  readonly #serialQueues = new Map<string, Promise<unknown>>()
  #trashSwept = false

  readonly workspace: Workspace

  /** One shared store per workspace root. */
  static for(workspace: Workspace): MaterialStore {
    const cached = stores.get(workspace.root)
    if (cached !== undefined) return cached
    const created = new MaterialStore(workspace)
    stores.set(workspace.root, created)
    return created
  }

  /** Drops the shared instance. Called from `server.stop()` so tests do not accumulate stores. */
  static release(workspace: Workspace): void {
    stores.delete(workspace.root)
  }

  /** Tests only. Product code uses `MaterialStore.for`. */
  constructor(workspace: Workspace) {
    this.workspace = workspace
  }

  async list(): Promise<RegisteredMaterial[]> {
    return this.#run(async () => {
      const registry = await this.#load()
      const checks = await mapLimit(registry.materials, FINGERPRINT_CONCURRENCY, async record => ({ record, stale: await this.#isStale(record) }))
      return checks.map(({ record, stale }) => ({ ...record, stale }))
    })
  }

  async get(id: string): Promise<RegisteredMaterial | undefined> {
    return this.#run(async () => {
      this.#assertReadable()
      const registry = await this.#load()
      const record = registry.materials.find(row => row.id === id)
      if (record === undefined) return undefined
      return { ...record, stale: await this.#isStale(record) }
    })
  }

  /** Registers a workspace-relative video or book (PDF/EPUB). The same path returns the existing row. */
  async register(rel: string): Promise<RegisteredMaterial & { changed: boolean }> {
    const normalized = normalizeRel(rel)
    const ext = path.posix.extname(normalized).toLowerCase()
    const kind: MaterialRecord['kind'] | undefined = isVideoPath(normalized)
      ? 'video'
      : ext === '.pdf'
        ? 'pdf'
        : ext === '.epub'
          ? 'epub'
          : undefined
    if (kind === undefined) throw new MaterialStoreError('not_a_video', `not a video or book file: ${rel}`)
    if (isInsideWorkbenchDir(normalized)) throw new MaterialStoreError('invalid_path', `a material cannot live inside .folio: ${rel}`)
    let absolute: string
    try {
      absolute = await this.workspace.resolveFile(normalized)
    } catch (error) {
      if (error instanceof WorkspaceError) {
        throw new MaterialStoreError(error.code === 'not_a_file' ? 'not_a_file' : error.code === 'invalid_path' ? 'invalid_path' : 'not_found', error.message)
      }
      throw error
    }
    if (kind === 'video') await this.#assertVideo(absolute, rel)
    const stat = await fs.stat(absolute)
    const header = await readPrefix(absolute, stat.size)
    const canonical = await canonicalPath(absolute)
    if (await this.#realInsideWorkbench(canonical)) {
      throw new MaterialStoreError('invalid_path', `a material cannot live inside .folio: ${rel}`)
    }
    const fingerprint = fingerprintFrom(stat, header)
    return this.#mutateRegistry(async registry => {
      const existing = await this.#findByPath(registry, normalized, canonical)
      if (existing !== undefined) {
        return { result: { ...existing, stale: await this.#isStale(existing), changed: false as const } }
      }
      const id = materialIdFor(normalized, [...registry.materials.map(record => record.id), ...registry.retired])
      const record: MaterialRecord = {
        id,
        kind,
        path: normalized,
        title: path.posix.basename(normalized),
        addedAt: new Date().toISOString(),
        fingerprint,
      }
      this.#fingerprints.set(record.path, { size: stat.size, mtimeMs: stat.mtimeMs, fingerprint })
      const result: RegisteredMaterial & { changed: boolean } = { ...record, stale: false, changed: true }
      return { registry: { ...registry, materials: [...registry.materials, record] }, result }
    })
  }

  /** Relocates an existing material to a new workspace-relative path, preserving its materialId so note anchors stay intact. */
  async relocate(id: string, nextRel: string): Promise<RegisteredMaterial> {
    const normalized = normalizeRel(nextRel)
    if (isInsideWorkbenchDir(normalized)) throw new MaterialStoreError('invalid_path', `a material cannot live inside .folio: ${nextRel}`)
    let absolute: string
    try {
      absolute = await this.workspace.resolveFile(normalized)
    } catch (error) {
      if (error instanceof WorkspaceError) {
        throw new MaterialStoreError(error.code === 'not_a_file' ? 'not_a_file' : error.code === 'invalid_path' ? 'invalid_path' : 'not_found', error.message)
      }
      throw error
    }
    const stat = await fs.stat(absolute)
    const header = await readPrefix(absolute, stat.size)
    const canonical = await canonicalPath(absolute)
    if (await this.#realInsideWorkbench(canonical)) {
      throw new MaterialStoreError('invalid_path', `a material cannot live inside .folio: ${nextRel}`)
    }
    const fingerprint = fingerprintFrom(stat, header)
    return this.#mutateRegistry(async registry => {
      const idx = registry.materials.findIndex(r => r.id === id)
      if (idx < 0) throw new MaterialStoreError('not_found', `no such material: ${id}`)
      const current = registry.materials[idx]!
      const updated: MaterialRecord = {
        ...current,
        path: normalized,
        title: path.posix.basename(normalized),
        fingerprint,
      }
      const nextMaterials = registry.materials.slice()
      nextMaterials[idx] = updated
      this.#fingerprints.delete(current.path)
      this.#fingerprints.set(updated.path, { size: stat.size, mtimeMs: stat.mtimeMs, fingerprint })
      return { registry: { ...registry, materials: nextMaterials }, result: { ...updated, stale: false } }
    })
  }

  /**
   * Drops the registry row, then deletes the material directory outside the lock.
   * A real directory is renamed into `.folio/materials-trash/` while the lock is held and removed afterwards,
   * so a large tree does not block other registry writes. A symlink is unlinked (the link only);
   * a plain file is unlinked. The source video stays. The id is retired.
   */
  async remove(id: string): Promise<{ changed: boolean }> {
    const outcome = await this.#mutateRegistry(async registry => {
      const index = registry.materials.findIndex(record => record.id === id)
      if (index < 0) throw new MaterialStoreError('not_found', `no such material: ${id}`)
      const record = registry.materials[index] as MaterialRecord
      let moved: string | undefined
      try {
        moved = await this.#retireMaterialDir(id)
      } catch (error) {
        if (isAccessError(error)) throw new MaterialStoreError('read_only', `cannot remove material ${id}`)
        throw error
      }
      const next: MaterialsRegistry = {
        ...registry,
        materials: registry.materials.filter(row => row.id !== id),
        retired: registry.retired.includes(id) ? registry.retired : [...registry.retired, id],
      }
      this.#fingerprints.delete(record.path)
      return { registry: next, result: { changed: true as const, moved } }
    })
    if (outcome.moved !== undefined) await this.#deleteTrash(outcome.moved)
    return { changed: outcome.changed }
  }

  /** Stores the file's current fingerprint. The manifest is left alone; the pipeline compares the two. */
  async refresh(id: string): Promise<RegisteredMaterial & { changed: boolean }> {
    return this.#mutateRegistry(async registry => {
      const index = registry.materials.findIndex(record => record.id === id)
      if (index < 0) throw new MaterialStoreError('not_found', `no such material: ${id}`)
      const current = registry.materials[index] as MaterialRecord
      let absolute: string
      try {
        absolute = await this.workspace.resolveFile(current.path)
      } catch (error) {
        if (error instanceof WorkspaceError) throw new MaterialStoreError('not_found', error.message)
        throw error
      }
      await this.#assertVideo(absolute, current.path)
      const stat = await fs.stat(absolute)
      const fingerprint = fingerprintFrom(stat, await readPrefix(absolute, stat.size))
      const changed = fingerprint !== current.fingerprint
      this.#fingerprints.set(current.path, { size: stat.size, mtimeMs: stat.mtimeMs, fingerprint })
      if (!changed) {
        const result: RegisteredMaterial & { changed: boolean } = { ...current, stale: false, changed: false }
        return { result }
      }
      const materials = registry.materials.slice()
      const updated: MaterialRecord = { ...current, fingerprint }
      materials[index] = updated
      const result: RegisteredMaterial & { changed: boolean } = { ...updated, stale: false, changed: true }
      return { registry: { ...registry, materials }, result }
    })
  }

  async readManifest(id: string): Promise<MaterialManifest> {
    return this.#readArtifact(id, materialPath(id, 'manifest'), parseMaterialManifest, true)
  }

  /**
   * Read-modify-write of the manifest, serialized with every other write. A missing file starts
   * from `emptyManifest`. The result is parsed before it is written; a corrupt file throws `corrupt`
   * and is left untouched (`resetManifest` rebuilds it).
   */
  async updateManifest(id: string, mutator: (manifest: MaterialManifest) => MaterialManifest | void): Promise<MaterialManifest> {
    const { manifest } = await this.#mutateManifest(id, () => true, current => mutator(current) ?? current)
    return manifest
  }

  /**
   * Compare-and-set. Reads the newest manifest under the per-material lock; applies `mutator`
   * only when `expected` returns true. A missing file is `emptyManifest` for both callbacks.
   */
  async updateManifestIf(
    id: string,
    expected: (manifest: MaterialManifest) => boolean,
    mutator: (manifest: MaterialManifest) => MaterialManifest | void,
  ): Promise<{ applied: boolean; manifest: MaterialManifest }> {
    return this.#mutateManifest(id, expected, current => mutator(current) ?? current)
  }

  /** Replaces a missing or corrupt manifest with `emptyManifest`. Probe data is not kept. */
  async resetManifest(id: string): Promise<void> {
    await this.#withManifestLock(id, async () => {
      const next = emptyManifest(id, { id: 'default', hash: 'none' }, new Date().toISOString())
      await this.#writeChecked(materialPath(id, 'manifest'), next, parseMaterialManifest)
    })
  }

  async writeManifest(id: string, manifest: MaterialManifest): Promise<void> {
    if (manifest.materialId !== id) {
      throw new MaterialStoreError('invalid_path', `manifest is for ${manifest.materialId}, not ${id}`)
    }
    await this.#withManifestLock(id, async () => {
      await this.#writeChecked(materialPath(id, 'manifest'), manifest, parseMaterialManifest)
    })
  }

  async readTranscript(id: string): Promise<Transcript> {
    return this.#readArtifact(id, materialPath(id, 'transcript'), parseTranscript, true)
  }

  /** The format version stays at 1. Bind an edit to the video, the exact bytes of
   * both files and a fresh nonce on every publication (including restore). */
  async #snapshot(id: string) {
    const record = await this.#requireRegistered(id)
    const read = async (kind: 'transcript' | 'transcriptBackup') => {
      const rel = materialPath(id, kind)
      await this.#rejectSymlink(rel)
      try {
        return (await this.#readRaw(rel, ARTIFACT_MAX_BYTES)).content
      } catch (error) {
        if (error instanceof MaterialStoreError && error.code === 'not_ready') return undefined
        throw error
      }
    }
    const content = await read('transcript')
    const backup = await read('transcriptBackup')
    const revision = createHash('sha256').update(record.fingerprint).update('\0')
      .update(content ?? '').update('\0').update(backup ?? '').digest('hex')
    return { record, content, backup, revision }
  }

  async transcriptRevision(id: string): Promise<string> {
    return this.#transcriptQueue(id, async () => (await this.#snapshot(id)).revision)
  }

  readonly #transcriptListeners = new Set<(id: string, revision: string) => void>()

  onTranscript(listener: (id: string, revision: string) => void): () => void {
    this.#transcriptListeners.add(listener)
    return () => this.#transcriptListeners.delete(listener)
  }

  #published(id: string, revision: string): void {
    this.#pageCache.delete(id)
    for (const listener of this.#transcriptListeners) listener(id, revision)
  }

  // Keep two parsed versions for split view. Writes always verify the actual bytes.
  readonly #pageCache = new Map<string, { stamp: string; transcript: Transcript; revision: string }>()

  async transcriptPageSource(id: string) {
    return this.#transcriptQueue(id, async () => {
      const record = await this.#requireRegistered(id)
      const stamps = [record.fingerprint]
      for (const kind of ['transcript', 'transcriptBackup'] as const) {
        const rel = materialPath(id, kind)
        await this.#rejectSymlink(rel)
        const stat = await fs.lstat(path.join(this.workspace.root, rel), { bigint: true }).catch((error: unknown) => {
          if (!isErrno(error, 'ENOENT')) throw error
          return undefined
        })
        stamps.push(stat ? [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : '-')
      }
      const stamp = stamps.join('/')
      const cached = this.#pageCache.get(id)
      if (cached?.stamp === stamp) return cached
      const { content, revision } = await this.#snapshot(id)
      if (content === undefined) throw new MaterialStoreError('not_ready', '还没有逐字稿')
      const transcript = this.#parseJson(content, materialPath(id, 'transcript'), parseTranscript)
      const entry = { stamp, transcript, revision }
      this.#pageCache.delete(id)
      if (this.#pageCache.size >= 2) this.#pageCache.delete(this.#pageCache.keys().next().value!)
      this.#pageCache.set(id, entry)
      return entry
    })
  }

  async writeTranscript(id: string, transcript: Transcript): Promise<void> {
    await this.publishTranscript(id, await this.transcriptRevision(id), transcript, transcript)
  }

  async publishTranscript(
    id: string,
    expected: string,
    transcript: Transcript,
    original: Transcript,
    signal?: AbortSignal,
    options?: { expectedRunId?: string },
  ): Promise<{ revision: string }> {
    return this.#withManifestLock(id, () => this.#transcriptQueue(id, async () => {
      if (options?.expectedRunId !== undefined) {
        const currentManifest = await this.#readManifestOrEmpty(id)
        const activeOwner = currentManifest.execution?.runId ?? currentManifest.stages.subtitles?.runId
        if (activeOwner !== undefined && activeOwner !== '' && activeOwner !== options.expectedRunId) {
          throw new MaterialStoreError('conflict', '当前执行权已变更，拒绝过期字幕写入')
        }
      }
      const { record, revision, backup } = await this.#snapshot(id)
      signal?.throwIfAborted()
      if (revision !== expected || await this.#isStale(record)) {
        const rel = materialDir(id) + '/transcript.review-' + randomUUID() + '.json'
        await this.#writeJson(rel, { expected, revision, proposed: transcript, original }, ARTIFACT_MAX_BYTES)
        throw new MaterialStoreError('conflict', '视频或字幕已更新，保留当前版本。待复核结果见 ' + rel)
      }
      const sourceFingerprint = record.fingerprint
      const generation = randomUUID()
      const next = { ...transcript, generation, sourceFingerprint }
      const rel = materialPath(id, 'transcriptBackup')
      // A successful rerun starts a new original. Roll back the backup on a failed publication.
      const replaceBackup = backup !== undefined || transcript.corrected !== undefined
      if (replaceBackup) await this.#writeChecked(rel, { ...original, generation, sourceFingerprint }, parseTranscript, ARTIFACT_MAX_BYTES)
      try {
        signal?.throwIfAborted()
        await this.#writeChecked(materialPath(id, 'transcript'), next, parseTranscript, ARTIFACT_MAX_BYTES)
      } catch (error) {
        if (replaceBackup) {
          if (backup === undefined) await this.workspace.delete(rel)
          else await this.workspace.write(rel, backup, { maxBytes: ARTIFACT_MAX_BYTES })
        }
        throw error
      }
      const savedRevision = (await this.#snapshot(id)).revision
      this.#published(id, savedRevision)
      return { revision: savedRevision }
    }))
  }

  async readCorrectionBackup(id: string): Promise<Transcript> {
    return this.#readArtifact(id, materialPath(id, 'transcriptBackup'), parseTranscript, true)
  }

  async hasCorrectionBackup(id: string): Promise<boolean> {
    return (await this.#snapshot(id)).backup !== undefined
  }

  async writeSubtitlesCheckpoint(id: string, transcript: Transcript): Promise<void> {
    await this.#withManifestLock(id, async () => {
      await this.#requireRegistered(id)
      const rel = `${materialDir(id)}/transcript.asr-checkpoint.json`
      await this.#rejectSymlink(rel)
      await this.#writeChecked(rel, transcript, parseTranscript, ARTIFACT_MAX_BYTES)
    })
  }

  async readSubtitlesCheckpoint(id: string): Promise<Transcript | undefined> {
    try {
      return await this.#readArtifact(id, `${materialDir(id)}/transcript.asr-checkpoint.json`, parseTranscript, true)
    } catch (error) {
      if (error instanceof MaterialStoreError && error.code === 'not_ready') return undefined
      throw error
    }
  }

  async clearSubtitlesCheckpoint(id: string): Promise<void> {
    await this.#withManifestLock(id, async () => {
      const rel = `${materialDir(id)}/transcript.asr-checkpoint.json`
      await this.#rejectSymlink(rel)
      await this.workspace.delete(rel).catch((error: unknown) => {
        if (error instanceof WorkspaceError && error.code === 'not_found') return
        throw error
      })
    })
  }

  /**
   * Crash-safe checkpoint archiving:
   * Writes a verifiable archive copy named by `archiveKey` (typically the logical opId) WITHOUT
   * removing the original active checkpoint file. The caller updates manifest references first and
   * clears the active checkpoint path only after the archive is durably referenced.
   * Re-running after a partial crash verifies and reuses an already-complete archive copy.
   */
  async archiveSubtitlesCheckpoint(
    id: string,
    options?: { archiveKey?: string },
  ): Promise<{ status: 'archived' | 'already_archived'; archivePath: string } | { status: 'missing' }> {
    return this.#withManifestLock(id, async () => {
      const rel = `${materialDir(id)}/transcript.asr-checkpoint.json`
      await this.#rejectSymlink(rel)
      const rawKey = (options?.archiveKey ?? `${Date.now()}`).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)
      const safeKey = rawKey === '' ? `${Date.now()}` : rawKey
      const aside = `${materialDir(id)}/transcript.asr-checkpoint.archived-${safeKey}.json`
      await this.#rejectSymlink(aside)

      const srcBytes = await this.#readExistingBytes(rel)
      if (srcBytes === undefined) {
        const existingArchive = await this.#readExistingBytes(aside)
        if (existingArchive !== undefined && existingArchive.length > 0) {
          return { status: 'already_archived', archivePath: aside }
        }
        return { status: 'missing' }
      }
      const srcHash = sha256Hex(srcBytes)
      const existingArchive = await this.#readExistingBytes(aside)
      if (existingArchive !== undefined && sha256Hex(existingArchive) === srcHash) {
        return { status: 'already_archived', archivePath: aside }
      }
      await this.#writeBytes(aside, srcBytes)
      const verified = await this.#readExistingBytes(aside)
      if (verified === undefined || sha256Hex(verified) !== srcHash) {
        throw new MaterialStoreError('internal', '归档副本校验失败，原转写检查点已保留')
      }
      return { status: 'archived', archivePath: aside }
    })
  }

  async commitTranscript(id: string, expected: string, change:
    | { by: 'restore' }
    | { by: CorrectionSource; lines: readonly { n: number; before: string; text: string }[] }, signal?: AbortSignal) {
    return this.#withManifestLock(id, () => this.#transcriptQueue(id, async () => {
      const { record, content, backup, revision } = await this.#snapshot(id)
      if (content === undefined) throw new MaterialStoreError('not_ready', '还没有逐字稿')
      const rel = materialPath(id, 'transcript')
      const backupRel = materialPath(id, 'transcriptBackup')
      const current = this.#parseJson(content, rel, parseTranscript)
      const conflict = new MaterialStoreError('conflict', '视频或字幕已更新，请核对新版后重试')
      if (revision !== expected || await this.#isStale(record)
        || (current.sourceFingerprint !== undefined && current.sourceFingerprint !== record.fingerprint)) throw conflict
      signal?.throwIfAborted()
      let next: Transcript
      if (change.by === 'restore') {
        if (backup === undefined) throw new MaterialStoreError('not_ready', '还没有可还原的原始字幕')
        next = this.#parseJson(backup, backupRel, parseTranscript)
        if (next.generation !== current.generation || (next.sourceFingerprint !== undefined && next.sourceFingerprint !== record.fingerprint)) throw conflict
        delete next.corrected
      } else {
        const segments = current.segments.slice()
        for (const { n, before, text } of change.lines) {
          const line = segments[n]
          if (line === undefined || line.text !== before) throw conflict
          segments[n] = { ...line, text }
        }
        next = { ...current, segments, corrected: { at: new Date().toISOString(), by: change.by } }
        if (backup === undefined) await this.#writeChecked(backupRel, current, parseTranscript, ARTIFACT_MAX_BYTES)
      }
      next.sourceFingerprint = record.fingerprint
      next.revision = randomUUID()
      await this.#writeChecked(rel, next, parseTranscript, ARTIFACT_MAX_BYTES)
      const saved = (await this.#snapshot(id)).revision
      this.#published(id, saved)
      return { transcript: next, revision: saved }
    }))
  }

  async readFramesIndex(id: string): Promise<FramesIndex> {
    return this.#readArtifact(id, materialPath(id, 'framesIndex'), parseFramesIndex, true)
  }

  async writeFramesIndex(id: string, index: FramesIndex): Promise<void> {
    await this.#run(async () => {
      await this.#requireRegistered(id)
      await this.#writeChecked(materialPath(id, 'framesIndex'), index, parseFramesIndex, LARGE_ARTIFACT_MAX_BYTES)
    })
  }

  async readChunk(id: string, n: number): Promise<ChunkResult> {
    if (!Number.isInteger(n) || n < 0) throw new MaterialStoreError('invalid_params', `invalid chunk number: ${n}`)
    return this.#readArtifact(id, chunkFile(id, n), parseChunkResult, true)
  }

  /** Writes `chunks/<chunk.n>.json`. The file name always follows the chunk, not a separate argument. */
  async writeChunk(id: string, chunk: ChunkResult): Promise<void> {
    await this.#run(async () => {
      await this.#requireRegistered(id)
      await this.#writeChecked(chunkFile(id, chunk.n), chunk, parseChunkResult)
    })
  }

  async readOutline(id: string): Promise<Outline> {
    return this.#readArtifact(id, materialPath(id, 'outline'), parseOutline, true)
  }

  async writeOutline(id: string, outline: Outline): Promise<void> {
    await this.#run(async () => {
      await this.#requireRegistered(id)
      await this.#writeChecked(materialPath(id, 'outline'), outline, parseOutline)
    })
  }

  /** `summary.md`, capped at 1 MiB. Throws `not_ready` when the file is absent. */
  async readSummary(id: string): Promise<string> {
    return this.#run(async () => {
      await this.#requireRegistered(id)
      await this.#rejectSymlink(materialPath(id, 'summary'))
      return (await this.#readRaw(materialPath(id, 'summary'), SUMMARY_MAX_BYTES)).content
    })
  }

  async writeSummary(id: string, text: string): Promise<void> {
    const bytes = Buffer.byteLength(text)
    if (bytes > SUMMARY_MAX_BYTES) throw new MaterialStoreError('too_large', `summary is ${bytes} bytes, the limit is ${SUMMARY_MAX_BYTES}`)
    await this.#run(async () => {
      await this.#requireRegistered(id)
      const rel = materialPath(id, 'summary')
      await this.#rejectSymlink(rel)
      try {
        await this.workspace.write(rel, text, { createDirs: true })
      } catch (error) {
        if (isAccessError(error)) throw new MaterialStoreError('read_only', `cannot write ${rel}`)
        throw error
      }
    })
  }

  async readIndex(id: string): Promise<MaterialIndex> {
    return this.#readArtifact(id, materialPath(id, 'index'), parseIndex, true)
  }

  async writeIndex(id: string, index: MaterialIndex): Promise<void> {
    await this.#run(async () => {
      await this.#requireRegistered(id)
      await this.#writeChecked(materialPath(id, 'index'), index, parseIndex, LARGE_ARTIFACT_MAX_BYTES)
    })
  }

  /** Absolute real path of the source video, for ffmpeg. */
  async sourcePath(id: string): Promise<string> {
    return this.#run(async () => {
      const record = await this.#requireRegistered(id)
      try {
        return await this.workspace.resolveFile(record.path)
      } catch (error) {
        if (error instanceof WorkspaceError) throw new MaterialStoreError('not_found', `source video is missing for ${id}`)
        throw error
      }
    })
  }

  /** File names already in `frames/`. Missing directory is an empty list. */
  async listFrames(id: string): Promise<string[]> {
    return this.#run(async () => {
      await this.#requireRegistered(id)
      await this.#rejectSymlink(materialPath(id, 'frames'))
      try {
        const listing = await this.workspace.list(materialPath(id, 'frames'), { includeHidden: true })
        return listing.entries.filter(entry => entry.type === 'file').map(entry => entry.name)
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === 'not_found') return []
        throw error
      }
    })
  }

  /** Deletes named frame files, or every file in `frames/` when `names` is omitted. */
  async deleteFrames(id: string, names?: readonly string[]): Promise<void> {
    await this.#run(async () => {
      await this.#requireRegistered(id)
      const targets = names ?? (await this.#frameNames(id))
      for (const name of targets) {
        const rel = frameFile(id, name)
        await this.#rejectSymlink(rel)
        await this.workspace.delete(rel).catch((error: unknown) => {
          if (error instanceof WorkspaceError && error.code === 'not_found') return
          throw error
        })
      }
    })
  }

  /**
   * Writes a batch of frames. A file that already existed is restored to its previous bytes if a
   * later write in the batch fails; a file this call created is deleted. Rollback keeps going after
   * one restore fails, and the error lists the files that could not be restored.
   */
  async writeFrames(id: string, entries: readonly { name: string; data: Buffer }[]): Promise<void> {
    await this.#run(async () => {
      await this.#requireRegistered(id)
      const originals = new Map<string, Buffer | undefined>()
      const touched: string[] = []
      try {
        for (const entry of entries) {
          const rel = frameFile(id, entry.name)
          if (!originals.has(rel)) originals.set(rel, await this.#readExistingBytes(rel))
          await this.#writeBytes(rel, entry.data)
          touched.push(rel)
        }
      } catch (error) {
        const unrestored: string[] = []
        for (const rel of touched) {
          try {
            const previous = originals.get(rel)
            if (previous === undefined) await this.workspace.delete(rel)
            else await this.#writeBytes(rel, previous)
          } catch {
            unrestored.push(rel)
          }
        }
        if (unrestored.length > 0) {
          const detail = error instanceof Error ? error.message : String(error)
          throw new MaterialStoreError('internal', `${detail}; could not restore: ${unrestored.join(', ')}`)
        }
        throw error
      }
    })
  }

  /**
   * Deletes the artifacts of `stage` and every downstream stage, then resets those stages to `pending`.
   * `chunks` also clears `manifest.chunks`. `understanding` keeps the windows and sets each status to
   * `pending`. A stage whose status is `running` throws `conflict` unless `force` is set. The reset
   * replaces each stage with a fresh `pending` state, which clears `cancelRequested`. See `STAGE_RESET`.
   */
  async clearStage(id: string, stage: PipelineStage, options?: { force?: boolean; keepFrames?: boolean; keepTranscript?: boolean }): Promise<void> {
    if (STAGE_RESET[stage] === undefined) throw new MaterialStoreError('invalid_params', `unknown stage: ${String(stage)}`)
    await this.#withManifestLock(id, async () => {
      const plan = STAGE_RESET[stage]
      let current: MaterialManifest | undefined
      try {
        current = await this.#readJson(materialPath(id, 'manifest'), parseMaterialManifest)
      } catch (error) {
        if (!(error instanceof MaterialStoreError) || error.code !== 'not_ready') throw error
      }
      if (current !== undefined) {
        const running = plan.stages.filter(name => current?.stages[name]?.status === 'running')
        if (running.length > 0 && options?.force !== true) {
          throw new MaterialStoreError('conflict', `stage is running: ${running.join(', ')}`)
        }
      }
      const skip = new Set<keyof typeof MATERIAL_FILES>(options?.keepFrames === true ? ['frames', 'framesIndex'] : [])
      for (const file of plan.files) {
        if (skip.has(file) || (options?.keepTranscript && (file === 'transcript' || file === 'transcriptBackup'))) continue
        const rel = materialPath(id, file)
        await this.#rejectSymlink(rel)
        await this.workspace.delete(rel, { recursive: true }).catch((error: unknown) => {
          if (error instanceof WorkspaceError && error.code === 'not_found') return
          throw error
        })
      }
      if (plan.stages.includes('subtitles') && options?.keepTranscript !== true) {
        const cpRel = `${materialDir(id)}/transcript.asr-checkpoint.json`
        await this.#rejectSymlink(cpRel)
        await this.workspace.delete(cpRel).catch((error: unknown) => {
          if (error instanceof WorkspaceError && error.code === 'not_found') return
          throw error
        })
      }
      if (current === undefined) return
      const stages = { ...current.stages }
      for (const name of plan.stages) stages[name] = pendingStage()
      const clearsWindows = plan.stages.includes('chunks') && stage !== 'understanding'
      const chunks = clearsWindows
        ? []
        : stage === 'understanding'
          ? current.chunks.map(chunk => ({ ...chunk, status: 'pending' as const }))
          : current.chunks
      const resetStages = new Set<PipelineStage>(plan.stages)
      const committedOperations = current.committedOperations === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(current.committedOperations).filter(([, op]) => !resetStages.has(op.stage)),
          )
      await this.#writeChecked(
        materialPath(id, 'manifest'),
        {
          ...current,
          stages,
          chunks,
          ...(committedOperations === undefined ? {} : { committedOperations }),
          updatedAt: new Date().toISOString(),
        },
        parseMaterialManifest,
      )
    })
  }

  /**
   * Writes `chunks/<n>.json` and then `manifest.chunks[n]` in one queue turn, so the two checkpoints
   * cannot diverge. `state` defaults to `{ status: 'done' }`; `n`, `start` and `end` come from the chunk.
   */
  async commitChunk(
    id: string,
    chunk: ChunkResult,
    state?: Partial<ChunkState>,
    options?: { expectedRunId?: string; committedOperation?: CommittedOperation },
  ): Promise<void> {
    let checked: ChunkResult
    try {
      checked = parseChunkResult(chunk, chunkFile(id, chunk.n))
    } catch (error) {
      throw new MaterialStoreError('invalid_params', error instanceof Error ? error.message : 'chunk failed validation')
    }
    await this.#withManifestLock(id, async () => {
      const rel = materialPath(id, 'manifest')
      const current = await this.#readManifestOrEmpty(id)
      if (options?.expectedRunId !== undefined) {
        const activeOwner = current.execution?.runId ?? current.stages.understanding?.runId
        if (activeOwner !== undefined && activeOwner !== '' && activeOwner !== options.expectedRunId) {
          throw new MaterialStoreError('conflict', '当前执行权已变更，拒绝过期分段写入')
        }
      }
      const chunks = current.chunks.slice()
      const { n: _n, start: _start, end: _end, ...rest } = state ?? {}
      const index = chunks.findIndex(item => item.n === checked.n)
      const previous = index < 0 ? undefined : chunks[index]
      const row: ChunkState = {
        n: checked.n,
        start: checked.start,
        end: checked.end,
        status: 'done',
        attempts: previous?.attempts ?? 0,
        frames: previous?.frames ?? [],
        ...rest,
      }
      if (index < 0) chunks.push(row)
      else chunks[index] = { ...(previous as ChunkState), ...row }
      const committedOperations = options?.committedOperation === undefined
        ? current.committedOperations
        : {
            ...(current.committedOperations ?? {}),
            [`${options.committedOperation.kind}:${options.committedOperation.chunk ?? checked.n}`]: options.committedOperation,
          }
      await this.#writeChecked(chunkFile(id, checked.n), checked, parseChunkResult)
      await this.#writeChecked(
        rel,
        {
          ...current,
          chunks,
          ...(committedOperations === undefined ? {} : { committedOperations }),
          updatedAt: new Date().toISOString(),
        },
        parseMaterialManifest,
      )
    })
  }

  /**
   * Writes `outline.json`, `summary.md`, and updates manifest `stages.summary` + `committedOperations`
   * inside one per-material lock with execution ownership verification.
   */
  async commitSummary(
    id: string,
    outline: Outline,
    summary: string,
    options?: { expectedRunId?: string; committedOperation?: CommittedOperation; stagePreset?: StagePreset; finishedAt?: string },
  ): Promise<void> {
    const bytes = Buffer.byteLength(summary)
    if (bytes > SUMMARY_MAX_BYTES) throw new MaterialStoreError('too_large', `summary is ${bytes} bytes, the limit is ${SUMMARY_MAX_BYTES}`)
    await this.#withManifestLock(id, async () => {
      const current = await this.#readManifestOrEmpty(id)
      if (options?.expectedRunId !== undefined) {
        const activeOwner = current.execution?.runId ?? current.stages.summary?.runId
        if (activeOwner !== undefined && activeOwner !== '' && activeOwner !== options.expectedRunId) {
          throw new MaterialStoreError('conflict', '当前执行权已变更，拒绝过期汇总写入')
        }
      }
      await this.#writeChecked(materialPath(id, 'outline'), outline, parseOutline)
      const summaryRel = materialPath(id, 'summary')
      await this.#rejectSymlink(summaryRel)
      try {
        await this.workspace.write(summaryRel, summary, { createDirs: true })
      } catch (error) {
        if (isAccessError(error)) throw new MaterialStoreError('read_only', `cannot write ${summaryRel}`)
        throw error
      }
      const nowIso = options?.finishedAt ?? new Date().toISOString()
      const stages = { ...current.stages }
      const prevStage = stages.summary ?? pendingStage()
      stages.summary = {
        ...prevStage,
        status: 'done',
        error: undefined,
        finishedAt: nowIso,
        heartbeatAt: undefined,
      }
      const stagePreset = options?.stagePreset === undefined
        ? current.stagePreset
        : { ...current.stagePreset, summary: options.stagePreset }
      const committedOperations = options?.committedOperation === undefined
        ? current.committedOperations
        : {
            ...(current.committedOperations ?? {}),
            [options.committedOperation.kind]: options.committedOperation,
          }
      await this.#writeChecked(
        materialPath(id, 'manifest'),
        {
          ...current,
          artifacts: { ...current.artifacts, outline: 'outline.json', summary: 'summary.md' },
          stages,
          stagePreset,
          ...(committedOperations === undefined ? {} : { committedOperations }),
          updatedAt: nowIso,
        },
        parseMaterialManifest,
      )
    })
  }

  /**
   * A crash between the chunk file and the manifest leaves a complete `chunks/<n>.json` whose row is
   * missing or not `done`. This reads those files and corrects the rows. Existing `attempts` stay.
   */
  async reconcileChunks(id: string): Promise<void> {
    await this.#withManifestLock(id, async () => {
      const dir = materialPath(id, 'chunks')
      let names: string[]
      try {
        const listing = await this.workspace.list(dir, { includeHidden: true })
        names = listing.entries.filter(entry => entry.type === 'file').map(entry => entry.name)
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === 'not_found') return
        throw error
      }
      const current = await this.#readManifestOrEmpty(id)
      const chunks = current.chunks.slice()
      let changed = false
      for (const name of names) {
        const match = /^(\d+)\.json$/.exec(name)
        if (match === null) continue
        const n = Number(match[1])
        let parsed: ChunkResult
        try {
          parsed = await this.#readJson(chunkFile(id, n), parseChunkResult)
        } catch {
          continue
        }
        if (parsed.n !== n) continue
        const index = chunks.findIndex(item => item.n === n)
        const previous = index < 0 ? undefined : chunks[index]
        if (previous?.status === 'done') continue
        const row: ChunkState = {
          ...(previous ?? { n, start: parsed.start, end: parsed.end, attempts: 0, frames: [] }),
          n,
          start: parsed.start,
          end: parsed.end,
          status: 'done',
          attempts: previous?.attempts ?? 0,
          frames: previous?.frames ?? [],
        }
        if (index < 0) chunks.push(row)
        else chunks[index] = row
        changed = true
      }
      if (changed) {
        await this.#writeChecked(materialPath(id, 'manifest'), { ...current, chunks, updatedAt: new Date().toISOString() }, parseMaterialManifest)
      }
    })
  }

  /** Writes one captured frame under `.folio/materials/<id>/frames/`. */
  async writeFrame(id: string, name: string, bytes: Buffer): Promise<void> {
    await this.#run(async () => {
      await this.#requireRegistered(id)
      await this.#writeBytes(frameFile(id, name), bytes)
    })
  }

  async #frameNames(id: string): Promise<string[]> {
    try {
      const listing = await this.workspace.list(materialPath(id, 'frames'), { includeHidden: true })
      return listing.entries.filter(entry => entry.type === 'file').map(entry => entry.name)
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === 'not_found') return []
      throw error
    }
  }

  /** Registered materials with a missing artifact are `not_ready`, not `not_found`. Messages carry no disk path. */
  async #readArtifact<T>(id: string, rel: string, parse: (data: unknown, source: string) => T, refuseSymlink = false): Promise<T> {
    return this.#run(async () => {
      await this.#requireRegistered(id)
      if (refuseSymlink) await this.#rejectSymlink(rel)
      return this.#readJson(rel, parse)
    })
  }

  /** Per-material lock plus the in-process queue. The disk is read again inside the lock. */
  async #withManifestLock<T>(id: string, op: () => Promise<T>): Promise<T> {
    return this.#manifestQueue(id, () => this.#run(async () => {
      await this.#requireRegistered(id)
      const dir = path.join(this.workspace.root, ...materialDir(id).split('/'))
      await fs.access(path.dirname(dir), fsConstants.W_OK).catch((error: unknown) => {
        if (isErrno(error, 'ENOENT')) return
        if (isAccessError(error)) throw new MaterialStoreError('read_only', 'material directory is not writable')
        throw error
      })
      const lock = path.join(dir, 'manifest.lock')
      return withFileLock(lock, op)
    }))
  }

  async #mutateManifest(
    id: string,
    expected: (manifest: MaterialManifest) => boolean,
    mutator: (manifest: MaterialManifest) => MaterialManifest,
  ): Promise<{ applied: boolean; manifest: MaterialManifest }> {
    return this.#withManifestLock(id, async () => {
      const current = await this.#readManifestOrEmpty(id)
      if (!expected(current)) return { applied: false, manifest: current }
      const produced = mutator(current)
      if (isThenable(produced)) throw new MaterialStoreError('invalid_params', 'manifest mutator must not return a promise')
      const next = produced ?? current
      if (next.materialId !== id) throw new MaterialStoreError('invalid_path', `manifest is for ${next.materialId}, not ${id}`)
      await this.#writeChecked(materialPath(id, 'manifest'), next, parseMaterialManifest)
      return { applied: true, manifest: next }
    })
  }

  async #readManifestOrEmpty(id: string): Promise<MaterialManifest> {
    try {
      return await this.#readJson(materialPath(id, 'manifest'), parseMaterialManifest)
    } catch (error) {
      if (error instanceof MaterialStoreError && (error.code === 'corrupt' || error.code === 'unsupported')) {
        await fs.access(path.dirname(path.join(this.workspace.root, ...materialDir(id).split('/'))), fsConstants.W_OK).catch((accessError: unknown) => {
          if (isAccessError(accessError)) throw new MaterialStoreError('read_only', 'material directory is not writable')
        })
        if (error.code === 'corrupt') throw new MaterialStoreError('corrupt', `manifest for ${id} is corrupt; call resetManifest to rebuild it`)
      }
      if (!(error instanceof MaterialStoreError) || error.code !== 'not_ready') throw error
      return emptyManifest(id, { id: 'default', hash: 'none' }, new Date().toISOString())
    }
  }

  /** One queue per material, separate from the registry queue. */
  #manifestQueue<T>(id: string, op: () => Promise<T>): Promise<T> {
    return this.#serial(`manifest:${id}`, op)
  }

  /** Serializes transcript edits and corrections for one material. */
  #transcriptQueue<T>(id: string, op: () => Promise<T>): Promise<T> {
    return this.#serial(`transcript:${id}`, op)
  }

  #serial<T>(key: string, op: () => Promise<T>): Promise<T> {
    const queues = this.#serialQueues
    const previous = queues.get(key) ?? Promise.resolve()
    const run = previous.then(op, op)
    const settled: Promise<unknown> = run.then(() => undefined, () => undefined)
    queues.set(key, settled)
    void settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key)
    })
    return run
  }

  async #readJson<T>(rel: string, parse: (data: unknown, source: string) => T): Promise<T> {
    const file = await this.#readRaw(rel, ARTIFACT_MAX_BYTES)
    return this.#parseJson(file.content, rel, parse)
  }

  #parseJson<T>(content: string, rel: string, parse: (data: unknown, source: string) => T): T {
    let data: unknown
    try {
      data = JSON.parse(content)
    } catch {
      throw new MaterialStoreError('corrupt', 'artifact is not valid JSON')
    }
    try {
      return parse(data, rel)
    } catch (error) {
      if (error instanceof MaterialVersionError) throw new MaterialStoreError('unsupported', 'artifact was written by a newer version')
      if (error instanceof MaterialParseError) throw new MaterialStoreError('corrupt', 'artifact does not match the expected schema')
      throw error
    }
  }

  async #readRaw(rel: string, maxBytes: number): Promise<{ content: string }> {
    try {
      return await this.workspace.read(rel, 'utf8', { maxBytes })
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === 'not_found') {
        throw new MaterialStoreError('not_ready', 'artifact has not been written yet')
      }
      if (error instanceof WorkspaceError && (error.code === 'not_a_file' || error.code === 'too_large')) {
        throw new MaterialStoreError(error.code, error.code === 'too_large' ? 'artifact is larger than the read limit' : 'artifact is not a file')
      }
      if (isAccessError(error)) throw new MaterialStoreError('read_only', `cannot read ${rel}`)
      throw error
    }
  }

  async #requireRegistered(id: string): Promise<MaterialRecord> {
    try {
      await this.#load()
    } catch (error) {
      if (isAccessError(error)) throw new MaterialStoreError('read_only', 'materials registry is not readable')
      throw error
    }
    this.#assertWritable()
    const record = this.#registry.materials.find(row => row.id === id)
    if (record === undefined) throw new MaterialStoreError('not_found', `no such material: ${id}`)
    return record
  }

  /** Same checks `register` uses, so `refresh` cannot bless a file that is no longer a video. */
  async #assertVideo(absolute: string, rel: string): Promise<void> {
    const stat = await fs.stat(absolute)
    if (stat.size === 0) throw new MaterialStoreError('not_a_video', `empty file: ${rel}`)
    const header = await readPrefix(absolute, stat.size)
    try {
      sniffContainer(header)
    } catch (error) {
      throw new MaterialStoreError('not_a_video', error instanceof Error ? error.message : `unrecognized video: ${rel}`)
    }
    if (await ffprobePresent() && !(await hasVideoStream(absolute))) {
      throw new MaterialStoreError('not_a_video', `no video stream: ${rel}`)
    }
  }

  /** Parses `value` before touching the disk. A schema failure throws `invalid_params` and writes nothing. */
  async #writeChecked<T>(rel: string, value: T, parse: (data: unknown, source: string) => T, maxBytes?: number): Promise<void> {
    let checked: T
    try {
      checked = parse(value, rel)
    } catch (error) {
      if (error instanceof MaterialVersionError) throw new MaterialStoreError('unsupported', 'artifact version is not supported')
      if (error instanceof MaterialParseError) throw new MaterialStoreError('invalid_params', error.message)
      throw new MaterialStoreError('invalid_params', error instanceof Error ? error.message : 'artifact failed validation')
    }
    await this.#writeJson(rel, checked, maxBytes)
  }

  async #writeJson(rel: string, value: unknown, maxBytes?: number): Promise<void> {
    await this.#rejectSymlink(rel)
    try {
      await this.workspace.write(rel, `${JSON.stringify(value, null, 2)}\n`, { createDirs: true, maxBytes })
    } catch (error) {
      if (isAccessError(error)) throw new MaterialStoreError('read_only', `cannot write ${rel}`)
      throw error
    }
  }

  async #writeBytes(rel: string, bytes: Buffer): Promise<void> {
    await this.#rejectSymlink(rel)
    try {
      await this.workspace.write(rel, bytes.toString('base64'), { encoding: 'base64', createDirs: true })
    } catch (error) {
      if (isAccessError(error)) throw new MaterialStoreError('read_only', `cannot write ${rel}`)
      throw error
    }
  }

  /** Bytes of an existing regular file, or `undefined` when the path is absent. A directory throws. */
  async #readExistingBytes(rel: string): Promise<Buffer | undefined> {
    await this.#rejectSymlink(rel)
    const absolute = path.join(this.workspace.root, ...rel.split('/'))
    const stat = await fs.lstat(absolute).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    })
    if (stat === undefined) return undefined
    if (stat.isSymbolicLink()) throw new MaterialStoreError('invalid_path', `refusing to follow a symlink: ${rel}`)
    if (!stat.isFile()) throw new MaterialStoreError('not_a_file', `not a file: ${rel}`)
    return fs.readFile(absolute)
  }

  /**
   * Every component from `.folio/materials/<id>` down to `rel` must be a real directory or file.
   * A symlink anywhere on that tail is `invalid_path`, so an artifact write cannot escape the material.
   */
  async #rejectSymlink(rel: string): Promise<void> {
    const segments = rel.split('/').filter(segment => segment !== '')
    const marker = segments.indexOf('materials')
    const start = marker < 0 ? 0 : marker
    let cursor = path.join(this.workspace.root, ...segments.slice(0, start))
    for (const segment of segments.slice(start)) {
      cursor = path.join(cursor, segment)
      const stat = await fs.lstat(cursor).catch((error: unknown) => {
        if (isErrno(error, 'ENOENT')) return undefined
        throw error
      })
      if (stat === undefined) return
      if (stat.isSymbolicLink()) throw new MaterialStoreError('invalid_path', `refusing to follow a symlink: ${rel}`)
    }
  }

  /**
   * A directory is renamed into `.folio/materials-trash/` (same filesystem, still inside the lock).
   * A symlink or a plain file is unlinked here. Returns the trash path to delete after the lock.
   */
  async #retireMaterialDir(id: string): Promise<string | undefined> {
    const rel = materialDir(id)
    const absolute = path.join(this.workspace.root, ...rel.split('/'))
    const stat = await fs.lstat(absolute).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    })
    if (stat === undefined) return undefined
    if (stat.isSymbolicLink() || stat.isFile()) {
      await fs.unlink(absolute)
      return undefined
    }
    await this.#rejectSymlink(rel)
    await fs.access(path.dirname(absolute), fsConstants.W_OK)
    const trash = path.join(this.workspace.root, FOLIO_DIR, 'materials-trash')
    await fs.mkdir(trash, { recursive: true })
    const dest = path.join(trash, `${id}-${randomBytes(4).toString('hex')}`)
    await fs.rename(absolute, dest)
    return dest
  }

  // Avoid flooding the shared filesystem queue with every frame at once. Descend
  // serially and keep at most 16 leaf operations outstanding, including on Windows.
  async #removeTrashEntry(absolute: string): Promise<void> {
    const stat = await fs.lstat(absolute).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    })
    if (!stat) return
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      await fs.rm(absolute, { force: true })
      return
    }
    const entries = await fs.readdir(absolute, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory()) await this.#removeTrashEntry(path.join(absolute, entry.name))
    }
    const leaves = entries.filter(entry => !entry.isDirectory())
    for (let i = 0; i < leaves.length; i += 16) {
      await Promise.all(leaves.slice(i, i + 16).map(entry => fs.rm(path.join(absolute, entry.name), { force: true })))
    }
    await fs.rmdir(absolute)
  }

  /** Best-effort removal of one trash entry. A failure is logged; the next sweep retries. */
  async #deleteTrash(absolute: string): Promise<void> {
    await this.#removeTrashEntry(absolute).catch((error: unknown) => {
      process.stderr.write(`folio: failed to remove trash ${path.basename(absolute)}: ${error instanceof Error ? error.message : String(error)}\n`)
    })
  }

  /** Removes whatever a previous process left in `.folio/materials-trash`. Never blocks the caller. */
  #sweepTrash(): void {
    if (this.#trashSwept) return
    this.#trashSwept = true
    const trash = path.join(this.workspace.root, FOLIO_DIR, 'materials-trash')
    void fs.readdir(trash).then(async names => {
      for (const name of names) await this.#deleteTrash(path.join(trash, name))
      await fs.rmdir(trash).catch(() => undefined)
    }).catch(() => undefined)
  }

  async #isStale(record: MaterialRecord): Promise<boolean> {
    try {
      const absolute = await this.workspace.resolveFile(record.path)
      return (await this.#fingerprint(record.path, absolute)) !== record.fingerprint
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String((error as NodeJS.ErrnoException).code) : ''
      if (code === 'EMFILE' || code === 'ENFILE') throw error
      return true
    }
  }

  /** Reuses the last fingerprint while size and mtime are unchanged. */
  async #fingerprint(rel: string, absolute: string): Promise<string> {
    const stat = await fs.stat(absolute)
    const cached = this.#fingerprints.get(rel)
    if (cached !== undefined && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.fingerprint
    const fingerprint = fingerprintFrom(stat, await readPrefix(absolute, stat.size))
    this.#fingerprints.set(rel, { size: stat.size, mtimeMs: stat.mtimeMs, fingerprint })
    return fingerprint
  }

  async #findByPath(registry: MaterialsRegistry, normalized: string, canonical: string): Promise<MaterialRecord | undefined> {
    const direct = registry.materials.find(record => record.path === normalized)
    if (direct !== undefined) return direct
    for (const record of registry.materials) {
      if (normalizeRel(record.path) === normalized) return record
      try {
        const other = await this.workspace.resolveFile(record.path)
        if ((await canonicalPath(other)) === canonical) return record
      } catch {
        // a row whose file is gone cannot be the same file
      }
    }
    return undefined
  }

  async #load(): Promise<MaterialsRegistry> {
    this.#sweepTrash()
    const stamp = await this.#registryStamp()
    if (this.#loaded && !this.#readOnly && sameStamp(this.#stamp, stamp)) return this.#registry
    if (this.#readOnly && sameStamp(this.#stamp, stamp)) return this.#registry
    try {
      return await this.#readRegistryFile()
    } catch (error) {
      if (!(error instanceof MaterialStoreError) || error.code !== 'corrupt') throw error
    }
    const lock = path.join(this.workspace.root, ...REGISTRY_LOCK_FILE.split('/'))
    return withFileLock(lock, async () => {
      try {
        return await this.#readRegistryFile()
      } catch (error) {
        if (error instanceof MaterialStoreError && error.code === 'corrupt') return this.#quarantine(error)
        throw error
      }
    })
  }

  /** `stat` of the registry file, or `undefined` when it does not exist yet. */
  async #registryStamp(known?: { size: number; mtimeMs: number; ctimeMs: number; ino: number }): Promise<RegistryStamp | undefined> {
    try {
      const file = await this.workspace.resolveFile(MATERIALS_REGISTRY_FILE)
      const stat = await fs.stat(file)
      const same = known !== undefined && known.size === stat.size && known.mtimeMs === stat.mtimeMs && known.ctimeMs === stat.ctimeMs && known.ino === stat.ino
      const sha256 = same && this.#stamp !== undefined ? this.#stamp.sha256 : sha256Hex(await fs.readFile(file))
      return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, sha256 }
    } catch (error) {
      if (isAccessError(error)) throw new MaterialStoreError('read_only', 'materials registry is not readable')
      if (error instanceof WorkspaceError && error.code === 'not_found') return undefined
      throw error
    }
  }

  /** Writes the registry. Caller holds the file lock and has just read the latest contents. */
  async #save(registry: MaterialsRegistry): Promise<void> {
    try {
      await this.workspace.write(MATERIALS_REGISTRY_FILE, `${JSON.stringify(registry, null, 2)}\n`, { createDirs: true })
    } catch (error) {
      if (isAccessError(error) || (error instanceof WorkspaceError && error.code === 'read_only')) {
        throw new MaterialStoreError('read_only', 'materials registry is not writable')
      }
      throw error
    }
    this.#registry = registry
    this.#loaded = true
    this.registryError = undefined
    this.#stamp = await this.#registryStamp(this.#stamp)
  }

  /**
   * In-process queue, then the cross-process lock. The change reads the registry from disk
   * (a newer version stays read-only) and returns the registry to write, or nothing when the
   * disk is already correct.
   */
  async #mutateRegistry<T>(change: (registry: MaterialsRegistry) => Promise<{ registry?: MaterialsRegistry; result: T }>): Promise<T> {
    return this.#run(async () => {
      const lock = path.join(this.workspace.root, ...REGISTRY_LOCK_FILE.split('/'))
      try {
        return await withFileLock(lock, async () => {
          const registry = await this.#readRegistryFile()
          this.#assertWritable()
          const outcome = await change(registry)
          if (outcome.registry !== undefined) await this.#save(outcome.registry)
          return outcome.result
        })
      } catch (error) {
        if (error instanceof MaterialStoreError) throw error
        if (isAccessError(error)) throw new MaterialStoreError('read_only', 'materials registry is not writable')
        throw error
      }
    })
  }

  /** Parses the registry file, ignoring the cache. A newer version stays read-only and is not renamed. */
  async #readRegistryFile(): Promise<MaterialsRegistry> {
    this.#loaded = false
    const stamp = await this.#registryStamp()
    if (stamp === undefined) {
      this.#registry = emptyMaterialsRegistry()
      this.#stamp = undefined
      this.#loaded = true
      this.#readOnly = false
      return this.#registry
    }
    let content: string
    try {
      content = (await this.workspace.read(MATERIALS_REGISTRY_FILE)).content
    } catch (error) {
      if (isAccessError(error)) throw new MaterialStoreError('read_only', 'materials registry is not readable')
      throw error
    }
    let data: unknown
    try {
      data = JSON.parse(content)
    } catch (error) {
      throw new MaterialStoreError('corrupt', error instanceof Error ? error.message : 'corrupt materials registry')
    }
    try {
      const parsed = parseMaterialsRegistry(data, MATERIALS_REGISTRY_FILE)
      this.#registry = parsed
      this.#stamp = stamp
      this.#loaded = true
      this.#readOnly = false
      this.registryError = undefined
      return parsed
    } catch (error) {
      if (error instanceof MaterialVersionError) {
        this.#readOnly = true
        this.registryError = `${REGISTRY_NEWER} (version ${error.found}, supported ${error.supported})`
        this.#registry = emptyMaterialsRegistry()
        this.#stamp = stamp
        this.#loaded = true
        return this.#registry
      }
      throw new MaterialStoreError('corrupt', error instanceof Error ? error.message : 'corrupt materials registry')
    }
  }

  /** Renames a corrupt registry aside and replaces it with an empty one. */
  async #quarantine(error: unknown): Promise<MaterialsRegistry> {
    const aside = corruptNameOf(MATERIALS_REGISTRY_FILE)
    try {
      await this.workspace.rename(MATERIALS_REGISTRY_FILE, aside)
    } catch (renameError) {
      if (isAccessError(renameError)) throw new MaterialStoreError('read_only', 'materials registry is corrupt and .folio is not writable')
      throw renameError
    }
    const detail = error instanceof Error ? error.message : 'corrupt materials registry'
    this.#readOnly = false
    this.#registry = emptyMaterialsRegistry()
    await this.#save(this.#registry)
    this.registryError = `corrupt materials registry, kept as ${aside}: ${detail}`
    return this.#registry
  }

  #assertWritable(): void {
    if (this.#readOnly) throw new MaterialStoreError('read_only', this.registryError ?? REGISTRY_NEWER)
  }

  /** Reads of artifacts while the registry is newer than this build. */
  #assertReadable(): void {
    if (this.#readOnly) throw new MaterialStoreError('read_only', this.registryError ?? REGISTRY_NEWER)
  }

  /** True when the real path is inside the real `.folio` directory. */
  async #realInsideWorkbench(real: string): Promise<boolean> {
    return isStrictlyInside(await realWorkbench(this.workspace.root), real)
  }

  #run<T>(op: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(op, op)
    this.#queue = run.then(() => undefined, () => undefined)
    return run
  }
}

function normalizeRel(rel: string): string {
  return rel.replaceAll('\\', '/').normalize('NFC').split('/').filter(segment => segment !== '' && segment !== '.').join('/')
}

/** `sha256` is part of the stamp: size and mtime can both stay put across an external rewrite. */
function sameStamp(cached: RegistryStamp | undefined, disk: RegistryStamp | undefined): boolean {
  if (cached === undefined || disk === undefined) return cached === disk
  return cached.size === disk.size && cached.mtimeMs === disk.mtimeMs && cached.ctimeMs === disk.ctimeMs && cached.ino === disk.ino && cached.sha256 === disk.sha256
}

function isThenable(value: unknown): boolean {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function'
}

function isAccessError(error: unknown): boolean {
  return isErrno(error, 'EACCES', 'EPERM', 'EROFS') || (error instanceof WorkspaceError && error.code === 'read_only')
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      const item = items[index] as T
      results[index] = await fn(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()))
  return results
}

async function realWorkbench(root: string): Promise<string> {
  const lexical = path.join(root, FOLIO_DIR)
  try {
    return await fs.realpath(lexical)
  } catch {
    return lexical
  }
}

async function canonicalPath(absolute: string): Promise<string> {
  return (await fs.realpath(absolute)).normalize('NFC')
}

async function readPrefix(absolute: string, size: number): Promise<Buffer> {
  const handle = await fs.open(absolute, 'r')
  try {
    const prefix = Buffer.alloc(Math.min(64 * 1024, size))
    const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0)
    return prefix.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

function fingerprintFrom(stat: { size: number; mtimeMs: number }, prefix: Buffer): string {
  return materialFingerprint({ size: stat.size, mtimeMs: stat.mtimeMs }, prefix)
}

let ffprobeAvailable: boolean | undefined

async function ffprobePresent(): Promise<boolean> {
  if (ffprobeAvailable !== undefined) return ffprobeAvailable
  ffprobeAvailable = await new Promise<boolean>(resolve => {
    execFile('ffprobe', ['-version'], { timeout: PROBE_TIMEOUT_MS }, error => resolve(error === null))
  })
  return ffprobeAvailable
}

/** True when ffprobe reports at least one video stream. A missing ffprobe is handled by the caller. */
function hasVideoStream(absolute: string): Promise<boolean> {
  return new Promise(resolve => {
    execFile(
      'ffprobe',
      // `--` prevents a leading-dash filename from being read as an option; `-protocol_whitelist file` blocks external refs.
      ['-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'v', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', '--', absolute],
      { timeout: PROBE_TIMEOUT_MS },
      (error, stdout) => {
        resolve(error === null && stdout.split('\n').some(line => line.trim() === 'video'))
      },
    )
  })
}
