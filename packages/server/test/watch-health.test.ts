import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Workspace } from '../src/workspace/workspace.ts'
import { isType, startTestServer } from './helpers.ts'
import type { TestServer } from './helpers.ts'

const { watch } = vi.hoisted(() => ({ watch: vi.fn() }))
vi.mock('node:fs', async importOriginal => ({ ...await importOriginal<typeof import('node:fs')>(), watch }))

class ManualWatcher extends EventEmitter {
  readonly close = vi.fn(() => this.emit('close'))
}

type WatchCallback = (event: string, filename: string | null) => void
const watchers: { watcher: ManualWatcher; notify: WatchCallback }[] = []
let server: TestServer | undefined

function installWatcher(): void {
  watch.mockImplementation((_root, _options, notify: WatchCallback) => {
    const watcher = new ManualWatcher()
    watchers.push({ watcher, notify })
    return watcher
  })
}

afterEach(async () => {
  vi.useRealTimers()
  await server?.stop()
  server = undefined
  watch.mockReset()
  watchers.length = 0
})

describe('watcher health', () => {
  it('shares a watcher, backs off from startup failures and cancels retry after the last unsubscribe', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'folio-watch-health-'))
    const workspace = await Workspace.open(dir)
    vi.useFakeTimers()
    watch.mockClear()
    watchers.length = 0
    installWatcher()
    const fail = (): never => { throw new Error('watch failed') }
    watch.mockImplementationOnce(fail).mockImplementationOnce(fail)
    const first = vi.fn()
    const second = vi.fn()
    const changes = vi.fn()
    const offFirst = workspace.onChange(changes, first)
    const offSecond = workspace.onChange(changes, second)
    expect(workspace.watching).toBe(false)
    expect(watch).toHaveBeenCalledTimes(1)
    expect(first).toHaveBeenLastCalledWith({ watching: false, reason: 'watch_error' })
    await vi.advanceTimersByTimeAsync(100)
    expect(watch).toHaveBeenCalledTimes(2)
    expect(second).toHaveBeenLastCalledWith({ watching: false, reason: 'watch_error' })
    await vi.advanceTimersByTimeAsync(199)
    expect(watch).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(workspace.watching).toBe(true)
    expect(first).toHaveBeenLastCalledWith({ watching: true, reason: 'recovered' })
    expect(second).toHaveBeenLastCalledWith({ watching: true, reason: 'recovered' })
    const { watcher, notify } = watchers[0]!
    notify('rename', null)
    expect(second).toHaveBeenLastCalledWith({ watching: true, reason: 'missing_filename' })
    notify('rename', 'pending.md')
    watcher.emit('error', new Error('runtime failure'))
    expect(second).toHaveBeenLastCalledWith({ watching: false, reason: 'watch_error' })
    expect(watcher.close).toHaveBeenCalledTimes(1)
    offFirst()
    offSecond()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(watch).toHaveBeenCalledTimes(3)
    expect(changes).not.toHaveBeenCalled()
    workspace.close()
    await rm(dir, { recursive: true, force: true })
  })

  it('pushes stamped health events and supports list/read reconciliation after recovery', async () => {
    watch.mockImplementation(() => { throw new Error('startup failed') })
    server = await startTestServer({ trustInitialWorkspace: false, files: { 'notes/open.md': 'before' } })
    const client = await server.connect()
    await client.waitFor(isType('hello'))
    const a = client.stamp
    expect(await client.call('fs/subscribe', {})).toEqual({ watching: false })
    expect(await client.waitFor(isType('fs/watch-status'))).toMatchObject({ ...a, watching: false, reason: 'watch_error' })
    watchers.length = 0
    installWatcher()
    await writeFile(join(server.dir, 'notes/open.md'), 'after')
    await writeFile(join(server.dir, 'notes/new.md'), 'new')
    expect(await client.waitFor(m => m.type === 'fs/watch-status' && m.reason === 'recovered')).toMatchObject({ ...a, watching: true })
    expect(await client.call('fs/read', { path: 'notes/open.md' })).toMatchObject({ content: 'after' })
    expect((await client.call('fs/list', { path: 'notes' })).entries.map(entry => entry.name)).toEqual(['new.md', 'open.md'])
    const old = watchers[0]!
    old.notify('change', null)
    expect(await client.waitFor(m => m.type === 'fs/watch-status' && m.reason === 'missing_filename')).toMatchObject({ ...a, watching: true })
    old.notify('change', 'notes/open.md')
    const opened = await client.call('workspace/open', { path: server.outside })
    expect(old.watcher.close).toHaveBeenCalledTimes(1)
    const after = client.messages.length
    old.notify('change', null)
    old.watcher.emit('error', new Error('late error'))
    expect(await client.call('fs/subscribe', {})).toEqual({ watching: true })
    watchers[1]!.notify('change', null)
    const status = await client.waitFor(isType('fs/watch-status'), { from: after })
    expect(status).toMatchObject({ workspaceId: opened.workspaceId, workspaceEpoch: opened.workspaceEpoch, backendInstanceId: opened.backendInstanceId, reason: 'missing_filename' })
    expect(client.messages.slice(after).filter(isType('fs/changed'))).toEqual([])
    expect(await readFile(join(server.dir, 'notes/open.md'), 'utf8')).toBe('after')
  })
})
