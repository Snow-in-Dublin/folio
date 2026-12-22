import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { FOLIO_DIR } from '@folio/shared'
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

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === code
}

async function writeJsonAtomic(filePath: string, payload: unknown): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true })
  const tempPath = path.join(dir, `.folio-tmp-${randomBytes(6).toString('hex')}`)
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    await fs.rename(tempPath, filePath)
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export class CollectionStore {
  readonly #filePath: string
  #queue: Promise<unknown> = Promise.resolve()

  constructor(workspaceRoot: string) {
    this.#filePath = path.join(workspaceRoot, FOLIO_DIR, 'collections.json')
  }

  #enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(op, op)
    this.#queue = run.then(() => undefined, () => undefined)
    return run
  }

  async #read(): Promise<WorkspaceCollection[]> {
    try {
      const parsed = collectionsFileSchema.safeParse(JSON.parse(await fs.readFile(this.#filePath, 'utf8')))
      return parsed.success ? parsed.data.collections : []
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return []
      if (error instanceof SyntaxError) return []
      throw error
    }
  }

  async list(): Promise<WorkspaceCollection[]> {
    return this.#read()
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
    return this.#enqueue(async () => {
      const existing = await this.#read()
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
          await writeJsonAtomic(this.#filePath, { version: 1, collections: next })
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
      await writeJsonAtomic(this.#filePath, { version: 1, collections: [created, ...existing] })
      return created
    })
  }

  async remove(id: string): Promise<{ removed: boolean }> {
    return this.#enqueue(async () => {
      const existing = await this.#read()
      const filtered = existing.filter(c => c.id !== id)
      if (filtered.length === existing.length) return { removed: false }
      await writeJsonAtomic(this.#filePath, { version: 1, collections: filtered })
      return { removed: true }
    })
  }
}
