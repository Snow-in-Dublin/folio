import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FsChange } from '../src/gateway.ts'
import { Workspace, WorkspaceError, parseRelativePath } from '../src/workspace/workspace.ts'
import type { WorkspaceErrorCode } from '../src/workspace/workspace.ts'
import { windows, linkDirectory } from './fs-fixtures.ts'
import { barrier } from './helpers.ts'

let base: string
let root: string
let outside: string
let ws: Workspace

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'wb-ws-'))
  root = join(base, 'workspace')
  outside = join(base, 'outside')
  await mkdir(root)
  await mkdir(outside)
  await writeFile(join(outside, 'secret.txt'), 'top secret')
  ws = await Workspace.open(root)
})

afterEach(async () => {
  ws.close()
  await rm(base, { recursive: true, force: true })
})

async function failure(promise: Promise<unknown>): Promise<WorkspaceError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(WorkspaceError)
    return error as WorkspaceError
  }
  throw new Error('expected the operation to fail')
}

async function expectCode(promise: Promise<unknown>, code: WorkspaceErrorCode): Promise<void> {
  expect((await failure(promise)).code).toBe(code)
}

describe('parseRelativePath', () => {
  it('normalizes empty and dot segments', () => {
    expect(parseRelativePath('')).toEqual([])
    expect(parseRelativePath('.')).toEqual([])
    expect(parseRelativePath('a//b/./c/')).toEqual(['a', 'b', 'c'])
    expect(parseRelativePath('笔记/线代 第3讲.md')).toEqual(['笔记', '线代 第3讲.md'])
    expect(parseRelativePath('..foo/bar..', 'linux')).toEqual(['..foo', 'bar..'])
    expect(() => parseRelativePath('..foo/bar..', 'win32')).toThrowError(WorkspaceError)
  })

  it.each([
    '..',
    '../x',
    'a/../x',
    'a/..',
    '/etc/passwd',
    '/',
    'C:\\Windows\\win.ini',
    'C:/Windows',
    'c:foo',
    'a\\b',
    '..\\x',
    'a\0b',
    'x'.repeat(256),
    `${'a/'.repeat(3000)}z`,
  ])('rejects %j', input => {
    expect(() => parseRelativePath(input)).toThrowError(WorkspaceError)
    try {
      parseRelativePath(input)
    } catch (error) {
      expect((error as WorkspaceError).code).toBe('invalid_path')
    }
  })
})

describe('open', () => {
  it('uses the canonical path and refuses missing roots and files', async () => {
    const viaLink = join(base, 'link-to-workspace')
    await linkDirectory(root, viaLink)
    const opened = await Workspace.open(viaLink)
    expect(opened.root).toBe(ws.root)
    await expectCode(Workspace.open(join(base, 'nope')), 'not_found')
    await writeFile(join(base, 'file'), '')
    await expectCode(Workspace.open(join(base, 'file')), 'not_a_directory')
  })
})

