import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AnnotationStore } from '../src/workspace/annotations.ts'
import { CollectionStore } from '../src/workspace/collections.ts'
import { listTrashEntries, readTrashEntry, softDeleteToTrash } from '../src/workspace/trash.ts'

/** Conflict markers are the realistic way a synced or versioned workspace file breaks. */
const CONFLICT = '<<<<<<< HEAD\n{"version": 1}\n=======\n'

describe('annotation and collection stores', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'folio-ws-stores-'))
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  it('keep parallel additions', async () => {
    const annotations = new AnnotationStore(root)
    await Promise.all(Array.from({ length: 10 }, (_v, n) => annotations.add({ path: 'a.pdf', kind: 'pdf', quote: `q${n}` })))
    expect(await annotations.list('a.pdf')).toHaveLength(10)
    const collections = new CollectionStore(root)
    await Promise.all(Array.from({ length: 10 }, (_v, n) => collections.save({ name: `c${n}`, paths: [] })))
    expect(await collections.list()).toHaveLength(10)
  })

  it.each(['annotations', 'collections'] as const)('read a corrupt %s file as empty, and keep its content when adding', async kind => {
    const annotations = new AnnotationStore(root)
    const collections = new CollectionStore(root)
    const add = () => kind === 'annotations'
      ? annotations.add({ path: 'a.pdf', kind: 'pdf', quote: 'q' })
      : collections.save({ name: 'c', paths: [] })
    const list = () => kind === 'annotations' ? annotations.list('a.pdf') : collections.list()
    const remove = () => kind === 'annotations' ? annotations.remove('a.pdf', 'x') : collections.remove('x')

    await add()
    const dir = path.join(root, '.folio', ...(kind === 'annotations' ? ['annotations'] : []))
    const [name = ''] = await readdir(dir)
    await writeFile(path.join(dir, name), CONFLICT)
    expect(await list()).toEqual([])
    expect(await remove()).toEqual({ removed: false })
    expect(await readFile(path.join(dir, name), 'utf8')).toBe(CONFLICT)

    await add()
    expect(await list()).toHaveLength(1)
    const aside = (await readdir(dir)).filter(entry => entry.startsWith(`${name}.corrupt-`))
    expect(aside).toHaveLength(1)
    expect(await readFile(path.join(dir, aside[0] ?? ''), 'utf8')).toBe(CONFLICT)
  })

  it.skipIf(process.platform === 'win32')('write nothing, and move nothing to the trash, through a linked .folio', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'folio-ws-outside-'))
    try {
      await symlink(outside, path.join(root, '.folio'))
      const note = path.join(root, 'a.md')
      await writeFile(note, 'text')
      const refused = { code: 'outside_workspace' }
      await expect(new AnnotationStore(root).add({ path: 'a.pdf', kind: 'pdf', quote: 'q' })).rejects.toMatchObject(refused)
      await expect(new CollectionStore(root).save({ name: 'c', paths: [] })).rejects.toMatchObject(refused)
      await expect(softDeleteToTrash(root, note, 'a.md', await lstat(note))).rejects.toMatchObject(refused)
      await expect(listTrashEntries(root)).rejects.toMatchObject(refused)
      expect(await readFile(note, 'utf8')).toBe('text')
      expect(await readdir(outside)).toEqual([])
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('keep parallel additions across separate store instances', async () => {
    const a1 = new AnnotationStore(root)
    const a2 = new AnnotationStore(root)
    await Promise.all([
      ...Array.from({ length: 5 }, (_v, n) => a1.add({ path: 'a.pdf', kind: 'pdf', quote: `a1-${n}` })),
      ...Array.from({ length: 5 }, (_v, n) => a2.add({ path: 'a.pdf', kind: 'pdf', quote: `a2-${n}` })),
    ])
    expect(await a1.list('a.pdf')).toHaveLength(10)
    const c1 = new CollectionStore(root)
    const c2 = new CollectionStore(root)
    await Promise.all([
      ...Array.from({ length: 5 }, (_v, n) => c1.save({ name: `c1-${n}`, paths: [] })),
      ...Array.from({ length: 5 }, (_v, n) => c2.save({ name: `c2-${n}`, paths: [] })),
    ])
    expect(await c1.list()).toHaveLength(10)
  })

  it.skipIf(process.platform === 'win32')('refuses symlinked trash entries and handles corrupt trash metadata', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'folio-trash-outside-'))
    try {
      await mkdir(path.join(root, '.folio', 'trash', 'bad-json'), { recursive: true })
      await writeFile(path.join(root, '.folio', 'trash', 'bad-json', 'meta.json'), '{corrupt')
      await writeFile(path.join(outside, 'meta.json'), JSON.stringify({ id: 'linked', originalPath: 'a.md', type: 'file', deletedAt: 1, size: 1 }))
      await symlink(outside, path.join(root, '.folio', 'trash', 'linked'))

      const notFound = (id: string) => Object.assign(new Error(`missing ${id}`), { code: 'not_found' })
      const invalid = (id: string) => Object.assign(new Error(`invalid ${id}`), { code: 'invalid_path' })
      await expect(readTrashEntry(root, 'linked', invalid, notFound)).rejects.toMatchObject({ code: 'outside_workspace' })
      await expect(readTrashEntry(root, 'bad-json', invalid, notFound)).rejects.toMatchObject({ code: 'not_found' })
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })
})
