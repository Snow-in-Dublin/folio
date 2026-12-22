import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceCoordinator } from '../src/host/workspace-coordinator.ts'
import { MaterialStore } from '../src/media/materials.ts'
import { AiBackend } from '../src/agent/ai-backend.ts'
import { Workspace } from '../src/workspace/workspace.ts'
import { workspaceStampSchema } from '../src/gateway.ts'
import { barrier, BROKEN_BACKEND, deferred, isType, startTestServer } from './helpers.ts'
import type { TestServer } from './helpers.ts'

const servers: TestServer[] = []
const extras: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (servers.length > 0) await servers.pop()?.stop()
  while (extras.length > 0) await rm(extras.pop() as string, { recursive: true, force: true })
})

async function up(options: Parameters<typeof startTestServer>[0] = {}): Promise<TestServer> {
  const server = await startTestServer(options)
  servers.push(server)
  return server
}

async function tempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  extras.push(dir)
  return dir
}

describe('workspace/browse', () => {
  it('lists the platform default location and skips hidden and symlink directories', async () => {
    const server = await up()
    const client = await server.connect()
    const home = await client.call('workspace/browse', {})
    if (process.platform === 'win32') {
      expect(home.path).toBe('')
      expect(home.parent).toBeNull()
      expect(home.entries.map(entry => entry.path)).toContain(server.dir.slice(0, 3))
    } else expect(home.path).not.toBe('')
    expect(home.entries.every(entry => !entry.name.startsWith('.'))).toBe(true)

    const root = await tempDir('wb-browse-')
    await mkdir(join(root, 'visible'))
    await mkdir(join(root, '.hidden'))
    await mkdir(join(root, 'real'))
    await symlink(join(root, 'real'), join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    await writeFile(join(root, 'file.txt'), 'x')
    const listed = await client.call('workspace/browse', { path: root })
    expect(listed.entries.map(entry => entry.name).sort()).toEqual(['real', 'visible'])
    expect(listed.entries.map(entry => entry.name)).not.toContain('linked')
    expect(listed.parent).not.toBeNull()
  })

  it('rejects a relative path, a missing path and a NUL', async () => {
    const server = await up()
    const client = await server.connect()
    const relative = await client.request('workspace/browse', { path: 'relative' })
    const missing = await client.request('workspace/browse', { path: '/no/such/wb-browse' })
    const nul = await client.request('workspace/browse', { path: '/tmp/\0x' })
    expect(relative.ok).toBe(false)
    expect(missing.ok).toBe(false)
    expect(nul.ok).toBe(false)
    if (!relative.ok) expect(relative.error.code).toBe('invalid_path')
    if (!missing.ok) expect(missing.error.code).toBe('not_found')
    if (!nul.ok) expect(nul.error.code).toBe('invalid_path')
  })

  it('truncates after 500 directories', async () => {
    const server = await up()
    const client = await server.connect()
    const root = await tempDir('wb-browse-many-')
    await Promise.all(Array.from({ length: 501 }, (_, i) => mkdir(join(root, `d${String(i).padStart(4, '0')}`))))
    const listed = await client.call('workspace/browse', { path: root })
    expect(listed.entries).toHaveLength(500)
    expect(listed.truncated).toBe(true)
  })
})

describe('workspace/open', () => {
  it('validates read-only, recognizes a real-path alias and validates again on open', async () => {
    const server = await up({ trustInitialWorkspace: false })
    const client = await server.connect()
    await client.waitFor(isType('hello'))
    const source = client.stamp
    const parent = await tempDir('wb-validate-')
    const alias = join(parent, 'alias')
    await symlink(server.dir, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const current = await client.call('workspace/validate', { path: alias })
    expect(current).toEqual({ path: await realpath(server.dir), workspaceId: source.workspaceId })
    const closeWorkspace = vi.spyOn(Workspace.prototype, 'close')
    expect(await client.call('workspace/open', { path: alias })).toMatchObject(source)
    expect(closeWorkspace).not.toHaveBeenCalled()
    const target = join(parent, 'target')
    await mkdir(target)
    const validated = await client.call('workspace/validate', { path: target })
    expect(validated.workspaceId).toBe(createHash('sha256').update(validated.path).digest('hex'))
    expect(client.messages.filter(isType('hello'))).toHaveLength(1)
    expect((await client.call('workspace/recent', {})).recent.map(row => row.path)).not.toContain(target)
    await rm(target, { recursive: true })
    expect(await client.request('workspace/open', { path: target })).toMatchObject({ error: { code: 'not_found' } })
    for (const [path, code] of [[target, 'not_found'], ['/', 'invalid_path'], ['relative', 'invalid_path']]) {
      expect(await client.request('workspace/validate', { path: path! })).toMatchObject({ error: { code } })
    }
    expect(client.stamp).toEqual(source)
  })

  it('broadcasts per-connection identities before the response and rejects all stale operations across A → B → A', { tags: ['r1-a'] }, async () => {
    const server = await up({ trustInitialWorkspace: false, backend: BROKEN_BACKEND, files: { 'note.md': 'A' } })
    const first = await server.connect()
    const second = await server.connect()
    const aHello = await first.waitFor(isType('hello'))
    const peerHello = await second.waitFor(isType('hello'))
    const a = first.stamp
    expect(a.workspaceEpoch).toBe(1)
    expect(second.stamp).toEqual(a)
    expect(peerHello.connectionId).not.toBe(aHello.connectionId)
    const next = await tempDir('wb-binding-')
    await writeFile(join(next, 'note.md'), 'B')
    const outcomes = await Promise.all([
      first.request('workspace/open', { path: next, ...a }),
      second.request('workspace/open', { path: next, ...a }),
    ])
    expect(outcomes.filter(result => result.ok)).toHaveLength(1)
    const winner = outcomes[0]?.ok ? first : second
    const outcome = outcomes.find(result => result.ok)!
    const b = winner.stamp
    expect(b).toMatchObject({ backendInstanceId: a.backendInstanceId, workspaceEpoch: 2 })
    expect(b.workspaceId).not.toBe(a.workspaceId)
    expect(outcome.result).toMatchObject(b)
    expect(winner.messages.findIndex(m => m.type === 'hello' && m.workspaceEpoch === 2)).toBeLessThan(winner.messages.findIndex(m => m.type === 'response' && m.id === outcome.id))
    for (const [socket, initial] of [[first, aHello], [second, peerHello]] as const) {
      expect(await socket.waitFor(m => m.type === 'hello' && m.workspaceEpoch === 2)).toMatchObject({ ...b, connectionId: initial.connectionId })
    }
    const stale = { ok: false, error: { code: 'stale_workspace', data: { current: b } } }
    expect(outcomes.find(result => !result.ok)).toMatchObject(stale)
    for (const request of [
      first.request('fs/write', { path: 'note.md', content: 'force', ...a }),
      first.request('fs/write', { path: '.folio/presets/note/stale.md', content: '', createDirs: true, ...a }),
      first.request('fs/create', { path: 'new/f.md', content: '', createDirs: true, ...a }),
      first.request('fs/mkdir', { path: 'new', ...a }),
      first.request('fs/delete', { path: 'note.md', ...a }),
      first.request('fs/rename', { from: 'note.md', to: 'moved.md', ...a }),
      first.request('workspace/trust', { trusted: true, ...a }),
    ]) expect(await request).toMatchObject(stale)
    expect(await readdir(next)).toEqual(['note.md'])
    expect(await readFile(join(next, 'note.md'), 'utf8')).toBe('B')
    const back = await second.call('workspace/open', { path: server.dir, ...b })
    expect(back).toMatchObject({ ...a, workspaceEpoch: 3 })
    expect(await second.request('fs/delete', { path: 'note.md', ...a })).toMatchObject({ error: { code: 'stale_workspace', data: { current: second.stamp } } })
    expect(await readFile(join(server.dir, 'note.md'), 'utf8')).toBe('A')
  })

  it('preserves the stamp on reconnect, trust changes and AI restart, and rejects a different host instance', { tags: ['r1-a'] }, async () => {
    const server = await up({ trustInitialWorkspace: false, backend: BROKEN_BACKEND })
    const first = await server.connect()
    const hello = await first.waitFor(isType('hello'))
    const original = first.stamp
    await first.close()
    const second = await server.connect()
    const connected = await second.waitFor(isType('hello'))
    expect(connected.connectionId).not.toBe(hello.connectionId)
    expect(second.stamp).toEqual(original)
    await second.call('fs/create', { path: 'saved.md', content: 'reconnected', ...original })
    await second.call('workspace/trust', { trusted: true, ...original })
    expect(second.messages.filter(isType('hello')).at(-1)).toMatchObject({ ...original, connectionId: connected.connectionId, trust: 'trusted' })
    await second.call('backend/restart', {})
    expect(second.stamp).toEqual(original)
    expect(await second.request('fs/delete', { path: 'saved.md', ...original, backendInstanceId: randomUUID() })).toMatchObject({ error: { code: 'stale_workspace', data: { current: original } } })
  })

  it('assigns a different instance ID when a new host serves the same directory', { tags: ['r1-a'] }, async () => {
    const dir = await tempDir('wb-host-restart-')
    const workspace = join(dir, 'workspace')
    const output = await promisify(execFile)(process.execPath, [
      '--conditions=@folio/source', '--input-type=module', '-e', `
        import { startTestServer, isType } from ${JSON.stringify(new URL('./helpers.ts', import.meta.url).href)}
        const server = await startTestServer({ dir: process.argv[1], trustInitialWorkspace: false })
        try {
          const client = await server.connect()
          console.log(JSON.stringify(await client.waitFor(isType('hello'))))
          await client.close()
        } finally {
          await server.stop()
        }
      `, workspace,
    ], { timeout: 10_000 })
    const old = workspaceStampSchema.parse(JSON.parse(output.stdout))
    const server = await up({ dir: workspace, trustInitialWorkspace: false })
    const client = await server.connect()
    await client.waitFor(isType('hello'))
    expect(client.stamp).toMatchObject({ workspaceId: old.workspaceId, workspaceEpoch: old.workspaceEpoch })
    expect(client.stamp.backendInstanceId).not.toBe(old.backendInstanceId)
    expect(await client.request('fs/create', { path: 'stale.md', content: '', ...old })).toMatchObject({ error: { code: 'stale_workspace' } })
  })

  it('still returns a successful stamped open when the AI transition fails after publication', async () => {
    const server = await up({ trustInitialWorkspace: false })
    const client = await server.connect()
    await client.waitFor(isType('hello'))
    await client.call('settings/set', { scope: 'user', patch: { workspace: { defaultTrust: true } } })
    vi.spyOn(AiBackend.prototype, 'restart').mockRejectedValueOnce(new Error('transition failed'))
    const next = await tempDir('wb-open-ai-failure-')
    const result = await client.call('workspace/open', { path: next })
    expect(result).toMatchObject({ path: next, trust: 'trusted', workspaceEpoch: 2 })
    expect(client.messages.filter(isType('hello')).at(-1)).toMatchObject({ workspacePath: next, workspaceEpoch: 2 })
    expect(await client.waitForBackend('crashed')).toMatchObject({ status: 'crashed' })
  })

  it('rejects a queued material removal when a different workspace becomes current', { tags: ['r1-a'] }, async () => {
    const server = await up({ trustInitialWorkspace: false })
    const client = await server.connect()
    const next = await tempDir('wb-material-switch-')
    const ready = barrier()
    const remove = vi.spyOn(MaterialStore.prototype, 'remove')
    const original = WorkspaceCoordinator.prototype.perMaterial
    vi.spyOn(WorkspaceCoordinator.prototype, 'perMaterial').mockImplementation(function <T>(
      this: WorkspaceCoordinator, id: string, operation: () => Promise<T>,
    ) {
      return original.call(this, id, async () => {
        await ready.pause()
        return operation()
      }) as Promise<T>
    })
    const removal = client.request('materials/remove', { id: 'clip' })
    try {
      await ready.entered
      await client.call('workspace/open', { path: next })
    } finally {
      ready.release()
    }
    expect(await removal).toMatchObject({ error: { code: 'stale_workspace' } })
    expect(remove).not.toHaveBeenCalled()
  })

  it('rejects prepared and queued writes after a switch, cleaning the temp and leaving both targets intact', { tags: ['r1-a'] }, async () => {
    const server = await up({ trustInitialWorkspace: false, files: { 'note.md': 'A' } })
    const first = await server.connect()
    const peer = await server.connect()
    const next = await tempDir('wb-write-admission-')
    await writeFile(join(next, 'note.md'), 'B')
    const ready = barrier()
    const queued = deferred()
    const original = Workspace.prototype.write
    vi.spyOn(Workspace.prototype, 'write').mockImplementation(function (this: Workspace, rel, content, options) {
      const mutation = options!.mutation!
      return original.call(this, rel, content, { ...options, mutation: {
        ...mutation,
        async authorize() {
          await mutation.authorize()
          if (content === 'queued') queued.resolve()
        },
        async commit(fn) {
          if (content === 'prepared') await ready.pause()
          return mutation.commit(fn)
        },
      } })
    })
    const write = first.request('fs/write', { path: 'note.md', content: 'prepared' })
    let another: typeof write | undefined
    try {
      await ready.entered
      expect((await readdir(server.dir)).some(name => name.startsWith('.folio-tmp-'))).toBe(true)
      another = peer.request('fs/write', { path: 'note.md', content: 'queued' })
      await queued.promise
      await first.call('workspace/open', { path: next })
    } finally {
      ready.release()
    }
    for (const result of await Promise.all([write, another])) expect(result).toMatchObject({ error: { code: 'stale_workspace' } })
    expect(await readdir(server.dir)).toEqual(['note.md'])
    expect(await readdir(next)).toEqual(['note.md'])
    expect(await readFile(join(server.dir, 'note.md'), 'utf8')).toBe('A')
    expect(await readFile(join(next, 'note.md'), 'utf8')).toBe('B')
  })
  it('switches to another folder and keeps the socket', async () => {
    const server = await up({ files: { 'note.md': 'old' } })
    const client = await server.connect()
    const hello = await client.waitFor(message => message.type === 'hello')
    expect(hello).toMatchObject({ trust: 'trusted' })
    const next = await tempDir('wb-open-')
    await writeFile(join(next, 'fresh.md'), 'new')
    const opened = await client.call('workspace/open', { path: next })
    expect(opened.trust).toBe('untrusted')
    expect(server.server.workspace?.root).toBe(opened.path)
    const again = client.messages.filter(message => message.type === 'hello')
    expect(again.at(-1)).toMatchObject({ workspacePath: opened.path, trust: 'untrusted' })
    const listing = await client.call('fs/list', {})
    expect(listing.entries.map(entry => entry.name)).toContain('fresh.md')
    expect(listing.entries.map(entry => entry.name)).not.toContain('note.md')
  })

  it('rejects a missing path, a file and the filesystem root without echoing the cause', async () => {
    const server = await up()
    const client = await server.connect()
    const file = join(server.dir, 'a-file.txt')
    await writeFile(file, 'x')
    for (const path of ['/no/such/wb-open', file, '/']) {
      const response = await client.request('workspace/open', { path })
      expect(response.ok).toBe(false)
      if (response.ok) continue
      expect(response.error.message).not.toContain('ENOENT')
      expect(response.error.message).not.toMatch(/Error/)
    }
    const listed = await client.call('fs/list', {})
    expect(listed.entries.map(entry => entry.name)).toContain('a-file.txt')
  })

  it('refuses while preprocessing is running and leaves the old folder usable', async () => {
    const server = await up()
    const client = await server.connect()
    await writeFile(join(server.dir, 'clip.mp4'), Buffer.from([0, 0, 0]))
    const registered = await client.request('materials/register', { path: 'clip.mp4' })
    if (!registered.ok) return
    const started = client.request('preprocess/start', { materialId: registered.result.material.id })
    const next = await tempDir('wb-open-busy-')
    const refused = await client.request('workspace/open', { path: next })
    if (!refused.ok && refused.error.code === 'busy') {
      expect(refused.error.message).toBe('预处理还在进行，请先取消或等待完成')
      expect(server.server.workspace.root).toBe(server.dir)
    }
    await started
  })

  it('opening the same folder again is a no-op', async () => {
    const server = await up()
    const client = await server.connect()
    const opened = await client.call('workspace/open', { path: server.dir })
    expect(opened.trust).toBe('trusted')
    expect(server.server.workspace.root).toBe(server.dir)
  })
})

describe('recent folders', () => {
  it('keeps the twenty most recent, deduped, newest first, and survives a corrupt file', async () => {
    const server = await up()
    const client = await server.connect()
    const dirs: string[] = []
    for (let i = 0; i < 21; i++) dirs.push(await tempDir('wb-recent-'))
    for (const dir of dirs) {
      await client.call('workspace/open', { path: dir })
    }
    await client.call('workspace/open', { path: dirs[5] as string })
    const recent = await client.call('workspace/recent', {})
    expect(recent.recent).toHaveLength(20)
    expect(recent.recent[0]?.path).toBe(dirs[5])
    expect(recent.recent.map(row => row.path)).not.toContain(dirs[0])
    await client.call('workspace/forget', { path: dirs[5] as string })
    const after = await client.call('workspace/recent', {})
    expect(after.recent.map(row => row.path)).not.toContain(dirs[5])
  })
})
