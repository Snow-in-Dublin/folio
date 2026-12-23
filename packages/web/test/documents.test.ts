import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayRequestError } from '../src/gateway/types.ts'
import type { GatewayMethod, GatewayParams, GatewayResult } from '../src/gateway/types.ts'
import { DocumentStore } from '../src/state/documents.ts'
import { saveDirtyNotes } from '../src/state/saveBeforeAgent.ts'
import type { DocumentClient } from '../src/state/documents.ts'

interface Disk {
  files: Map<string, { content: string; mtimeMs: number }>
  writes: { path: string; content: string; expectedMtimeMs?: number | undefined; createDirs?: boolean | undefined }[]
  clock: number
}

/** An in-memory `fs/*` that behaves like the gateway: reads, mtime-checked writes, not_found, conflict. */
function fakeClient(disk: Disk): DocumentClient {
  return {
    async request<M extends GatewayMethod>(method: M, params: GatewayParams<M>): Promise<GatewayResult<M>> {
      if (method === 'fs/read') {
        const { path } = params as GatewayParams<'fs/read'>
        const file = disk.files.get(path)
        if (file === undefined) throw new GatewayRequestError('not_found', 'no such file')
        return { path, encoding: 'utf8', content: file.content, size: file.content.length, mtimeMs: file.mtimeMs } as GatewayResult<M>
      }
      if (method === 'fs/create') {
        const p = params as GatewayParams<'fs/create'>
        disk.writes.push({ path: p.path, content: p.content, createDirs: p.createDirs })
        if (disk.files.has(p.path)) throw new GatewayRequestError('exists', 'already exists')
        const mtimeMs = ++disk.clock
        disk.files.set(p.path, { content: p.content, mtimeMs })
        return { size: p.content.length, mtimeMs } as GatewayResult<M>
      }
      if (method === 'fs/write') {
        const p = params as GatewayParams<'fs/write'>
        disk.writes.push({ path: p.path, content: p.content, expectedMtimeMs: p.expectedMtimeMs, createDirs: p.createDirs })
        const file = disk.files.get(p.path)
        if (p.expectedMtimeMs !== undefined && file !== undefined && file.mtimeMs !== p.expectedMtimeMs) {
          throw new GatewayRequestError('conflict', 'changed', {
            kind: 'file_version',
            path: p.path,
            latest: { state: 'file', size: file.content.length, mtimeMs: file.mtimeMs, encoding: 'utf8', content: file.content },
          })
        }
        const mtimeMs = ++disk.clock
        disk.files.set(p.path, { content: p.content, mtimeMs })
        return { size: p.content.length, mtimeMs } as GatewayResult<M>
      }
      throw new Error(`unexpected ${method}`)
    },
  }
}

let disk: Disk
let store: DocumentStore
let buffer: string

/** Opens a file and attaches an "editor" whose text is `buffer`. */
async function openWithEditor(path: string): Promise<void> {
  store.open(path)
  await vi.waitFor(() => expect(store.get(path)?.status).toBe('ready'))
  buffer = store.get(path)?.text ?? ''
  store.registerBuffer(path, () => buffer)
}

const TEST_STAMP = {
  workspaceId: 'a'.repeat(64),
  workspaceEpoch: 1,
  backendInstanceId: '11111111-1111-4111-8111-111111111111',
}