describe('read / write / list', () => {
  it('creates exclusively and leaves occupied entries and their bytes alone', async () => {
    const bytes = Buffer.from([255, 0, 254])
    await ws.create('original.bin', bytes.toString('base64'), { encoding: 'base64' })
    await expectCode(ws.create('original.bin', 'different'), 'exists')
    await mkdir(join(root, 'folder'))
    if (windows) await linkDirectory('folder', join(root, 'alias'))
    else await symlink('original.bin', join(root, 'alias'))
    await expectCode(ws.create('folder', ''), 'exists')
    await expectCode(ws.create('alias', ''), 'exists')
    await expectCode(ws.create('missing/deep/file.md', 'x'), 'not_found')
    await linkDirectory(outside, join(root, 'outside'))
    await expectCode(ws.create('outside/secret.txt', ''), 'outside_workspace')
    const small = await Workspace.open(root, { maxWriteBytes: 2 })
    await expectCode(small.create('large', bytes.toString('base64'), { encoding: 'base64' }), 'too_large')
    expect(await readFile(join(root, 'original.bin'))).toEqual(bytes)
    expect(await readdir(root)).toEqual(['alias', 'folder', 'original.bin', 'outside'])
  })

  it('uses exclusive publication even when another caller creates the name after temp preparation', { tags: ['r1-a'] }, async () => {
    const ready = barrier()
    const created = ws.create('race.bin', 'mine', { mutation: { check() {}, async authorize() {}, async commit(fn) {
      await ready.pause()
      return fn()
    } } })
    const rejected = expectCode(created, 'exists')
    try {
      await ready.entered
      await writeFile(join(root, 'race.bin'), Buffer.from([0xff]))
    } finally {
      ready.release()
    }
    await rejected
    expect(await readFile(join(root, 'race.bin'))).toEqual(Buffer.from([0xff]))
    expect(await readdir(root)).toEqual(['race.bin'])
  })

  it('serializes symlink aliases across Workspace instances and advances a future disk timestamp', async () => {
    const target = join(root, 'note.md')
    await ws.write('note.md', 'initial')
    const future = new Date(Date.now() + 60_000)
    await utimes(target, future, future)
    const { mtimeMs } = await ws.read('note.md')
    const alias = windows ? 'linked/note.md' : 'alias.md'
    if (windows) await linkDirectory(root, join(root, 'linked'))
    else await symlink('note.md', join(root, alias))
    const second = await Workspace.open(root)
    const ready = barrier()
    const first = ws.write('note.md', 'winner', { expectedMtimeMs: mtimeMs, mutation: { check() {}, async authorize() {}, async commit(fn) {
      await ready.pause()
      return fn()
    } } })
    await ready.entered
    const loser = second.write(alias, 'loser', { expectedMtimeMs: mtimeMs })
    const rejected = expect(loser).rejects.toMatchObject({ code: 'conflict', data: { kind: 'file_version', path: alias, latest: { state: 'file', encoding: 'utf8', content: 'winner' } } })
    ready.release()
    const saved = await first
    expect(saved.mtimeMs).toBeGreaterThan(mtimeMs)
    expect((await stat(target)).mtimeMs).toBe(saved.mtimeMs)
    await rejected
  })

  it('releases the queue after failure and supplies bounded conflict snapshots', async () => {
    const small = await Workspace.open(root, { maxReadBytes: 2 })
    const { mtimeMs } = await small.write('note', 'large')
    const ready = barrier()
    const first = small.write('note', 'bad', { mutation: { check() {}, async authorize() {}, async commit() {
      await ready.pause()
      throw new WorkspaceError('read_only', 'test failure')
    } } })
    const rejected = expectCode(first, 'read_only')
    await ready.entered
    const second = small.write('note', 'ok', { expectedMtimeMs: mtimeMs })
    ready.release()
    await rejected
    await second
    const large = await small.write('note', 'large again')
    expect((await failure(small.write('note', 'x', { expectedMtimeMs: mtimeMs }))).data).toEqual({ kind: 'file_version', path: 'note', latest: { state: 'file', ...large } })
    await small.delete('note')
    expect((await failure(small.write('note', 'x', { expectedMtimeMs: large.mtimeMs }))).data).toEqual({ kind: 'file_version', path: 'note', latest: { state: 'missing' } })
    expect((await readdir(root)).filter(name => name !== '.folio')).toEqual([])
    const trashed = await small.listTrash()
    expect(trashed.map(entry => entry.originalPath)).toContain('note')
    await small.restoreTrash(trashed[0]!.id)
    expect(await readFile(join(root, 'note'), 'utf8')).toBe('large again')
  })

  it('rechecks the disk baseline immediately before replacement', { tags: ['r1-a'] }, async () => {
    const { mtimeMs } = await ws.write('note.md', 'old')
    const ready = barrier()
    const save = ws.write('note.md', 'new', { expectedMtimeMs: mtimeMs, mutation: { check() {}, async authorize() {}, async commit(fn) {
      await ready.pause()
      return fn()
    } } })
    const rejected = expect(save).rejects.toMatchObject({ code: 'conflict', data: { latest: { content: 'external' } } })
    try {
      await ready.entered
      await writeFile(join(root, 'note.md'), 'external')
    } finally {
      ready.release()
    }
    await rejected
    expect(await readFile(join(root, 'note.md'), 'utf8')).toBe('external')
    expect(await readdir(root)).toEqual(['note.md'])
  })
  it('writes, reads back, and reports size and mtime', async () => {
    const written = await ws.write('notes/a.md', '# 你好\n', { createDirs: true })
    expect(written.size).toBe(Buffer.byteLength('# 你好\n'))
    const read = await ws.read('notes/a.md')
    expect(read).toMatchObject({ path: 'notes/a.md', encoding: 'utf8', content: '# 你好\n', size: written.size, mtimeMs: written.mtimeMs })
    expect(await readFile(join(root, 'notes', 'a.md'), 'utf8')).toBe('# 你好\n')
  })

  it('supports base64 for binary data', async () => {
    const bytes = Buffer.from([0, 255, 1, 254])
    await ws.write('bin.dat', bytes.toString('base64'), { encoding: 'base64' })
    expect(Buffer.from(await readFile(join(root, 'bin.dat')))).toEqual(bytes)
    expect((await ws.read('bin.dat', 'base64')).content).toBe(bytes.toString('base64'))
  })

  it('writes atomically: no temp files are left behind and permissions are kept', async () => {
    await writeFile(join(root, 'run.sh'), 'old')
    await chmod(join(root, 'run.sh'), 0o755)
    const originalMode = (await stat(join(root, 'run.sh'))).mode & 0o777
    await ws.write('run.sh', 'new')
    expect((await stat(join(root, 'run.sh'))).mode & 0o777).toBe(windows ? originalMode : 0o755)
    const { entries } = await ws.list('', { includeHidden: true })
    expect(entries.map(e => e.name)).toEqual(['run.sh'])
  })

  it('does not create parent folders unless asked', async () => {
    await expectCode(ws.write('missing/dir/a.md', 'x'), 'not_found')
    await ws.write('missing/dir/a.md', 'x', { createDirs: true })
    expect((await ws.read('missing/dir/a.md')).content).toBe('x')
  })

  it('detects conflicting writes with expectedMtimeMs', async () => {
    const first = await ws.write('a.md', 'one')
    await ws.write('a.md', 'two', { expectedMtimeMs: first.mtimeMs }) // matches
    const stale = first.mtimeMs
    await new Promise(r => setTimeout(r, 15))
    await writeFile(join(root, 'a.md'), 'edited elsewhere')
    await expectCode(ws.write('a.md', 'three', { expectedMtimeMs: stale }), 'conflict')
    expect((await ws.read('a.md')).content).toBe('edited elsewhere')
    await expectCode(ws.write('new.md', 'x', { expectedMtimeMs: 1 }), 'conflict')
  })

  it('enforces size limits and file/dir types', async () => {
    const small = await Workspace.open(root, { maxReadBytes: 10, maxWriteBytes: 10 })
    await expectCode(small.write('big.txt', 'x'.repeat(11)), 'too_large')
    await writeFile(join(root, 'big.txt'), 'x'.repeat(11))
    await expectCode(small.read('big.txt'), 'too_large')
    await mkdir(join(root, 'dir'))
    await expectCode(ws.read('dir'), 'not_a_file')
    await expectCode(ws.write('dir', 'x'), 'not_a_file')
    await expectCode(ws.read('nope.md'), 'not_found')
    await expectCode(ws.write('', 'x'), 'invalid_path')
    await writeFile(join(root, 'file'), '')
    await expectCode(ws.read('file/inner'), 'not_a_directory')
    await expectCode(ws.write('file/inner', 'x'), 'not_a_directory')
  })

  it('lists directories first, hides dot entries by default, and can recurse', async () => {
    await mkdir(join(root, 'b-dir'))
    await mkdir(join(root, 'a-dir', 'deep'), { recursive: true })
    await writeFile(join(root, 'z.md'), '')
    await writeFile(join(root, 'file10.md'), '')
    await writeFile(join(root, 'file2.md'), '')
    await writeFile(join(root, '.hidden'), '')
    await writeFile(join(root, 'a-dir', 'deep', 'n.md'), 'n')

    const top = await ws.list()
    expect(top.entries.map(e => `${e.type}:${e.name}`)).toEqual(['dir:a-dir', 'dir:b-dir', 'file:file2.md', 'file:file10.md', 'file:z.md'])
    expect(top.truncated).toBe(false)
    expect((await ws.list('', { includeHidden: true })).entries.map(e => e.name)).toContain('.hidden')

    const all = await ws.list('', { recursive: true })
    expect(all.entries.map(e => e.path)).toContain('a-dir/deep/n.md')
    expect(all.entries.find(e => e.path === 'a-dir/deep/n.md')).toMatchObject({ type: 'file', size: 1, name: 'n.md' })
    expect((await ws.list('a-dir')).entries.map(e => e.path)).toEqual(['a-dir/deep'])
    await expectCode(ws.list('z.md'), 'not_a_directory')
    await expectCode(ws.list('nope'), 'not_found')
  })

  it('truncates huge listings', async () => {
    const tiny = await Workspace.open(root, { maxListEntries: 3 })
    for (const n of [1, 2, 3, 4, 5]) await writeFile(join(root, `f${n}.md`), '')
    const result = await tiny.list()
    expect(result.entries).toHaveLength(3)
    expect(result.truncated).toBe(true)
  })

  it('shows .folio when listed explicitly', async () => {
    await mkdir(join(root, '.folio', 'presets'), { recursive: true })
    expect((await ws.list('.folio')).entries.map(e => e.name)).toEqual(['presets'])
  })
})

