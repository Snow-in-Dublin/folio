import { randomUUID, timingSafeEqual } from 'node:crypto'
import { constants as fsConstants, createWriteStream } from 'node:fs'
import type { WriteStream } from 'node:fs'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import type { Readable } from 'node:stream'
import {
  UPLOAD_ALLOWED_EXTENSIONS,
  UPLOAD_DEFAULT_CHUNK_BYTES,
  uploadFileSpecSchema,
} from '@folio/protocol'
import type {
  UploadFileSpec,
  UploadPrepareItem,
  UploadPutResponse,
  UploadStatus,
} from '@folio/protocol'
import { FOLIO_DIR, materialFingerprint } from '@folio/shared'
import type { WorkspaceStamp } from '../gateway.ts'
import type { CommitBarrier } from '../host/index.ts'
import { isFolioInternalSegment } from '../workspace/guard.ts'
import { WorkspaceError, parseRelativePath } from '../workspace/workspace.ts'

export const STAGING_SUBDIR = 'tmp-uploads'
export const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024 * 1024 // 20 GiB
export const DEFAULT_UPLOAD_TTL_MS = 60 * 60 * 1000 // 1 hour
export const DEFAULT_MAX_ACTIVE_UPLOADS = 256
export const DEFAULT_MAX_FILES_PER_BATCH = 200
const FINGERPRINT_PREFIX_BYTES = 64 * 1024
const MAX_TERMINAL_RECORDS = 1024
const CONTENT_RANGE_RE = /^bytes (\d+)-(\d+)\/(\d+)$/
const WINDOWS_FORBIDDEN_NAME_RE = /[<>:"|?*]/
const CONTROL_CHAR_RE = /[\x00-\x1f]/
const ALLOWED_EXTENSIONS = new Set<string>(UPLOAD_ALLOWED_EXTENSIONS)

export type UploadConflictChoice = 'keepBoth' | 'skip'

export type UploadErrorCode =
  | 'invalid_request'
  | 'invalid_path'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'stale_workspace'
  | 'expired'
  | 'cancelled'
  | 'invalid_state'
  | 'too_large'
  | 'range_not_satisfiable'

export type UploadErrorStatus = 400 | 403 | 404 | 409 | 413 | 416

export class UploadError extends Error {
  override readonly name = 'UploadError'
  readonly code: UploadErrorCode
  readonly status: UploadErrorStatus

  constructor(code: UploadErrorCode, message: string, status: UploadErrorStatus) {
    super(message)
    this.code = code
    this.status = status
  }
}

export interface UploadServiceOptions {
  workspaceRoot: string
  /** Largest single file accepted. Default 20 GiB. */
  maxFileBytes?: number
  /** Chunk size advertised by `prepare`. Default 4 MiB. */
  chunkBytes?: number
  /** Maximum chunk size accepted by `receiveChunk`. Defaults to `chunkBytes`. */
  maxChunkBytes?: number
  /** Idle TTL for prepared/receiving uploads. Default 1 hour. */
  uploadTtlMs?: number
  /** Cap on simultaneous non-terminal upload records. Default 256. */
  maxActiveUploads?: number
  /** Cap on files per `prepare` call. Default 200. */
  maxFilesPerBatch?: number
  /** Platform override for case folding and path checks. Defaults to `process.platform`. */
  platform?: NodeJS.Platform
  /** Clock override for testing expiration. Defaults to `Date.now`. */
  now?: () => number
  /** Optional initial active workspace stamp for `receiveChunk` validation. */
  stamp?: WorkspaceStamp
  /** Optional dynamic getter for the currently active workspace stamp. */
  getActiveStamp?: () => WorkspaceStamp
}

export interface PrepareUploadsInput {
  ownerSessionKey: string
  stamp: WorkspaceStamp
  requestId: string
  targetDir: string
  files: readonly UploadFileSpec[]
  choices?: Readonly<Record<string, UploadConflictChoice>>
}

export interface ReceiveChunkInput {
  ownerSessionKey: string
  contentRange: string | undefined
  bodyStream: Readable | AsyncIterable<Uint8Array>
  maxChunkBytes?: number
  stamp?: WorkspaceStamp
}

export interface FinishUploadInput {
  ownerSessionKey: string
  stamp: WorkspaceStamp
  commitBarrier: CommitBarrier
  assertStamp: (stamp: WorkspaceStamp) => void
}

interface UploadRecord {
  readonly uploadId: string
  readonly ownerSessionKey: string
  readonly stamp: WorkspaceStamp
  readonly targetDir: string
  readonly finalName: string
  readonly relativePath: string
  readonly reservationKey: string
  readonly size: number
  readonly stagingPath: string
  nextOffset: number
  state: UploadStatus['state']
  expiresAt: number
  sourceVersion?: string
  reason?: string
  receiving: boolean
  cancelRequested: boolean
  abortController?: AbortController
  abortReason?: UploadError
  activeWritePromise?: Promise<void>
  finishPromise?: Promise<UploadStatus>
}

interface ValidatedFile {
  index: number
  spec: UploadFileSpec
  key: string
  stem: string
  ext: string
}

function isErrno(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && codes.includes(String((error as NodeJS.ErrnoException).code))
}

function sameStamp(a: WorkspaceStamp, b: WorkspaceStamp): boolean {
  return a.workspaceId === b.workspaceId
    && a.workspaceEpoch === b.workspaceEpoch
    && a.backendInstanceId === b.backendInstanceId
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

function nameKey(name: string, platform: NodeJS.Platform): string {
  const normalized = name.normalize('NFC')
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

function splitName(name: string): { stem: string; ext: string } {
  const ext = path.posix.extname(name)
  const stem = ext.length > 0 ? name.slice(0, -ext.length) : name
  return { stem, ext }
}

function joinRel(targetDir: string, name: string): string {
  return targetDir === '' ? name : `${targetDir}/${name}`
}

function toSnapshot(record: UploadRecord): UploadStatus {
  if (record.state === 'published') {
    return {
      uploadId: record.uploadId,
      size: record.size,
      nextOffset: record.nextOffset,
      state: 'published',
      relativePath: record.relativePath,
      sourceVersion: record.sourceVersion ?? '',
    }
  }
  if (record.state === 'cancelled' || record.state === 'expired' || record.state === 'failed') {
    return {
      uploadId: record.uploadId,
      size: record.size,
      nextOffset: record.nextOffset,
      state: record.state,
      reason: record.reason ?? record.state,
    }
  }
  return {
    uploadId: record.uploadId,
    size: record.size,
    nextOffset: record.nextOffset,
    state: record.state,
    expiresAt: record.expiresAt,
  }
}

function isTerminal(state: UploadStatus['state']): boolean {
  return state === 'published' || state === 'cancelled' || state === 'expired' || state === 'failed'
}

function parseContentRange(header: string | undefined): { start: number; end: number; total: number } {
  if (typeof header !== 'string') {
    throw new UploadError('invalid_request', 'missing Content-Range header', 400)
  }
  const match = CONTENT_RANGE_RE.exec(header.trim())
  if (match === null) {
    throw new UploadError('invalid_request', 'invalid Content-Range header', 400)
  }
  const start = Number(match[1])
  const end = Number(match[2])
  const total = Number(match[3])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) {
    throw new UploadError('invalid_request', 'Content-Range values exceed safe integer range', 400)
  }
  return { start, end, total }
}

function makeAbortError(signal: AbortSignal): UploadError {
  const reason = signal.reason
  if (reason instanceof UploadError) return reason
  return new UploadError('cancelled', 'upload cancelled', 409)
}

function nextChunkWithAbort<T>(iterator: AsyncIterator<T>, signal: AbortSignal): Promise<IteratorResult<T>> {
  if (signal.aborted) return Promise.reject(makeAbortError(signal))
  return new Promise<IteratorResult<T>>((resolve, reject) => {
    const onAbort = (): void => {
      reject(makeAbortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    iterator.next().then(
      result => {
        signal.removeEventListener('abort', onAbort)
        resolve(result)
      },
      err => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

async function writeWithBackpressure(stream: WriteStream, chunk: Uint8Array, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw makeAbortError(signal)
  if (stream.write(chunk)) return
  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      stream.off('drain', onDrain)
      stream.off('error', onError)
      stream.off('close', onClose)
      signal.removeEventListener('abort', onAbort)
    }
    const onDrain = (): void => {
      cleanup()
      resolve()
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
    }
    const onClose = (): void => {
      cleanup()
      reject(new UploadError('invalid_state', 'staging write stream closed unexpectedly', 409))
    }
    const onAbort = (): void => {
      cleanup()
      reject(makeAbortError(signal))
    }
    stream.once('drain', onDrain)
    stream.once('error', onError)
    stream.once('close', onClose)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function endWriteStream(stream: WriteStream, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw makeAbortError(signal)
  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      stream.off('finish', onFinish)
      stream.off('error', onError)
      signal.removeEventListener('abort', onAbort)
    }
    const onFinish = (): void => {
      cleanup()
      resolve()
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
    }
    const onAbort = (): void => {
      cleanup()
      reject(makeAbortError(signal))
    }
    stream.once('finish', onFinish)
    stream.once('error', onError)
    signal.addEventListener('abort', onAbort, { once: true })
    stream.end()
  })
}

async function closeStreamQuietly(stream: WriteStream): Promise<void> {
  if (stream.closed) return
  await new Promise<void>(resolve => {
    stream.once('close', () => resolve())
    if (!stream.destroyed) stream.destroy()
  })
}

async function computeSourceVersion(absolutePath: string): Promise<string> {
  const handle = await fs.open(absolutePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
  try {
    const stat = await handle.stat()
    const prefixLen = Math.min(FINGERPRINT_PREFIX_BYTES, stat.size)
    const prefix = Buffer.alloc(prefixLen)
    let readTotal = 0
    while (readTotal < prefixLen) {
      const { bytesRead } = await handle.read(prefix, readTotal, prefixLen - readTotal, readTotal)
      if (bytesRead === 0) break
      readTotal += bytesRead
    }
    return materialFingerprint({ size: stat.size, mtimeMs: stat.mtimeMs }, prefix.subarray(0, readTotal))
  } finally {
    await handle.close()
  }
}

/**
 * Manages chunked streaming uploads into `<workspaceRoot>/.folio/tmp-uploads/`.
 * Staging files are private (`0o700` dir / `0o600` files), never buffered wholly in RAM,
 * and exclusively published outside `.folio/` inside the workspace `CommitBarrier`.
 */
export class UploadService {
  readonly #rawRoot: string
  readonly #maxFileBytes: number
  readonly #chunkBytes: number
  readonly #maxChunkBytes: number
  readonly #uploadTtlMs: number
  readonly #maxActiveUploads: number
  readonly #maxFilesPerBatch: number
  readonly #platform: NodeJS.Platform
  readonly #now: () => number
  readonly #staticStamp: WorkspaceStamp | undefined
  readonly #getActiveStamp: (() => WorkspaceStamp) | undefined

  readonly #uploads = new Map<string, UploadRecord>()
  readonly #reservedKeys = new Map<string, string>()
  readonly #listeners = new Set<(item: UploadStatus) => void>()

  #rootPromise: Promise<string> | undefined
  #disposed = false
  #disposePromise: Promise<void> | undefined

  constructor(options: UploadServiceOptions) {
    this.#rawRoot = path.resolve(options.workspaceRoot)
    this.#maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
    this.#chunkBytes = options.chunkBytes ?? UPLOAD_DEFAULT_CHUNK_BYTES
    this.#maxChunkBytes = options.maxChunkBytes ?? this.#chunkBytes
    this.#uploadTtlMs = options.uploadTtlMs ?? DEFAULT_UPLOAD_TTL_MS
    this.#maxActiveUploads = options.maxActiveUploads ?? DEFAULT_MAX_ACTIVE_UPLOADS
    this.#maxFilesPerBatch = options.maxFilesPerBatch ?? DEFAULT_MAX_FILES_PER_BATCH
    this.#platform = options.platform ?? process.platform
    this.#now = options.now ?? Date.now
    this.#staticStamp = options.stamp
    this.#getActiveStamp = options.getActiveStamp
  }

  get chunkBytes(): number {
    return this.#chunkBytes
  }

  get maxChunkBytes(): number {
    return this.#maxChunkBytes
  }

  /** Subscribes to upload lifecycle and chunk-progress updates. Returns `unsubscribe`. */
  onProgress(listener: (item: UploadStatus) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  /** Removes orphaned `.part` files left in staging from previous runs. */
  async sweepStaging(): Promise<void> {
    const root = await this.#ensureRoot()
    const stagingDir = await this.#existingStagingDir(root)
    if (stagingDir === undefined) return
    const activeFiles = new Set<string>()
    for (const record of this.#uploads.values()) {
      if (!isTerminal(record.state)) activeFiles.add(path.basename(record.stagingPath))
    }
    const entries = await fs.readdir(stagingDir, { withFileTypes: true }).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return []
      throw error
    })
    for (const entry of entries) {
      if (activeFiles.has(entry.name)) continue
      await fs.rm(path.join(stagingDir, entry.name), { recursive: true, force: true })
    }
  }

  /**
   * Validates a target directory and upload batch, detects disk and in-batch conflicts
   * (preserving shared suffixes for `pairId` groups), and allocates private staging files.
   */
  async prepare(input: PrepareUploadsInput): Promise<UploadPrepareItem[]> {
    this.#assertNotDisposed()
    this.#assertActiveStamp(input.stamp)
    if (input.ownerSessionKey === '') {
      throw new UploadError('invalid_request', 'missing owner session key', 400)
    }
    if (input.requestId === '') {
      throw new UploadError('invalid_request', 'missing requestId', 400)
    }
    if (!Array.isArray(input.files)) {
      throw new UploadError('invalid_request', 'files must be an array', 400)
    }
    if (input.files.length > this.#maxFilesPerBatch) {
      throw new UploadError('too_large', `too many files in one batch (max ${this.#maxFilesPerBatch})`, 413)
    }

    this.#expireStale()

    const root = await this.#ensureRoot()
    const { normalizedDir, realDir } = await this.#validateTargetDir(root, input.targetDir)
    const dirEntries = await fs.readdir(realDir)
    const occupiedKeys = new Set<string>(dirEntries.map(entry => nameKey(entry, this.#platform)))
    const dirPrefix = `${normalizedDir}\0`
    for (const key of this.#reservedKeys.keys()) {
      if (key.startsWith(dirPrefix)) occupiedKeys.add(key.slice(dirPrefix.length))
    }

    const choices = input.choices ?? {}
    const results: (UploadPrepareItem | undefined)[] = new Array(input.files.length)
    const validFiles: ValidatedFile[] = []

    for (let i = 0; i < input.files.length; i += 1) {
      const raw = input.files[i]
      const parsed = uploadFileSpecSchema.safeParse(raw)
      if (!parsed.success) {
        const clientId = typeof (raw as { clientId?: unknown } | undefined)?.clientId === 'string'
          ? (raw as { clientId: string }).clientId
          : String(i)
        results[i] = { clientId, state: 'rejected', reason: 'invalid file specification' }
        continue
      }
      const spec = parsed.data
      const rejection = this.#validateFileSpec(spec)
      if (rejection !== undefined) {
        results[i] = { clientId: spec.clientId, state: 'rejected', reason: rejection }
        continue
      }
      const { stem, ext } = splitName(spec.name)
      validFiles.push({
        index: i,
        spec,
        key: nameKey(spec.name, this.#platform),
        stem,
        ext,
      })
    }

    // Group paired items together so conflict checks and `keepBoth` suffixes stay aligned.
    const groups: ValidatedFile[][] = []
    const pairGroups = new Map<string, ValidatedFile[]>()
    for (const file of validFiles) {
      const pairId = file.spec.pairId
      if (pairId !== undefined && pairId !== '') {
        let group = pairGroups.get(pairId)
        if (group === undefined) {
          group = []
          pairGroups.set(pairId, group)
          groups.push(group)
        }
        group.push(file)
      } else {
        groups.push([file])
      }
    }

    interface PlannedAllocation {
      file: ValidatedFile
      finalName: string
      relativePath: string
      reservationKey: string
    }

    const planned: PlannedAllocation[] = []

    for (const group of groups) {
      const activeMembers: ValidatedFile[] = []
      for (const member of group) {
        if (choices[member.spec.clientId] === 'skip') {
          results[member.index] = {
            clientId: member.spec.clientId,
            state: 'skipped',
            reason: 'skipped by user',
          }
        } else {
          activeMembers.push(member)
        }
      }
      if (activeMembers.length === 0) continue

      const seenInGroup = new Set<string>()
      const conflictingMembers = new Set<ValidatedFile>()
      for (const member of activeMembers) {
        if (occupiedKeys.has(member.key) || seenInGroup.has(member.key)) {
          conflictingMembers.add(member)
        }
        seenInGroup.add(member.key)
      }

      if (conflictingMembers.size === 0) {
        for (const member of activeMembers) {
          occupiedKeys.add(member.key)
          planned.push({
            file: member,
            finalName: member.spec.name,
            relativePath: joinRel(normalizedDir, member.spec.name),
            reservationKey: `${dirPrefix}${member.key}`,
          })
        }
        continue
      }

      const assignedNames = this.#assignConflictNames(activeMembers, occupiedKeys)
      const hasKeepBoth = activeMembers.some(member => choices[member.spec.clientId] === 'keepBoth')
      const allConflictsDecided = [...conflictingMembers].every(member => choices[member.spec.clientId] === 'keepBoth')

      if (hasKeepBoth && allConflictsDecided) {
        for (const member of activeMembers) {
          const finalName = assignedNames.get(member.index)!
          const key = nameKey(finalName, this.#platform)
          occupiedKeys.add(key)
          planned.push({
            file: member,
            finalName,
            relativePath: joinRel(normalizedDir, finalName),
            reservationKey: `${dirPrefix}${key}`,
          })
        }
      } else {
        for (const member of activeMembers) {
          const suggestionName = assignedNames.get(member.index)!
          results[member.index] = {
            clientId: member.spec.clientId,
            state: 'conflict',
            relativePath: joinRel(normalizedDir, member.spec.name),
            suggestion: joinRel(normalizedDir, suggestionName),
          }
        }
      }
    }

    if (planned.length > 0) {
      if (this.#activeUploadCount() + planned.length > this.#maxActiveUploads) {
        throw new UploadError('too_large', 'too many active uploads in progress', 413)
      }
      this.#assertNotDisposed()
      this.#assertActiveStamp(input.stamp)
      const stagingDir = await this.#ensureStagingDir(root)
      const created: UploadRecord[] = []
      try {
        const expiresAt = this.#now() + this.#uploadTtlMs
        for (const item of planned) {
          const uploadId = randomUUID()
          const stagingPath = path.join(stagingDir, `${uploadId}.part`)
          const handle = await fs.open(stagingPath, 'wx', 0o600)
          await handle.close()
          const record: UploadRecord = {
            uploadId,
            ownerSessionKey: input.ownerSessionKey,
            stamp: { ...input.stamp },
            targetDir: normalizedDir,
            finalName: item.finalName,
            relativePath: item.relativePath,
            reservationKey: item.reservationKey,
            size: item.file.spec.size,
            stagingPath,
            nextOffset: 0,
            state: 'prepared',
            expiresAt,
            receiving: false,
            cancelRequested: false,
          }
          created.push(record)
          this.#uploads.set(uploadId, record)
          this.#reservedKeys.set(item.reservationKey, uploadId)
          results[item.file.index] = {
            clientId: item.file.spec.clientId,
            state: 'ready',
            uploadId,
            relativePath: item.relativePath,
            chunkBytes: this.#chunkBytes,
            expiresAt,
          }
        }
      } catch (error) {
        for (const record of created) {
          this.#uploads.delete(record.uploadId)
          if (this.#reservedKeys.get(record.reservationKey) === record.uploadId) {
            this.#reservedKeys.delete(record.reservationKey)
          }
          await fs.rm(record.stagingPath, { force: true })
        }
        throw error
      }
      for (const record of created) {
        this.#emit(record)
      }
    }

    this.#pruneTerminalRecords()
    return results as UploadPrepareItem[]
  }

  /**
   * Streams one sequential byte range directly to the private staging file with backpressure.
   * Never buffers the chunk or full file in memory.
   */
  async receiveChunk(uploadId: string, input: ReceiveChunkInput): Promise<UploadPutResponse> {
    const record = this.#requireOwnedRecord(uploadId, input.ownerSessionKey)
    if (this.#disposed) {
      throw new UploadError('stale_workspace', 'upload service has been disposed', 409)
    }
    this.#assertActiveStamp(record.stamp)
    if (input.stamp !== undefined && !sameStamp(input.stamp, record.stamp)) {
      throw new UploadError('stale_workspace', 'workspace binding has changed', 409)
    }
    if (this.#expireIfNeeded(record)) {
      throw new UploadError('expired', 'upload has expired', 409)
    }
    if (record.state === 'cancelled') {
      throw new UploadError('cancelled', 'upload has been cancelled', 409)
    }
    if (record.state === 'expired') {
      throw new UploadError('expired', 'upload has expired', 409)
    }
    if (record.state !== 'prepared' && record.state !== 'receiving') {
      throw new UploadError('invalid_state', `upload cannot receive data in state ${record.state}`, 409)
    }
    if (record.receiving) {
      throw new UploadError('conflict', 'another chunk upload is already in progress', 409)
    }

    const { start, end, total } = parseContentRange(input.contentRange)
    if (total !== record.size || total === 0 || start > end || end >= total) {
      throw new UploadError('range_not_satisfiable', 'Content-Range does not match upload size', 416)
    }
    const chunkLength = end - start + 1
    const maxChunkBytes = input.maxChunkBytes ?? this.#maxChunkBytes
    if (chunkLength > maxChunkBytes) {
      throw new UploadError('too_large', `chunk exceeds maximum size of ${maxChunkBytes} bytes`, 413)
    }
    if (start !== record.nextOffset) {
      throw new UploadError('range_not_satisfiable', `expected range starting at byte ${record.nextOffset}`, 416)
    }

    const stageStat = await fs.lstat(record.stagingPath).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    })
    if (stageStat === undefined || stageStat.isSymbolicLink() || !stageStat.isFile()) {
      throw new UploadError('not_found', 'staging file is unavailable', 404)
    }
    if (stageStat.size !== record.nextOffset) {
      throw new UploadError('conflict', 'staging file offset mismatch', 409)
    }

    const controller = new AbortController()
    record.receiving = true
    record.abortController = controller
    record.abortReason = undefined
    const previousState = record.state
    record.state = 'receiving'

    let writeSettled: (() => void) | undefined
    record.activeWritePromise = new Promise<void>(resolve => {
      writeSettled = resolve
    })

    let stream: WriteStream | undefined
    let streamError: Error | undefined
    let completed = false

    try {
      stream = createWriteStream(record.stagingPath, { flags: 'r+', start, autoClose: true })
      stream.on('error', (err: Error) => {
        streamError = err
      })

      const iterator = input.bodyStream[Symbol.asyncIterator]()
      let bytesWritten = 0
      let done = false

      while (!done) {
        if (controller.signal.aborted) throw makeAbortError(controller.signal)
        const next = await nextChunkWithAbort(iterator, controller.signal)
        if (next.done) {
          done = true
          break
        }
        const chunk = next.value
        if (chunk.byteLength === 0) continue
        if (bytesWritten + chunk.byteLength > chunkLength) {
          void iterator.return?.().catch(() => undefined)
          throw new UploadError('too_large', 'chunk body exceeds declared Content-Range length', 413)
        }
        await writeWithBackpressure(stream, chunk, controller.signal)
        if (streamError !== undefined) throw streamError
        bytesWritten += chunk.byteLength
      }

      if (bytesWritten !== chunkLength) {
        throw new UploadError('invalid_request', 'chunk body is shorter than declared Content-Range length', 400)
      }

      await endWriteStream(stream, controller.signal)
      if (streamError !== undefined) throw streamError
      await closeStreamQuietly(stream)

      if (controller.signal.aborted || record.cancelRequested || this.#disposed) {
        throw record.abortReason ?? new UploadError(this.#disposed ? 'stale_workspace' : 'cancelled', 'upload interrupted', 409)
      }
      this.#assertActiveStamp(record.stamp)

      record.nextOffset = end + 1
      record.expiresAt = this.#now() + this.#uploadTtlMs
      completed = true
      this.#emit(record)
      return {
        uploadId: record.uploadId,
        nextOffset: record.nextOffset,
        complete: record.nextOffset === record.size,
      }
    } catch (error) {
      if (stream !== undefined) await closeStreamQuietly(stream)
      if (record.cancelRequested || this.#disposed) {
        await fs.rm(record.stagingPath, { force: true })
        throw record.abortReason ?? (error instanceof UploadError ? error : new UploadError('cancelled', 'upload cancelled', 409))
      }
      // Restore staging length to the last committed offset so this chunk can be retried cleanly.
      await fs.truncate(record.stagingPath, start).catch(() => undefined)
      if (record.state === 'receiving') {
        record.state = previousState
      }
      throw error
    } finally {
      record.receiving = false
      record.abortController = undefined
      record.activeWritePromise = undefined
      writeSettled?.()
      if (!completed && record.cancelRequested) {
        await fs.rm(record.stagingPath, { force: true })
      }
    }
  }

  /** Returns the current status snapshot for an upload. */
  status(uploadId: string, ownerSessionKey?: string): UploadStatus {
    const record = ownerSessionKey === undefined
      ? this.#requireRecord(uploadId)
      : this.#requireOwnedRecord(uploadId, ownerSessionKey)
    this.#expireIfNeeded(record)
    return toSnapshot(record)
  }

  /**
   * Verifies staging integrity and exclusively publishes the uploaded file inside `commitBarrier`.
   * Idempotent: duplicate calls after `published` return the existing published `UploadStatus`.
   */
  async finish(uploadId: string, input: FinishUploadInput): Promise<UploadStatus> {
    const record = this.#requireOwnedRecord(uploadId, input.ownerSessionKey)

    if (record.state === 'published') {
      input.assertStamp(input.stamp)
      if (!sameStamp(input.stamp, record.stamp)) {
        throw new UploadError('stale_workspace', 'workspace binding has changed', 409)
      }
      return toSnapshot(record)
    }

    if (record.finishPromise !== undefined) {
      input.assertStamp(input.stamp)
      if (!sameStamp(input.stamp, record.stamp)) {
        throw new UploadError('stale_workspace', 'workspace binding has changed', 409)
      }
      return record.finishPromise
    }

    if (this.#disposed) {
      throw new UploadError('stale_workspace', 'upload service has been disposed', 409)
    }
    input.assertStamp(input.stamp)
    if (!sameStamp(input.stamp, record.stamp)) {
      throw new UploadError('stale_workspace', 'workspace binding has changed', 409)
    }
    this.#assertActiveStamp(input.stamp)
    if (this.#expireIfNeeded(record)) {
      throw new UploadError('expired', 'upload has expired', 409)
    }
    if (record.state === 'cancelled') {
      throw new UploadError('cancelled', 'upload has been cancelled', 409)
    }
    if (record.state === 'expired') {
      throw new UploadError('expired', 'upload has expired', 409)
    }
    if (record.state !== 'prepared' && record.state !== 'receiving') {
      throw new UploadError('invalid_state', `upload cannot finish in state ${record.state}`, 409)
    }
    if (record.receiving) {
      throw new UploadError('conflict', 'upload is still receiving a chunk', 409)
    }
    if (record.nextOffset !== record.size) {
      throw new UploadError('invalid_state', 'upload is incomplete', 409)
    }

    record.state = 'verifying'
    this.#emit(record)

    const task = this.#commitFinish(record, input)
    record.finishPromise = task
    try {
      return await task
    } finally {
      record.finishPromise = undefined
    }
  }

  async #commitFinish(record: UploadRecord, input: FinishUploadInput): Promise<UploadStatus> {
    let published = false
    try {
      return await input.commitBarrier.run(async () => {
        if (this.#disposed) {
          throw new UploadError('stale_workspace', 'upload service has been disposed', 409)
        }
        input.assertStamp(input.stamp)
        if (!sameStamp(input.stamp, record.stamp)) {
          throw new UploadError('stale_workspace', 'workspace binding has changed', 409)
        }
        this.#assertActiveStamp(input.stamp)
        if (record.cancelRequested || record.state === 'cancelled') {
          throw new UploadError('cancelled', 'upload has been cancelled', 409)
        }
        if (this.#expireIfNeeded(record)) {
          throw new UploadError('expired', 'upload has expired', 409)
        }

        const root = await this.#ensureRoot()
        const { realDir } = await this.#validateTargetDir(root, record.targetDir)

        const stageStat = await fs.lstat(record.stagingPath).catch((error: unknown) => {
          if (isErrno(error, 'ENOENT')) return undefined
          throw error
        })
        if (stageStat === undefined || stageStat.isSymbolicLink() || !stageStat.isFile()) {
          throw new UploadError('not_found', 'staging file is missing', 404)
        }
        if (stageStat.size !== record.size) {
          throw new UploadError('invalid_state', 'staged file size does not match declared size', 409)
        }

        if (record.cancelRequested || this.#disposed) {
          throw new UploadError(this.#disposed ? 'stale_workspace' : 'cancelled', 'upload aborted before publish', 409)
        }

        record.state = 'publishing'
        this.#emit(record)

        const destPath = path.join(realDir, record.finalName)
        const existingDest = await fs.lstat(destPath).catch((error: unknown) => {
          if (isErrno(error, 'ENOENT')) return undefined
          throw error
        })
        if (existingDest !== undefined) {
          throw new UploadError('conflict', 'destination already exists', 409)
        }

        try {
          await fs.link(record.stagingPath, destPath)
        } catch (error) {
          if (isErrno(error, 'EEXIST')) {
            throw new UploadError('conflict', 'destination already exists', 409)
          }
          if (isErrno(error, 'EXDEV', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP')) {
            try {
              await fs.copyFile(record.stagingPath, destPath, fsConstants.COPYFILE_EXCL)
            } catch (copyError) {
              if (isErrno(copyError, 'EEXIST')) {
                throw new UploadError('conflict', 'destination already exists', 409)
              }
              throw copyError
            }
          } else {
            throw error
          }
        }

        published = true
        if (this.#platform !== 'win32') {
          await fs.chmod(destPath, 0o644).catch(() => undefined)
        }
        const sourceVersion = await computeSourceVersion(destPath)
        await fs.rm(record.stagingPath, { force: true })

        record.state = 'published'
        record.sourceVersion = sourceVersion
        this.#releaseReservation(record)
        this.#emit(record)
        this.#pruneTerminalRecords()
        return toSnapshot(record)
      })
    } catch (error) {
      if (!published) {
        await fs.rm(record.stagingPath, { force: true }).catch(() => undefined)
        this.#releaseReservation(record)
        if (record.state !== 'cancelled' && record.state !== 'expired') {
          record.state = 'failed'
          record.reason = error instanceof Error ? error.message : 'upload failed'
          this.#emit(record)
        }
      }
      throw error
    }
  }

  /** Cancels an in-flight or prepared upload and deletes its staging file. Never deletes published files. */
  async cancel(uploadId: string, ownerSessionKey?: string): Promise<UploadStatus> {
    const record = ownerSessionKey === undefined
      ? this.#requireRecord(uploadId)
      : this.#requireOwnedRecord(uploadId, ownerSessionKey)

    if (record.state === 'published') return toSnapshot(record)
    if (record.state === 'cancelled' || record.state === 'expired' || record.state === 'failed') {
      return toSnapshot(record)
    }

    record.cancelRequested = true
    const abortError = new UploadError('cancelled', 'upload cancelled', 409)
    record.abortReason = abortError
    record.abortController?.abort(abortError)

    if (record.activeWritePromise !== undefined) {
      await record.activeWritePromise.catch(() => undefined)
    }

    if (toSnapshot(record).state !== 'published') {
      record.state = 'cancelled'
      record.reason = 'cancelled by client'
      this.#releaseReservation(record)
      await fs.rm(record.stagingPath, { force: true })
      this.#emit(record)
    }
    return toSnapshot(record)
  }

  /** Aborts all non-published uploads and removes the staging directory. */
  async cleanupAll(): Promise<void> {
    const pendingWrites: Promise<void>[] = []
    const recordsToClean: UploadRecord[] = []
    const abortError = new UploadError('stale_workspace', 'workspace disposed', 409)

    for (const record of this.#uploads.values()) {
      if (isTerminal(record.state)) continue
      record.cancelRequested = true
      record.abortReason = abortError
      record.abortController?.abort(abortError)
      if (record.activeWritePromise !== undefined) pendingWrites.push(record.activeWritePromise)
      recordsToClean.push(record)
    }

    if (pendingWrites.length > 0) {
      await Promise.allSettled(pendingWrites)
    }

    for (const record of recordsToClean) {
      if (record.state === 'published') continue
      record.state = 'cancelled'
      record.reason = 'workspace disposed'
      this.#releaseReservation(record)
      this.#emit(record)
    }

    this.#reservedKeys.clear()

    const root = await this.#ensureRoot().catch(() => undefined)
    if (root === undefined) return
    const stagingDir = await this.#existingStagingDir(root).catch(() => undefined)
    if (stagingDir !== undefined) {
      await fs.rm(stagingDir, { recursive: true, force: true })
    }
  }

  /** Disposes the service on workspace switch or server shutdown. Safe to call multiple times. */
  dispose(): Promise<void> {
    this.#disposed = true
    this.#disposePromise ??= this.cleanupAll()
    return this.#disposePromise
  }

  // ───────────────────────── internals ─────────────────────────

  async #ensureRoot(): Promise<string> {
    this.#rootPromise ??= fs.realpath(this.#rawRoot)
    return this.#rootPromise
  }

  #assertNotDisposed(): void {
    if (this.#disposed) {
      throw new UploadError('stale_workspace', 'upload service has been disposed', 409)
    }
  }

  #assertActiveStamp(stamp: WorkspaceStamp): void {
    const active = this.#getActiveStamp?.() ?? this.#staticStamp
    if (active !== undefined && !sameStamp(stamp, active)) {
      throw new UploadError('stale_workspace', 'workspace binding has changed', 409)
    }
  }

  #requireRecord(uploadId: string): UploadRecord {
    const record = this.#uploads.get(uploadId)
    if (record === undefined) {
      throw new UploadError('not_found', 'upload not found', 404)
    }
    return record
  }

  #requireOwnedRecord(uploadId: string, ownerSessionKey: string): UploadRecord {
    const record = this.#requireRecord(uploadId)
    if (ownerSessionKey === '' || !safeEqual(record.ownerSessionKey, ownerSessionKey)) {
      throw new UploadError('forbidden', 'upload does not belong to this session', 403)
    }
    return record
  }

  #releaseReservation(record: UploadRecord): void {
    if (this.#reservedKeys.get(record.reservationKey) === record.uploadId) {
      this.#reservedKeys.delete(record.reservationKey)
    }
  }

  #expireIfNeeded(record: UploadRecord): boolean {
    if (isTerminal(record.state) || record.state === 'verifying' || record.state === 'publishing') {
      return false
    }
    if (this.#now() < record.expiresAt) return false
    record.cancelRequested = true
    const abortError = new UploadError('expired', 'upload expired', 409)
    record.abortReason = abortError
    record.abortController?.abort(abortError)
    record.state = 'expired'
    record.reason = 'upload expired'
    this.#releaseReservation(record)
    void fs.rm(record.stagingPath, { force: true }).catch(() => undefined)
    this.#emit(record)
    return true
  }

  #expireStale(): void {
    for (const record of this.#uploads.values()) {
      this.#expireIfNeeded(record)
    }
  }

  #activeUploadCount(): number {
    let count = 0
    for (const record of this.#uploads.values()) {
      if (!isTerminal(record.state)) count += 1
    }
    return count
  }

  #pruneTerminalRecords(): void {
    let terminalCount = 0
    for (const record of this.#uploads.values()) {
      if (isTerminal(record.state)) terminalCount += 1
    }
    if (terminalCount <= MAX_TERMINAL_RECORDS) return
    let toRemove = terminalCount - MAX_TERMINAL_RECORDS
    for (const [id, record] of this.#uploads) {
      if (toRemove <= 0) break
      if (!isTerminal(record.state)) continue
      this.#uploads.delete(id)
      toRemove -= 1
    }
  }

  #emit(record: UploadRecord): void {
    const snapshot = toSnapshot(record)
    for (const listener of this.#listeners) {
      try {
        listener(snapshot)
      } catch {
        // Isolate broken listeners so upload progress continues.
      }
    }
  }

  #validateFileSpec(spec: UploadFileSpec): string | undefined {
    const { name, size } = spec
    if (name.length === 0 || name.length > 255) return 'invalid file name length'
    if (this.#platform !== 'win32' && Buffer.byteLength(name, 'utf8') > 255) return 'file name too long'
    if (name.includes('/') || name.includes('\\') || CONTROL_CHAR_RE.test(name)) {
      return 'file name contains disallowed characters'
    }
    if (this.#platform === 'win32' && WINDOWS_FORBIDDEN_NAME_RE.test(name)) {
      return 'file name contains disallowed characters'
    }
    if (name === '.' || name === '..' || name.startsWith('.')) {
      return 'hidden files and dot entries are not allowed'
    }
    if (isFolioInternalSegment(name, this.#platform)) {
      return '.folio entries are not allowed'
    }
    const ext = path.posix.extname(name).toLowerCase()
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      return `disallowed file extension: ${ext || '(none)'}`
    }
    if (!Number.isSafeInteger(size) || size < 0) {
      return 'invalid file size'
    }
    if (size > this.#maxFileBytes) {
      return `file exceeds maximum size of ${this.#maxFileBytes} bytes`
    }
    return undefined
  }

  #assignConflictNames(members: readonly ValidatedFile[], occupiedKeys: ReadonlySet<string>): Map<number, string> {
    const names = new Map<number, string>()
    // Fast path: when all members map to distinct normalized keys, give the whole pair a shared suffix.
    const uniqueKeys = new Set(members.map(m => m.key))
    if (uniqueKeys.size === members.length) {
      for (let n = 1; n <= 10_000; n += 1) {
        const candidateKeys = new Set<string>()
        let ok = true
        for (const member of members) {
          const key = nameKey(`${member.stem} (${n})${member.ext}`, this.#platform)
          if (occupiedKeys.has(key) || candidateKeys.has(key)) {
            ok = false
            break
          }
          candidateKeys.add(key)
        }
        if (ok) {
          for (const member of members) {
            names.set(member.index, `${member.stem} (${n})${member.ext}`)
          }
          return names
        }
      }
    }
    // Fallback for duplicate normalized names within the same group: assign distinct per-member suffixes.
    const reserved = new Set(occupiedKeys)
    for (const member of members) {
      let picked: string | undefined
      if (!reserved.has(member.key)) {
        picked = member.spec.name
        reserved.add(member.key)
      } else {
        for (let n = 1; n <= 10_000; n += 1) {
          const candidate = `${member.stem} (${n})${member.ext}`
          const key = nameKey(candidate, this.#platform)
          if (!reserved.has(key)) {
            picked = candidate
            reserved.add(key)
            break
          }
        }
      }
      if (picked === undefined) {
        throw new UploadError('conflict', `unable to allocate unique name for ${member.spec.name}`, 409)
      }
      names.set(member.index, picked)
    }
    return names
  }

  async #validateTargetDir(root: string, targetDir: string): Promise<{ normalizedDir: string; realDir: string }> {
    if (typeof targetDir !== 'string') {
      throw new UploadError('invalid_path', 'invalid target directory', 400)
    }
    let segments: string[]
    try {
      segments = parseRelativePath(targetDir, this.#platform)
    } catch (error) {
      if (error instanceof WorkspaceError) {
        throw new UploadError('invalid_path', 'invalid target directory', 400)
      }
      throw error
    }

    for (const seg of segments) {
      if (isFolioInternalSegment(seg, this.#platform)) {
        throw new UploadError('forbidden', 'cannot upload into .folio', 403)
      }
      if (seg.startsWith('.')) {
        throw new UploadError('forbidden', 'cannot upload into hidden directories', 403)
      }
    }

    let cursor = root
    for (const seg of segments) {
      cursor = path.join(cursor, seg)
      const stat = await fs.lstat(cursor).catch((error: unknown) => {
        if (isErrno(error, 'ENOENT')) {
          throw new UploadError('not_found', 'target directory does not exist', 404)
        }
        if (isErrno(error, 'ENOTDIR')) {
          throw new UploadError('invalid_path', 'target path is not a directory', 400)
        }
        throw error
      })
      if (stat.isSymbolicLink()) {
        throw new UploadError('forbidden', 'symlink target directories are not allowed', 403)
      }
      if (!stat.isDirectory()) {
        throw new UploadError('invalid_path', 'target path is not a directory', 400)
      }
    }

    const realDir = await fs.realpath(cursor).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) {
        throw new UploadError('not_found', 'target directory does not exist', 404)
      }
      throw error
    })
    if (!isInside(root, realDir)) {
      throw new UploadError('forbidden', 'target directory escapes workspace', 403)
    }

    const workbenchDir = path.join(root, FOLIO_DIR)
    const realWorkbench = await fs.realpath(workbenchDir).catch(() => workbenchDir)
    if (isInside(realWorkbench, realDir)) {
      throw new UploadError('forbidden', 'cannot upload into .folio', 403)
    }

    return { normalizedDir: segments.join('/'), realDir }
  }

  async #existingStagingDir(root: string): Promise<string | undefined> {
    const workbenchPath = path.join(root, FOLIO_DIR)
    const wbStat = await fs.lstat(workbenchPath).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    })
    if (wbStat === undefined) return undefined
    if (wbStat.isSymbolicLink() || !wbStat.isDirectory()) {
      throw new UploadError('forbidden', '.folio must be a regular directory', 403)
    }

    const stagingPath = path.join(workbenchPath, STAGING_SUBDIR)
    const stStat = await fs.lstat(stagingPath).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    })
    if (stStat === undefined) return undefined
    if (stStat.isSymbolicLink() || !stStat.isDirectory()) {
      throw new UploadError('forbidden', 'upload staging directory must be a regular directory', 403)
    }

    const realStaging = await fs.realpath(stagingPath)
    if (!isInside(root, realStaging)) {
      throw new UploadError('forbidden', 'upload staging directory escapes workspace', 403)
    }
    return realStaging
  }

  async #ensureStagingDir(root: string): Promise<string> {
    const workbenchPath = path.join(root, FOLIO_DIR)
    let wbStat = await fs.lstat(workbenchPath).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    })
    if (wbStat === undefined) {
      await fs.mkdir(workbenchPath, { recursive: true, mode: 0o700 })
      wbStat = await fs.lstat(workbenchPath)
    }
    if (wbStat.isSymbolicLink() || !wbStat.isDirectory()) {
      throw new UploadError('forbidden', '.folio must be a regular directory', 403)
    }

    const stagingPath = path.join(workbenchPath, STAGING_SUBDIR)
    let stStat = await fs.lstat(stagingPath).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    })
    if (stStat === undefined) {
      await fs.mkdir(stagingPath, { mode: 0o700 })
      stStat = await fs.lstat(stagingPath)
    }
    if (stStat.isSymbolicLink() || !stStat.isDirectory()) {
      throw new UploadError('forbidden', 'upload staging directory must be a regular directory', 403)
    }
    if (this.#platform !== 'win32') {
      await fs.chmod(stagingPath, 0o700)
    }

    const realStaging = await fs.realpath(stagingPath)
    if (!isInside(root, realStaging)) {
      throw new UploadError('forbidden', 'upload staging directory escapes workspace', 403)
    }
    return realStaging
  }
}
