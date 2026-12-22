import { randomBytes } from 'node:crypto'
import { constants, watch as fsWatch } from 'node:fs'
import type { FSWatcher, Stats } from 'node:fs'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { FOLIO_DIR, isVideoPath } from '@folio/shared'
import type { FsChange, FsConflictData, FsEntry, FsFile, FsWatchStatusMessage, FsWriteResult } from '../gateway.ts'
import { finishTrashRestore, listTrashEntries, readTrashEntry, removeTrashEntries, softDeleteToTrash } from './trash.ts'
import type { TrashEntry } from './trash.ts'

export type { TrashEntry }

export type WorkspaceErrorCode =
  | 'invalid_path'
  | 'outside_workspace'
  | 'not_found'
  | 'exists'
  | 'not_a_file'
  | 'not_a_directory'
  | 'not_empty'
  | 'too_large'
  | 'conflict'
  | 'read_only'
  | 'unsupported'
  | 'stale_workspace'

export class WorkspaceError extends Error {
  override readonly name = 'WorkspaceError'
  readonly code: WorkspaceErrorCode
  readonly data?: unknown
  constructor(code: WorkspaceErrorCode, message: string, data?: unknown) {
    super(message)
    this.code = code
    this.data = data
  }
}

export interface WorkspaceLimits {
  /** Largest file `read` returns. Default 8 MiB. */
  maxReadBytes: number
  /** Largest payload `write` accepts. Default 16 MiB. */
  maxWriteBytes: number
  /** Most entries a `list` returns before it reports `truncated`. Default 5000. */
  maxListEntries: number
}

export const DEFAULT_WORKSPACE_LIMITS: WorkspaceLimits = {
  maxReadBytes: 8 * 1024 * 1024,
  maxWriteBytes: 16 * 1024 * 1024,
  maxListEntries: 5000,
}

const MAX_PATH_LENGTH = 4096
const MAX_SEGMENT_LENGTH = 255
const TEMP_PREFIX = '.folio-tmp-'
/** Never reported by the watcher: git internals and our own atomic-write temp files. */
const IGNORED_WATCH_PATH = /(^|\/)(\.git(\/|$)|\.folio-tmp-)/
/** Pipeline output. `.folio/presets` and `settings.yml` are still reported. */
/** Lock files include `.lock.<pid>.<random>` temps and `.lock.reclaim.*` sidecars, so the prefix covers all of them. */
const IGNORED_WATCH_PREFIXES = ['.folio/materials.json.lock', '.folio/materials/', '.folio/trash', '.folio/materials-trash']
const IGNORED_WATCH_EXACT = new Set(['.folio/materials.json'])

/**
 * Turns an API path into segments, or throws `invalid_path`.
 *
 * API paths are workspace-relative and use `/`. These are rejected outright, not
 * "fixed up": absolute paths, drive letters, backslashes (a separator on Windows),
 * NUL, and every `..` segment (even one that would stay inside).
 *
 * Segment length obeys platform filesystem limits:
 *  - Windows (`win32`): 255 UTF-16 code units (`segment.length <= 255`).
 *  - POSIX (`linux`/`darwin`): 255 UTF-8 bytes (`Buffer.byteLength(segment, 'utf8') <= 255`).
 */
export function parseRelativePath(input: string, platform: NodeJS.Platform = process.platform): string[] {
  const bad = (why: string): never => {
    throw new WorkspaceError('invalid_path', `invalid path (${why}): ${JSON.stringify(input.slice(0, 200))}`)
  }
  if (typeof input !== 'string') return bad('not a string')
  if (input.length > MAX_PATH_LENGTH || (platform !== 'win32' && Buffer.byteLength(input, 'utf8') > MAX_PATH_LENGTH)) return bad('too long')
  if (input.includes('\0')) return bad('NUL byte')
  if (input.includes('\\')) return bad('backslash')
  if (input.startsWith('/')) return bad('absolute')
  if (/^[A-Za-z]:/.test(input)) return bad('drive letter')
  const segments = input.split('/').filter(s => s !== '' && s !== '.')
  for (const segment of segments) {
    if (segment === '..') return bad('parent directory segment')
    if (segment.length > MAX_SEGMENT_LENGTH) return bad('name too long')
    if (platform === 'win32') {
      if (segment.includes(':')) return bad('colon in segment')
      if (/[. ]$/.test(segment)) return bad('trailing dot or space')
      const base = segment.split('.')[0]?.toUpperCase() ?? ''
      if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(base)) return bad('reserved Windows device name')
    } else if (Buffer.byteLength(segment, 'utf8') > MAX_SEGMENT_LENGTH) {
      return bad('name too long')
    }
  }
  return segments
}

const isErrno = (error: unknown, ...codes: string[]): boolean =>
  error instanceof Error && 'code' in error && codes.includes(String((error as NodeJS.ErrnoException).code))