describe('mkdir / rename / delete', () => {
  it('creates nested folders and is idempotent', async () => {
    await ws.mkdir('a/b/c')
    await ws.mkdir('a/b/c')
    expect((await stat(join(root, 'a', 'b', 'c'))).isDirectory()).toBe(true)
    await writeFile(join(root, 'f'), '')
    await expectCode(ws.mkdir('f'), 'exists')
    await expectCode(ws.mkdir('f/sub'), 'not_a_directory')
  })

  it('renames files and folders, never overwriting', async () => {
    await ws.write('a.md', 'A')
    await ws.write('b.md', 'B')
    await ws.mkdir('dir')
    await ws.rename('a.md', 'dir/a2.md')
    expect((await ws.read('dir/a2.md')).content).toBe('A')
    await expectCode(ws.rename('b.md', 'dir'), 'exists')
    await expectCode(ws.rename('b.md', 'dir/a2.md'), 'exists')
    await expectCode(ws.rename('missing.md', 'x.md'), 'not_found')
    await expectCode(ws.rename('b.md', 'nodir/x.md'), 'not_found')
    await ws.rename('dir', 'renamed')
    expect((await ws.read('renamed/a2.md')).content).toBe('A')
    await expectCode(ws.rename('', 'x'), 'invalid_path')
    await expectCode(ws.rename('b.md', ''), 'invalid_path')
  })

  it('refuses to move a folder into itself', async () => {
    await ws.mkdir('a/b')
    await expectCode(ws.rename('a', 'a/b/a'), 'invalid_path')
    await expectCode(ws.rename('a', 'a/x'), 'invalid_path')
    await expectCode(ws.rename('a', 'a/..x'), 'invalid_path')
  })

  it('deletes files, empty folders, and non-empty folders only when recursive', async () => {
    await ws.write('a.md', 'A')
    await ws.delete('a.md')
    await expectCode(ws.read('a.md'), 'not_found')
    await ws.mkdir('empty')
    await ws.delete('empty')
    await ws.write('full/x.md', 'x', { createDirs: true })
    await expectCode(ws.delete('full'), 'not_empty')
    await ws.delete('full', { recursive: true })
    await expectCode(ws.list('full'), 'not_found')
    await expectCode(ws.delete('full'), 'not_found')
    await expectCode(ws.delete(''), 'invalid_path')
    await expectCode(ws.delete('.'), 'invalid_path')
  })
})

