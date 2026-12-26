import { describe, expect, it, vi } from 'vitest'
import { createEditorRuntime } from '../src/editor/cache.ts'
import { buildPreprocessStartParams } from '../src/gateway/preprocess.ts'
import { GatewayRequestError } from '../src/gateway/types.ts'
import type { GatewayMethod, GatewayParams, GatewayResult, WorkspaceStamp } from '../src/gateway/types.ts'
import { DocumentStore } from '../src/state/documents.ts'
import { initialEditorGroups } from '../src/state/editorGroups.ts'
import type { EditorGroupsState } from '../src/state/editorGroups.ts'
import { doneToastKey } from '../src/state/preprocess.ts'
import { testMedia } from './media-fixture.ts'
import { switchWorkspace } from '../src/workspace/switchWorkspace.ts'

const STAMP_A: WorkspaceStamp = {
  workspaceId: 'a'.repeat(64),
  workspaceEpoch: 1,
  backendInstanceId: '11111111-1111-4111-8111-111111111111',
}

const STAMP_B: WorkspaceStamp = {
  workspaceId: 'b'.repeat(64),
  workspaceEpoch: 2,
  backendInstanceId: '11111111-1111-4111-8111-111111111111',
}

describe('R0 frontend helpers and safety invariants', () => {
  it('buildPreprocessStartParams preserves explicit correctSubtitles false and omits when undefined', () => {
    expect(buildPreprocessStartParams({ materialId: 'm1', mode: 'restart', presetId: 'p1', correctSubtitles: true })).toEqual({
      materialId: 'm1',
      mode: 'restart',
      presetId: 'p1',
      correctSubtitles: true,
    })
    expect(buildPreprocessStartParams({ materialId: 'm1', mode: 'restart', correctSubtitles: false })).toEqual({
      materialId: 'm1',
      mode: 'restart',
      correctSubtitles: false,
    })
    expect(buildPreprocessStartParams({ materialId: 'm1', presetId: 'p1' })).toEqual({
      materialId: 'm1',
      presetId: 'p1',
    })
  })

  it('merges imported run keys per workspaceId + materialId + runId and tracks snapshot vs live source', () => {
    const media = testMedia()
    const { beginImportStart, consumeImportedRun, consumePendingImport, endImportStart, hasDoneNotified, markDoneNotified, markImportedRun } = media.notifications
    markImportedRun(STAMP_A.workspaceId, 'm1', 'run-1')
    expect(consumeImportedRun(STAMP_B.workspaceId, 'm1', 'run-1')).toBe(false)
    expect(consumeImportedRun(STAMP_A.workspaceId, 'm1', 'run-1')).toBe(true)
    expect(consumeImportedRun(STAMP_A.workspaceId, 'm1', 'run-1')).toBe(false)
    markDoneNotified(STAMP_A.workspaceId, 'm1', 'run-early')
    expect(hasDoneNotified(STAMP_A.workspaceId, 'm1', 'run-early')).toBe(true)
    expect(hasDoneNotified(STAMP_B.workspaceId, 'm1', 'run-early')).toBe(false)
    beginImportStart(STAMP_A.workspaceId, 'm2')
    expect(consumePendingImport(STAMP_B.workspaceId, 'm2')).toBe(false)
    expect(consumePendingImport(STAMP_A.workspaceId, 'm2')).toBe(true)
    expect(consumePendingImport(STAMP_A.workspaceId, 'm2')).toBe(false)
    endImportStart(STAMP_A.workspaceId, 'm2')
    expect(doneToastKey('m1', { materialId: 'm1', phase: 'done', stages: [], retryable: false, aiAvailable: true, runId: 'r1' }, STAMP_A.workspaceId)).not.toBe(
      doneToastKey('m1', { materialId: 'm1', phase: 'done', stages: [], retryable: false, aiAvailable: true, runId: 'r1' }, STAMP_B.workspaceId),
    )

    media.setJobs([{ materialId: 'm1', phase: 'done', stages: [], retryable: false, aiAvailable: true, runId: 'r1' }])
    expect(media.read().source).toBe('snapshot')
    media.setJobs([{ materialId: 'm1', phase: 'done', stages: [], retryable: false, aiAvailable: true, runId: 'r1' }], 'live')
    expect(media.read().source).toBe('live')
    media.progress({ materialId: 'm1', phase: 'done', stages: [], retryable: false, aiAvailable: true, runId: 'r2' })
    expect(media.read().source).toBe('live')
  })

  it('editorCache isolates writes across workspace generations and tracks entryId', { tags: ['r1-a'] }, () => {
    const { editorCache, previewScroll, pendingEditorInsert } = createEditorRuntime()
    editorCache.clear()
    const genA = editorCache.currentGen()
    editorCache.set('b.md', { state: {} as never, revision: 1, entryId: 10, scrollTop: 420 }, genA)
    previewScroll.set('b.md', 640, genA)
    expect(editorCache.get('b.md', genA)?.entryId).toBe(10)
    expect(editorCache.get('b.md', genA)?.scrollTop).toBe(420)
    expect(previewScroll.get('b.md', genA)).toBe(640)

    editorCache.rename('b.md', 'dir/b-renamed.md')
    expect(editorCache.get('b.md', genA)).toBeUndefined()
    expect(previewScroll.get('b.md', genA)).toBeUndefined()
    expect(editorCache.get('dir/b-renamed.md', genA)?.scrollTop).toBe(420)
    expect(previewScroll.get('dir/b-renamed.md', genA)).toBe(640)

    editorCache.delete('dir/b-renamed.md')
    expect(editorCache.get('dir/b-renamed.md', genA)).toBeUndefined()
    expect(previewScroll.get('dir/b-renamed.md', genA)).toBeUndefined()

    previewScroll.set('keep.md', 300, genA)
    editorCache.clear()
    const genB = editorCache.currentGen()
    expect(genB).toBeGreaterThan(genA)
    expect(previewScroll.get('keep.md', genB)).toBeUndefined()
    editorCache.set('a.md', { state: {} as never, revision: 1, entryId: 1, scrollTop: 0 }, genA)
    previewScroll.set('a.md', 200, genA)
    expect(editorCache.get('a.md', genB)).toBeUndefined()
    expect(previewScroll.get('a.md', genB)).toBeUndefined()
    pendingEditorInsert.rememberRange('a.md', 1, 3, genA)
    expect(pendingEditorInsert.take('a.md')).toBeNull()
  })

  it('DocumentStore prevents stale read/reload/registerBuffer and preserves dirty draft on reload error', { tags: ['r1-a'] }, async () => {
    let resolveFirstRead!: (val: GatewayResult<'fs/read'>) => void
    let readCall = 0
    const store = new DocumentStore(
      {
        async request<M extends GatewayMethod>(method: M, params: GatewayParams<M>): Promise<GatewayResult<M>> {
          if (method === 'fs/read') {
            readCall += 1
            if (readCall === 1) {
              return new Promise(resolve => {
                resolveFirstRead = resolve as (val: GatewayResult<'fs/read'>) => void
              }) as Promise<GatewayResult<M>>
            }
            if ((params as { path: string }).path === 'gone.md') {
              throw new GatewayRequestError('not_found', 'missing')
            }
            return { path: (params as { path: string }).path, encoding: 'utf8', content: 'fresh', size: 5, mtimeMs: 20 } as GatewayResult<M>
          }
          if (method === 'fs/write') {
            throw new GatewayRequestError('conflict', 'lock timeout')
          }
          throw new Error(`unexpected ${method}`)
        },
      },
      STAMP_A,
    )

    store.open('a.md')
    const firstEntryId = store.get('a.md')!.entryId
    store.forget('a.md')
    store.open('a.md')
    await vi.waitFor(() => expect(store.get('a.md')?.status).toBe('ready'))
    expect(store.get('a.md')?.text).toBe('fresh')

    // Stale mount cleanup with old entryId must not overwrite live buffer
    store.registerBuffer('a.md', () => 'current-live', store.get('a.md')!.entryId)
    store.registerBuffer('a.md', () => 'stale-unmount', firstEntryId)
    expect(store.getText('a.md')).toBe('current-live')

    // Late read of forgotten entryId must not overwrite reopened entry
    resolveFirstRead({ path: 'a.md', encoding: 'utf8', content: 'old', size: 3, mtimeMs: 1 })
    await Promise.resolve()
    expect(store.get('a.md')?.text).toBe('fresh')

    // Non-file_version conflict returns error instead of setting external modified
    const outcome = await store.save('a.md')
    expect(outcome.result).toBe('error')
    expect(store.get('a.md')?.external).toBe('none')

    // Reload failure on dirty doc preserves buffer & marks deleted on not_found
    store.setDirty('a.md', true)
    store.rename('a.md', 'gone.md')
    const reloaded = await store.reload('gone.md')
    expect(reloaded).toBe(false)
    expect(store.get('gone.md')?.status).toBe('ready')
    expect(store.get('gone.md')?.dirty).toBe(true)
    expect(store.get('gone.md')?.external).toBe('deleted')
  })

  it('DocumentStore.restoreIsolatedDraft blocks normal save even on equal mtimeMs and requires force overwrite', { tags: ['r1-a'] }, async () => {
    const writes: Array<{ expectedMtimeMs?: number }> = []
    const store = new DocumentStore(
      {
        async request<M extends GatewayMethod>(method: M, params: GatewayParams<M>): Promise<GatewayResult<M>> {
          if (method === 'fs/read') {
            return { path: 'a.md', encoding: 'utf8', content: 'disk-changed', size: 12, mtimeMs: 10 } as GatewayResult<M>
          }
          if (method === 'fs/write') {
            const w = params as { expectedMtimeMs?: number; content: string }
            writes.push({ expectedMtimeMs: w.expectedMtimeMs })
            return { path: 'a.md', size: w.content.length, mtimeMs: 100 } as GatewayResult<M>
          }
          throw new Error(`unexpected ${method}`)
        },
      },
      STAMP_A,
    )
    const ok = await store.restoreIsolatedDraft('a.md', 'my-unsaved-draft', 'disk-old', 10)
    expect(ok).toBe(true)
    expect(store.getText('a.md')).toBe('my-unsaved-draft')
    expect(store.get('a.md')).toMatchObject({ dirty: true, external: 'modified', text: 'disk-old', mtimeMs: 10 })

    // Even when disk mtimeMs equals 10, external==='modified' blocks normal save without issuing fs/write
    const normalSave = await store.save('a.md')
    expect(normalSave.result).toBe('conflict')
    expect(writes).toHaveLength(0)

    // Even after dismissExternal ("保留我的修改"), equal-mtimeMs conflict still requires force overwrite
    store.dismissExternal('a.md')
    expect(store.get('a.md')?.external).toBe('none')
    const afterDismissSave = await store.save('a.md')
    expect(afterDismissSave.result).toBe('conflict')
    expect(writes).toHaveLength(0)
    expect(store.get('a.md')?.external).toBe('modified')

    // Consuming draftOverride clears the initial override while preserving dirty=true
    store.consumeDraftOverride('a.md', store.get('a.md')!.entryId)
    expect(store.get('a.md')?.draftOverride).toBeUndefined()
    expect(store.get('a.md')?.dirty).toBe(true)

    // Explicit force overwrite succeeds
    store.registerBuffer('a.md', () => 'my-unsaved-draft-v2', store.get('a.md')!.entryId)
    const forceSave = await store.save('a.md', true)
    expect(forceSave.result).toBe('saved')
    expect(writes[0]?.expectedMtimeMs).toBeUndefined()

    // Clearing active workspaceStamp (e.g. protocol mismatch) blocks bound writes even if entry.stamp was set
    store.setWorkspaceStamp(null)
    store.setDirty('a.md', true)
    const unboundSave = await store.save('a.md', true)
    expect(unboundSave.result).toBe('error')
    expect((unboundSave as { error: GatewayRequestError }).error.code).toBe('stale_workspace')
    expect(writes).toHaveLength(1)
  })

  it('DocumentStore blocks normal save after dismissExternal when fs/write returns an equal-mtimeMs conflict', { tags: ['r1-a'] }, async () => {
    let writeCount = 0
    const store = new DocumentStore(
      {
        async request<M extends GatewayMethod>(method: M, params: GatewayParams<M>): Promise<GatewayResult<M>> {
          if (method === 'fs/read') {
            return { path: 'c.md', encoding: 'utf8', content: 'init', size: 4, mtimeMs: 10 } as GatewayResult<M>
          }
          if (method === 'fs/write') {
            writeCount += 1
            const w = params as { expectedMtimeMs?: number; content: string }
            if (w.expectedMtimeMs !== undefined) {
              throw new GatewayRequestError('conflict', 'version mismatch', {
                kind: 'file_version',
                path: 'c.md',
                latest: { state: 'file', size: 8, mtimeMs: 10, encoding: 'utf8', content: 'external' },
              })
            }
            return { path: 'c.md', size: w.content.length, mtimeMs: 11 } as GatewayResult<M>
          }
          throw new Error(`unexpected ${method}`)
        },
      },
      STAMP_A,
    )

    store.open('c.md')
    await vi.waitFor(() => expect(store.get('c.md')?.status).toBe('ready'))
    const entryId = store.get('c.md')!.entryId
    store.registerBuffer('c.md', () => 'draft', entryId)
    store.setDirty('c.md', true)

    expect((await store.save('c.md')).result).toBe('conflict')
    expect(writeCount).toBe(1)

    store.dismissExternal('c.md')
    expect(store.get('c.md')?.external).toBe('none')

    // Second normal save after dismissExternal must NOT issue a second fs/write
    expect((await store.save('c.md')).result).toBe('conflict')
    expect(writeCount).toBe(1)
    expect(store.get('c.md')?.external).toBe('modified')

    // Explicit force overwrite succeeds
    expect((await store.save('c.md', true)).result).toBe('saved')
    expect(writeCount).toBe(2)
  })

  it('DocumentStore.restoreIsolatedDraft coordinates with pending open and close-reopen entryIds', { tags: ['r1-a'] }, async () => {
    // 1a. Pending open('x.md') followed by restoreIsolatedDraft: late open read must not clear dirty draft
    let resolveOpenRead!: (val: GatewayResult<'fs/read'>) => void
    let call1 = 0
    const store1 = new DocumentStore(
      {
        async request<M extends GatewayMethod>(method: M): Promise<GatewayResult<M>> {
          if (method === 'fs/read') {
            call1 += 1
            if (call1 === 1) {
              return new Promise(resolve => {
                resolveOpenRead = resolve as (val: GatewayResult<'fs/read'>) => void
              }) as Promise<GatewayResult<M>>
            }
            return { path: 'x.md', encoding: 'utf8', content: 'disk', size: 4, mtimeMs: 10 } as GatewayResult<M>
          }
          throw new Error(`unexpected ${method}`)
        },
      },
      STAMP_A,
    )
    store1.open('x.md')
    const restored1 = await store1.restoreIsolatedDraft('x.md', 'recovered', 'disk', 10)
    expect(restored1).toBe(true)
    resolveOpenRead({ path: 'x.md', encoding: 'utf8', content: 'disk', size: 4, mtimeMs: 10 })
    await Promise.resolve()
    expect(store1.getText('x.md')).toBe('recovered')
    expect(store1.get('x.md')?.dirty).toBe(true)

    // 1b. Pending restoreIsolatedDraft while path is forgotten and reopened: late restore must not replace new entryId
    let resolveRestoreRead!: (val: GatewayResult<'fs/read'>) => void
    let call2 = 0
    const store2 = new DocumentStore(
      {
        async request<M extends GatewayMethod>(method: M): Promise<GatewayResult<M>> {
          if (method === 'fs/read') {
            call2 += 1
            if (call2 === 1) {
              return new Promise(resolve => {
                resolveRestoreRead = resolve as (val: GatewayResult<'fs/read'>) => void
              }) as Promise<GatewayResult<M>>
            }
            return { path: 'x.md', encoding: 'utf8', content: 'new text', size: 8, mtimeMs: 20 } as GatewayResult<M>
          }
          throw new Error(`unexpected ${method}`)
        },
      },
      STAMP_A,
    )
    const restorePromise = store2.restoreIsolatedDraft('x.md', 'old draft', 'disk', 10)
    store2.forget('x.md')
    store2.open('x.md')
    await vi.waitFor(() => expect(store2.get('x.md')?.status).toBe('ready'))
    const newEntryId = store2.get('x.md')!.entryId
    resolveRestoreRead({ path: 'x.md', encoding: 'utf8', content: 'disk', size: 4, mtimeMs: 10 })
    expect(await restorePromise).toBe(false)
    expect(store2.get('x.md')?.entryId).toBe(newEntryId)
    expect(store2.getText('x.md')).toBe('new text')

    // 1c. Typing into the same entryId while restoreIsolatedDraft is pending: restore returns false and does not overwrite new edits
    let resolveRestoreSame!: (val: GatewayResult<'fs/read'>) => void
    let call3 = 0
    const store3 = new DocumentStore(
      {
        async request<M extends GatewayMethod>(method: M): Promise<GatewayResult<M>> {
          if (method === 'fs/read') {
            call3 += 1
            if (call3 === 1) return { path: 'x.md', encoding: 'utf8', content: 'disk', size: 4, mtimeMs: 10 } as GatewayResult<M>
            return new Promise(resolve => {
              resolveRestoreSame = resolve as (val: GatewayResult<'fs/read'>) => void
            }) as Promise<GatewayResult<M>>
          }
          throw new Error(`unexpected ${method}`)
        },
      },
      STAMP_A,
    )
    store3.open('x.md')
    await vi.waitFor(() => expect(store3.get('x.md')?.status).toBe('ready'))
    const entryId3 = store3.get('x.md')!.entryId
    const revBefore = store3.get('x.md')!.revision
    const restoreSamePromise = store3.restoreIsolatedDraft('x.md', 'isolated', 'disk', 10)
    store3.registerBuffer('x.md', () => 'typed during restore', entryId3)
    store3.setDirty('x.md', true)
    resolveRestoreSame({ path: 'x.md', encoding: 'utf8', content: 'disk', size: 4, mtimeMs: 10 })
    expect(await restoreSamePromise).toBe(false)
    expect(store3.getText('x.md')).toBe('typed during restore')
    expect(store3.get('x.md')?.revision).toBe(revBefore)

    // 1d. Failed restore while open was loading cleans up loading entry so subsequent open retries cleanly
    let call4 = 0
    const store4 = new DocumentStore(
      {
        async request<M extends GatewayMethod>(method: M): Promise<GatewayResult<M>> {
          if (method === 'fs/read') {
            call4 += 1
            if (call4 === 1) return new Promise(() => {}) as Promise<GatewayResult<M>>
            if (call4 === 2) throw new GatewayRequestError('internal', 'transient read fail')
            return { path: 'x.md', encoding: 'utf8', content: 'recovered-open', size: 14, mtimeMs: 30 } as GatewayResult<M>
          }
          throw new Error(`unexpected ${method}`)
        },
      },
      STAMP_A,
    )
    store4.open('x.md')
    expect(await store4.restoreIsolatedDraft('x.md', 'isolated', 'disk', 10)).toBe(false)
    expect(store4.get('x.md')).toBeUndefined()
    store4.open('x.md')
    await vi.waitFor(() => expect(store4.get('x.md')?.status).toBe('ready'))
    expect(store4.getText('x.md')).toBe('recovered-open')
  })

  it('DocumentStore ignores out-of-order recheck responses and rejects malformed file_version conflict', { tags: ['r1-a'] }, async () => {
    let rejectFirstRecheck!: (err: unknown) => void
    let readCount = 0
    const store = new DocumentStore(
      {
        async request<M extends GatewayMethod>(method: M): Promise<GatewayResult<M>> {
          if (method === 'fs/read') {
            readCount += 1
            if (readCount === 1) {
              return { path: 'a.md', encoding: 'utf8', content: 'v1', size: 2, mtimeMs: 1 } as GatewayResult<M>
            }
            if (readCount === 2) {
              return new Promise((_resolve, reject) => {
                rejectFirstRecheck = reject
              }) as Promise<GatewayResult<M>>
            }
            return { path: 'a.md', encoding: 'utf8', content: 'v2', size: 2, mtimeMs: 2 } as GatewayResult<M>
          }
          if (method === 'fs/write') {
            throw new GatewayRequestError('conflict', 'bad payload', {
              kind: 'file_version',
              path: 'a.md',
              latest: { state: 'file' },
            })
          }
          throw new Error(`unexpected ${method}`)
        },
      },
      STAMP_A,
    )

    store.open('a.md')
    await vi.waitFor(() => expect(store.get('a.md')?.status).toBe('ready'))

    // Trigger first recheck (hangs), then second recheck (resolves v2)
    store.recheckAll()
    store.recheckAll()
    await vi.waitFor(() => expect(store.get('a.md')?.text).toBe('v2'))

    // Late not_found from first recheck must NOT mark the entry deleted
    rejectFirstRecheck(new GatewayRequestError('not_found', 'gone'))
    await Promise.resolve()
    expect(store.get('a.md')?.external).toBe('none')
    expect(store.get('a.md')?.text).toBe('v2')

    // Malformed file_version conflict without size/mtimeMs falls back to error
    const badConflict = await store.save('a.md')
    expect(badConflict.result).toBe('error')
    expect(store.get('a.md')?.external).toBe('none')
  })

  it('switchWorkspace short-circuits same workspaceId, handles cancel and busy without clearing layout', { tags: ['r1-a'] }, async () => {
    const editor: EditorGroupsState = {
      ...initialEditorGroups,
      groups: [{ id: 1, tabs: ['a.md', 'b.md'], active: 'a.md' }],
    }
    const docs = new DocumentStore(
      {
        async request<M extends GatewayMethod>(method: M, params: GatewayParams<M>): Promise<GatewayResult<M>> {
          if (method === 'fs/read') return { path: (params as { path: string }).path, encoding: 'utf8', content: 'x', size: 1, mtimeMs: 1 } as GatewayResult<M>
          throw new Error(`unexpected ${method}`)
        },
      },
      STAMP_A,
    )
    docs.open('a.md')
    docs.open('b.md')
    await vi.waitFor(() => expect(docs.get('b.md')?.status).toBe('ready'))
    docs.setDirty('a.md', true)
    docs.setDirty('b.md', true)

    // 1. Same workspaceId -> no confirm
    const same = await switchWorkspace({
      client: {
        async request(_m, params) {
          return { path: (params as { path: string }).path, workspaceId: STAMP_A.workspaceId } as never
        },
      },
      targetPath: '/same',
      sourceStamp: STAMP_A,
      currentWorkspaceId: STAMP_A.workspaceId,
      getEditor: () => editor,
      docs,
      confirm: vi.fn(),
      saveTab: vi.fn(),
    })
    expect(same.status).toBe('same_workspace')

    // 2. Cancel on second dirty note
    const confirmCancel = vi.fn().mockResolvedValueOnce('secondary').mockResolvedValueOnce('cancel')
    const cancelled = await switchWorkspace({
      client: {
        async request(_m, params) {
          return { path: (params as { path: string }).path, workspaceId: STAMP_B.workspaceId } as never
        },
      },
      targetPath: '/other',
      sourceStamp: STAMP_A,
      currentWorkspaceId: STAMP_A.workspaceId,
      getEditor: () => editor,
      docs,
      confirm: confirmCancel,
      saveTab: vi.fn(),
    })
    expect(cancelled.status).toBe('cancelled')

    // 3. Busy from workspace/open -> aborted with error, docs still intact, onBeforeOpen got snapshots & onOpenFailed called
    const confirmDiscard = vi.fn().mockResolvedValue('secondary')
    const onBeforeOpen = vi.fn()
    const onOpenFailed = vi.fn()
    const busyOutcome = await switchWorkspace({
      client: {
        async request(method, params) {
          if (method === 'workspace/validate') {
            return { path: (params as { path: string }).path, workspaceId: STAMP_B.workspaceId } as never
          }
          if (method === 'workspace/open') {
            throw new GatewayRequestError('busy', 'preprocessing')
          }
          throw new Error(`unexpected ${method}`)
        },
      },
      targetPath: '/other',
      sourceStamp: STAMP_A,
      currentWorkspaceId: STAMP_A.workspaceId,
      getEditor: () => editor,
      docs,
      confirm: confirmDiscard,
      saveTab: vi.fn(),
      onBeforeOpen,
      onOpenFailed,
    })
    expect(busyOutcome.status).toBe('aborted')
    expect((busyOutcome as { error?: GatewayRequestError }).error?.code).toBe('busy')
    expect(docs.get('a.md')?.dirty).toBe(true)
    expect(onBeforeOpen).toHaveBeenCalledWith(
      [
        { path: 'a.md', entryId: docs.get('a.md')!.entryId, text: 'x' },
        { path: 'b.md', entryId: docs.get('b.md')!.entryId, text: 'x' },
      ],
      STAMP_A,
      '/other',
    )
    expect(onOpenFailed).toHaveBeenCalledWith(STAMP_A)
  })
})