/**
 * On Windows, replacing an existing file via `fs.rename` right after `handle.close()` can fail
 * transiently with `EPERM`/`EACCES`/`EBUSY` while antivirus or directory watchers briefly inspect
 * the newly closed file. Retry a few short times before surfacing the underlying error.
 */
async function renameReplacing(from: string, to: string): Promise<void> {
  if (process.platform !== 'win32') {
    await fs.rename(from, to)
    return
  }
  const delays = [15, 30, 60, 120]
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to)
      return
    } catch (error) {
      const delayMs = delays[attempt]
      if (delayMs === undefined || !isErrno(error, 'EPERM', 'EACCES', 'EBUSY')) throw error
      await new Promise(resolve => setTimeout(resolve, delayMs))
    }
  }
}

/** Gateway hooks are optional for in-process callers. Commit admission is synchronous. */
export interface WorkspaceMutation {
  check(): void
  authorize(): Promise<void>
  commit<T>(fn: () => Promise<T>): Promise<T>
}

interface CreateOptions {
  encoding?: 'utf8' | 'base64'
  createDirs?: boolean
  maxBytes?: number
  mutation?: WorkspaceMutation
}

interface WriteOptions extends CreateOptions {
  expectedMtimeMs?: number
}

type WatchStatus = Pick<Extract<FsWatchStatusMessage, { watching: true }>, 'watching' | 'reason'>
  | Pick<Extract<FsWatchStatusMessage, { watching: false }>, 'watching' | 'reason'>

// Folding conservatively also serializes distinct case variants on sensitive volumes.
const writeKey = (target: string): string => target.normalize('NFC').toUpperCase()
const writeTails = new Map<string, Promise<void>>()

async function enqueueWrite<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (writeTails.get(key) ?? Promise.resolve()).then(fn)
  const tail = run.then(() => undefined, () => undefined)
  writeTails.set(key, tail)
  try {
    return await run
  } finally {
    if (writeTails.get(key) === tail) writeTails.delete(key)
  }
}

const commit = <T>(mutation: WorkspaceMutation | undefined, fn: () => Promise<T>): Promise<T> =>
  mutation === undefined ? fn() : mutation.commit(fn)

const statIfPresent = (target: string): Promise<Stats | undefined> => fs.stat(target).catch((error: unknown) => {
  if (isErrno(error, 'ENOENT')) return undefined
  throw error
})

function sameVersion(a: Stats | undefined, b: Stats | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
}

/** The file or directory a path resolves to, with every symlink on the way resolved. */
interface Resolved {
  /** Real absolute path to operate on (for a missing target: real ancestor + the missing rest). */
  target: string
  exists: boolean
}

/**
 * The workspace folder: file access confined to one root.
 *
 * Containment rules, for every operation:
 *  - API paths are validated lexically (`parseRelativePath`);
 *  - then resolved with `realpath`, and the real path must lie inside the real root.
 *    So a symlink that points out of the workspace cannot be read, written through,
 *    listed, or used as a parent directory. For a target that does not exist yet, the
 *    deepest existing ancestor is checked instead. A dangling symlink is refused
 *    because where it leads cannot be verified;
 *  - operations on an entry itself (`delete`, `rename` source) do not follow the last
 *    path component, so a link can be removed or moved without touching its target.
 *
 * Known limit: a check and the following operation are separate syscalls, so a process
 * that can write inside the workspace could swap a directory for a symlink in between.
 */
export class Workspace {
  readonly #limits: WorkspaceLimits
  #watcher: FSWatcher | undefined
  #pending = new Set<string>()
  #flushTimer: NodeJS.Timeout | undefined
  #retryTimer: NodeJS.Timeout | undefined
  #retryDelay = 100
  #closed = false
  readonly #listeners = new Set<{ changes: (changes: FsChange[]) => void; status?: (status: WatchStatus) => void }>()

  /** Canonical (real) absolute path of the workspace root. */
  readonly root: string

  private constructor(root: string, limits: WorkspaceLimits) {
    this.root = root
    this.#limits = limits
  }

  /** Opens an existing directory as the workspace. */
  static async open(root: string, limits: Partial<WorkspaceLimits> = {}): Promise<Workspace> {
    let real: string
    try {
      real = await fs.realpath(path.resolve(root))
    } catch (error) {
      if (isErrno(error, 'ENOENT')) throw new WorkspaceError('not_found', `workspace folder does not exist: ${root}`)
      throw error
    }
    if (!(await fs.stat(real)).isDirectory()) throw new WorkspaceError('not_a_directory', `workspace is not a folder: ${root}`)
    return new Workspace(real, { ...DEFAULT_WORKSPACE_LIMITS, ...limits })
  }

  get name(): string {
    return path.basename(this.root)
  }