describe('path traversal', () => {
  const attempts = ['../outside/secret.txt', 'a/../../outside/secret.txt', '/etc/passwd', 'C:\\Windows\\win.ini', '..\\outside\\secret.txt', `${'../'.repeat(20)}etc/passwd`]

  it('rejects every operation that names a path outside the root', async () => {
    for (const attempt of attempts) {
      await expectCode(ws.read(attempt), 'invalid_path')
      await expectCode(ws.write(attempt, 'pwned'), 'invalid_path')
      await expectCode(ws.list(attempt), 'invalid_path')
      await expectCode(ws.mkdir(attempt), 'invalid_path')
      await expectCode(ws.delete(attempt), 'invalid_path')
      await expectCode(ws.rename(attempt, 'x'), 'invalid_path')
      await expectCode(ws.rename('x', attempt), 'invalid_path')
    }
    expect(await readFile(join(outside, 'secret.txt'), 'utf8')).toBe('top secret')
  })

  it('a sibling folder that merely starts with the root name is not inside', async () => {
    await mkdir(join(base, 'workspace-evil'))
    await writeFile(join(base, 'workspace-evil', 'x.txt'), 'x')
    await linkDirectory(join(base, 'workspace-evil'), join(root, 'evil'))
    await expectCode(ws.read('evil/x.txt'), 'outside_workspace')
  })
})

