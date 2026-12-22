import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import * as fs from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

/** Fixed messages for `workspace/open`. The underlying errno is never forwarded. */
export const OPEN_ERRORS = {
  missing: '文件夹不存在',
  notDirectory: '这不是文件夹',
  denied: '没有权限打开这个文件夹',
  root: '不能把磁盘根目录作为工作区',
  busy: '预处理还在进行，请先取消或等待完成',
  invalid: '路径无效',
} as const

export const BROWSE_DENIED = '没有权限读取这个目录'

export interface BrowseEntry {
  name: string
  path: string
}

export interface BrowseResult {
  path: string
  parent: string | null
  entries: BrowseEntry[]
  truncated?: boolean
}

const BROWSE_LIMIT = 500

export class WorkspaceSwitchError extends Error {
  override readonly name = 'WorkspaceSwitchError'
  readonly code: 'invalid_path' | 'not_found' | 'not_a_directory' | 'read_only' | 'busy' | 'untrusted'
  constructor(code: WorkspaceSwitchError['code'], message: string) {
    super(message)
    this.code = code
  }
}

const isErrno = (error: unknown, ...codes: string[]): boolean =>
  error instanceof Error && 'code' in error && codes.includes(String((error as NodeJS.ErrnoException).code))

function mapOpenError(error: unknown): WorkspaceSwitchError {
  if (isErrno(error, 'ENOENT')) return new WorkspaceSwitchError('not_found', OPEN_ERRORS.missing)
  if (isErrno(error, 'ENOTDIR')) return new WorkspaceSwitchError('not_a_directory', OPEN_ERRORS.notDirectory)
  if (isErrno(error, 'EACCES', 'EPERM')) return new WorkspaceSwitchError('read_only', OPEN_ERRORS.denied)
  return new WorkspaceSwitchError('invalid_path', OPEN_ERRORS.invalid)
}

/** True for `/` and for a Windows drive root such as `C:\`. */
export function isFilesystemRoot(real: string, platform = process.platform): boolean {
  if (platform === 'win32') return /^[A-Za-z]:\\?$/.test(real)
  return real === path.parse(real).root
}

function assertPathText(input: string): void {
  if (input.includes('\0')) throw new WorkspaceSwitchError('invalid_path', OPEN_ERRORS.invalid)
}

/** `realpath` of a directory, or the input when it does not exist yet. Used only to compare paths. */
export async function canonicalPath(input: string): Promise<string> {
  try {
    return await fs.realpath(input)
  } catch {
    return path.resolve(input)
  }
}

/** Absolute path that exists and is a directory. Symlinks are resolved. */
export async function resolveDirectory(input: string): Promise<string> {
  assertPathText(input)
  if (!path.isAbsolute(input)) throw new WorkspaceSwitchError('invalid_path', OPEN_ERRORS.invalid)
  let real: string
  try {
    real = await fs.realpath(input)
  } catch (error) {
    throw mapOpenError(error)
  }
  let stat: Awaited<ReturnType<typeof fs.stat>>
  try {
    stat = await fs.stat(real)
  } catch (error) {
    throw mapOpenError(error)
  }
  if (!stat.isDirectory()) throw new WorkspaceSwitchError('not_a_directory', OPEN_ERRORS.notDirectory)
  return real
}

/** Like `resolveDirectory`, and also refuses a filesystem root. */
export async function resolveWorkspaceRoot(input: string, platform = process.platform): Promise<string> {
  const real = await resolveDirectory(input)
  if (isFilesystemRoot(real, platform)) throw new WorkspaceSwitchError('invalid_path', OPEN_ERRORS.root)
  try {
    await fs.access(real, constants.R_OK | constants.X_OK)
  } catch (error) {
    throw mapOpenError(error)
  }
  return real
}

/** Takes the canonical real path returned by workspace resolution. */
export function workspaceIdForRoot(root: string): string {
  return createHash('sha256').update(root, 'utf8').digest('hex')
}

async function driveList(): Promise<BrowseResult> {
  const entries: BrowseEntry[] = []
  for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = `${letter}:\\`
    try {
      await fs.access(root)
    } catch {
      continue
    }
    entries.push({ name: root, path: root })
  }
  return { path: '', parent: null, entries }
}

/**
 * Child directories of `input`. An omitted path is the home directory.
 * On Windows an empty path lists drives. Hidden names and symlink directories are skipped.
 */
export async function browseDirectories(input: string | undefined, platform = process.platform): Promise<BrowseResult> {
  if ((input === undefined || input === '') && platform === 'win32') return driveList()
  const start = input === undefined || input === '' ? homedir() : input
  if (start.includes('\0')) throw new WorkspaceSwitchError('invalid_path', OPEN_ERRORS.invalid)
  const real = await resolveDirectory(start).catch(error => {
    if (error instanceof WorkspaceSwitchError && error.code === 'read_only') {
      throw new WorkspaceSwitchError('read_only', BROWSE_DENIED)
    }
    throw error
  })
  let names: string[]
  try {
    names = await fs.readdir(real)
  } catch (error) {
    if (isErrno(error, 'EACCES', 'EPERM')) throw new WorkspaceSwitchError('read_only', BROWSE_DENIED)
    throw mapOpenError(error)
  }
  const entries: BrowseEntry[] = []
  let truncated = false
  const IGNORED_BROWSE_DIRS = new Set(['__pycache__', 'node_modules', '$RECYCLE.BIN', 'System Volume Information'])
  const sorted = names
    .filter(name => !name.startsWith('.') && !IGNORED_BROWSE_DIRS.has(name))
    .sort((a, b) => a.localeCompare(b))
  for (const name of sorted) {
    const child = path.join(real, name)
    let linked: Awaited<ReturnType<typeof fs.lstat>>
    try {
      linked = await fs.lstat(child)
    } catch {
      continue
    }
    if (!linked.isDirectory()) continue
    // A symlink to a directory is not listed. `readlink` succeeds only for a symlink, even where `lstat` reports the target.
    const link = await fs.readlink(child).then(() => true, () => false)
    if (link) continue
    if (entries.length >= BROWSE_LIMIT) {
      truncated = true
      break
    }
    entries.push({ name, path: child })
  }
  const parent = isFilesystemRoot(real, platform) ? null : path.dirname(real)
  return { path: real, parent, entries, ...(truncated ? { truncated: true } : {}) }
}
