import { randomBytes } from 'node:crypto'
import type { Stats } from 'node:fs'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { FOLIO_DIR } from '@folio/shared'
import { writeJsonAtomic } from '../fs/atomic-write.ts'
import { assertNoSymlinkInside } from '../fs/containment.ts'
import { isErrno } from '../fs/errno.ts'
import { isFolioInternalPath } from './guard.ts'

export const trashEntrySchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  originalPath: z.string().min(1).max(4096),
  type: z.enum(['file', 'directory']),
  deletedAt: z.number().finite().nonnegative(),
  size: z.number().finite().nonnegative(),
})

export type TrashEntry = z.infer<typeof trashEntrySchema>

const TRASH_ID_PATTERN = /^[a-zA-Z0-9_-]+$/

/** A deleted file must stay in the workspace, so `.folio` and the trash cannot be links to somewhere else. */
function trashRootOf(workspaceRoot: string): Promise<string> {
  return assertNoSymlinkInside(workspaceRoot, `${FOLIO_DIR}/trash`, { symlink: 'symlink is not allowed for the trash', outside: 'the trash leaves the workspace' })
}

async function moveReplacing(from: string, to: string, isDirectory: boolean): Promise<void> {
  try {
    await fs.rename(from, to)
  } catch (error) {
    if (!isErrno(error, 'EXDEV')) throw error
    await fs.cp(from, to, { recursive: isDirectory, dereference: false })
    await fs.rm(from, { recursive: isDirectory, force: true })
  }
}

export async function softDeleteToTrash(
  workspaceRoot: string,
  targetAbs: string,
  relPath: string,
  stat: Stats,
): Promise<void> {
  if (isFolioInternalPath(relPath)) {
    if (stat.isDirectory()) await fs.rm(targetAbs, { recursive: true })
    else await fs.unlink(targetAbs)
    return
  }
  const trashRoot = await trashRootOf(workspaceRoot)
  const id = `${Date.now()}-${randomBytes(4).toString('hex')}`
  const entryDir = path.join(trashRoot, id)
  const payloadPath = path.join(entryDir, 'payload')
  const metaPath = path.join(entryDir, 'meta.json')
  const meta: TrashEntry = {
    id,
    originalPath: relPath,
    type: stat.isDirectory() ? 'directory' : 'file',
    deletedAt: Date.now(),
    size: stat.size,
  }
  await writeJsonAtomic(metaPath, meta)
  try {
    await moveReplacing(targetAbs, payloadPath, stat.isDirectory())
  } catch (error) {
    await fs.rm(entryDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

export async function listTrashEntries(workspaceRoot: string): Promise<TrashEntry[]> {
  const trashRoot = await trashRootOf(workspaceRoot)
  const dirs = await fs.readdir(trashRoot, { withFileTypes: true }).catch((error: unknown) => {
    if (isErrno(error, 'ENOENT')) return []
    throw error
  })
  const entries: TrashEntry[] = []
  for (const dir of dirs) {
    if (!dir.isDirectory() || !TRASH_ID_PATTERN.test(dir.name)) continue
    const metaPath = path.join(trashRoot, dir.name, 'meta.json')
    try {
      const parsed = trashEntrySchema.safeParse(JSON.parse(await fs.readFile(metaPath, 'utf8')))
      if (parsed.success) entries.push(parsed.data)
    } catch {
      // Skip corrupt trash metadata entries.
    }
  }
  return entries.sort((a, b) => b.deletedAt - a.deletedAt)
}

export async function readTrashEntry(
  workspaceRoot: string,
  id: string,
  onInvalidId: (id: string) => Error,
  onNotFound: (id: string) => Error,
): Promise<{ entryDir: string; payloadPath: string; meta: TrashEntry }> {
  if (!TRASH_ID_PATTERN.test(id)) throw onInvalidId(id)
  const entryDir = await assertNoSymlinkInside(workspaceRoot, `${FOLIO_DIR}/trash/${id}`, {
    symlink: 'symlink is not allowed for the trash',
    outside: 'the trash leaves the workspace',
  })
  const entryStat = await fs.lstat(entryDir).catch((error: unknown) => {
    if (isErrno(error, 'ENOENT')) throw onNotFound(id)
    throw error
  })
  if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) throw onNotFound(id)
  const metaPath = await assertNoSymlinkInside(workspaceRoot, `${FOLIO_DIR}/trash/${id}/meta.json`, {
    symlink: 'symlink is not allowed for the trash',
    outside: 'the trash leaves the workspace',
  })
  const raw = await fs.readFile(metaPath, 'utf8').catch((error: unknown) => {
    if (isErrno(error, 'ENOENT')) throw onNotFound(id)
    throw error
  })
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    throw onNotFound(id)
  }
  const parsed = trashEntrySchema.safeParse(json)
  if (!parsed.success) throw onNotFound(id)
  return {
    entryDir,
    payloadPath: path.join(entryDir, 'payload'),
    meta: parsed.data,
  }
}

export async function finishTrashRestore(entryDir: string, payloadPath: string, destinationAbs: string, isDirectory: boolean): Promise<void> {
  await fs.mkdir(path.dirname(destinationAbs), { recursive: true })
  await moveReplacing(payloadPath, destinationAbs, isDirectory)
  await fs.rm(entryDir, { recursive: true, force: true }).catch(() => undefined)
}

export async function removeTrashEntries(
  workspaceRoot: string,
  id: string | undefined,
  onInvalidId: (id: string) => Error,
): Promise<{ removed: number }> {
  const trashRoot = await trashRootOf(workspaceRoot)
  if (id !== undefined) {
    if (!TRASH_ID_PATTERN.test(id)) throw onInvalidId(id)
    const entryDir = path.join(trashRoot, id)
    const stat = await fs.lstat(entryDir).catch(() => undefined)
    if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) return { removed: 0 }
    await fs.rm(entryDir, { recursive: true, force: true })
    return { removed: 1 }
  }
  const entries = await listTrashEntries(workspaceRoot)
  let removed = 0
  for (const entry of entries) {
    const entryDir = path.join(trashRoot, entry.id)
    const stat = await fs.lstat(entryDir).catch(() => undefined)
    if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) continue
    await fs.rm(entryDir, { recursive: true, force: true })
    removed += 1
  }
  return { removed }
}