describe('symlinks', () => {
  const insideFile = windows ? 'in-file/in.md' : 'in-file'
  const outsideFile = windows ? 'out-file/secret.txt' : 'out-file'
  beforeEach(async () => {
    await linkDirectory(outside, join(root, 'out-dir')) // directory outside
    if (windows) await linkDirectory(outside, join(root, 'out-file'))
    else await symlink(join(outside, 'secret.txt'), join(root, 'out-file')) // file outside
    await symlink(join(outside, 'does-not-exist'), join(root, 'out-dangling'), windows ? 'junction' : 'file') // dangling, outside
    await linkDirectory('..', join(root, 'up')) // relative link to the parent of root
    await mkdir(join(root, 'real'))
    await writeFile(join(root, 'real', 'in.md'), 'inside')
    await linkDirectory('real', join(root, 'in-dir')) // link inside
    if (windows) await linkDirectory('real', join(root, 'in-file'))
    else await symlink('real/in.md', join(root, 'in-file'))
  })

  it('reads through links that stay inside', async () => {
    expect((await ws.read('in-dir/in.md')).content).toBe('inside')
    expect((await ws.read(insideFile)).content).toBe('inside')
  })

  it('refuses to read through links that leave the workspace', async () => {
    await expectCode(ws.read(outsideFile), 'outside_workspace')
    await expectCode(ws.read('out-dir/secret.txt'), 'outside_workspace')
    await expectCode(ws.read('up/outside/secret.txt'), 'outside_workspace')
    await expectCode(ws.read('out-dangling'), 'outside_workspace')
  })

  it('refuses to list a linked directory that leaves the workspace', async () => {
    await expectCode(ws.list('out-dir'), 'outside_workspace')
    await expectCode(ws.list('up'), 'outside_workspace')
  })

  it('refuses to write, create or move into the outside through links', async () => {
    await expectCode(ws.write(outsideFile, 'pwned'), 'outside_workspace')
    await expectCode(ws.write('out-dir/new.txt', 'pwned'), 'outside_workspace')
    await expectCode(ws.write('out-dir/sub/new.txt', 'pwned', { createDirs: true }), 'outside_workspace')
    await expectCode(ws.write('out-dangling', 'pwned'), 'outside_workspace')
    await expectCode(ws.mkdir('out-dir/sub'), 'outside_workspace')
    await ws.write('mine.md', 'mine')
    await expectCode(ws.rename('mine.md', 'out-dir/mine.md'), 'outside_workspace')
    await expectCode(ws.rename('out-dir/secret.txt', 'stolen.txt'), 'outside_workspace')
    await expectCode(ws.delete('out-dir/secret.txt'), 'outside_workspace')
    expect(await readFile(join(outside, 'secret.txt'), 'utf8')).toBe('top secret')
    await expect(stat(join(outside, 'new.txt'))).rejects.toThrow()
    await expect(stat(join(outside, 'sub'))).rejects.toThrow()
    await expect(stat(join(outside, 'mine.md'))).rejects.toThrow()
    await expect(stat(join(outside, 'does-not-exist'))).rejects.toThrow()
  })

  it('writes through an inside link without replacing the link', async () => {
    await ws.write(insideFile, 'changed')
    expect((await lstat(join(root, 'in-file'))).isSymbolicLink()).toBe(true)
    expect(await readFile(join(root, 'real', 'in.md'), 'utf8')).toBe('changed')
    await ws.write('in-dir/new.md', 'n')
    expect(await readFile(join(root, 'real', 'new.md'), 'utf8')).toBe('n')
  })

  it('deleting or renaming a link acts on the link, not on its target', async () => {
    await ws.rename('out-file', 'moved-link')
    expect((await lstat(join(root, 'moved-link'))).isSymbolicLink()).toBe(true)
    expect(await readlink(join(root, 'moved-link'))).toBe(windows ? outside : join(outside, 'secret.txt'))
    await ws.delete('moved-link')
    await ws.delete('out-dir') // a link to a directory: must not need recursive, must not touch the target
    await ws.delete('out-dangling')
    expect(await readFile(join(outside, 'secret.txt'), 'utf8')).toBe('top secret')
    await expectCode(ws.read('moved-link'), 'not_found')
  })

  it('recursive delete does not follow links inside the tree', async () => {
    await mkdir(join(root, 'tree'))
    await linkDirectory(outside, join(root, 'tree', 'escape'))
    await writeFile(join(root, 'tree', 'f.md'), 'f')
    await ws.delete('tree', { recursive: true })
    expect(await readFile(join(outside, 'secret.txt'), 'utf8')).toBe('top secret')
  })

  it('lists links as links and does not descend into them when recursing', async () => {
    const { entries } = await ws.list('', { recursive: true })
    expect(entries.find(e => e.name === 'out-dir')?.type).toBe('symlink')
    expect(entries.some(e => e.path.startsWith('out-dir/'))).toBe(false)
    expect(entries.some(e => e.name === 'secret.txt')).toBe(false)
  })

  it('a link swapped in for a directory later is still caught on the next call', async () => {
    await mkdir(join(root, 'swap'))
    await ws.write('swap/a.md', 'a')
    await rm(join(root, 'swap'), { recursive: true })
    await linkDirectory(outside, join(root, 'swap'))
    await expectCode(ws.write('swap/a.md', 'a'), 'outside_workspace')
  })
})

