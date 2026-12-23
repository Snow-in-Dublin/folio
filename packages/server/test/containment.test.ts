import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { assertNoSymlinkInside, deepestRealPath, isSameOrInside, isStrictlyInside, writeFileInside, writeJsonInside } from '../src/fs/containment.ts'
import { corruptNameOf } from '../src/fs/corrupt-file.ts'
import { writePrivateFileAtomic } from '../src/fs/atomic-write.ts'
import { linkDirectory, tryLinkFile } from './fs-fixtures.ts'

const MESSAGES = { symlink: 'no links', outside: 'leaves root' }

describe('isSameOrInside and isStrictlyInside', () => {
  const root = path.resolve('/srv/work')
  it.each([
    ['a child', path.join(root, 'a'), true],
    ['a deep child', path.join(root, 'a', 'b'), true],
    ['a child whose name starts with two dots', path.join(root, '..notes'), true],
    ['the parent', path.dirname(root), false],
    ['a sibling that shares the name prefix', `${root}-other`, false],
    ['a child of that sibling', path.join(`${root}-other`, 'a'), false],
    ['a dotdot that climbs out', `${root}/../x`, false],
    ['a dotdot that stays in', `${root}/a/../b`, true],
    ['an unrelated absolute path', path.resolve('/etc/passwd'), false],
  ])('%s', (_name, candidate, inside) => {
    expect(isSameOrInside(root, candidate)).toBe(inside)
    expect(isStrictlyInside(root, candidate)).toBe(inside)
  })

  it('differ only for the root itself', () => {
    expect(isSameOrInside(root, root)).toBe(true)
    expect(isSameOrInside(root, `${root}/`)).toBe(true)
    expect(isStrictlyInside(root, root)).toBe(false)
    expect(isStrictlyInside(root, `${root}/a/..`)).toBe(false)
  })

  it('treat the filesystem root as containing everything', () => {
    const top = path.parse(root).root
    expect(isSameOrInside(top, root)).toBe(true)
    expect(isStrictlyInside(top, top)).toBe(false)
  })
})

describe('assertNoSymlinkInside', () => {
  let base: string
  let root: string
  beforeEach(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), 'folio-contain-')))
    root = path.join(base, 'root')
    await mkdir(path.join(root, 'dir'), { recursive: true })
    await mkdir(path.join(base, 'root-other'))
  })
  afterEach(() => rm(base, { recursive: true, force: true }))

  it('returns the absolute path of existing and missing entries', async () => {
    await writeFile(path.join(root, 'dir', 'f.json'), '{}')
    expect(await assertNoSymlinkInside(root, 'dir/f.json', MESSAGES)).toBe(path.join(root, 'dir', 'f.json'))
    expect(await assertNoSymlinkInside(root, 'new/deep/f.json', MESSAGES)).toBe(path.join(root, 'new', 'deep', 'f.json'))
    expect(await assertNoSymlinkInside(root, './dir//f.json', MESSAGES)).toBe(path.join(root, 'dir', 'f.json'))
  })

  it('refuses a symlink at any depth, even one that stays inside', async () => {
    await linkDirectory(path.join(root, 'dir'), path.join(root, 'inner'))
    await linkDirectory(base, path.join(root, 'dir', 'out'))
    for (const rel of ['inner', 'inner/x', 'dir/out', 'dir/out/x']) {
      await expect(assertNoSymlinkInside(root, rel, MESSAGES), rel).rejects.toMatchObject({ code: 'outside_workspace', message: `no links: ${rel}` })
    }
    if (await tryLinkFile(path.join(base, 'missing'), path.join(root, 'dangling'))) {
      await expect(assertNoSymlinkInside(root, 'dangling', MESSAGES)).rejects.toMatchObject({ message: 'no links: dangling' })
    }
  })

  it('accepts a root that is itself reached through a symlink, and answers with real paths', async () => {
    await linkDirectory(root, path.join(base, 'alias'))
    expect(await assertNoSymlinkInside(path.join(base, 'alias'), 'dir/f', MESSAGES)).toBe(path.join(root, 'dir', 'f'))
  })

  it.each(['..', '../root-other/x', 'dir/../../x', 'dir/../x', '/etc/passwd', '', '.', 'dir\\x', 'dir/f\0.json'])('refuses %j', async rel => {
    await expect(assertNoSymlinkInside(root, rel, MESSAGES)).rejects.toMatchObject({ code: 'outside_workspace', message: `leaves root: ${rel}` })
  })

  it('gives consecutive corrupt backup names unique suffixes', () => {
    const names = new Set(Array.from({ length: 10 }, () => corruptNameOf('/tmp/settings.yml')))
    expect(names.size).toBe(10)
  })

  it('resolves the existing part of a missing path', async () => {
    await linkDirectory(root, path.join(base, 'alias'))
    expect(await deepestRealPath(path.join(base, 'alias', 'x', 'y'))).toBe(path.join(root, 'x', 'y'))
  })

  it('writes below a root that does not exist yet and lies behind a symlink', async () => {
    await linkDirectory(root, path.join(base, 'alias'))
    const target = await writeJsonInside(path.join(base, 'alias', 'drafts'), 'ws/a.json', { a: 1 }, MESSAGES)
    expect(target).toBe(path.join(root, 'drafts', 'ws', 'a.json'))
    expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({ a: 1 })
    expect(await readdir(path.dirname(target))).toEqual(['a.json'])
    if (process.platform !== 'win32') expect((await stat(target)).mode & 0o777).toBe(0o600)
  })

  it('does not write through a symlink, and removes its temp file when the rename fails', async () => {
    await linkDirectory(path.join(base, 'root-other'), path.join(root, 'out'))
    await expect(writeFileInside(root, 'out/x', Buffer.from('x'), MESSAGES)).rejects.toMatchObject({ code: 'outside_workspace' })
    expect(await readdir(path.join(base, 'root-other'))).toEqual([])
    await mkdir(path.join(root, 'dir', 'taken', 'child'), { recursive: true })
    await expect(writeFileInside(root, 'dir/taken', Buffer.from('x'), MESSAGES)).rejects.toThrow()
    expect(await readdir(path.join(root, 'dir'))).toEqual(['taken'])
  })
})

describe('private atomic writes', () => {
  it('are owner-only even over a readable file, and leave nothing behind on failure', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'folio-atomic-'))
    try {
      const file = path.join(dir, 'nested', 'a.json')
      await writePrivateFileAtomic(file, 'one')
      await chmod(file, 0o644)
      await writePrivateFileAtomic(file, 'two')
      expect(await readFile(file, 'utf8')).toBe('two')
      if (process.platform !== 'win32') {
        expect((await stat(file)).mode & 0o777).toBe(0o600)
        expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700)
      }
      await mkdir(path.join(dir, 'taken', 'child'), { recursive: true })
      await expect(writePrivateFileAtomic(path.join(dir, 'taken'), 'x')).rejects.toThrow()
      expect((await readdir(dir)).sort()).toEqual(['nested', 'taken'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
