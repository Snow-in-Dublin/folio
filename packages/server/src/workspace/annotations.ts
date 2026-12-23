import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { z } from 'zod'
import { FOLIO_DIR, sha256Hex } from '@folio/shared'
import { assertNoSymlinkInside, writeJsonInside } from '../fs/containment.ts'
import { setCorruptFileAside } from '../fs/corrupt-file.ts'
import { isErrno } from '../fs/errno.ts'
import { readAfterUpdates, updateFileExclusively } from '../fs/exclusive-update.ts'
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

const MESSAGES = { symlink: 'symlink is not allowed for annotations', outside: 'annotations leave the workspace' }

export class AnnotationStore {
  readonly #root: string

  constructor(workspaceRoot: string) {
    this.#root = workspaceRoot
  }

  /** `file` is relative to the workspace. */
  #fileFor(relPath: string): { normPath: string; file: string } {
    const segments = parseRelativePath(relPath)
    if (segments.length === 0) throw new WorkspaceError('invalid_path', 'annotation path cannot be empty')
    const normPath = segments.join('/')
    if (isFolioInternalPath(normPath)) throw new WorkspaceError('invalid_path', 'annotations cannot target .folio/')
    const key = sha256Hex(Buffer.from(normPath, 'utf8')).slice(0, 24)
    return { normPath, file: `${FOLIO_DIR}/annotations/${key}.json` }
  }

  /** `corrupt` when the file exists but is not usable. It then reads as empty. */
  async #read(file: string): Promise<{ rows: BookAnnotation[]; corrupt: boolean }> {
    const target = await assertNoSymlinkInside(this.#root, file, MESSAGES)
    try {
      const parsed = annotationFileSchema.safeParse(JSON.parse(await fs.readFile(target, 'utf8')))
      return parsed.success ? { rows: parsed.data.annotations, corrupt: false } : { rows: [], corrupt: true }
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return { rows: [], corrupt: false }
      if (error instanceof SyntaxError) return { rows: [], corrupt: true }
      throw error
    }
  }

  async list(relPath: string): Promise<BookAnnotation[]> {
    const { file } = this.#fileFor(relPath)
    const target = await assertNoSymlinkInside(this.#root, file, MESSAGES)
    return readAfterUpdates(target, async () => (await this.#read(file)).rows)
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
    const { normPath, file } = this.#fileFor(input.path)
    const target = await assertNoSymlinkInside(this.#root, file, MESSAGES)
    return updateFileExclusively(target, async () => {
      const { rows: existing, corrupt } = await this.#read(file)
      if (corrupt) await setCorruptFileAside(await assertNoSymlinkInside(this.#root, file, MESSAGES))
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
      await writeJsonInside(this.#root, file, {
        version: 1,
        path: normPath,
        annotations: [...existing, entry],
      }, MESSAGES)
      return entry
    })
  }

  async remove(relPath: string, id: string): Promise<{ removed: boolean }> {
    const { normPath, file } = this.#fileFor(relPath)
    const target = await assertNoSymlinkInside(this.#root, file, MESSAGES)
    return updateFileExclusively(target, async () => {
      const { rows: existing } = await this.#read(file)
      const filtered = existing.filter(a => a.id !== id)
      if (filtered.length === existing.length) return { removed: false }
      await writeJsonInside(this.#root, file, {
        version: 1,
        path: normPath,
        annotations: filtered,
      }, MESSAGES)
      return { removed: true }
    })
  }
}
