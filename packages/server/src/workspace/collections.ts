import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { z } from 'zod'
import { FOLIO_DIR } from '@folio/shared'
import { assertNoSymlinkInside, writeJsonInside } from '../fs/containment.ts'
import { setCorruptFileAside } from '../fs/corrupt-file.ts'
import { isErrno } from '../fs/errno.ts'
import { readAfterUpdates, updateFileExclusively } from '../fs/exclusive-update.ts'
import { isFolioInternalPath } from './guard.ts'
import { WorkspaceError, parseRelativePath } from './workspace.ts'

export const workspaceCollectionSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(80),
  paths: z.array(z.string().min(1).max(4096)).max(200),
  createdAt: z.number().finite().nonnegative(),
  updatedAt: z.number().finite().nonnegative(),
})

export type WorkspaceCollection = z.infer<typeof workspaceCollectionSchema>

const collectionsFileSchema = z.object({
  version: z.literal(1),
  collections: z.array(workspaceCollectionSchema),
})

const COLLECTIONS_FILE = `${FOLIO_DIR}/collections.json`
const MESSAGES = { symlink: 'symlink is not allowed for collections', outside: 'collections leave the workspace' }

export class CollectionStore {
  readonly #root: string

  constructor(workspaceRoot: string) {
    this.#root = workspaceRoot
  }

  /** `corrupt` when the file exists but is not usable. It then reads as empty. */
  async #read(): Promise<{ rows: WorkspaceCollection[]; corrupt: boolean }> {
    const target = await this.#target()
    try {
      const parsed = collectionsFileSchema.safeParse(JSON.parse(await fs.readFile(target, 'utf8')))
      return parsed.success ? { rows: parsed.data.collections, corrupt: false } : { rows: [], corrupt: true }
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return { rows: [], corrupt: false }
      if (error instanceof SyntaxError) return { rows: [], corrupt: true }
      throw error
    }
  }

  #target(): Promise<string> {
    return assertNoSymlinkInside(this.#root, COLLECTIONS_FILE, MESSAGES)
  }

  #write(collections: readonly WorkspaceCollection[]): Promise<string> {
    return writeJsonInside(this.#root, COLLECTIONS_FILE, { version: 1, collections }, MESSAGES)
  }

  async list(): Promise<WorkspaceCollection[]> {
    const target = await this.#target()
    return readAfterUpdates(target, async () => (await this.#read()).rows)
  }

  async save(input: { id?: string; name: string; paths: readonly string[] }): Promise<WorkspaceCollection> {
    const cleanName = input.name.trim().slice(0, 80)
    if (cleanName === '') throw new WorkspaceError('invalid_path', 'collection name cannot be empty')
    const cleanPaths = [
      ...new Set(
        input.paths
          .map(p => parseRelativePath(p).join('/'))
          .filter(p => p !== '' && !isFolioInternalPath(p)),
      ),
    ].slice(0, 200)
    const target = await this.#target()
    return updateFileExclusively(target, async () => {
      const { rows: existing, corrupt } = await this.#read()
      if (corrupt) await setCorruptFileAside(await this.#target())
      const now = Date.now()
      if (input.id !== undefined) {
        const idx = existing.findIndex(c => c.id === input.id)
        if (idx >= 0) {
          const updated: WorkspaceCollection = {
            ...existing[idx]!,
            name: cleanName,
            paths: cleanPaths,
            updatedAt: now,
          }
          const next = existing.slice()
          next[idx] = updated
          await this.#write(next)
          return updated
        }
      }
      const created: WorkspaceCollection = {
        id: `col-${now.toString(36)}-${randomBytes(3).toString('hex')}`,
        name: cleanName,
        paths: cleanPaths,
        createdAt: now,
        updatedAt: now,
      }
      await this.#write([created, ...existing])
      return created
    })
  }

  async remove(id: string): Promise<{ removed: boolean }> {
    const target = await this.#target()
    return updateFileExclusively(target, async () => {
      const { rows: existing } = await this.#read()
      const filtered = existing.filter(c => c.id !== id)
      if (filtered.length === existing.length) return { removed: false }
      await this.#write(filtered)
      return { removed: true }
    })
  }
}
