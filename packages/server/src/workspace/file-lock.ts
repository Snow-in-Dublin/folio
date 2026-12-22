import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import path from 'node:path'

export class MaterialStoreError extends Error {
  override readonly name = 'MaterialStoreError'
  readonly code:
    | 'invalid_path'
    | 'invalid_params'
    | 'not_found'
    | 'not_a_file'
    | 'not_ready'
    | 'unsupported'
    | 'corrupt'
    | 'not_a_video'
    | 'too_large'
    | 'read_only'
    | 'conflict'
    | 'internal'
  constructor(code: MaterialStoreError['code'], message: string) {
    super(message)
    this.code = code
  }
}

const RETRY_MIN_MS = 10
const RETRY_MAX_MS = 50
const DEFAULT_WAIT_MS = 10_000
const DEFAULT_STALE_MS = 20_000
const HEARTBEAT_MS = 2_000
/** An unreadable lock body younger than this is not stale (half-written files should not exist). */
const UNPARSEABLE_GRACE_MS = 5_000

export interface FileLockOptions {
  /** How long to wait for the lock. Default 10 seconds. */
  waitMs?: number
  /** Heartbeat older than this, or a dead pid, makes the lock reclaimable. Default 20 seconds. */
  staleMs?: number
  /** Overrides the heartbeat interval. Default 2 seconds. Tests pass a smaller value. */
  heartbeatMs?: number
}

interface LockBody {
  pid: number
  hostname: string
  bootId: string
  startTime: string
  token: string
  acquiredAt: number
  heartbeatAt: number
}

/** Locks this process currently holds, so a nested acquire of the same path fails at once. */
const held = new Map<string, number>()

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Milliseconds since an arbitrary point, immune to a wall clock that jumps backwards or sits far
 * ahead. `Date.now()` in this environment is past 1.7e12, where subtracting two timestamps overflows.
 */
const mono = (): number => Number(process.hrtime.bigint() / 1_000_000n)
const jitter = (): number => RETRY_MIN_MS + Math.floor(Math.random() * (RETRY_MAX_MS - RETRY_MIN_MS + 1))

function errnoOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? String((error as NodeJS.ErrnoException).code) : undefined
}

function parseLock(text: string): LockBody | undefined {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof data !== 'object' || data === null) return undefined
  const row = data as Record<string, unknown>
  if (typeof row.pid !== 'number' || !Number.isInteger(row.pid) || row.pid <= 0) return undefined
  if (typeof row.hostname !== 'string') return undefined
  if (typeof row.bootId !== 'string') return undefined
  if (typeof row.startTime !== 'string') return undefined
  if (typeof row.token !== 'string' || row.token === '') return undefined
  if (typeof row.acquiredAt !== 'number' || !Number.isFinite(row.acquiredAt)) return undefined
  if (typeof row.heartbeatAt !== 'number' || !Number.isFinite(row.heartbeatAt)) return undefined
  return {
    pid: row.pid,
    hostname: row.hostname,
    bootId: row.bootId,
    startTime: row.startTime,
    token: row.token,
    acquiredAt: row.acquiredAt,
    heartbeatAt: row.heartbeatAt,
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (errnoOf(error) === 'ESRCH') return false
    return true // EPERM: the process exists, we just cannot signal it
  }
}

let bootIdCache: string | undefined
async function bootId(): Promise<string> {
  if (bootIdCache !== undefined) return bootIdCache
  bootIdCache = (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8').catch(() => '')).trim()
  return bootIdCache
}

/** `starttime` from `/proc/<pid>/stat` (field 22). Empty when it cannot be read. */
async function processStartTime(pid: number): Promise<string> {
  const text = await fs.readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '')
  const end = text.lastIndexOf(')')
  if (end < 0) return ''
  const fields = text.slice(end + 2).split(' ')
  return fields[19] ?? ''
}

/**
 * A lock is stale only when its owner is gone, its pid was reused, its heartbeat stopped,
 * or the body cannot be parsed and the file is older than the grace period.
 * Age of mtime alone never makes a live holder's lock stale.
 */
async function isStale(lockPath: string, staleMs: number): Promise<boolean> {
  let stat: Awaited<ReturnType<typeof fs.stat>>
  let text: string
  try {
    stat = await fs.lstat(lockPath)
    text = await fs.readFile(lockPath, 'utf8')
  } catch {
    return false
  }
  const body = parseLock(text)
  if (body === undefined) {
    const ageSec = Math.floor(Date.now() / 1000) - Math.floor(stat.mtimeMs / 1000)
    return ageSec > UNPARSEABLE_GRACE_MS / 1000
  }
  if (body.hostname !== '' && body.hostname !== os.hostname()) {

    return mono() - body.heartbeatAt > staleMs
  }
  if (!pidAlive(body.pid)) return true
  const [liveStart, liveBoot] = await Promise.all([processStartTime(body.pid), bootId()])
  if (body.startTime !== '' && liveStart !== '' && body.startTime !== liveStart) {

    return true
  }
  if (body.bootId !== '' && liveBoot !== '' && body.bootId !== liveBoot) return true
  const age = mono() - body.heartbeatAt

  return age > staleMs
}

/** Moves a stale lock aside under a unique name, then deletes that name. Two reclaimers cannot both succeed. */
async function reclaim(lockPath: string): Promise<void> {
  const aside = `${lockPath}.reclaim.${process.pid}.${randomBytes(4).toString('hex')}`
  try {
    await fs.rename(lockPath, aside)
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return
    throw error
  }
  await fs.unlink(aside).catch(() => undefined)
}

