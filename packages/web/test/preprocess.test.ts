import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GatewayClient } from '../src/gateway/client.ts'
import { setMessages, t } from '../src/i18n/index.ts'
import { zhCN } from '../src/i18n/zh-CN.ts'
import { testMedia } from './media-fixture.ts'
import {
  doneToastKey,
  formatElapsed,
  isNewerStatus,
  overallPercent,
  phaseBadge,
  primaryAction,
  queueFailureKey,
  readHideTopbarTasks,
  summarizeQueue,
  writeHideTopbarTasks,
} from '../src/state/preprocess.ts'
import type { PreprocessQueueItemView, PreprocessQueueSnapshot, PreprocessStatus } from '../src/state/preprocess.ts'
import { switchWorkspace } from '../src/workspace/switchWorkspace.ts'
import type { DocumentStore } from '../src/state/documents.ts'
import type { EditorGroupsState } from '../src/state/editorGroups.ts'

setMessages(zhCN)

function status(patch: Partial<PreprocessStatus> & Pick<PreprocessStatus, 'phase'>): PreprocessStatus {
  return {
    materialId: 'm1',
    stages: [],
    retryable: true,
    aiAvailable: true,
    ...patch,
  }
}

const stages = (names: Array<[PreprocessStatus['stages'][number]['stage'], PreprocessStatus['stages'][number]['status']]>) =>
  names.map(([stage, state]) => ({ stage, status: state }))

afterEach(() => {
  vi.useRealTimers()
})

