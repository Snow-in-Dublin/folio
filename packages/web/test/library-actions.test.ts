import { describe, expect, it, vi } from 'vitest'
import type { GatewayClient } from '../src/gateway/client.ts'
import { setMessages } from '../src/i18n/index.ts'
import { zhCN } from '../src/i18n/zh-CN.ts'
import { removeMaterial, resolveRestartTranscriptRevision, staleAction, staleCopy } from '../src/library/materialActions.ts'
import { readableArtifactsOf } from '../src/library/TaskCard.tsx'
import { t } from '../src/i18n/index.ts'
import { testMedia } from './media-fixture.ts'
import type { MaterialRow } from '../src/state/materials.ts'
import type { PreprocessStatus } from '../src/state/preprocess.ts'

setMessages(zhCN)

const row = (patch: Partial<MaterialRow> = {}): MaterialRow => ({
  id: 'clip',
  kind: 'video',
  path: 'lecture.mp4',
  title: 'lecture.mp4',
  addedAt: '2026-01-01T00:00:00.000Z',
  fingerprint: 'sha256:abc',
  stale: false,
  ...patch,
})

function job(phase: PreprocessStatus['phase']): PreprocessStatus {
  return { materialId: 'clip', phase, stages: [], retryable: false, aiAvailable: true }
}

function clientOf(calls: { method: string; params: unknown }[]): GatewayClient {
  return {
    request: vi.fn(async (method: string, params: unknown) => {
      calls.push({ method, params })
      if (method === 'materials/list') return { materials: [row()] }
      if (method === 'materials/refresh') return { material: { ...row(), stale: false } }
      if (method === 'preprocess/start') return { status: job('queued') }
      return {}
    }),
  } as unknown as GatewayClient
}

describe('registry error', () => {
  it('keeps the server text from materials/list so an empty library can explain why', async () => {
    const text = '登记表由更新版本的工作台写入，当前版本只能读取 (version 9, supported 1)'
    const client = {
      request: vi.fn(async () => ({ materials: [], registryError: text })),
    } as unknown as GatewayClient
    const media = testMedia(client)
    media.setMaterials([row()])
    await media.reloadMaterials()
    expect(media.read().index.byId.size).toBe(0)
    expect(media.read().registryError).toBe(text)
    media.setMaterials([])
    expect(media.read().registryError).toBeUndefined()
  })
})

describe('removing a material', () => {
  it('drops the registry row and the preprocess card after materials/remove', async () => {
    const calls: { method: string; params: unknown }[] = []
    const client = clientOf(calls)
    const media = testMedia(client)
    media.setMaterials([row(), row({ id: 'keep', path: 'other.mp4', title: 'other.mp4' })])
    media.setJobs([job('done')])
    media.remember({ materialId: 'clip', title: 'lecture.mp4', path: 'lecture.mp4', t: 3 })
    const outcome = await removeMaterial(client, media, 'clip', job('done'))
    expect(outcome).toBe('removed')
    expect(calls).toContainEqual({ method: 'materials/remove', params: { id: 'clip' } })
    expect(media.read().index.byId.has('clip')).toBe(false)
    expect(media.read().index.byId.has('keep')).toBe(true)
    expect(media.read().jobs.has('clip')).toBe(false)
    expect(media.read().lastVideo?.path).toBe('lecture.mp4')
  })

  it('does not call remove while preprocessing is running or queued', async () => {
    const calls: { method: string; params: unknown }[] = []
    const client = clientOf(calls)
    const media = testMedia(client)
    media.setMaterials([row()])
    const outcome = await removeMaterial(client, media, 'clip', job('queued'))
    expect(outcome).toBe('busy')
    expect(calls.some(call => call.method === 'materials/remove')).toBe(false)
    expect(media.read().index.byId.has('clip')).toBe(true)
    media.setMaterials([])
  })

  it('reads the store again so a job that starts during confirm is not removed', async () => {
    const calls: { method: string; params: unknown }[] = []
    const client = clientOf(calls)
    const media = testMedia(client)
    media.setMaterials([row()])
    media.setJobs([job('running')])
    const outcome = await removeMaterial(client, media, 'clip')
    expect(outcome).toBe('busy')
    expect(calls.some(call => call.method === 'materials/remove')).toBe(false)
    media.setMaterials([])
  })
})