/** Publishes a complete lock body. `link` is atomic; some filesystems fall back to a guarded `rename`. */
async function publish(lockPath: string, body: LockBody): Promise<'acquired' | 'busy'> {
  const tmp = `${lockPath}.${process.pid}.${randomBytes(4).toString('hex')}`
  const handle = await fs.open(tmp, 'wx')
  try {
    await handle.writeFile(`${JSON.stringify(body)}\n`)
  } finally {
    await handle.close()
  }
  try {
    await fs.link(tmp, lockPath)
    return 'acquired'
  } catch (error) {
    const code = errnoOf(error)
    if (code === 'EEXIST') return 'busy'
    if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EXDEV' || code === 'ENOSYS' || code === 'EOPNOTSUPP') {
      try {
        await fs.lstat(lockPath)
        return 'busy'
      } catch (statError) {
        if (errnoOf(statError) !== 'ENOENT') throw statError
      }
      try {
        await fs.rename(tmp, lockPath)
        return 'acquired'
      } catch (renameError) {
        if (errnoOf(renameError) === 'ENOENT') return 'busy'
        throw renameError
      }
    }
    throw error
  } finally {
    await fs.unlink(tmp).catch(() => undefined)
  }
}

function sameBody(left: LockBody, right: LockBody): boolean {
  return left.pid === right.pid && left.hostname === right.hostname && left.bootId === right.bootId
    && left.startTime === right.startTime && left.token === right.token && left.acquiredAt === right.acquiredAt
}

/** Refuses a lock path that is a directory or a symlink before waiting. */
async function assertLockPath(lockPath: string): Promise<void> {
  const stat = await fs.lstat(lockPath).catch((error: unknown) => {
    if (errnoOf(error) === 'ENOENT') return undefined
    throw error
  })
  if (stat === undefined) return
  if (stat.isSymbolicLink() || stat.isDirectory()) {
    throw new MaterialStoreError('invalid_path', `lock path is not a regular file: ${path.basename(lockPath)}`)
  }
}

function mapLockError(error: unknown): never {
  const code = errnoOf(error)
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    throw new MaterialStoreError('read_only', 'lock directory is not writable')
  }
  if (code === 'ENOTDIR') throw new MaterialStoreError('invalid_path', 'lock path is not a regular file')
  throw error
}

/**
 * Exclusive lock. The lock file appears only once its body is complete (`link`, or a guarded `rename`
 * where `link` is unsupported). Released, including on throw, only when the file still holds this
 * call's body. A nested acquire of the same path in this process throws `conflict` at once.
 */
export async function withFileLock<T>(lockPath: string, fn: () => Promise<T>, options: FileLockOptions = {}): Promise<T> {
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS
  const resolved = path.resolve(lockPath)
  if ((held.get(resolved) ?? 0) > 0) {
    throw new MaterialStoreError('conflict', `lock ${path.basename(lockPath)} is already held by this process`)
  }
  held.set(resolved, (held.get(resolved) ?? 0) + 1)
  let acquired = false
  try {
    const token = randomBytes(8).toString('hex')
    const [startTime, boot] = await Promise.all([processStartTime(process.pid), bootId()])
    const now = mono()
    const body: LockBody = { pid: process.pid, hostname: os.hostname(), bootId: boot, startTime, token, acquiredAt: now, heartbeatAt: now }
    const deadline = now + waitMs
    try {
      await fs.mkdir(path.dirname(lockPath), { recursive: true })
    } catch (error) {
      mapLockError(error)
    }
    await assertLockPath(lockPath)
    let holder = ''
    for (;;) {
      let outcome: 'acquired' | 'busy'
      // A contender may have waited longer than staleMs before publishing.
      // The newly acquired lock must start with a fresh heartbeat.
      body.acquiredAt = body.heartbeatAt = mono()
      try {
        outcome = await publish(lockPath, body)
      } catch (error) {
        mapLockError(error)
      }
      if (outcome === 'acquired') break
      if (await isStale(lockPath, staleMs)) {
        await reclaim(lockPath)
        continue
      }
      const current = parseLock(await fs.readFile(lockPath, 'utf8').catch(() => ''))
      if (current !== undefined) holder = `pid ${current.pid}, since ${current.acquiredAt}`
      if (mono() >= deadline) {
        throw new MaterialStoreError('conflict', `timed out waiting for ${path.basename(lockPath)}${holder === '' ? '' : ` (held by ${holder})`}`)
      }
      await sleep(Math.min(jitter(), Math.max(1, deadline - mono())))
    }
    acquired = true
    let released = false
    const beat = setInterval(() => {
      if (released) return
      body.heartbeatAt = mono()
      void fs.writeFile(lockPath, `${JSON.stringify(body)}\n`).catch(() => undefined)
    }, heartbeatMs)
    beat.unref()
    try {
      return await fn()
    } finally {
      released = true
      clearInterval(beat)
      const current = parseLock(await fs.readFile(lockPath, 'utf8').catch(() => ''))
      if (current !== undefined && sameBody(current, body)) await fs.unlink(lockPath).catch(() => undefined)
    }
  } finally {
    const left = (held.get(resolved) ?? 1) - 1
    if (left <= 0) held.delete(resolved)
    else held.set(resolved, left)
    void acquired
  }
}
