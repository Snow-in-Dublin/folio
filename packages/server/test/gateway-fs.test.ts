import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FsChange } from '../src/gateway.ts'
import { BROKEN_BACKEND, isType, sleep, startTestServer } from './helpers.ts'
import type { TestClient, TestServer } from './helpers.ts'

let t: TestServer
let client: TestClient

beforeAll(async () => {
  // The workspace service does not depend on the AI backend: use a broken one to prove it.
  t = await startTestServer({ backend: BROKEN_BACKEND, files: { 'notes/a.md': '# A\n', 'top.md': 'top' } })
  client = await t.connect()
  await client.waitForBackend('crashed')
})

afterAll(async () => {
  await client.close()
  await t.stop()
})

const errorCode = async (promise: Promise<{ ok: boolean; error?: { code: string } }>): Promise<string | undefined> => {
  const response = await promise
  return response.ok ? undefined : response.error?.code
}

describe('workspace over the gateway (backend is down)', () => {
  it('lists, reads, writes, renames, creates folders and deletes', async () => {
    const root = await client.call('fs/list', {})
    expect(root.entries.map(e => `${e.type}:${e.path}`)).toEqual(['dir:notes', 'file:top.md'])
    expect(root.truncated).toBe(false)

    const file = await client.call('fs/read', { path: 'notes/a.md' })
    expect(file).toMatchObject({ path: 'notes/a.md', content: '# A\n', encoding: 'utf8', size: 4 })

    const written = await client.call('fs/write', { path: 'notes/b.md', content: '# B 你好\n' })
    expect(written.size).toBe(Buffer.byteLength('# B 你好\n'))
    expect(await readFile(join(t.dir, 'notes', 'b.md'), 'utf8')).toBe('# B 你好\n')

    await client.call('fs/mkdir', { path: 'deep/er' })
    await client.call('fs/write', { path: 'deep/er/c.md', content: 'c' })
    await client.call('fs/rename', { from: 'notes/b.md', to: 'deep/b-moved.md' })
    expect((await client.call('fs/list', { path: 'deep' })).entries.map(e => e.path)).toEqual(['deep/er', 'deep/b-moved.md'])
    expect((await client.call('fs/list', { recursive: true })).entries.map(e => e.path)).toContain('deep/er/c.md')

    expect(await errorCode(client.request('fs/delete', { path: 'deep' }))).toBe('not_empty')
    await client.call('fs/delete', { path: 'deep', recursive: true })
    await client.call('fs/delete', { path: 'notes/a.md' })
    expect((await client.call('fs/list', { recursive: true })).entries.map(e => e.path)).toEqual(['notes', 'top.md'])
  })

  it('reports file errors with stable codes', async () => {
    expect(await errorCode(client.request('fs/read', { path: 'missing.md' }))).toBe('not_found')
    expect(await errorCode(client.request('fs/read', { path: 'notes' }))).toBe('not_a_file')
    expect(await errorCode(client.request('fs/list', { path: 'top.md' }))).toBe('not_a_directory')
    expect(await errorCode(client.request('fs/rename', { from: 'top.md', to: 'notes' }))).toBe('exists')
    expect(await errorCode(client.request('fs/write', { path: 'nodir/x.md', content: '' }))).toBe('not_found')
  })

  it('detects conflicting saves with expectedMtimeMs', async () => {
    const first = await client.call('fs/write', { path: 'conflict.md', content: 'one' })
    await client.call('fs/write', { path: 'conflict.md', content: 'two', expectedMtimeMs: first.mtimeMs })
    await sleep(15)
    await writeFile(join(t.dir, 'conflict.md'), 'changed outside')
    expect(await errorCode(client.request('fs/write', { path: 'conflict.md', content: 'three', expectedMtimeMs: first.mtimeMs }))).toBe('conflict')
    expect((await client.call('fs/read', { path: 'conflict.md' })).content).toBe('changed outside')
  })

  it('moves binary data as base64', async () => {
    const bytes = Buffer.from([0, 1, 2, 253, 254, 255])
    await client.call('fs/write', { path: 'blob.bin', content: bytes.toString('base64'), encoding: 'base64' })
    expect(Buffer.from(await readFile(join(t.dir, 'blob.bin')))).toEqual(bytes)
    expect((await client.call('fs/read', { path: 'blob.bin', encoding: 'base64' })).content).toBe(bytes.toString('base64'))
  })

  it('lets exactly one of two clients create a name, then one save their shared baseline', { tags: ['r1-a'] }, async () => {
    const peer = await t.connect()
    try {
      const path = 'r0-concurrent.bin'
      const creates = await Promise.all([client, peer].map((socket, index) => socket.request('fs/create', {
        path, encoding: 'base64', content: Buffer.from([255, index]).toString('base64'),
      })))
      expect(creates.filter(result => result.ok)).toHaveLength(1)
      expect(creates.find(result => !result.ok)).toMatchObject({ error: { code: 'exists' } })
      expect(await readFile(join(t.dir, path))).toEqual(Buffer.from([255, creates.findIndex(result => result.ok)]))

      const baselines = await Promise.all([client, peer].map(socket => socket.call('fs/read', { path })))
      expect(baselines[0]?.mtimeMs).toBe(baselines[1]?.mtimeMs)
      const saves = await Promise.all([client, peer].map((socket, index) => socket.request('fs/write', {
        path, content: `save ${index}`, expectedMtimeMs: baselines[index]!.mtimeMs,
      })))
      expect(saves.filter(result => result.ok)).toHaveLength(1)
      const winner = saves.find(result => result.ok)!
      const content = `save ${saves.indexOf(winner)}`
      expect(saves.find(result => !result.ok)).toMatchObject({ error: { code: 'conflict', data: {
        kind: 'file_version', path, latest: { state: 'file', encoding: 'utf8', content, ...winner.result },
      } } })
      expect(await readFile(join(t.dir, path), 'utf8')).toBe(content)
    } finally {
      await peer.close()
    }
  })

  it('requires a wire stamp and checks .folio protections before testing occupancy', { tags: ['r1-a'] }, async () => {
    client.send({ type: 'request', id: 'r0-bare', method: 'fs/create', params: { path: 'bare', content: '' } })
    expect(await client.waitFor(m => m.type === 'response' && m.id === 'r0-bare')).toMatchObject({ error: { code: 'invalid_params' } })
    await mkdir(join(t.dir, '.folio'), { recursive: true })
    await writeFile(join(t.dir, '.folio/r0-protected'), 'original')
    expect(await errorCode(client.request('fs/create', { path: '.folio/r0-protected', content: 'new' }))).toBe('read_only')
    expect(await readFile(join(t.dir, '.folio/r0-protected'), 'utf8')).toBe('original')
    await client.call('fs/create', { path: '.folio/presets/note/r0.md', content: 'preset', createDirs: true })
    expect((await client.call('fs/read', { path: '.folio/presets/note/r0.md' })).content).toBe('preset')
  })
})