describe('preprocessing in the media slice', () => {
  it('loads the snapshot only after the socket opens, then applies progress', async () => {
    const listeners = new Set<(message: { type: string; status?: PreprocessStatus }) => void>()
    let state: 'closed' | 'open' = 'closed'
    const client = {
      state,
      subscribe(listener: (message: { type: string; status?: PreprocessStatus }) => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      request: vi.fn(async (method: string) => method === 'materials/list' ? { materials: [] } : ({ items: [status({ phase: 'queued', stage: 'probe' })] })),
    }
    const media = testMedia(client as unknown as GatewayClient)
    expect(client.request).not.toHaveBeenCalled()
    state = 'open'
    Object.assign(client, { state })
    media.connect()
    await vi.waitFor(() => expect(media.read().jobs.get('m1')?.phase).toBe('queued'))
    const next = status({
      phase: 'running',
      stage: 'frames',
      stages: stages([
        ['probe', 'done'],
        ['subtitles', 'done'],
        ['frames', 'running'],
      ]),
    })
    for (const listener of listeners) listener({ type: 'preprocess/progress', status: next })
    expect(media.read().jobs.get('m1')?.stage).toBe('frames')
    media.stop()
  })

  it('reloads after reconnect and drops a removed material', async () => {
    const listeners = new Set<(message: { type: string }) => void>()
    let items = [status({ phase: 'running', materialId: 'keep' }), status({ phase: 'done', materialId: 'gone' })]
    const client = {
      state: 'open' as const,
      subscribe(listener: (message: { type: string }) => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      request: vi.fn(async (method: string) => method === 'materials/list' ? { materials: [] } : ({ items })),
    }
    const media = testMedia(client as unknown as GatewayClient)
    media.connect()
    await vi.waitFor(() => expect(media.read().jobs.size).toBe(2))
    items = [status({ phase: 'interrupted', materialId: 'keep' })]
    media.connect()
    await vi.waitFor(() => expect(media.read().jobs.get('keep')?.phase).toBe('interrupted'))
    expect(media.read().jobs.has('gone')).toBe(false)
    for (const listener of listeners) listener({ type: 'materials/changed' })
    await vi.waitFor(() => expect(client.request.mock.calls.filter(([method]) => method === 'preprocess/status')).toHaveLength(3))
    media.stop()
  })

  it('retries a failed reload and ignores a repeated progress frame', async () => {
    vi.useFakeTimers()
    const listeners = new Set<(message: { type: string; status?: PreprocessStatus }) => void>()
    let fail = true
    const client = {
      state: 'open' as const,
      onState: () => () => undefined,
      subscribe(listener: (message: { type: string; status?: PreprocessStatus }) => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      request: vi.fn(async (method: string) => {
        if (method === 'materials/list') return { materials: [] }
        if (fail) throw new Error('offline')
        return { items: [status({ phase: 'queued', stage: 'probe' })] }
      }),
    }
    const media = testMedia(client as unknown as GatewayClient)
    media.connect()
    await vi.waitFor(() => expect(client.request.mock.calls.filter(([method]) => method === 'preprocess/status')).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(1000)
    expect(client.request.mock.calls.filter(([method]) => method === 'preprocess/status')).toHaveLength(2)
    fail = false
    await vi.advanceTimersByTimeAsync(1000)
    await vi.waitFor(() => expect(media.read().jobs.get('m1')?.phase).toBe('queued'))
    const frame = status({ phase: 'running', stage: 'probe', stages: stages([['probe', 'running']]) })
    for (const listener of listeners) listener({ type: 'preprocess/progress', status: frame })
    const version = media.read().jobs
    for (const listener of listeners) listener({ type: 'preprocess/progress', status: frame })
    expect(media.read().jobs).toBe(version)
    expect(media.read().jobs.get('m1')?.phase).toBe('running')
    media.stop()
  })

  it('keeps a newer push when an older snapshot arrives, and accepts a new run', () => {
    const done = status({
      phase: 'done',
      stage: 'summary',
      startedAt: '2026-10-28T00:01:00.000Z',
      stages: stages([
        ['probe', 'done'],
        ['summary', 'done'],
      ]),
    })
    const media = testMedia()
    media.progress(done)
    const stale = status({
      phase: 'running',
      stage: 'probe',
      startedAt: '2026-10-28T00:01:00.000Z',
      stages: stages([['probe', 'running']]),
    })
    expect(isNewerStatus(done, stale)).toBe(true)
    media.setJobs([stale])
    expect(media.read().jobs.get('m1')?.stage).toBe('summary')
    const rerun = status({
      phase: 'running',
      stage: 'probe',
      startedAt: '2026-10-28T00:02:00.000Z',
      stages: stages([['probe', 'running']]),
    })
    media.setJobs([rerun])
    expect(media.read().jobs.get('m1')?.phase).toBe('running')
    expect(media.read().jobs.get('m1')?.startedAt).toBe('2026-10-28T00:02:00.000Z')
  })

  it('replaces a failed row when a retry starts, and keeps intra-stage progress', () => {
    const failed = status({
      phase: 'failed',
      stage: 'understanding',
      startedAt: '2026-10-28T00:01:00.000Z',
      runId: 'run-1',
      runStartedAt: '2026-10-28T00:01:00.000Z',
      stages: stages([
        ['probe', 'done'],
        ['understanding', 'failed'],
      ]),
    })
    const retrying = status({
      phase: 'running',
      stage: 'understanding',
      startedAt: '2026-10-28T00:01:00.000Z',
      runId: 'run-2',
      runStartedAt: '2026-10-28T00:05:00.000Z',
      stages: stages([
        ['probe', 'done'],
        ['understanding', 'running'],
      ]),
    })
    expect(isNewerStatus(failed, retrying)).toBe(false)
    const media = testMedia()
    media.progress(failed)
    media.setJobs([retrying])
    expect(media.read().jobs.get('m1')?.phase).toBe('running')
    expect(media.read().jobs.get('m1')?.runId).toBe('run-2')

    const done = status({
      phase: 'done',
      stage: 'index',
      startedAt: '2026-10-28T00:01:00.000Z',
      runId: 'run-1',
      runStartedAt: '2026-10-28T00:01:00.000Z',
      stages: stages([
        ['probe', 'done'],
        ['index', 'done'],
      ]),
    })
    expect(isNewerStatus(done, retrying)).toBe(false)
    expect(doneToastKey('m1', done)).not.toBe(doneToastKey('m1', { ...done, runId: 'run-2' }))
    expect(doneToastKey('m1', done)).toBe(doneToastKey('m1', { ...done }))

    const ahead = status({
      phase: 'running',
      stage: 'frames',
      runId: 'run-3',
      runStartedAt: '2026-10-28T00:06:00.000Z',
      stages: [{ stage: 'frames', status: 'running', progress: { done: 8, total: 10 } }],
    })
    const behind = status({
      phase: 'running',
      stage: 'frames',
      runId: 'run-3',
      runStartedAt: '2026-10-28T00:06:00.000Z',
      stages: [{ stage: 'frames', status: 'running', progress: { done: 2, total: 10 } }],
    })
    expect(isNewerStatus(ahead, behind)).toBe(true)
    expect(isNewerStatus(behind, ahead)).toBe(false)

    const oldFailed = status({ phase: 'failed', stage: 'probe', stages: stages([['probe', 'failed']]) })
    const fresh = status({ phase: 'running', stage: 'probe', stages: stages([['probe', 'running']]) })
    expect(isNewerStatus(oldFailed, fresh)).toBe(false)
    const legacyDone = status({
      phase: 'done',
      stage: 'summary',
      startedAt: '2026-10-28T00:01:00.000Z',
      stages: stages([['summary', 'done']]),
    })
    const legacyStale = status({
      phase: 'running',
      stage: 'probe',
      startedAt: '2026-10-28T00:01:00.000Z',
      stages: stages([['probe', 'running']]),
    })
    expect(isNewerStatus(legacyDone, legacyStale)).toBe(true)
    expect(doneToastKey('m1', legacyDone)).toBe(`m1\u0000${legacyDone.startedAt}`)
  })
})

describe('phase mapping', () => {
  const phases = ['idle', 'queued', 'running', 'pausing', 'paused', 'done', 'failed', 'cancelled', 'interrupted'] as const
  it.each(phases)('badge and action for %s', phase => {
    const row = status({
      phase,
      stage: 'understanding',
      stages: stages([
        ['probe', 'done'],
        ['understanding', phase === 'running' ? 'running' : 'pending'],
      ]),
    })
    const badge = phaseBadge(phase === 'idle' ? undefined : row)
    expect(badge.length).toBeGreaterThan(0)
    if (phase === 'running') expect(badge).toContain('%')
    const action = primaryAction(phase === 'idle' ? undefined : row)
    const expected = {
      idle: 'start',
      queued: 'cancel',
      running: 'cancel',
      pausing: 'cancel',
      paused: 'continue',
      done: 'restart',
      failed: 'retry-failed',
      cancelled: 'start',
      interrupted: 'continue',
    } as const
    expect(action).toBe(expected[phase])
  })

  it('counts finished stages toward the percent', () => {
    const row = status({
      phase: 'running',
      stages: [
        { stage: 'probe', status: 'done' },
        { stage: 'subtitles', status: 'done' },
        { stage: 'frames', status: 'running', progress: { done: 1, total: 2 } },
        { stage: 'chunks', status: 'pending' },
        { stage: 'understanding', status: 'pending' },
        { stage: 'summary', status: 'pending' },
        { stage: 'index', status: 'pending' },
      ],
    })
    expect(overallPercent(row)).toBe(17)
    expect(t('preprocess.phase.running', { n: overallPercent(row) })).toBe('处理中 17%')
  })
})

describe('formatElapsed', () => {
  it('formats minutes and hours', () => {
    const start = '2026-10-28T00:00:00.000Z'
    expect(formatElapsed(start, '2026-10-28T00:01:05.000Z')).toBe('1:05')
    expect(formatElapsed(start, '2026-10-28T01:02:03.000Z')).toBe('1:02:03')
    expect(formatElapsed(undefined, undefined)).toBe('')
  })
})

describe('batch queue summary, revision ordering, hide preference, and switch pause', () => {
  const makeItem = (patch: Partial<PreprocessQueueItemView> & Pick<PreprocessQueueItemView, 'id' | 'materialId' | 'state'>): PreprocessQueueItemView => ({
    batchId: 'b1',
    title: patch.materialId,
    path: `${patch.materialId}.mp4`,
    order: 0,
    userPaused: false,
    attempt: 1,
    mode: 'continue',
    sourceFingerprint: 'fp',
    createdAt: 1000,
    updatedAt: 1000,
    ...patch,
  })

  const makeSnapshot = (patch: Partial<PreprocessQueueSnapshot> = {}): PreprocessQueueSnapshot => ({
    version: 1,
    workspaceId: 'ws-a',
    revision: 1,
    mode: 'running',
    batches: [
      {
        id: 'b1',
        requestId: 'req-1',
        title: '高数第1章',
        source: 'batch',
        createdAt: 1000,
        presetId: 'default',
        presetRevision: '1',
        correctSubtitles: false,
        mode: 'continue',
        acceptedCount: 3,
        skippedCount: 0,
        rejectedCount: 0,
        receipts: [],
      },
    ],
    items: [],
    ...patch,
  })

  it('summarizes active, recovery, and unread failure states for TitleBar progressive disclosure', () => {
    const empty = summarizeQueue(makeSnapshot({ items: [] }))
    expect(empty.shouldShowTopbarEntry).toBe(false)

    const running = summarizeQueue(
      makeSnapshot({
        items: [
          makeItem({ id: 'i1', materialId: 'm1', state: 'succeeded', order: 0 }),
          makeItem({ id: 'i2', materialId: 'm2', state: 'running', order: 1 }),
          makeItem({ id: 'i3', materialId: 'm3', state: 'queued', order: 2 }),
        ],
      }),
    )
    expect(running.shouldShowTopbarEntry).toBe(true)
    expect(running.totalRemaining).toBe(2)
    expect(running.headlineBatch?.finished).toBe(1)
    expect(running.headlineBatch?.total).toBe(3)

    const failedItem = makeItem({ id: 'i2', materialId: 'm2', state: 'failed', attempt: 1, error: 'timeout' })
    const failedQueue = makeSnapshot({ items: [failedItem] })
    expect(summarizeQueue(failedQueue).shouldShowTopbarEntry).toBe(true)
    expect(summarizeQueue(failedQueue, new Set([queueFailureKey(failedItem)])).shouldShowTopbarEntry).toBe(false)

    const recovery = summarizeQueue(
      makeSnapshot({
        mode: 'recovery-required',
        items: [makeItem({ id: 'i1', materialId: 'm1', state: 'interrupted', needsConfirmation: true })],
      }),
    )
    expect(recovery.hasRecoveryOrError).toBe(true)
    expect(recovery.shouldShowTopbarEntry).toBe(true)
  })

  it('drops out-of-order queue pushes and triggers reload on revision gaps', async () => {
    const listeners = new Set<(message: unknown) => void>()
    const stamp = { workspaceId: 'ws-a', workspaceEpoch: 1, backendInstanceId: 'inst-1' }
    let queueRev = 1
    const client = {
      state: 'open' as const,
      subscribe(listener: (message: unknown) => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      request: vi.fn(async (method: string) => {
        if (method === 'materials/list') return { materials: [] }
        if (method === 'preprocess/status') return { items: [] }
        return { ...stamp, queue: makeSnapshot({ revision: queueRev }) }
      }),
    }
    const media = testMedia(client as unknown as GatewayClient)
    media.connect()
    await vi.waitFor(() => expect(media.read().queueRevision).toBe(1))

    // Older revision is ignored.
    for (const listener of listeners) {
      listener({ type: 'preprocess/queue/changed', ...stamp, revision: 1, queue: makeSnapshot({ revision: 1, mode: 'paused' }) })
    }
    expect(media.read().queue?.mode).toBe('running')

    // Revision gap (1 -> 5) applies snapshot and triggers authoritative reload.
    queueRev = 6
    for (const listener of listeners) {
      listener({ type: 'preprocess/queue/changed', ...stamp, revision: 5, queue: makeSnapshot({ revision: 5, mode: 'paused' }) })
    }
    expect(media.read().queue?.mode).toBe('paused')
    await vi.waitFor(() => expect(media.read().queueRevision).toBe(6))
    media.stop()
  })

  it('persists hideTopbarTasks per workspace in sessionStorage', () => {
    const storage = new Map<string, string>()
    const prevWindow = (globalThis as { window?: unknown }).window
    ;(globalThis as { window?: unknown }).window = {
      sessionStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v) },
        removeItem: (k: string) => { storage.delete(k) },
      },
    }
    try {
      writeHideTopbarTasks('ws-a', true)
      expect(readHideTopbarTasks('ws-a')).toBe(true)
      expect(readHideTopbarTasks('ws-b')).toBe(false)
      writeHideTopbarTasks('ws-a', false)
      expect(readHideTopbarTasks('ws-a')).toBe(false)
    } finally {
      ;(globalThis as { window?: unknown }).window = prevWindow
    }
  })

  it('pauses active preprocessing before switching workspaces and notifies if a later step aborts', async () => {
    const stamp = { workspaceId: 'ws-a', workspaceEpoch: 1, backendInstanceId: 'inst-1' }
    const docs = {
      workspaceStamp: stamp,
      get: () => ({ entryId: 1, dirty: true }),
      getText: () => 'unsaved',
    } as unknown as DocumentStore
    const emptyEditor: EditorGroupsState = { groups: [{ id: 1, tabs: ['notes.md'], active: 'notes.md' }], activeGroup: 1, nextId: 2 }
    const client = {
      request: vi.fn(async (method: string) => {
        if (method === 'workspace/validate') return { path: '/ws-b', workspaceId: 'ws-b' }
        return { ...stamp, workspaceId: 'ws-b', workspaceEpoch: 2, path: '/ws-b', name: 'ws-b', trust: 'trusted' as const }
      }),
    }

    // 1. User chooses "stay" -> cancelled without pausing.
    const pauseStay = vi.fn(async () => true)
    const stay = await switchWorkspace({
      client: client as never,
      targetPath: '/ws-b',
      sourceStamp: stamp,
      currentWorkspaceId: 'ws-a',
      getEditor: () => emptyEditor,
      docs,
      confirm: async () => 'cancel',
      saveTab: async () => true,
      hasActivePreprocess: () => true,
      pausePreprocessBeforeSwitch: pauseStay,
    })
    expect(stay.status).toBe('cancelled')
    expect(pauseStay).not.toHaveBeenCalled()

    // 2. User chooses "pause and switch", then cancels dirty-tab prompt -> notifies still paused.
    const pauseAndAbort = vi.fn(async () => true)
    const abortedNotice = vi.fn()
    let confirmCalls = 0
    const aborted = await switchWorkspace({
      client: client as never,
      targetPath: '/ws-b',
      sourceStamp: stamp,
      currentWorkspaceId: 'ws-a',
      getEditor: () => emptyEditor,
      docs,
      confirm: async () => (++confirmCalls === 1 ? 'confirm' : 'cancel'),
      saveTab: async () => true,
      hasActivePreprocess: () => true,
      pausePreprocessBeforeSwitch: pauseAndAbort,
      onSwitchAbortedAfterPause: abortedNotice,
    })
    expect(aborted.status).toBe('cancelled')
    expect(pauseAndAbort).toHaveBeenCalledTimes(1)
    expect(abortedNotice).toHaveBeenCalledTimes(1)
    expect(client.request).not.toHaveBeenCalledWith('workspace/open', expect.anything())
  })

  it('P2-2 & P1-2 web: preserves cleared batch counts in summarizeQueue, blocks stale fromSnapshot rollback, and applies persistenceError revision push', async () => {
    // 1. Cleared finished items on an active batch preserve accurate 2/4 -> 4/4 progress.
    const batchBase = makeSnapshot().batches[0]!
    const clearedMid = summarizeQueue(
      makeSnapshot({
        batches: [{ ...batchBase, acceptedCount: 4, clearedSucceeded: 2 }],
        items: [
          makeItem({ id: 'i3', materialId: 'm3', state: 'running', order: 3 }),
          makeItem({ id: 'i4', materialId: 'm4', state: 'queued', order: 4 }),
        ],
      }),
    )
    expect(clearedMid.headlineBatch?.finished).toBe(2)
    expect(clearedMid.headlineBatch?.succeeded).toBe(2)
    expect(clearedMid.headlineBatch?.total).toBe(4)

    const clearedDone = summarizeQueue(
      makeSnapshot({
        batches: [{ ...batchBase, acceptedCount: 4, clearedSucceeded: 2 }],
        items: [
          makeItem({ id: 'i3', materialId: 'm3', state: 'succeeded', order: 3 }),
          makeItem({ id: 'i4', materialId: 'm4', state: 'succeeded', order: 4 }),
        ],
      }),
    )
    expect(clearedDone.headlineBatch?.finished).toBe(4)
    expect(clearedDone.headlineBatch?.succeeded).toBe(4)
    expect(clearedDone.headlineBatch?.total).toBe(4)
    expect(clearedDone.headlineBatch?.remaining).toBe(0)

    // 2. Stale fromSnapshot with older revision (same backendInstanceId) MUST NOT roll back live state.
    const media = testMedia()
    media.setQueue(makeSnapshot({ revision: 8, mode: 'running' }), 'inst-1', false)
    expect(media.read().queueRevision).toBe(8)
    media.setQueue(makeSnapshot({ revision: 5, mode: 'paused' }), 'inst-1', true)
    expect(media.read().queueRevision).toBe(8)
    expect(media.read().queue?.mode).toBe('running')

    // 3. Incremented eventSeq persistenceError push on the SAME persisted disk revision is applied immediately,
    // while stale same-revision older-eventSeq snapshots are rejected!
    media.setQueue(makeSnapshot({ revision: 8, eventSeq: 10, mode: 'running' }), 'inst-1', false)
    media.setQueue(makeSnapshot({ revision: 8, eventSeq: 11, mode: 'paused', persistenceError: 'ENOSPC' }), 'inst-1', false)
    expect(media.read().queueRevision).toBe(8)
    expect(media.read().queueEventSeq).toBe(11)
    expect(media.read().queue?.persistenceError).toBe('ENOSPC')
    media.setQueue(makeSnapshot({ revision: 8, eventSeq: 9, mode: 'running' }), 'inst-1', true)
    expect(media.read().queue?.persistenceError).toBe('ENOSPC')

    // 4. Unsupported newer disk version surfaces recovery/error state on TitleBar without treating as corrupt.
    const unsupportedSummary = summarizeQueue(
      makeSnapshot({
        mode: 'paused',
        pauseReason: 'unsupported_version',
        unsupportedVersion: { found: 99, supported: 2, filePath: '/tmp/q.json' },
      }),
    )
    expect(unsupportedSummary.hasRecoveryOrError).toBe(true)
    expect(unsupportedSummary.shouldShowTopbarEntry).toBe(true)

    // 5. R2 P1-4: cancelled/terminal items carrying stale needsConfirmation MUST NOT appear in needsConfirmItems or keep topbar entry active.
    const staleConfirmSummary = summarizeQueue(
      makeSnapshot({
        items: [
          makeItem({ id: 'i-can', materialId: 'm1', state: 'cancelled', needsConfirmation: true }),
          makeItem({ id: 'i-done', materialId: 'm2', state: 'succeeded', needsConfirmation: true }),
        ],
      }),
    )
    expect(staleConfirmSummary.needsConfirmItems).toHaveLength(0)
    expect(staleConfirmSummary.headlineBatch?.needsConfirm).toBe(0)
    expect(staleConfirmSummary.hasRecoveryOrError).toBe(false)
    expect(staleConfirmSummary.shouldShowTopbarEntry).toBe(false)
  })
})