beforeEach(() => {
  disk = { files: new Map([['a.md', { content: 'one', mtimeMs: 1 }]]), writes: [], clock: 10 }
  store = new DocumentStore(fakeClient(disk), TEST_STAMP)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(() => vi.useRealTimers())

const settle = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(200)
}

describe('DocumentStore', { tags: ['r1-a'] }, () => {
  it('loads a file once and notifies subscribers', async () => {
    const seen = vi.fn()
    store.subscribe(seen)
    store.open('a.md')
    expect(store.get('a.md')?.status).toBe('loading')
    await vi.waitFor(() => expect(store.get('a.md')).toMatchObject({ status: 'ready', text: 'one', mtimeMs: 1, revision: 1, dirty: false }))
    expect(seen).toHaveBeenCalled()
    const snapshot = store.getSnapshot()
    store.open('a.md') // already open: nothing changes
    expect(store.getSnapshot()).toBe(snapshot)
  })

  it('reports a missing file and retries on open', async () => {
    store.open('nope.md')
    await vi.waitFor(() => expect(store.get('nope.md')).toMatchObject({ status: 'error', errorCode: 'not_found' }))
    disk.files.set('nope.md', { content: 'now here', mtimeMs: 2 })
    store.open('nope.md')
    await vi.waitFor(() => expect(store.get('nope.md')?.status).toBe('ready'))
  })

  it('treats media as ready without reading, and files with NUL bytes as binary', async () => {
    store.open('lecture.mp4')
    expect(store.get('lecture.mp4')).toMatchObject({ kind: 'video', status: 'ready' })
    disk.files.set('data.bin', { content: 'a\u0000b', mtimeMs: 3 })
    store.open('data.bin')
    await vi.waitFor(() => expect(store.get('data.bin')).toMatchObject({ kind: 'binary', status: 'ready' }))
  })

  it('saves the buffer with the mtime it read, and the file is clean afterwards', async () => {
    await openWithEditor('a.md')
    buffer = 'two'
    store.setDirty('a.md', true)
    expect(await store.save('a.md')).toEqual({ result: 'saved' })
    expect(disk.writes).toEqual([{ path: 'a.md', content: 'two', expectedMtimeMs: 1, createDirs: undefined }])
    expect(store.get('a.md')).toMatchObject({ dirty: false, text: 'two', mtimeMs: 11, saving: false })
  })

  it('shares a manual save with agent actions and blocks edits typed during that save', async () => {
    await openWithEditor('a.md')
    buffer = 'first'
    store.setDirty('a.md', true)
    const manual = store.save('a.md')
    expect(store.save('a.md')).toBe(manual)
    const allowed = saveDirtyNotes(store)
    buffer = 'first and second'
    expect((await allowed).ok).toBe(false)
    expect(disk.writes).toHaveLength(1)
    expect((await saveDirtyNotes(store)).ok).toBe(true)
    expect(disk.files.get('a.md')?.content).toBe(buffer)
  })

  it('edits made while the write is in flight stay unsaved', async () => {
    await openWithEditor('a.md')
    buffer = 'two'
    store.setDirty('a.md', true)
    const saving = store.save('a.md')
    buffer = 'two and more'
    await saving
    expect(store.get('a.md')).toMatchObject({ dirty: true, text: 'two' })
  })

  it('reports a conflict when the file changed on disk, and "overwrite" wins', async () => {
    await openWithEditor('a.md')
    buffer = 'mine'
    store.setDirty('a.md', true)
    disk.files.set('a.md', { content: 'theirs', mtimeMs: 99 })
    expect(await store.save('a.md')).toEqual({ result: 'conflict' })
    expect(store.get('a.md')).toMatchObject({ external: 'modified', dirty: true })
    expect(await store.save('a.md', true)).toEqual({ result: 'saved' })
    expect(disk.files.get('a.md')?.content).toBe('mine')
    expect(store.get('a.md')?.external).toBe('none')
  })

  it('ignores a disk check that returns the old text after a successful save', async () => {
    const client = fakeClient(disk)
    store = new DocumentStore(client, TEST_STAMP)
    await openWithEditor('a.md')
    buffer = 'new text'
    store.setDirty('a.md', true)

    // The reconnect check took a snapshot before the save, but its reply arrives last.
    let reply!: (file: GatewayResult<'fs/read'>) => void
    const pending = new Promise<GatewayResult<'fs/read'>>(resolve => { reply = resolve })
    vi.spyOn(client, 'request').mockReturnValueOnce(pending)
    store.recheckAll()
    expect(await store.save('a.md')).toEqual({ result: 'saved' })
    reply({ path: 'a.md', encoding: 'utf8', content: 'one', size: 3, mtimeMs: 1 })
    await settle()

    expect(store.get('a.md')).toMatchObject({ text: 'new text', mtimeMs: 11, dirty: false, external: 'none' })
    expect(disk.files.get('a.md')?.content).toBe('new text')

    disk.files.set('a.md', { content: 'later edit', mtimeMs: 12 })
    store.recheckAll()
    await settle()
    expect(store.get('a.md')).toMatchObject({ text: 'later edit', mtimeMs: 12 })
  })

  it('does not mistake its own save for an outside change', async () => {
    await openWithEditor('a.md')
    buffer = 'two'
    store.setDirty('a.md', true)
    await store.save('a.md')
    const revision = store.get('a.md')?.revision
    store.handleChanges([{ path: 'a.md', kind: 'change' }])
    await settle()
    expect(store.get('a.md')).toMatchObject({ revision, external: 'none', dirty: false })
  })

  it('reloads a clean buffer silently when the file changes on disk', async () => {
    await openWithEditor('a.md')
    const revision = store.get('a.md')?.revision ?? 0
    disk.files.set('a.md', { content: 'outside', mtimeMs: 50 })
    store.handleChanges([{ path: 'a.md', kind: 'change' }])
    await settle()
    expect(store.get('a.md')).toMatchObject({ text: 'outside', mtimeMs: 50, revision: revision + 1, external: 'none' })
  })

  it('flags a dirty buffer instead of replacing it, then reloads on request', async () => {
    await openWithEditor('a.md')
    buffer = 'mine'
    store.setDirty('a.md', true)
    const revision = store.get('a.md')?.revision ?? 0
    disk.files.set('a.md', { content: 'outside', mtimeMs: 50 })
    store.handleChanges([{ path: 'a.md', kind: 'change' }])
    await settle()
    expect(store.get('a.md')).toMatchObject({ external: 'modified', dirty: true, text: 'one', revision })
    await store.reload('a.md')
    expect(store.get('a.md')).toMatchObject({ external: 'none', dirty: false, text: 'outside', revision: revision + 1 })
  })

  it('debounces bursts of changes into one re-read', async () => {
    await openWithEditor('a.md')
    const reads = vi.spyOn(fakeClient(disk), 'request')
    const counted = new DocumentStore({ request: (m, p) => (reads(m, p), fakeClient(disk).request(m, p)) } as DocumentClient)
    counted.open('a.md')
    await vi.waitFor(() => expect(counted.get('a.md')?.status).toBe('ready'))
    reads.mockClear()
    disk.files.set('a.md', { content: 'x', mtimeMs: 70 })
    for (let i = 0; i < 5; i++) counted.handleChanges([{ path: 'a.md', kind: 'change' }])
    await settle()
    expect(reads).toHaveBeenCalledTimes(1)
  })

  it('marks a deleted file, and saving recreates it without an mtime check', async () => {
    await openWithEditor('a.md')
    buffer = 'unsaved'
    store.setDirty('a.md', true)
    disk.files.delete('a.md')
    store.handleChanges([{ path: 'a.md', kind: 'unlink' }])
    await settle()
    expect(store.get('a.md')?.external).toBe('deleted')
    expect(await store.save('a.md')).toEqual({ result: 'saved' })
    expect(disk.writes.at(-1)).toMatchObject({ path: 'a.md', content: 'unsaved', createDirs: true })
    expect(disk.writes.at(-1)?.expectedMtimeMs).toBeUndefined()
    expect(store.get('a.md')?.external).toBe('none')
  })

  it('keeps the draft and refuses to recreate a deleted file if another window took the name', async () => {
    await openWithEditor('a.md')
    buffer = 'my draft'
    store.setDirty('a.md', true)
    disk.files.delete('a.md')
    store.recheckAll()
    await settle()
    expect(store.get('a.md')?.external).toBe('deleted')

    disk.files.set('a.md', { content: 'new owner', mtimeMs: 20 })
    expect(await store.save('a.md')).toEqual({ result: 'conflict' })
    expect(disk.files.get('a.md')).toEqual({ content: 'new owner', mtimeMs: 20 })
    expect(store.get('a.md')).toMatchObject({ dirty: true, saving: false, external: 'modified' })
    expect(store.getText('a.md')).toBe('my draft')
  })

  it.each(['success', 'conflict'])('isolates a late save %s across A → B → A and recovers the draft explicitly', async outcome => {
    const client = fakeClient(disk)
    store = new DocumentStore(client, TEST_STAMP)
    await openWithEditor('a.md')
    buffer = 'first edit'
    store.setDirty('a.md', true)
    let finish!: () => void
    const pending = new Promise<GatewayResult<'fs/write'>>((resolve, reject) => {
      finish = () => outcome === 'success'
        ? resolve({ size: 10, mtimeMs: 2 })
        : reject(new GatewayRequestError('conflict', 'changed', {
            kind: 'file_version', path: 'a.md', latest: { state: 'missing' },
          }))
    })
    vi.spyOn(client, 'request').mockReturnValueOnce(pending)
    const saving = store.save('a.md')
    buffer = 'first edit\n还没保存的内容'
    const draft = store.captureDirty()[0]!
    expect(draft).toMatchObject({ text: buffer, diskText: 'one', stamp: TEST_STAMP })

    store.resetWorkspace({ ...TEST_STAMP, workspaceId: 'b'.repeat(64), workspaceEpoch: 2 })
    disk.files.set('a.md', { content: 'B', mtimeMs: 3 })
    store.open('a.md')
    await settle()
    expect(store.getText('a.md')).toBe('B')
    expect(store.hasDirty()).toBe(false)

    const back = { ...TEST_STAMP, workspaceEpoch: 3 }
    store.resetWorkspace(back)
    disk.files.set('a.md', { content: 'updated A', mtimeMs: 4 })
    store.open('a.md')
    await settle()
    finish()
    expect(await saving).toMatchObject({ result: 'error', error: { code: 'stale_workspace' } })
    expect(store.get('a.md')).toMatchObject({ stamp: back, text: 'updated A', mtimeMs: 4, dirty: false, external: 'none' })

    expect(await store.restoreIsolatedDraft(draft.path, draft.text, draft.diskText, draft.mtimeMs)).toBe(true)
    expect(store.getText('a.md')).toBe(draft.text)
    expect(await store.save('a.md')).toEqual({ result: 'conflict' })
    expect(store.get('a.md')?.conflictLatest).toMatchObject({ content: 'updated A' })
    expect(disk.writes).toHaveLength(0)
  })

  it('ignores changes of files nobody has open, and of folders', async () => {
    await openWithEditor('a.md')
    const snapshot = store.getSnapshot()
    store.handleChanges([{ path: 'other.md', kind: 'change' }, { path: 'dir', kind: 'change', isDir: true }])
    await settle()
    expect(store.getSnapshot()).toBe(snapshot)
  })

  it('follows renames and forgets closed files', async () => {
    await openWithEditor('a.md')
    disk.files.set('dir/b.md', { content: 'b', mtimeMs: 4 })
    store.open('dir/b.md')
    await vi.waitFor(() => expect(store.get('dir/b.md')?.status).toBe('ready'))
    store.rename('dir', 'moved')
    expect(store.get('moved/b.md')?.path).toBe('moved/b.md')
    expect(store.get('dir/b.md')).toBeUndefined()
    expect(store.get('a.md')).toBeDefined()
    store.forget('moved', true)
    expect(store.get('moved/b.md')).toBeUndefined()
    store.forget('a.md')
    expect(store.hasDirty()).toBe(false)
  })

  it('lists dirty files', async () => {
    await openWithEditor('a.md')
    expect(store.hasDirty()).toBe(false)
    store.setDirty('a.md', true)
    expect(store.hasDirty()).toBe(true)
    expect(store.dirtyPaths()).toEqual(['a.md'])
  })
})