describe('path traversal over the gateway', () => {
  const ESCAPES = ['../outside/secret.txt', 'notes/../../outside/secret.txt', '/etc/passwd', 'C:\\Windows\\win.ini', '..\\outside\\secret.txt', '..', '../', 'notes/..', 'a\0b']

  it('rejects every file operation that names a path outside the workspace, and touches nothing', async () => {
    await writeFile(join(t.outside, 'secret.txt'), 'top secret')
    for (const path of ESCAPES) {
      expect(await errorCode(client.request('fs/read', { path })), `read ${JSON.stringify(path)}`).toBe('invalid_path')
      expect(await errorCode(client.request('fs/write', { path, content: 'pwned' })), `write ${JSON.stringify(path)}`).toBe('invalid_path')
      expect(await errorCode(client.request('fs/list', { path })), `list ${JSON.stringify(path)}`).toBe('invalid_path')
      expect(await errorCode(client.request('fs/mkdir', { path })), `mkdir ${JSON.stringify(path)}`).toBe('invalid_path')
      expect(await errorCode(client.request('fs/delete', { path, recursive: true })), `delete ${JSON.stringify(path)}`).toBe('invalid_path')
      expect(await errorCode(client.request('fs/rename', { from: path, to: 'x' })), `rename-from ${JSON.stringify(path)}`).toBe('invalid_path')
      expect(await errorCode(client.request('fs/rename', { from: 'top.md', to: path })), `rename-to ${JSON.stringify(path)}`).toBe('invalid_path')
    }
    expect(await readFile(join(t.outside, 'secret.txt'), 'utf8')).toBe('top secret')
    expect(await readFile(join(t.dir, 'top.md'), 'utf8')).toBe('top')
    await expect(stat(join(t.outside, 'x'))).rejects.toThrow()
  })

  it('cannot delete or rename the workspace root', async () => {
    for (const path of ['', '.', './', 'notes/..']) {
      expect(await errorCode(client.request('fs/delete', { path, recursive: true })), JSON.stringify(path)).toBe('invalid_path')
    }
    expect(await errorCode(client.request('fs/rename', { from: '', to: 'moved' }))).toBe('invalid_path')
    expect((await stat(t.dir)).isDirectory()).toBe(true)
  })

  it('does not follow symlinks out of the workspace', async () => {
    await writeFile(join(t.outside, 'secret.txt'), 'top secret')
    // Directory junctions work without the Windows developer-mode symlink privilege.
    const windows = process.platform === 'win32'
    await symlink(t.outside, join(t.dir, 'escape-dir'), windows ? 'junction' : 'dir')
    const linkedFile = windows ? 'escape-file/secret.txt' : 'escape-file'
    await symlink(windows ? t.outside : join(t.outside, 'secret.txt'), join(t.dir, 'escape-file'), windows ? 'junction' : 'file')
    await symlink(join(t.outside, 'ghost'), join(t.dir, 'escape-dangling'), windows ? 'junction' : 'file')

    expect(await errorCode(client.request('fs/read', { path: linkedFile }))).toBe('outside_workspace')
    expect(await errorCode(client.request('fs/read', { path: 'escape-dir/secret.txt' }))).toBe('outside_workspace')
    expect(await errorCode(client.request('fs/list', { path: 'escape-dir' }))).toBe('outside_workspace')
    expect(await errorCode(client.request('fs/write', { path: linkedFile, content: 'pwned' }))).toBe('outside_workspace')
    expect(await errorCode(client.request('fs/write', { path: 'escape-dir/new.txt', content: 'pwned' }))).toBe('outside_workspace')
    expect(await errorCode(client.request('fs/write', { path: 'escape-dir/a/b.txt', content: 'pwned', createDirs: true }))).toBe('outside_workspace')
    expect(await errorCode(client.request('fs/write', { path: 'escape-dangling', content: 'pwned' }))).toBe('outside_workspace')
    expect(await errorCode(client.request('fs/mkdir', { path: 'escape-dir/sub' }))).toBe('outside_workspace')
    expect(await errorCode(client.request('fs/rename', { from: 'top.md', to: 'escape-dir/top.md' }))).toBe('outside_workspace')
    expect(await errorCode(client.request('fs/rename', { from: 'escape-dir/secret.txt', to: 'stolen.txt' }))).toBe('outside_workspace')
    expect(await errorCode(client.request('fs/delete', { path: 'escape-dir/secret.txt' }))).toBe('outside_workspace')

    expect(await readFile(join(t.outside, 'secret.txt'), 'utf8')).toBe('top secret')
    for (const name of ['new.txt', 'a', 'sub', 'top.md', 'ghost']) await expect(stat(join(t.outside, name))).rejects.toThrow()

    // The links themselves are listed as links and can be removed without touching their targets.
    const listing = await client.call('fs/list', {})
    expect(listing.entries.filter(e => e.name.startsWith('escape-')).map(e => e.type)).toEqual(['symlink', 'symlink', 'symlink'])
    for (const name of ['escape-dir', 'escape-file', 'escape-dangling']) await client.call('fs/delete', { path: name })
    expect(await readFile(join(t.outside, 'secret.txt'), 'utf8')).toBe('top secret')
  })
})

