import { enabledFeatures } from '@folio/protocol'
import { describe, expect, it, vi } from 'vitest'
import { createAppRuntime } from '../src/app/appRuntime.ts'
import { GATEWAY_PROTOCOL_VERSION } from '../src/gateway/types.ts'
import type { HelloMessage } from '../src/gateway/types.ts'
import { createAppStore } from '../src/state/appStore.ts'
import { allTabs } from '../src/state/editorGroups.ts'

function hello(name: string, epoch: number): HelloMessage {
  return {
    type: 'hello', protocol: GATEWAY_PROTOCOL_VERSION, workspace: name, workspacePath: '/' + name,
    workspaceId: name.repeat(64), workspaceEpoch: epoch, backendInstanceId: 'host', connectionId: 1,
    trust: 'trusted', backend: { status: 'stopped', features: enabledFeatures(null), capabilities: null, starts: 0, command: '' },
  }
}

const a = hello('a', 1)
const b = hello('b', 2)
const path = 'note.md'

async function setup() {
  const runtime = createAppRuntime()
  const { client, docs, editors } = runtime
  const request = vi.spyOn(client, 'request').mockResolvedValue({ path, content: 'disk', encoding: 'utf8', size: 4, mtimeMs: 1 })
  const app = createAppStore(runtime)
  app.acceptHello(a)
  app.dispatchEditor({ type: 'open', tab: path })
  docs.open(path)
  await vi.waitFor(() => expect(docs.get(path)?.status).toBe('ready'))
  const entryId = docs.get(path)!.entryId
  docs.registerBuffer(path, () => 'live', entryId)
  docs.setDirty(path, true)
  app.setCursor({ line: 2, col: 3 })
  editors.pendingEditorInsert.queue(path, 'queued')
  return { app, docs, editors, request, entryId, state: app.store.getState }
}

