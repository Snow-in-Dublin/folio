import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GatewayClient } from '../src/gateway/client.ts'
import { setMessages, t } from '../src/i18n/index.ts'
import { zhCN } from '../src/i18n/zh-CN.ts'
import { testMedia } from './media-fixture.ts'
import { doneToastKey, formatElapsed, isNewerStatus, overallPercent, phaseBadge, primaryAction } from '../src/state/preprocess.ts'
import type { PreprocessStatus } from '../src/state/preprocess.ts'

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
  const phases = ['idle', 'queued', 'running', 'done', 'failed', 'cancelled', 'interrupted'] as const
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