describe('watching over the gateway', () => {
  it('pushes fs/changed to subscribed connections only', async () => {
    const watcher = await t.connect()
    const bystander = await t.connect()
    expect(await watcher.call('fs/subscribe', {})).toEqual({ watching: true })
    await sleep(100)
    const from = watcher.messages.length
    const bystanderFrom = bystander.messages.length

    await mkdir(join(t.dir, 'watched'))
    await writeFile(join(t.dir, 'watched', 'external.md'), 'x')
    const collected: FsChange[] = []
    await watcher.waitFor(m => {
      if (m.type === 'fs/changed') for (const c of m.changes) if (!collected.some(k => k.path === c.path && k.kind === c.kind)) collected.push(c)
      return collected.some(c => c.path === 'watched/external.md')
    }, { from })
    expect(collected).toContainEqual({ kind: 'change', path: 'watched/external.md', isDir: false })

    // our own writes are reported too, so every tab refreshes
    await bystander.call('fs/write', { path: 'by-bystander.md', content: 'x' })
    const own = await watcher.waitFor(m => m.type === 'fs/changed' && m.changes.some(c => c.path === 'by-bystander.md'), { from })
    expect(own).toMatchObject({ type: 'fs/changed', ...watcher.stamp })

    await sleep(150)
    expect(bystander.messages.slice(bystanderFrom).filter(isType('fs/changed'))).toEqual([])

    await watcher.call('fs/unsubscribe', {})
    const afterUnsub = watcher.messages.length
    await writeFile(join(t.dir, 'after-unsub.md'), 'x')
    await sleep(300)
    expect(watcher.messages.slice(afterUnsub).filter(isType('fs/changed'))).toEqual([])
    await watcher.close()
    await bystander.close()
  })
})