describe('workspace transitions in the application store', { tags: ['r1-a'] }, () => {
  it('keeps the settings selection local to each workbench across folder changes', () => {
    const one = createAppStore(createAppRuntime())
    const two = createAppStore(createAppRuntime())
    one.acceptHello(a)
    two.acceptHello(a)
    one.setSettingsSection('approval')
    one.acceptHello(b)
    expect(one.store.getState().editor.settingsSection).toBe('approval')
    expect(two.store.getState().editor.settingsSection).toBe('backend')
  })

  it('captures restored text on another immediate switch before the editor remounts', async () => {
    const { app, docs, state } = await setup()
    docs.setDirty(path, false)
    docs.registerBuffer(path, () => 'disk', docs.get(path)!.entryId)
    expect(await docs.restoreIsolatedDraft(path, 'restored', 'disk', 1)).toBe(true)
    app.acceptHello(b)
    expect(state().drafts).toMatchObject([{ path, text: 'restored' }])
  })

  it('publishes all six domains together and rejects late actions across A → B → A', async () => {
    const { app, request, state } = await setup()
    const backend = { ...a.backend, status: 'running' as const, starts: 1 }
    app.updateWorkspace({ backend })
    const chat = app.chat
    const media = app.media
    request.mockResolvedValueOnce({ sessionId: 'same', configOptions: [] })
    await chat.createSession()
    const chunk = { type: 'session/update', sessionId: 'same', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'private' },
    } } as const
    chat.receive(chunk)
    media.remember({ path: 'video.mp4', materialId: 'video', t: 7 })
    media.focusNote(path)
    expect(state().chat.items).toHaveLength(1)
    expect(state().documents.get(path)?.dirty).toBe(true)
    const observe = vi.fn()
    const stop = app.store.subscribe(observe)
    app.acceptHello(b)
    app.acceptHello({ ...a, workspaceEpoch: 3, backend })
    stop()
    expect(observe).toHaveBeenCalledTimes(2)
    for (const [index, epoch] of [2, 3].entries()) {
      const snapshot = observe.mock.calls[index]![0] as ReturnType<typeof state>
      expect(snapshot.workspace.stamp?.workspaceEpoch).toBe(epoch)
      expect(snapshot.documents.size).toBe(0)
      expect(allTabs(snapshot.editor.groups)).toEqual([])
      expect(snapshot.editor.cursor).toBeNull()
      expect(snapshot.media.times.size).toBe(0)
      expect(snapshot.media.lastNote).toBeUndefined()
      expect(snapshot.chat).toMatchObject({ items: [], sessionId: null })
      expect(snapshot.drafts).toMatchObject([{ path, text: 'live', stamp: { workspaceEpoch: 1 } }])
    }
    request.mockResolvedValueOnce({ sessionId: 'same', configOptions: [] })
    await app.chat.createSession()
    const fresh = state()
    chat.receive(chunk)
    media.focusNote(path)
    expect(state()).toBe(fresh)
  })

  it('keeps live work together while waiting for the server to confirm a reconnect', async () => {
    const { app, docs, request, state } = await setup()
    const backend = { ...a.backend, status: 'running' as const, starts: 1 }
    app.updateWorkspace({ backend })
    request.mockResolvedValueOnce({ sessionId: 's', configOptions: [] })
    await app.chat.createSession()
    app.media.remember({ path: 'video.mp4', materialId: 'video', t: 8 })
    const previous = state()
    app.updateWorkspace({ connection: 'closed' })
    app.updateWorkspace({ connection: 'open' })
    expect(state().workspace.connection).not.toBe('open')
    expect((await docs.save(path)).result).toBe('error')
    expect(request).toHaveBeenCalledTimes(2)
    app.acceptHello({ ...a, backend, connectionId: 2 })
    expect(state().workspace.connection).toBe('open')
    for (const key of ['documents', 'editor', 'media', 'chat', 'drafts'] as const) {
      expect(state()[key]).toBe(previous[key])
    }
    expect(docs.getText(path)).toBe('live')
    request.mockResolvedValueOnce({ size: 4, mtimeMs: 2 })
    expect((await docs.save(path)).result).toBe('saved')
  })

  it('never restores an older isolated draft over newer unsaved work on the same path', async () => {
    const { app, docs, state } = await setup()
    app.acceptHello(b)
    app.acceptHello(hello('a', 3))
    docs.open(path)
    await vi.waitFor(() => expect(docs.get(path)?.status).toBe('ready'))
    docs.registerBuffer(path, () => 'new unsaved text', docs.get(path)!.entryId)
    docs.setDirty(path, true)
    const draft = state().drafts[0]!
    expect(await docs.restoreIsolatedDraft(path, draft.text, draft.diskText, draft.mtimeMs)).toBe(false)
    expect(docs.getText(path)).toBe('new unsaved text')
    expect(state().drafts).toEqual([draft])
  })

  it('publishes the new binding, tabs, documents and captured text together', async () => {
    const { app, docs, editors, state } = await setup()
    const previous = state()
    const observe = vi.fn(() => {
      expect(state().workspace.stamp).toEqual(docs.workspaceStamp)
      expect(state().workspace.stamp?.workspaceId).toBe(b.workspaceId)
      expect(state().documents.size).toBe(0)
      expect(state().editor.cursor).toBeNull()
      expect(allTabs(app.getEditor())).toEqual([])
      expect(state().drafts).toMatchObject([{ workspacePath: '/a', path, text: 'live', diskText: 'disk', mtimeMs: 1 }])
      expect(editors.pendingEditorInsert.take(path)).toBeNull()
    })
    app.store.subscribe(observe)
    app.acceptHello(b)
    expect(observe).toHaveBeenCalledTimes(1)
    expect(previous.documents.get(path)?.dirty).toBe(true)
    expect(app.hasUnsaved()).toBe(true)
  })

  it('keeps buffers, cursor, tabs and queued edits through reconnect and trust changes', async () => {
    const { app, docs, editors, state } = await setup()
    const previous = state()
    expect(app.acceptHello({ ...a, connectionId: 2 })).toBe('same')
    expect(app.acceptHello({ ...a, connectionId: 2, trust: 'untrusted' })).toBe('same')
    expect(state().workspace).toMatchObject({ connectionId: 2, trust: 'untrusted' })
    expect(state().editor).toBe(previous.editor)
    expect(state().documents).toBe(previous.documents)
    expect(docs.getText(path)).toBe('live')
    expect(state().drafts).toHaveLength(0)
    expect(editors.pendingEditorInsert.take(path)?.text).toBe('queued')
  })

  it('blocks incompatible connections and still captures the old draft after host restart', async () => {
    const { app, docs, state } = await setup()
    app.acceptHello({ ...a, protocol: GATEWAY_PROTOCOL_VERSION - 1 } as HelloMessage)
    expect(state().workspace.stamp).toBeNull()
    expect((await docs.save(path, true)).result).toBe('error')
    app.acceptHello({ ...a, backendInstanceId: 'another-host' })
    expect(state().drafts[0]).toMatchObject({ text: 'live', stamp: { backendInstanceId: 'host' } })
    expect(state().documents.size).toBe(0)
  })

  it('ignores the first save after A → B → A, even for a reopened path', async () => {
    const { app, docs, request, state } = await setup()
    let finish!: (result: { size: number; mtimeMs: number }) => void
    request.mockReturnValueOnce(new Promise<{ size: number; mtimeMs: number }>(resolve => { finish = resolve }))
    const save = docs.save(path)
    app.acceptHello(b)
    app.acceptHello(hello('a', 3))
    docs.open(path)
    await vi.waitFor(() => expect(docs.get(path)?.status).toBe('ready'))
    const current = state()
    finish({ size: 4, mtimeMs: 10 })
    expect((await save).result).toBe('error')
    expect(state()).toBe(current)
    expect(state().documents.get(path)?.text).toBe('disk')
    expect(state().drafts[0]?.text).toBe('live')
  })

  it('keeps unconfirmed discards recoverable through a second switch', async () => {
    const { app, entryId, state } = await setup()
    app.markPlannedDiscard([{ path, entryId, text: 'live' }], a, b.workspacePath)
    app.acceptHello(b)
    app.acceptHello(hello('a', 3))
    expect(state().drafts).toHaveLength(0)
    expect(app.hasUnsaved()).toBe(true)
    app.clearPlannedDiscard(a)
    app.clearPlannedDiscard(a)
    expect(state().drafts).toMatchObject([{ text: 'live' }])
  })

  it('only discards the version the user approved', async () => {
    const { app, entryId, state } = await setup()
    app.markPlannedDiscard([{ path, entryId, text: 'before typing' }], a, b.workspacePath)
    app.acceptHello(b)
    app.confirmPlannedDiscard(a)
    expect(state().drafts).toMatchObject([{ text: 'live' }])
  })

  it('releases a confirmed discard without affecting another workbench', async () => {
    const first = await setup()
    const second = await setup()
    first.app.markPlannedDiscard([{ path, entryId: first.entryId, text: 'live' }], a, b.workspacePath)
    first.app.acceptHello(b)
    first.app.confirmPlannedDiscard(a)
    expect(first.app.hasUnsaved()).toBe(false)
    expect(second.editors.pendingEditorInsert.take(path)?.text).toBe('queued')
    expect(second.docs.getText(path)).toBe('live')
    expect(second.state().editor.cursor).toEqual({ line: 2, col: 3 })
  })
})