describe('preset files', () => {
  it('reads .md files of the given kinds and ignores everything else', async () => {
    await ws.write('.folio/presets/completion/notes.md', 'one', { createDirs: true })
    await ws.write('.folio/presets/completion/readme.txt', 'no', { createDirs: true })
    await ws.write('.folio/presets/note/lecture.md', 'two', { createDirs: true })
    expect(await ws.readPresetFiles(['completion', 'preprocess', 'note'])).toEqual([
      { kind: 'completion', id: 'notes', content: 'one' },
      { kind: 'note', id: 'lecture', content: 'two' },
    ])
    expect(await Workspace.open(base).then(w => w.readPresetFiles(['completion']))).toEqual([])
  })
})

describe('watching', () => {
  /**
   * Changes seen until there are `until` of them, or until `until` itself is a changed path. Wait for a path when
   * the first event may be another one: FSEvents on macOS still delivers what happened just before the watch began,
   * including the creation of the root, which it names after the root itself.
   */
  async function collect(until: number | string, act: () => Promise<void>): Promise<FsChange[]> {
    const seen: FsChange[] = []
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; saw ${JSON.stringify(seen)}`)), 5000)
      const off = ws.onChange(changes => {
        seen.push(...changes)
        if (typeof until === 'number' ? seen.length >= until : seen.some(change => change.path === until)) {
          clearTimeout(timer)
          off()
          resolve()
        }
      })
    })
    await new Promise(r => setTimeout(r, 100)) // let the OS watcher settle
    await act()
    await done
    return seen
  }

  it('reports external creations, modifications, deletions and folders', async () => {
    const created = await collect('ext.md', () => writeFile(join(root, 'ext.md'), 'x'))
    expect(created).toContainEqual({ kind: 'change', path: 'ext.md', isDir: false })

    const removed = await collect('ext.md', () => rm(join(root, 'ext.md')))
    expect(removed).toContainEqual({ kind: 'unlink', path: 'ext.md' })

    const dir = await collect('newdir', () => mkdir(join(root, 'newdir')))
    expect(dir).toContainEqual({ kind: 'change', path: 'newdir', isDir: true })

    const nested = await collect('newdir/n.md', () => writeFile(join(root, 'newdir', 'n.md'), 'n'))
    expect(nested).toContainEqual({ kind: 'change', path: 'newdir/n.md', isDir: false })
  })

  it('reports its own writes but never the atomic-write temp files or .git', async () => {
    await mkdir(join(root, '.git'))
    const seen = await collect('own.md', async () => {
      await writeFile(join(root, '.git', 'HEAD'), 'ref')
      await ws.write('own.md', 'x')
    })
    await new Promise(r => setTimeout(r, 200))
    expect(seen.map(c => c.path)).toContain('own.md')
    expect(seen.some(c => c.path.includes('.folio-tmp-') || c.path.startsWith('.git'))).toBe(false)
  })

  it('survives a symlink loop inside the workspace', async () => {
    await linkDirectory('.', join(root, 'loop'))
    const seen = await collect('after-loop.md', () => writeFile(join(root, 'after-loop.md'), 'x'))
    expect(seen.map(c => c.path)).toContain('after-loop.md')
  })

  it('stops the OS watcher when the last listener leaves', async () => {
    expect(ws.watching).toBe(false)
    const off = ws.onChange(() => undefined)
    expect(ws.watching).toBe(true)
    off()
    expect(ws.watching).toBe(false)
  })

  it('paginates workspace videos without truncating after mixed non-video entries', async () => {
    const capped = await Workspace.open(root, { maxListEntries: 5 })
    await mkdir(join(root, 'docs'))
    for (let i = 0; i < 12; i += 1) {
      await writeFile(join(root, 'docs', `note-${i}.md`), `# ${i}`)
    }
    await mkdir(join(root, 'zyx-videos'))
    await writeFile(join(root, 'zyx-videos', 'lec1.mp4'), 'v1')
    await writeFile(join(root, 'zyx-videos', 'lec2.mkv'), 'v2')
    await writeFile(join(root, 'zyx-videos', 'lec10.mp4'), 'v10')

    // Unfiltered recursive list hits maxListEntries=5 before reaching zyx-videos
    const raw = await capped.list('', { recursive: true })
    expect(raw.truncated).toBe(true)
    expect(raw.entries.some(e => e.path.endsWith('.mp4'))).toBe(false)

    // Video-filtered paged list discovers all 3 videos in natural order across pages
    const page1 = await capped.list('', { recursive: true, kind: 'video', offset: 0, limit: 2 })
    expect(page1.total).toBe(3)
    expect(page1.truncated).toBe(true)
    expect(page1.nextOffset).toBe(2)
    expect(page1.entries.map(e => e.path)).toEqual(['zyx-videos/lec1.mp4', 'zyx-videos/lec2.mkv'])

    const page2 = await capped.list('', { recursive: true, kind: 'video', offset: page1.nextOffset, limit: 2 })
    expect(page2.total).toBe(3)
    expect(page2.truncated).toBe(false)
    expect(page2.nextOffset).toBeUndefined()
    expect(page2.entries.map(e => e.path)).toEqual(['zyx-videos/lec10.mp4'])
  })

  it('refuses versioned delete when the file changed on disk and deletes when mtime matches', async () => {
    const first = await ws.write('.folio/presets/chat/tutor.md', 'v1', { createDirs: true })
    const second = await ws.write('.folio/presets/chat/tutor.md', 'v2', { expectedMtimeMs: first.mtimeMs })
    expect(second.mtimeMs).not.toBe(first.mtimeMs)

    await expect(ws.delete('.folio/presets/chat/tutor.md', { expectedMtimeMs: first.mtimeMs })).rejects.toMatchObject({
      code: 'conflict',
    })
    expect((await ws.read('.folio/presets/chat/tutor.md')).content).toBe('v2')

    await ws.delete('.folio/presets/chat/tutor.md', { expectedMtimeMs: second.mtimeMs })
    await expect(ws.read('.folio/presets/chat/tutor.md')).rejects.toMatchObject({ code: 'not_found' })
  })

  it('blocks restoring trash into .folio/ and preserves concurrent annotations and collections', async () => {
    const { AnnotationStore } = await import('../src/workspace/annotations.ts')
    const { CollectionStore } = await import('../src/workspace/collections.ts')
    const { assertBrowserWritable } = await import('../src/workspace/guard.ts')

    await ws.write('notes/keep.md', 'hello', { createDirs: true })
    await ws.delete('notes/keep.md')
    const trash = await ws.listTrash()
    expect(trash).toHaveLength(1)
    expect(trash[0]?.originalPath).toBe('notes/keep.md')

    const { destRel } = await ws.resolveTrashDestination(trash[0]!.id, '.folio/settings.yml')
    expect(() => assertBrowserWritable(destRel)).toThrow()

    await ws.restoreTrash(trash[0]!.id)
    expect((await ws.read('notes/keep.md')).content).toBe('hello')
    expect(await ws.listTrash()).toHaveLength(0)

    const annotations = new AnnotationStore(ws.root)
    await expect(annotations.list('.folio/secret.pdf')).rejects.toMatchObject({ code: 'invalid_path' })
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        annotations.add({ path: 'books/a.pdf', kind: 'pdf', page: i + 1, quote: `q${i}` }),
      ),
    )
    expect(await annotations.list('books/a.pdf')).toHaveLength(10)

    const collections = new CollectionStore(ws.root)
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        collections.save({ name: `col-${i}`, paths: ['notes/keep.md', '.folio/ignored.md'] }),
      ),
    )
    const savedCols = await collections.list()
    expect(savedCols).toHaveLength(10)
    expect(savedCols.every(c => c.paths.every(p => !p.startsWith('.folio')))).toBe(true)
  })
})