describe('stale source', () => {
  it('sends restart and refresh for the two buttons', async () => {
    const calls: { method: string; params: unknown }[] = []
    const client = clientOf(calls)
    const media = testMedia(client)
    media.setMaterials([row({ stale: true })])
    expect(staleCopy()).toContain('视频文件已改变')
    expect(staleCopy()).toContain('保留旧结果')
    expect(t('library.staleIgnore')).toContain('保留旧结果')
    expect(t('library.removeMessage', { title: 'lecture.mp4' })).toContain('保留原视频')
    await staleAction(client, media, 'clip', 'restart', [{ id: 'video', title: '视频默认', isDefault: true }])
    expect(calls).toContainEqual({ method: 'preprocess/start', params: { materialId: 'clip', mode: 'restart', presetId: 'video' } })
    await staleAction(client, media, 'clip', 'ignore', [])
    expect(calls).toContainEqual({ method: 'materials/refresh', params: { id: 'clip' } })
    expect(calls.some(call => call.method === 'materials/list')).toBe(true)
    media.setMaterials([])
  })

  it('derives readable transcript and outline availability even before the full pipeline finishes', () => {
    expect(readableArtifactsOf(undefined)).toEqual({ transcript: false, outline: false })
    expect(readableArtifactsOf(job('done'))).toEqual({ transcript: true, outline: true })
    expect(
      readableArtifactsOf({
        materialId: 'clip',
        phase: 'failed',
        stage: 'understanding',
        stages: [
          { stage: 'probe', status: 'done' },
          { stage: 'subtitles', status: 'done' },
          { stage: 'frames', status: 'done' },
          { stage: 'chunks', status: 'done' },
          { stage: 'understanding', status: 'failed' },
          { stage: 'summary', status: 'pending' },
          { stage: 'index', status: 'pending' },
        ],
        retryable: true,
        aiAvailable: true,
      }),
    ).toEqual({ transcript: true, outline: false })
  })

  it('U2 client guard: retries reading transcriptRevision on transient failure and blocks unversioned restart when unavailable', async () => {
    // Attempt 1 fails, Attempt 2 returns fresh revision -> succeeds with fresh revision!
    let attempts = 0
    const retryClient = {
      request: vi.fn(async () => {
        attempts += 1
        if (attempts === 1) throw new Error('temporary network blip')
        return { transcriptRevision: 'rev-fresh-2' }
      }),
    } as unknown as Pick<GatewayClient, 'request'>
    const okRetry = await resolveRestartTranscriptRevision(retryClient, 'clip', 'rev-old-cache')
    expect(okRetry.revision).toBe('rev-fresh-2')
    expect(attempts).toBe(2)

    // Both attempts fail AND no cached revision -> returns undefined + error (never submits unversioned restart!).
    let failAttempts = 0
    const brokenClient = {
      request: vi.fn(async () => {
        failAttempts += 1
        throw new Error('metadata unavailable')
      }),
    } as unknown as Pick<GatewayClient, 'request'>
    const blocked = await resolveRestartTranscriptRevision(brokenClient, 'clip', undefined)
    expect(blocked.revision).toBeUndefined()
    expect(blocked.error).toBeInstanceOf(Error)
    expect(failAttempts).toBe(2)

    // Both attempts omit revision AND cached revision is empty -> still returns undefined!
    const emptyClient = {
      request: vi.fn(async () => ({})),
    } as unknown as Pick<GatewayClient, 'request'>
    const emptyRes = await resolveRestartTranscriptRevision(emptyClient, 'clip', '   ')
    expect(emptyRes.revision).toBeUndefined()
  })
})