describe('media isolation', { tags: ['r1-a'] }, () => {
  const video = { path: 'same.mp4', materialId: 'same', t: 12 }
  const row = { id: 'same', path: video.path, kind: 'video' as const, title: 'A', addedAt: '2026-01-01T00:00:00Z', fingerprint: 'abc', stale: false }
  const job = { materialId: video.materialId, phase: 'running' as const, stages: [], aiAvailable: true, retryable: false }

  it('publishes the new workspace, isolated draft and empty media in one update', async () => {
    const { app, state } = await setup()
    const old = app.media
    old.setMaterials([row], 'notice')
    old.setJobs([job])
    old.focusTask(row.id)
    old.focusNote(path)
    old.remember(video)
    old.setRate(row.id, 1.5)
    old.notifications.beginImportStart(a.workspaceId, row.id)
    const observe = vi.fn()
    app.store.subscribe(observe)
    app.acceptHello(b)
    expect(observe).toHaveBeenCalledTimes(1)
    expect(state().drafts[0]?.text).toBe('live')
    const { media } = state()
    expect(media.index.byId.size).toBe(0)
    expect(media.times.size).toBe(0)
    expect(media.jobs.size).toBe(0)
    expect(media).toMatchObject({ registryError: undefined, focusedTask: null, lastNote: undefined, lastVideo: undefined, loaded: false })
    expect(app.media.rateFor(row.id)).toBe(1.5)
    expect(app.media.notifications.consumePendingImport(a.workspaceId, row.id)).toBe(false)
  })

  it('keeps playback across reconnect and trust changes, but clears it on a host restart', () => {
    const app = createAppStore(createAppRuntime())
    app.acceptHello(a)
    app.media.remember(video)
    app.media.focusNote(path)
    const before = app.media.read()
    app.acceptHello({ ...a, connectionId: 2 })
    app.acceptHello({ ...a, connectionId: 2, trust: 'untrusted' })
    expect(app.media.read()).toBe(before)
    app.acceptHello({ ...a, backendInstanceId: 'new-host' })
    expect(app.media.read().times.size).toBe(0)
    expect(app.media.read().lastNote).toBeUndefined()
  })

  it('ignores late registry, status, progress and playback after A → B → A', async () => {
    const runtime = createAppRuntime()
    const app = createAppStore(runtime)
    app.acceptHello(a)
    const old = app.media
    const request = vi.spyOn(runtime.client, 'request')
    const subscribe = vi.spyOn(runtime.client, 'subscribe')
    request
      .mockResolvedValueOnce({ materials: [row] })
      .mockResolvedValueOnce({ items: [job] })
      .mockResolvedValueOnce({
        workspaceId: a.workspaceId,
        workspaceEpoch: a.workspaceEpoch,
        backendInstanceId: a.backendInstanceId,
        queue: { version: 1, workspaceId: a.workspaceId, revision: 1, mode: 'running', batches: [], items: [] },
      })
    old.connect()
    const push = subscribe.mock.calls[0]![0]
    app.acceptHello(b)
    app.acceptHello(hello('a', 3))
    app.media.setMaterials([{ ...row, title: 'fresh' }])
    app.media.remember({ ...video, t: 3 })
    const fresh = app.media.read()
    await Promise.resolve()
    await Promise.resolve()
    push({ type: 'preprocess/progress', status: job })
    push({
      type: 'preprocess/queue/changed',
      workspaceId: a.workspaceId,
      workspaceEpoch: a.workspaceEpoch,
      backendInstanceId: a.backendInstanceId,
      revision: 9,
      queue: { version: 1, workspaceId: a.workspaceId, revision: 9, mode: 'paused', batches: [], items: [] },
    })
    push({ type: 'materials/changed' })
    old.dropMaterial(row.id)
    old.remember(video)
    old.focusTask(row.id)
    await old.reloadMaterials()
    expect(request).toHaveBeenCalledTimes(3)
    expect(app.media.read()).toBe(fresh)
  })

  it('cancels retry timers and old video seeks without touching a new same-path player', async () => {
    vi.useFakeTimers()
    try {
      const runtime = createAppRuntime()
      const app = createAppStore(runtime)
      app.acceptHello(a)
      const request = vi.spyOn(runtime.client, 'request').mockRejectedValue(new Error('offline'))
      app.media.connect()
      await vi.advanceTimersByTimeAsync(0)
      expect(vi.getTimerCount()).toBe(3)
      const player = () => ({
        element: { pause: vi.fn(), load: vi.fn(), getAttribute: () => null, removeAttribute: vi.fn() } as unknown as HTMLVideoElement,
        seek: vi.fn(),
      })
      const previous = player()
      const detach = runtime.videos.attach(video.path, previous)
      runtime.videos.jump(video.path, 12)
      app.acceptHello(b)
      expect(previous.element.pause).toHaveBeenCalled()
      const current = player()
      runtime.videos.attach(video.path, current)
      detach()
      await vi.advanceTimersByTimeAsync(2000)
      expect(current.seek).not.toHaveBeenCalled()
      expect(request).toHaveBeenCalledTimes(3)
      runtime.videos.jump(video.path, 4)
      await vi.advanceTimersByTimeAsync(0)
      expect(current.seek).toHaveBeenCalledWith(4, undefined)
      runtime.videos.clear()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps separate media and task selections for two workbenches', () => {
    const one = createAppStore(createAppRuntime())
    const two = createAppStore(createAppRuntime())
    one.acceptHello(a)
    two.acceptHello(a)
    one.media.setMaterials([row])
    one.media.progress(job)
    one.media.remember(video)
    one.media.focusTask(row.id)
    expect(two.media.read().index.byId.size).toBe(0)
    expect(two.media.read().jobs.size).toBe(0)
    expect(two.media.read().lastVideo).toBeUndefined()
    expect(two.media.read().focusedTask).toBeNull()
  })
})

it('慢加载只消费最后一次同素材跳转，手动定位、错误素材和工作区切换使旧请求失效', () => {
  const videos = createAppRuntime().videos
  const element = { readyState: 0, getAttribute: () => null, pause: vi.fn() }
  const node = element as unknown as HTMLVideoElement
  const seek = vi.fn()
  const first = videos.jump('a.mp4', 1, 2, 'a')
  videos.attach('a.mp4', { materialId: 'a', element: node, seek })
  expect(videos.jump('a.mp4', 5, 8, 'a')).toBeGreaterThan(first)
  expect(seek).not.toHaveBeenCalled()
  element.readyState = 1
  expect(videos.consume('a.mp4', node)).toBe(true)
  expect(videos.consume('a.mp4', node)).toBe(false)
  expect(seek).toHaveBeenCalledWith(5, 8)
  videos.jump('a.mp4', 6, undefined, 'other')
  element.readyState = 0
  videos.jump('a.mp4', 3)
  videos.cancel('a.mp4')
  element.readyState = 1
  expect(videos.consume('a.mp4', node)).toBe(false)
  element.readyState = 0
  videos.jump('a.mp4', 6)
  videos.clear()
  element.readyState = 1
  videos.attach('a.mp4', { materialId: 'a', element: node, seek })
  expect(seek).toHaveBeenCalledTimes(1)
})
