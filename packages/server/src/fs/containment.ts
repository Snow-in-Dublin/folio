import * as fs from 'node:fs/promises'
import path from 'node:path'
import { WorkspaceError } from '../workspace/workspace-error.ts'
import { renameReplacing, tempPathIn } from './atomic-write.ts'
import { isErrno } from './errno.ts'

/**
 * True when `candidate` is `root` or anything below it. Purely lexical: resolve symlinks first
 * when the answer guards an access.
 */
export function isSameOrInside(root: string, candidate: string): boolean {
  return path.relative(root, candidate) === '' || isStrictlyInside(root, candidate)
}

/** True when `candidate` is below `root`, not `root` itself. Purely lexical. */
export function isStrictlyInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/** Real path of `target`. For a missing target: the real path of the deepest existing ancestor plus the rest. */
export async function deepestRealPath(target: string): Promise<string> {
  try {
    return await fs.realpath(target)
  } catch {
    const parent = path.dirname(target)
    if (parent === target) return target
    return path.join(await deepestRealPath(parent), path.basename(target))
  }
}

/** Start of the error messages. The relative path is appended. */
export interface ContainmentMessages {
  symlink: string
  outside: string
}

/**
 * Absolute path of `relPath` below the real `root`. Throws `outside_workspace` when any existing
 * component below the root is a symlink, or when the path leaves the root. The root itself may be
 * reached through symlinks. Missing components are allowed.
 */
export async function assertNoSymlinkInside(root: string, relPath: string, messages: ContainmentMessages): Promise<string> {
  const outside = (): WorkspaceError => new WorkspaceError('outside_workspace', `${messages.outside}: ${relPath}`)
  if (relPath.includes('\\') || relPath.includes('\0')) throw outside()
  const realRoot = await deepestRealPath(root)
  const segments = relPath.split('/').filter(segment => segment !== '' && segment !== '.')
  if (relPath.startsWith('/') || path.isAbsolute(relPath) || segments.includes('..')) throw outside()
  if (!isStrictlyInside(realRoot, path.join(realRoot, ...segments))) throw outside()
  let current = realRoot
  for (const segment of segments) {
    current = path.join(current, segment)
    const stat = await fs.lstat(current).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    })
    if (stat?.isSymbolicLink()) throw new WorkspaceError('outside_workspace', `${messages.symlink}: ${relPath}`)
  }
  const realParent = await fs.realpath(path.dirname(current)).catch((error: unknown) => {
    if (isErrno(error, 'ENOENT')) return undefined
    throw error
  })
  if (realParent !== undefined && !isSameOrInside(realRoot, realParent)) throw outside()
  return current
}

/** `assertNoSymlinkInside`, then creates the parent directory and checks where it really is. */
export async function prepareFileInside(root: string, relPath: string, messages: ContainmentMessages): Promise<{ target: string; realDir: string }> {
  const target = await assertNoSymlinkInside(root, relPath, messages)
  const dir = path.dirname(target)
  await fs.mkdir(dir, { recursive: true })
  const realDir = await fs.realpath(dir)
  if (!isSameOrInside(await fs.realpath(root), realDir)) {
    throw new WorkspaceError('outside_workspace', `${messages.outside}: ${relPath}`)
  }
  return { target, realDir }
}

/** Atomically replaces `relPath` below `root` with an owner-only file. Returns its absolute path. */
export async function writeFileInside(root: string, relPath: string, data: Buffer, messages: ContainmentMessages): Promise<string> {
  const { target, realDir } = await prepareFileInside(root, relPath, messages)
  const temp = tempPathIn(realDir)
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
    await renameReplacing(temp, target)
    ownsTemp = false
    return target
  } finally {
    if (ownsTemp) await fs.rm(temp, { force: true }).catch(() => undefined)
  }
}

export function writeJsonInside(root: string, relPath: string, payload: unknown, messages: ContainmentMessages): Promise<string> {
  return writeFileInside(root, relPath, Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8'), messages)
}
