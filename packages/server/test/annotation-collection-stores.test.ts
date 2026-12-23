import { lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AnnotationStore } from '../src/workspace/annotations.ts'
import { CollectionStore } from '../src/workspace/collections.ts'
import { listTrashEntries, softDeleteToTrash } from '../src/workspace/trash.ts'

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
})