  // ───────────────────────── path resolution ─────────────────────────

  #inside(real: string): boolean {
    const relative = path.relative(this.root, real)
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  }

  #assertInside(real: string, rel: string): void {
    if (!this.#inside(real)) throw new WorkspaceError('outside_workspace', `path leaves the workspace: ${rel || '.'}`)
  }

  /** Resolves following all symlinks. The result (or the deepest existing ancestor) is checked to be inside. */
  async #resolve(segments: string[]): Promise<Resolved> {
    const rel = segments.join('/')
    const lexical = path.join(this.root, ...segments)
    // realpath reports ENOENT when a parent is not searchable. lstat tells the two apart.
    const listed = await fs.lstat(lexical).catch((error: unknown) => {
      if (isErrno(error, 'EACCES', 'EPERM', 'EROFS')) throw new WorkspaceError('read_only', `cannot read ${rel}`)
      if (isErrno(error, 'ENOENT', 'ENOTDIR')) return undefined
      throw error
    })
    try {
      const real = await fs.realpath(lexical)
      this.#assertInside(real, rel)
      return { target: real, exists: true }
    } catch (error) {
      if (error instanceof WorkspaceError) throw error
      if (isErrno(error, 'ENOTDIR')) throw new WorkspaceError('not_a_directory', `a parent is not a directory: ${rel}`)
      if (isErrno(error, 'EACCES', 'EPERM', 'EROFS')) throw new WorkspaceError('read_only', `cannot read ${rel}`)
      if (!isErrno(error, 'ENOENT')) throw error
    }
    // Missing. A dangling symlink also lands here: refuse it, we cannot tell where it points.
    if (listed?.isSymbolicLink()) throw new WorkspaceError('outside_workspace', `dangling symlink: ${rel}`)
    for (let keep = segments.length - 1; keep >= 0; keep--) {
      const ancestor = path.join(this.root, ...segments.slice(0, keep))
      let realAncestor: string
      try {
        realAncestor = await fs.realpath(ancestor)
      } catch (error) {
        if (isErrno(error, 'ENOENT')) {
          const entry = await fs.lstat(ancestor).catch((statError: unknown) => {
            if (isErrno(statError, 'ENOENT')) return undefined
            throw statError
          })
          if (entry?.isSymbolicLink()) throw new WorkspaceError('outside_workspace', `dangling parent symlink: ${rel}`)
          continue
        }
        if (isErrno(error, 'ENOTDIR')) throw new WorkspaceError('not_a_directory', `a parent is not a directory: ${rel}`)
        if (isErrno(error, 'EACCES', 'EPERM', 'EROFS')) throw new WorkspaceError('read_only', `cannot read ${rel}`)
        throw error
      }
      this.#assertInside(realAncestor, rel)
      if (!(await fs.stat(realAncestor)).isDirectory()) throw new WorkspaceError('not_a_directory', `a parent is not a directory: ${rel}`)
      return { target: path.join(realAncestor, ...segments.slice(keep)), exists: false }
    }
    throw new WorkspaceError('not_found', `workspace root is gone: ${this.root}`)
  }

  /** Resolves an entry without following its last component: parents are resolved, the entry is `lstat`ed. */
  async #resolveEntry(segments: string[]): Promise<Resolved & { stat: Stats | undefined }> {
    const parent = await this.#resolve(segments.slice(0, -1))
    if (!parent.exists) throw new WorkspaceError('not_found', `no such folder: ${segments.slice(0, -1).join('/')}`)
    if (!(await fs.stat(parent.target)).isDirectory()) throw new WorkspaceError('not_a_directory', `not a folder: ${segments.slice(0, -1).join('/')}`)
    const target = path.join(parent.target, segments.at(-1) ?? '')
    const stat = await fs.lstat(target).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    })
    return { target, exists: stat !== undefined, stat }
  }

  #relativeOf(real: string): string {
    return path.relative(this.root, real).split(path.sep).join('/')
  }

  // ───────────────────────── operations ─────────────────────────

  /** Lists a directory (non-recursive by default). Directories first, then by name. */
  async list(
    rel = '',
    options: { recursive?: boolean; includeHidden?: boolean; kind?: 'video'; offset?: number; limit?: number } = {},
  ): Promise<{ entries: FsEntry[]; truncated: boolean; total?: number; nextOffset?: number }> {
    const segments = parseRelativePath(rel)
    const dir = await this.#resolve(segments)
    if (!dir.exists) throw new WorkspaceError('not_found', `no such folder: ${rel}`)
    if (!(await fs.stat(dir.target)).isDirectory()) throw new WorkspaceError('not_a_directory', `not a folder: ${rel}`)

    const pagedOrFiltered = options.kind !== undefined || options.offset !== undefined || options.limit !== undefined
    if (!pagedOrFiltered) {
      const entries: FsEntry[] = []
      let truncated = false
      const queue: string[] = [dir.target]
      while (queue.length > 0 && !truncated) {
        const current = queue.shift() as string
        const children = await fs.readdir(current, { withFileTypes: true })
        const batch: FsEntry[] = []
        for (const child of children) {
          if (options.includeHidden !== true && child.name.startsWith('.')) continue
          if (child.name.startsWith(TEMP_PREFIX)) continue
          const full = path.join(current, child.name)
          const stat = await fs.lstat(full).catch(() => undefined)
          if (stat === undefined) continue // vanished
          const type = child.isSymbolicLink() ? 'symlink' : child.isDirectory() ? 'dir' : child.isFile() ? 'file' : 'other'
          batch.push({ name: child.name, path: this.#relativeOf(full), type, size: stat.size, mtimeMs: stat.mtimeMs })
        }
        batch.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name, undefined, { numeric: true }))
        for (const entry of batch) {
          if (entries.length >= this.#limits.maxListEntries) {
            truncated = true
            break
          }
          entries.push(entry)
          // never descend into symlinks: they may lead anywhere
          if (options.recursive === true && entry.type === 'dir') queue.push(path.join(this.root, entry.path))
        }
      }
      return { entries, truncated }
    }

    const MAX_SCAN = Math.max(this.#limits.maxListEntries * 40, 200_000)
    const matched: FsEntry[] = []
    let scanned = 0
    let scanCapped = false
    const queue: string[] = [dir.target]
    while (queue.length > 0 && !scanCapped) {
      const current = queue.shift() as string
      const children = await fs.readdir(current, { withFileTypes: true })
      const batch: FsEntry[] = []
      for (const child of children) {
        if (options.includeHidden !== true && child.name.startsWith('.')) continue
        if (child.name.startsWith(TEMP_PREFIX)) continue
        const full = path.join(current, child.name)
        const stat = await fs.lstat(full).catch(() => undefined)
        if (stat === undefined) continue
        const type = child.isSymbolicLink() ? 'symlink' : child.isDirectory() ? 'dir' : child.isFile() ? 'file' : 'other'
        batch.push({ name: child.name, path: this.#relativeOf(full), type, size: stat.size, mtimeMs: stat.mtimeMs })
      }
      batch.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name, undefined, { numeric: true }))
      for (const entry of batch) {
        scanned += 1
        if (scanned > MAX_SCAN) {
          scanCapped = true
          break
        }
        if (options.recursive === true && entry.type === 'dir') queue.push(path.join(this.root, entry.path))
        if (options.kind === 'video') {
          if (entry.type === 'file' && isVideoPath(entry.path)) matched.push(entry)
        } else {
          matched.push(entry)
        }
      }
    }
    if (options.kind === 'video') {
      matched.sort((a, b) => a.path.localeCompare(b.path, 'zh-Hans-CN', { numeric: true }))
    }
    const offset = options.offset ?? 0
    const limit = Math.min(options.limit ?? this.#limits.maxListEntries, this.#limits.maxListEntries)
    const entries = matched.slice(offset, offset + limit)
    const hasMore = offset + entries.length < matched.length
    return {
      entries,
      truncated: hasMore || scanCapped,
      total: matched.length,
      ...(hasMore ? { nextOffset: offset + entries.length } : {}),
    }
  }

  /** Absolute path of an existing file inside the workspace. Same containment checks as `read`. */
  async resolveFile(rel: string): Promise<string> {
    const segments = parseRelativePath(rel)
    const file = await this.#resolve(segments)
    if (!file.exists) throw new WorkspaceError('not_found', `no such file: ${rel}`)
    if (!(await fs.stat(file.target)).isFile()) throw new WorkspaceError('not_a_file', `not a file: ${rel}`)
    return file.target
  }

  /**
   * Reads one file. `maxBytes` overrides the workspace limit for this call only;
   * the browser `fs/read` path does not pass it, so it stays at 8 MiB.
   */
  async read(rel: string, encoding: 'utf8' | 'base64' = 'utf8', options: { maxBytes?: number } = {}): Promise<FsFile> {
    const segments = parseRelativePath(rel)
    const file = await this.#resolve(segments)
    const latest = await this.#snapshot(file.target, rel, encoding, options.maxBytes ?? this.#limits.maxReadBytes)
    if (latest.state === 'missing') throw new WorkspaceError('not_found', `no such file: ${rel}`)
    if (latest.content === undefined) {
      throw new WorkspaceError('too_large', `file exceeds the read limit: ${rel}`)
    }
    const { state: _, ...snapshot } = latest
    return { path: segments.join('/'), ...snapshot }
  }

  async #snapshot(target: string, rel: string, encoding: 'utf8' | 'base64', maxBytes: number, conflict = false): Promise<FsConflictData['latest']> {
    // O_NONBLOCK avoids hanging on FIFOs before we can verify the opened entry's type.
    // Do not follow a final symlink swapped in after resolution.
    const handle = await fs.open(target, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined
      if (isErrno(error, 'EACCES', 'EPERM')) throw new WorkspaceError('read_only', `cannot read ${rel}`)
      throw error
    })
    if (handle === undefined) return { state: 'missing' }
    try {
      const before = await handle.stat()
      if (!before.isFile()) throw new WorkspaceError('not_a_file', `not a file: ${rel}`)
      if (before.size > maxBytes) return { state: 'file', size: before.size, mtimeMs: before.mtimeMs }
      const buffer = Buffer.allocUnsafe(before.size)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      const after = await handle.stat()
      const metadata = { state: 'file' as const, size: after.size, mtimeMs: after.mtimeMs }
      if (offset !== buffer.length || !sameVersion(before, after)) {
        if (conflict) return metadata
        const data: FsConflictData = { kind: 'file_version', path: rel, latest: metadata }
        throw new WorkspaceError('conflict', `file changed while reading: ${rel}`, data)
      }
      return { ...metadata, encoding, content: buffer.toString(encoding) }
    } finally {
      await handle.close()
    }
  }

  async #versionConflict(segments: string[], encoding: 'utf8' | 'base64', observed?: Stats): Promise<never> {
    const rel = segments.join('/')
    const current = await this.#resolve(segments)
    let latest: FsConflictData['latest']
    try {
      latest = await this.#snapshot(current.target, rel, encoding, this.#limits.maxReadBytes, true)
    } catch (error) {
      if (!(error instanceof WorkspaceError && error.code === 'read_only' && observed?.isFile())) throw error
      latest = { state: 'file', size: observed.size, mtimeMs: observed.mtimeMs }
    }
    const data: FsConflictData = { kind: 'file_version', path: rel, latest }
    throw new WorkspaceError('conflict', `file changed on disk: ${rel}`, data)
  }

  #payload(content: string, options: CreateOptions): Buffer {
    const data = Buffer.from(content, options.encoding ?? 'utf8')
    const maxBytes = options.maxBytes ?? this.#limits.maxWriteBytes
    if (data.length > maxBytes) {
      throw new WorkspaceError('too_large', `payload is ${data.length} bytes, the limit is ${maxBytes}`)
    }
    return data
  }

  /** Ordinary writes follow internal symlinks and serialize by the actual destination. */
  async write(rel: string, content: string, options: WriteOptions = {}): Promise<FsWriteResult> {
    const segments = parseRelativePath(rel)
    if (segments.length === 0) throw new WorkspaceError('invalid_path', 'cannot write the workspace root')
    const data = this.#payload(content, options)
    options.mutation?.check()
    await options.mutation?.authorize()
    let key = writeKey((await this.#resolve(segments)).target)
    for (;;) {
      const result = await enqueueWrite(key, async () => {
        options.mutation?.check()
        await options.mutation?.authorize()
        const file = await this.#resolve(segments)
        const actualKey = writeKey(file.target)
        if (actualKey !== key) return actualKey // An alias changed while queued. Release before joining its queue.
        options.mutation?.check()
        return this.#publish(segments, file.target, data, options, false)
      })
      if (typeof result !== 'string') return result
      key = result
    }
  }

  /** Exclusive create addresses the directory entry itself and never replaces an occupied name. */
  async create(rel: string, content: string, options: CreateOptions = {}): Promise<FsWriteResult> {
    const segments = parseRelativePath(rel)
    if (segments.length === 0) throw new WorkspaceError('invalid_path', 'cannot create the workspace root')
    const data = this.#payload(content, options)
    options.mutation?.check()
    await options.mutation?.authorize()
    const parent = await this.#resolve(segments.slice(0, -1))
    return this.#publish(segments, path.join(parent.target, segments.at(-1) as string), data, options, true)
  }

  async #publish(segments: string[], target: string, data: Buffer, options: WriteOptions, exclusive: boolean): Promise<FsWriteResult> {
    const rel = segments.join('/')
    const { mutation, expectedMtimeMs, encoding = 'utf8' } = options
    const parent = path.dirname(target)
    const temp = path.join(parent, `${TEMP_PREFIX}${randomBytes(12).toString('hex')}`)
    let ownsTemp = false
    const cleanup = async (): Promise<void> => {
      if (!ownsTemp) return
      await fs.rm(temp, { force: true })
      ownsTemp = false
    }
    try {
      const baseline = exclusive ? undefined : await statIfPresent(target)
      if (baseline !== undefined && !baseline.isFile()) throw new WorkspaceError('not_a_file', `not a file: ${rel}`)
      if (expectedMtimeMs !== undefined && baseline?.mtimeMs !== expectedMtimeMs) {
        return await this.#versionConflict(segments, encoding, baseline)
      }
      const parentStat = await statIfPresent(parent)
      if (parentStat !== undefined && !parentStat.isDirectory()) throw new WorkspaceError('not_a_directory', `not a folder: ${parent}`)
      if (parentStat === undefined && options.createDirs !== true) throw new WorkspaceError('not_found', `no such folder: ${path.posix.dirname(rel)}`)

      const prepare = async (): Promise<void> => {
        const mode = baseline === undefined ? undefined : baseline.mode & 0o7777
        const handle = await fs.open(temp, 'wx', mode ?? 0o644)
        ownsTemp = true
        try {
          await handle.writeFile(data)
          if (mode !== undefined) await handle.chmod(mode)
          if (baseline !== undefined && (await handle.stat()).mtimeMs <= baseline.mtimeMs) {
            // Verify on disk. Try progressively larger steps for coarse-grained volumes.
            for (const step of [0.01, 1, 1000, 2000, 4000]) {
              await handle.utimes(baseline.atime, (baseline.mtimeMs + step) / 1000)
              if ((await handle.stat()).mtimeMs > baseline.mtimeMs) return
            }
            throw new WorkspaceError('unsupported', `cannot advance file modification time: ${rel}`)
          }
        } finally {
          await handle.close()
        }
      }

      const publish = async (): Promise<FsWriteResult> => {
        await mutation?.authorize()
        if (exclusive) {
          const currentParent = await this.#resolve(segments.slice(0, -1))
          if (currentParent.target !== parent) throw new WorkspaceError('conflict', `parent changed on disk: ${rel}`)
          try {
            await fs.link(temp, target)
          } catch (error) {
            if (isErrno(error, 'EEXIST')) throw new WorkspaceError('exists', `already exists: ${rel}`)
            if (isErrno(error, 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV')) {
              throw new WorkspaceError('unsupported', `exclusive publication is not supported: ${rel}`)
            }
            throw error
          }
        } else {
          const current = await this.#resolve(segments)
          const observed = await statIfPresent(current.target)
          if (current.target !== target || !sameVersion(baseline, observed)) {
            return this.#versionConflict(segments, encoding, observed)
          }
          await renameReplacing(temp, target)
          ownsTemp = false
        }
        const { size, mtimeMs } = await fs.stat(target)
        return { size, mtimeMs }
      }

      const finish = async (): Promise<FsWriteResult> => {
        try {
          return await publish()
        } finally {
          await cleanup()
        }
      }

      if (parentStat === undefined) {
        // Once directories are created, finish the operation under the same permit.
        return await commit(mutation, async () => {
          await mutation?.authorize()
          await fs.mkdir(parent, { recursive: true })
          try {
            await prepare()
            return await publish()
          } finally {
            await cleanup()
          }
        })
      }
      await prepare()
      return await commit(mutation, finish)
    } catch (error) {
      if (isErrno(error, 'EACCES', 'EPERM', 'EROFS')) throw new WorkspaceError('read_only', `cannot write ${rel}`)
      throw error
    } finally {
      await cleanup()
    }
  }

  /** Creates a directory and missing parents. Succeeds if it already exists. */
  async mkdir(rel: string, mutation?: WorkspaceMutation): Promise<void> {
    const segments = parseRelativePath(rel)
    if (segments.length === 0) return mutation?.check()
    const dir = await this.#resolve(segments)
    if (dir.exists) {
      if (!(await fs.stat(dir.target)).isDirectory()) throw new WorkspaceError('exists', `a file is in the way: ${rel}`)
      return mutation?.check()
    }
    await commit(mutation, async () => { await fs.mkdir(dir.target, { recursive: true }) })
  }

  /** Renames or moves a file or folder. Never overwrites. A symlink is moved as a link. */
  async rename(fromRel: string, toRel: string, mutation?: WorkspaceMutation): Promise<void> {
    const from = parseRelativePath(fromRel)
    const to = parseRelativePath(toRel)
    if (from.length === 0 || to.length === 0) throw new WorkspaceError('invalid_path', 'cannot rename the workspace root')
    const source = await this.#resolveEntry(from)
    if (!source.exists) throw new WorkspaceError('not_found', `no such file or folder: ${fromRel}`)
    const dest = await this.#resolveEntry(to)
    if (dest.exists) throw new WorkspaceError('exists', `already exists: ${toRel}`)
    if (source.stat?.isDirectory() === true) {
      const into = path.relative(source.target, dest.target)
      if (into === '' || (!into.startsWith('..') && !path.isAbsolute(into))) {
        throw new WorkspaceError('invalid_path', `cannot move a folder into itself: ${fromRel}`)
      }
    }
    await commit(mutation, () => fs.rename(source.target, dest.target))
  }

  /** Deletes a file, a symlink (not its target) or a folder. Folders need `recursive` unless empty. */
  async delete(rel: string, options: { recursive?: boolean; expectedMtimeMs?: number; mutation?: WorkspaceMutation } = {}): Promise<void> {
    const segments = parseRelativePath(rel)
    if (segments.length === 0) throw new WorkspaceError('invalid_path', 'cannot delete the workspace root')
    const softDelete = async (targetAbs: string, relPath: string, stat: Stats): Promise<void> =>
      softDeleteToTrash(this.root, targetAbs, relPath, stat)

    if (options.expectedMtimeMs !== undefined) {
      const expectedMtimeMs = options.expectedMtimeMs
      options.mutation?.check()
      await options.mutation?.authorize()
      let key = writeKey((await this.#resolveEntry(segments)).target)
      for (;;) {
        const result = await enqueueWrite(key, async () => {
          options.mutation?.check()
          await options.mutation?.authorize()
          const current = await this.#resolveEntry(segments)
          const actualKey = writeKey(current.target)
          if (actualKey !== key) return actualKey
          if (!current.exists || current.stat === undefined) throw new WorkspaceError('not_found', `no such file or folder: ${rel}`)
          if (current.stat.isDirectory()) throw new WorkspaceError('not_a_file', `not a file: ${rel}`)
          if (current.stat.mtimeMs !== expectedMtimeMs) {
            return await this.#versionConflict(segments, 'utf8', current.stat)
          }
          await commit(options.mutation, async () => {
            await options.mutation?.authorize()
            const observed = await fs.lstat(current.target).catch((err: unknown) => {
              if (isErrno(err, 'ENOENT')) return undefined
              throw err
            })
            if (observed === undefined) throw new WorkspaceError('not_found', `no such file or folder: ${rel}`)
            if (observed.isDirectory()) throw new WorkspaceError('not_a_file', `not a file: ${rel}`)
            if (!sameVersion(current.stat, observed) || observed.mtimeMs !== expectedMtimeMs) {
              await this.#versionConflict(segments, 'utf8', observed)
            }
            await softDelete(current.target, rel, observed)
          })
          return null
        })
        if (result === null) return
        key = result
      }
    }
    const entry = await this.#resolveEntry(segments)
    if (!entry.exists || entry.stat === undefined) throw new WorkspaceError('not_found', `no such file or folder: ${rel}`)
    if (!entry.stat.isDirectory()) {
      await commit(options.mutation, () => softDelete(entry.target, rel, entry.stat!))
      return
    }
    if (options.recursive === true) {
      await commit(options.mutation, () => softDelete(entry.target, rel, entry.stat!))
      return
    }
    const children = await fs.readdir(entry.target)
    if (children.length > 0) throw new WorkspaceError('not_empty', `folder is not empty: ${rel}`)
    await commit(options.mutation, () => softDelete(entry.target, rel, entry.stat!))
  }

  async listTrash(): Promise<TrashEntry[]> {
    return listTrashEntries(this.root)
  }

  async resolveTrashDestination(id: string, targetRelPath?: string): Promise<{ destRel: string; entryDir: string; payloadPath: string; isDirectory: boolean }> {
    const { entryDir, payloadPath, meta } = await readTrashEntry(
      this.root,
      id,
      bad => new WorkspaceError('invalid_path', `invalid trash id: ${bad}`),
      missing => new WorkspaceError('not_found', `trash item not found: ${missing}`),
    )
    const destRel = parseRelativePath(targetRelPath ?? meta.originalPath).join('/')
    if (destRel === '') throw new WorkspaceError('invalid_path', 'cannot restore to workspace root')
    return { destRel, entryDir, payloadPath, isDirectory: meta.type === 'directory' }
  }

  async restoreTrash(id: string, targetRelPath?: string, mutation?: WorkspaceMutation): Promise<{ path: string }> {
    const { destRel, entryDir, payloadPath, isDirectory } = await this.resolveTrashDestination(id, targetRelPath)
    const segments = parseRelativePath(destRel)
    mutation?.check()
    await mutation?.authorize()
    const resolved = await this.#resolve(segments)
    if (resolved.exists) throw new WorkspaceError('exists', `destination already exists: ${destRel}`)
    await commit(mutation, () => finishTrashRestore(entryDir, payloadPath, resolved.target, isDirectory))
    return { path: destRel }
  }

  async emptyTrash(id?: string, mutation?: WorkspaceMutation): Promise<{ removed: number }> {
    mutation?.check()
    return commit(mutation, () => removeTrashEntries(this.root, id, bad => new WorkspaceError('invalid_path', `invalid trash id: ${bad}`)))
  }

  /** Workspace-relative paths of the preset files in `.folio/presets/<kind>/`. Used to build `session/new` overrides. */
  async readPresetFiles(kinds: readonly string[]): Promise<{ kind: string; id: string; content: string }[]> {
    const out: { kind: string; id: string; content: string }[] = []
    for (const kind of kinds) {
      const dir = `${FOLIO_DIR}/presets/${kind}`
      let listing: Awaited<ReturnType<Workspace['list']>>
      try {
        listing = await this.list(dir, { includeHidden: true })
      } catch (error) {
        if (error instanceof WorkspaceError && (error.code === 'not_found' || error.code === 'not_a_directory')) continue
        throw error
      }
      for (const entry of listing.entries) {
        if (entry.type !== 'file' || !entry.name.endsWith('.md')) continue
        try {
          out.push({ kind, id: entry.name.slice(0, -3), content: (await this.read(entry.path)).content })
        } catch (error) {
          if (!(error instanceof WorkspaceError)) throw error // unreadable or too large: skip this file
        }
      }
    }
    return out
  }

  // ───────────────────────── watching ─────────────────────────

  /** Subscribes to batched file changes. Starts the OS watcher on first use. Returns `unsubscribe`. */
  onChange(changes: (changes: FsChange[]) => void, status?: (status: WatchStatus) => void): () => void {
    if (this.#closed) return () => undefined
    const listener = { changes, ...(status === undefined ? {} : { status }) }
    this.#listeners.add(listener)
    if (this.#listeners.size === 1) this.#startWatching(false)
    return () => {
      this.#listeners.delete(listener)
      if (this.#listeners.size === 0) this.#cancelWatching()
    }
  }

  get watching(): boolean {
    return this.#watcher !== undefined
  }

  #startWatching(retrying: boolean): void {
    if (this.#watcher !== undefined || this.#listeners.size === 0 || this.#closed) return
    try {
      const watcher = fsWatch(this.root, { recursive: true, persistent: false }, (_event, filename) => {
        if (this.#watcher !== watcher) return
        if (filename == null || filename.length === 0) {
          this.#watchStatus({ watching: true, reason: 'missing_filename' })
          return
        }
        const rel = filename.toString().split(path.sep).join('/')
        if (rel === '' || IGNORED_WATCH_PATH.test(rel) || IGNORED_WATCH_EXACT.has(rel) || IGNORED_WATCH_PREFIXES.some(prefix => rel === prefix || rel.startsWith(`${prefix}/`) || rel.startsWith(`${prefix}.`))) return
        this.#pending.add(rel)
        this.#flushTimer ??= setTimeout(() => void this.#flush(watcher), 60)
      })
      this.#watcher = watcher
      const failed = (): void => {
        if (this.#watcher !== watcher) return
        this.#stopWatcher()
        this.#watchStatus({ watching: false, reason: 'watch_error' })
        this.#retryWatching()
      }
      watcher.on('error', failed)
      watcher.on('close', failed)
      this.#retryDelay = 100
      if (retrying) this.#watchStatus({ watching: true, reason: 'recovered' })
    } catch {
      this.#stopWatcher()
      this.#watchStatus({ watching: false, reason: 'watch_error' })
      this.#retryWatching()
    }
  }

  #watchStatus(status: WatchStatus): void {
    for (const listener of this.#listeners) {
      try {
        listener.status?.(status)
      } catch {
        // A broken listener must not stop the others.
      }
    }
  }

  #retryWatching(): void {
    if (this.#listeners.size === 0 || this.#closed || this.#retryTimer !== undefined) return
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined
      this.#startWatching(true)
    }, this.#retryDelay)
    this.#retryTimer.unref()
    this.#retryDelay = Math.min(2 * this.#retryDelay, 5000)
  }

  #stopWatcher(): void {
    const watcher = this.#watcher
    this.#watcher = undefined
    watcher?.close()
    if (this.#flushTimer !== undefined) clearTimeout(this.#flushTimer)
    this.#flushTimer = undefined
    this.#pending.clear()
  }

  #cancelWatching(): void {
    if (this.#retryTimer !== undefined) clearTimeout(this.#retryTimer)
    this.#retryTimer = undefined
    this.#retryDelay = 100
    this.#stopWatcher()
  }

  async #flush(watcher: FSWatcher): Promise<void> {
    this.#flushTimer = undefined
    const paths = [...this.#pending].sort()
    this.#pending.clear()
    const changes: FsChange[] = []
    for (const rel of paths) {
      const stat = await fs.lstat(path.join(this.root, ...rel.split('/'))).catch(() => undefined)
      changes.push(stat === undefined ? { kind: 'unlink', path: rel } : { kind: 'change', path: rel, isDir: stat.isDirectory() })
    }
    if (this.#watcher !== watcher || changes.length === 0) return
    for (const listener of this.#listeners) {
      try {
        listener.changes(changes)
      } catch {
        // a broken listener must not stop the others
      }
    }
  }

  close(): void {
    this.#closed = true
    this.#listeners.clear()
    this.#cancelWatching()
  }
}
