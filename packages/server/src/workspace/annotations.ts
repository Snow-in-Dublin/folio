import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { FOLIO_DIR, sha256Hex } from '@folio/shared'
import { isFolioInternalPath } from './guard.ts'
import { WorkspaceError, parseRelativePath } from './workspace.ts'

export const bookAnnotationSchema = z.object({
  id: z.string().min(1).max(128),
  path: z.string().min(1).max(4096),
  kind: z.enum(['pdf', 'epub']),
  page: z.number().int().positive().optional(),
  section: z.string().max(512).optional(),
  quote: z.string().min(1).max(4000),
  note: z.string().max(2000).optional(),
  color: z.enum(['yellow', 'blue', 'green']),
  createdAt: z.number().finite().nonnegative(),
})

export type BookAnnotation = z.infer<typeof bookAnnotationSchema>

const annotationFileSchema = z.object({
  version: z.literal(1),
  path: z.string().min(1).max(4096),
  annotations: z.array(bookAnnotationSchema),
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

export class AnnotationStore {
  readonly #root: string
  readonly #queues = new Map<string, Promise<unknown>>()

  constructor(workspaceRoot: string) {
    this.#root = workspaceRoot
  }

  #fileFor(relPath: string): { normPath: string; filePath: string } {
    const segments = parseRelativePath(relPath)
    if (segments.length === 0) throw new WorkspaceError('invalid_path', 'annotation path cannot be empty')
    const normPath = segments.join('/')
    if (isFolioInternalPath(normPath)) throw new WorkspaceError('invalid_path', 'annotations cannot target .folio/')
    const key = sha256Hex(Buffer.from(normPath, 'utf8')).slice(0, 24)
    return { normPath, filePath: path.join(this.#root, FOLIO_DIR, 'annotations', `${key}.json`) }
  }

  #enqueue<T>(key: string, op: () => Promise<T>): Promise<T> {
    const prev = this.#queues.get(key) ?? Promise.resolve()
    const run = prev.then(op, op)
    const tail = run.then(() => undefined, () => undefined)
    this.#queues.set(key, tail)
    void tail.then(() => {
      if (this.#queues.get(key) === tail) this.#queues.delete(key)
    })
    return run
  }

  async #read(filePath: string): Promise<BookAnnotation[]> {
    try {
      const parsed = annotationFileSchema.safeParse(JSON.parse(await fs.readFile(filePath, 'utf8')))
      return parsed.success ? parsed.data.annotations : []
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return []
      if (error instanceof SyntaxError) return []
      throw error
    }
  }

  async list(relPath: string): Promise<BookAnnotation[]> {
    const { filePath } = this.#fileFor(relPath)
    return this.#read(filePath)
  }

  async add(input: {
    path: string
    kind: 'pdf' | 'epub'
    page?: number
    section?: string
    quote: string
    note?: string
    color?: 'yellow' | 'blue' | 'green'
  }): Promise<BookAnnotation> {
    const { normPath, filePath } = this.#fileFor(input.path)
    return this.#enqueue(filePath, async () => {
      const existing = await this.#read(filePath)
      const entry: BookAnnotation = {
        id: `ann-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
        path: normPath,
        kind: input.kind,
        ...(input.page === undefined ? {} : { page: input.page }),
        ...(input.section === undefined ? {} : { section: input.section }),
        quote: input.quote.trim().slice(0, 4000),
        ...(input.note === undefined || input.note.trim() === '' ? {} : { note: input.note.trim().slice(0, 2000) }),
        color: input.color ?? 'yellow',
        createdAt: Date.now(),
      }
      await writeJsonAtomic(filePath, {
        version: 1,
        path: normPath,
        annotations: [...existing, entry],
      })
      return entry
    })
  }

  async remove(relPath: string, id: string): Promise<{ removed: boolean }> {
    const { normPath, filePath } = this.#fileFor(relPath)
    return this.#enqueue(filePath, async () => {
      const existing = await this.#read(filePath)
      const filtered = existing.filter(a => a.id !== id)
      if (filtered.length === existing.length) return { removed: false }
      await writeJsonAtomic(filePath, {
        version: 1,
        path: normPath,
        annotations: filtered,
      })
      return { removed: true }
    })
  }
}
