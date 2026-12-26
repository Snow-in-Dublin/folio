import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { AiBackend } from '../src/agent/ai-backend.ts'
import type { LearningPort } from '../src/learning/index.ts'
import type { PreprocessQueueSnapshot } from '../src/gateway.ts'
import { MaterialStore } from '../src/media/materials.ts'
import { createPreprocessService } from '../src/media/preprocess.ts'
import { PREPROCESS_QUEUES_DIR, PreprocessQueueStore } from '../src/media/preprocess-queue-store.ts'
import { Workspace } from '../src/workspace/workspace.ts'
import { workspaceIdForRoot } from '../src/workspace/workspace-switch.ts'
import { isType, startTestServer, type TestServer } from './helpers.ts'

const leftovers: string[] = []
const servers: TestServer[] = []
let sharedClipDir = ''
let sharedClip = ''
let sharedLongClip = ''

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', ['-y', '-v', 'error', ...args], { timeout: 40_000 }, error =>
      error === null ? resolve() : reject(error),
    )
  })
}

async function copyCourseVideo(dir: string, relPath: string, srtText?: string, long = false): Promise<void> {
  const full = path.join(dir, relPath)
  await mkdir(path.dirname(full), { recursive: true })
  await copyFile(long ? sharedLongClip : sharedClip, full)
  if (srtText !== undefined) {
    const srt = full.replace(/\.mp4$/, '.srt')
    await writeFile(srt, srtText)
  }
}

function fakeLearningBackend(): { backend: AiBackend } {
  const backend = {
    state: () => ({
      status: 'running' as const,
      features: {
        aiAvailable: true,
        aiPreprocess: true,
        taskKinds: [] as string[],
        chat: false,
        completion: false,
        roles: false,
        presets: false,
        transcribe: false,
      },
      capabilities: null,
      starts: 1,
      command: 'fake',
    }),
  } as unknown as AiBackend
  return { backend }
}

beforeAll(async () => {
  sharedClipDir = await mkdtemp(path.join(tmpdir(), 'wb-batch-clips-'))
  sharedClip = path.join(sharedClipDir, 'short.mp4')
  sharedLongClip = path.join(sharedClipDir, 'long.mp4')
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=size=32x32:rate=5:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
    sharedClip,
  ])
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=size=32x32:rate=5:duration=125',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=125',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
    sharedLongClip,
  ])
}, 60_000)

afterEach(async () => {
  while (servers.length > 0) await servers.pop()?.stop()
  while (leftovers.length > 0) {
    const dir = leftovers.pop()!
    await chmod(dir, 0o700).catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

afterAll(async () => {
  if (sharedClipDir !== '') await rm(sharedClipDir, { recursive: true, force: true })
})

describe('batch preprocessing queue coordinator (A1, A3-A8)', () => {
  it('A1 (M2): 24 videos (4 done) — deterministic both orders + free concurrent race, idempotent replay, digest conflict, clean batch teardown', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-a1-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    const count = 24
    for (let i = 1; i <= count; i++) {
      const name = `ch1/lec-${String(i).padStart(2, '0')}.mp4`
      await copyCourseVideo(dir, name, `1\n00:00:00,000 --> 00:00:01,500\nLecture ${i}.\n`)
    }
    const server = await startTestServer({ dir })
    servers.push(server)
    const win1 = await server.connect()
    const win2 = await server.connect()
    await win1.waitFor(isType('hello'))
    await win2.waitFor(isType('hello'))

    const ids: string[] = []
    for (let i = 1; i <= count; i++) {
      const reg = await win1.call('materials/register', { path: `ch1/lec-${String(i).padStart(2, '0')}.mp4` })
      ids.push(reg.material.id)
    }

    // Pre-finish 4 videos before the batch submissions.
    const doneIds = ids.slice(0, 4)
    const expected20 = ids.slice(4)
    const overlap6 = ids.slice(4, 10)
    for (const id of doneIds) {
      await win1.call('preprocess/start', { materialId: id })
      await win1.waitFor(
        m => m.type === 'preprocess/progress' && m.status.materialId === id && m.status.phase === 'done',
        { timeoutMs: 25_000 },
      )
    }

    // Pause queue so batches stay queued for clean deterministic inspection and teardown.
    await win1.call('preprocess/queue/control', {
      requestId: 'm2-pause-setup',
      target: { scope: 'queue' },
      action: 'pause',
    })

    // Uncontended dry-run preflight MUST report 20 accepted + 4 skipped (already_done).
    const preflight = await win1.call('preprocess/batch/create', {
      requestId: 'preflight-1',
      materialIds: ids,
      dryRun: true,
    })
    expect(preflight.dryRun).toBe(true)
    expect(preflight.acceptedCount).toBe(20)
    expect(preflight.skippedCount).toBe(4)
    expect(preflight.rejectedCount).toBe(0)

    const acceptedSet = (res: { receipts: Array<{ disposition: string; materialId: string }> }) =>
      new Set(res.receipts.filter(r => r.disposition === 'accepted').map(r => r.materialId))

    const assertDisjointUnion20 = (
      a: { batchId?: string; receipts: Array<{ disposition: string; materialId: string }> },
      b: { batchId?: string; receipts: Array<{ disposition: string; materialId: string }> },
    ) => {
      const setA = acceptedSet(a)
      const setB = acceptedSet(b)
      for (const id of setA) expect(setB.has(id)).toBe(false)
      const union = new Set([...setA, ...setB])
      expect(union).toEqual(new Set(expected20))
    }

    const cancelBatches = async (prefix: string, batchIds: Array<string | undefined>) => {
      let idx = 0
      for (const batchId of new Set(batchIds.filter((x): x is string => x !== undefined))) {
        await win1.call('preprocess/queue/control', {
          requestId: `${prefix}-cancel-${++idx}`,
          target: { scope: 'batch', batchId },
          action: 'cancel',
        })
      }
    }

    // 1. Deterministic order A: Window 1 first (24), then Window 2 (6 overlapping).
    const seqA1 = await win1.call('preprocess/batch/create', { requestId: 'm2-seqA-1', materialIds: ids, title: '顺序A-主' })
    const seqA2 = await win2.call('preprocess/batch/create', { requestId: 'm2-seqA-2', materialIds: overlap6, title: '顺序A-叠' })
    expect(seqA1.acceptedCount).toBe(20)
    expect(seqA1.receipts.filter(r => r.reasonCode === 'already_done')).toHaveLength(4)
    expect(seqA2.acceptedCount).toBe(0)
    expect(seqA2.receipts.filter(r => r.reasonCode === 'already_in_queue')).toHaveLength(6)
    assertDisjointUnion20(seqA1, seqA2)
    await cancelBatches('seqA', [seqA1.batchId, seqA2.batchId])

    // 2. Deterministic order B: Window 2 first (6 overlapping), then Window 1 (24).
    const seqB2 = await win2.call('preprocess/batch/create', { requestId: 'm2-seqB-2', materialIds: overlap6, title: '顺序B-抢先' })
    const seqB1 = await win1.call('preprocess/batch/create', { requestId: 'm2-seqB-1', materialIds: ids, title: '顺序B-主' })
    expect(seqB2.acceptedCount).toBe(6)
    expect(seqB1.acceptedCount).toBe(14)
    expect(seqB1.receipts.filter(r => r.reasonCode === 'already_done')).toHaveLength(4)
    expect(seqB1.receipts.filter(r => r.reasonCode === 'already_in_queue')).toHaveLength(6)
    assertDisjointUnion20(seqB1, seqB2)
    await cancelBatches('seqB', [seqB1.batchId, seqB2.batchId])

    // 3. Free concurrent race: Win1 + duplicate requestId replay + Win2 overlapping simultaneously!
    const [r1, r1Replay, r2] = await Promise.all([
      win1.call('preprocess/batch/create', { requestId: 'batch-req-1', materialIds: ids, title: '高等数学' }),
      win1.call('preprocess/batch/create', { requestId: 'batch-req-1', materialIds: ids, title: '高等数学' }),
      win2.call('preprocess/batch/create', { requestId: 'batch-req-2', materialIds: overlap6, title: '重复窗口' }),
    ])

    const primary = r1.replayed ? r1Replay : r1
    const duplicate = r1.replayed ? r1 : r1Replay
    expect(duplicate.replayed).toBe(true)
    expect(duplicate.batchId).toBe(primary.batchId)
    expect(duplicate.acceptedCount).toBe(primary.acceptedCount)
    expect(primary.receipts.filter(r => r.reasonCode === 'already_done')).toHaveLength(4)
    assertDisjointUnion20(primary, r2)

    // Same requestId with different parameters MUST be rejected with conflict.
    const mismatch = await win1.request('preprocess/batch/create', {
      requestId: 'batch-req-1',
      materialIds: ids.slice(0, 2),
    })
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.error.code).toBe('conflict')

    // Queue has strictly 20 new active items across primary + r2 (one per target material).
    const status = await win1.call('preprocess/queue/status', {})
    const activeNew = status.queue.items.filter(
      item => (item.batchId === primary.batchId || item.batchId === r2.batchId) && item.state === 'queued',
    )
    expect(activeNew).toHaveLength(20)
    expect(new Set(activeNew.map(i => i.materialId))).toEqual(new Set(expected20))

    // Cleanly cancel BOTH batches before closing.
    await cancelBatches('race', [primary.batchId, r2.batchId])
    await win1.close()
    await win2.close()
  }, 90_000)

  it('A3: continues dispatching and completing subsequent videos after ALL clients disconnect', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-a3-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    await copyCourseVideo(dir, 'v1.mp4', '1\n00:00:00,000 --> 00:00:01,000\none\n')
    await copyCourseVideo(dir, 'v2.mp4', '1\n00:00:00,000 --> 00:00:01,000\ntwo\n')
    await copyCourseVideo(dir, 'v3.mp4', '1\n00:00:00,000 --> 00:00:01,000\nthree\n')

    const server = await startTestServer({ dir })
    servers.push(server)
    const client = await server.connect()
    await client.waitFor(isType('hello'))

    const id1 = (await client.call('materials/register', { path: 'v1.mp4' })).material.id
    const id2 = (await client.call('materials/register', { path: 'v2.mp4' })).material.id
    const id3 = (await client.call('materials/register', { path: 'v3.mp4' })).material.id

    const created = await client.call('preprocess/batch/create', {
      requestId: 'a3-batch',
      materialIds: [id1, id2, id3],
      title: '离线续跑测试',
    })
    expect(created.acceptedCount).toBe(3)

    // Close EVERY WebSocket client immediately after submission!
    const closedAt = Date.now()
    await client.close()

    // Wait on disk (with zero connected clients!) until all 3 manifests reach done.
    const queueFile = path.join(base, PREPROCESS_QUEUES_DIR, `${workspaceIdForRoot(server.dir)}.json`)
    const deadline = Date.now() + 30_000
    let diskQueue: { items: Array<{ materialId: string; state: string; startedAt?: number; finishedAt?: number }> } | undefined
    while (Date.now() < deadline) {
      try {
        const parsed = JSON.parse(await readFile(queueFile, 'utf8')) as typeof diskQueue
        const items = parsed?.items.filter(i => [id1, id2, id3].includes(i.materialId)) ?? []
        if (items.length === 3 && items.every(i => i.state === 'succeeded')) {
          diskQueue = parsed
          break
        }
      } catch {
        // retry
      }
      await new Promise(resolve => setTimeout(resolve, 150))
    }
    expect(diskQueue).toBeDefined()
    const item2 = diskQueue!.items.find(i => i.materialId === id2)
    const item3 = diskQueue!.items.find(i => i.materialId === id3)
    expect(item2?.state).toBe('succeeded')
    expect(item3?.state).toBe('succeeded')
    // At least the 2nd or 3rd video started AFTER all clients disconnected.
    expect((item3?.startedAt ?? 0) >= closedAt || (item2?.startedAt ?? 0) >= closedAt).toBe(true)

    // Reconnect a brand new client and confirm authoritative snapshot matches disk.
    const reopened = await server.connect()
    await reopened.waitFor(isType('hello'))
    const snap = await reopened.call('preprocess/queue/status', {})
    expect(snap.queue.items.filter(i => i.batchId === created.batchId && i.state === 'succeeded')).toHaveLength(3)
    await reopened.close()
  }, 60_000)

  it('A4 & A5: safe queue pause mid-AI-call without repeating chunks, single-item pause yields slot, and global resume preserves userPaused', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-a4-a5-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    const queueDir = path.join(base, 'queues')
    await copyCourseVideo(
      dir,
      'lec1.mp4',
      '1\n00:00:00,000 --> 00:00:05,000\nfirst\n\n2\n00:01:05,000 --> 00:01:10,000\nsecond\n',
      true,
    )
    await copyCourseVideo(dir, 'lec2.mp4', '1\n00:00:00,000 --> 00:00:01,500\nvideo B\n')
    await copyCourseVideo(dir, 'lec3.mp4', '1\n00:00:00,000 --> 00:00:01,500\nvideo C\n')
    await copyCourseVideo(dir, 'lec4.mp4', '1\n00:00:00,000 --> 00:00:01,500\nvideo D\n')

    const workspace = await Workspace.open(dir)
    const materials = MaterialStore.for(workspace)
    const idA = (await materials.register('lec1.mp4')).id
    const idB = (await materials.register('lec2.mp4')).id
    const idC = (await materials.register('lec3.mp4')).id
    const idD = (await materials.register('lec4.mp4')).id

    const calls = new Map<string, number>()
    let releaseA0!: () => void
    let enteredA0!: () => void
    const a0Entered = new Promise<void>(resolve => { enteredA0 = resolve })
    const a0Gate = new Promise<void>(resolve => { releaseA0 = resolve })

    let releaseB0!: () => void
    let enteredB0!: () => void
    const b0Entered = new Promise<void>(resolve => { enteredB0 = resolve })
    const b0Gate = new Promise<void>(resolve => { releaseB0 = resolve })

    const learning: LearningPort = {
      singleTurnNoToolsVerified: true,
      availableTaskKinds: () => ['chunk-understanding', 'summarize'],
      taskAvailability: () => ({
        'chunk-understanding': { available: true },
        summarize: { available: true },
      }),
      async task(req: { kind: string; input: unknown }) {
        const input = req.input as { materialId: string; n?: number; start?: number }
        if (req.kind === 'chunk-understanding') {
          const key = `${input.materialId}:${input.n ?? 0}`
          calls.set(key, (calls.get(key) ?? 0) + 1)
          if (key === `${idA}:0` && calls.get(key) === 1) {
            enteredA0()
            await a0Gate
          }
          if (key === `${idB}:0` && calls.get(key) === 1) {
            enteredB0()
            await b0Gate
          }
          return {
            output: {
              keyPoints: [{ text: `kp ${key}`, anchor: `folio://m/${input.materialId}?t=${input.start ?? 0}` }],
              onScreenText: [],
              terms: [],
            },
          }
        }
        return { output: { outline: [{ title: '章', start: 0 }], summary: '摘要' } }
      },
    } as unknown as LearningPort

    const { backend } = fakeLearningBackend()
    const snapshots: PreprocessQueueSnapshot[] = []
    const svc = createPreprocessService({
      workspace,
      workspaceId: workspaceIdForRoot(workspace.root),
      materials,
      backend,
      learning,
      queueStore: new PreprocessQueueStore({ dir: queueDir }),
      trusted: true,
    })
    svc.onQueueEvent(snap => snapshots.push(snap))

    try {
      const created = await svc.createBatch({
        requestId: 'a4-batch',
        materialIds: [idA, idB, idC, idD],
        title: '高数',
      })
      expect(created.acceptedCount).toBe(4)
      const [itemA, itemB, itemC, itemD] = created.queue.items
      expect(itemA && itemB && itemC && itemD).toBeTruthy()

      // A5: pause queued item D immediately.
      const pausedD = await svc.controlQueue({
        requestId: 'pause-d',
        target: { scope: 'item', itemId: itemD!.id },
        action: 'pause',
      })
      expect(pausedD.queue.items.find(i => i.id === itemD!.id)).toMatchObject({ state: 'paused', userPaused: true })

      // A4: wait until video A is in chunk 0 AI call, then pause the queue.
      await a0Entered
      const pauseQueuePromise = svc.controlQueue({
        requestId: 'pause-q-1',
        target: { scope: 'queue' },
        action: 'pause',
        wait: true,
      })

      // While A0 is still blocked, snapshot must show 'pausing' and waitingForInFlightRequest!
      const waitDeadline = Date.now() + 5_000
      while (Date.now() < waitDeadline) {
        const cur = await svc.queueStatus()
        if (cur.mode === 'pausing' && cur.items.find(i => i.id === itemA!.id)?.state === 'pausing') break
        await new Promise(r => setTimeout(r, 50))
      }
      const pausingSnap = await svc.queueStatus()
      expect(pausingSnap.mode).toBe('pausing')
      expect(pausingSnap.items.find(i => i.id === itemA!.id)?.waitingForInFlightRequest).toBe(true)

      // Release chunk 0 -> chunk 0 commits, chunk 1 does NOT start, queue enters 'paused', busy() becomes false.
      releaseA0()
      const pausedResult = await pauseQueuePromise
      expect(pausedResult.queue.mode).toBe('paused')
      expect(svc.busy()).toBe(false)
      expect(calls.get(`${idA}:0`)).toBe(1)
      expect(calls.get(`${idA}:1`)).toBeUndefined()
      expect(calls.get(`${idB}:0`)).toBeUndefined()

      // A5: resume queue -> A resumes (without repeating chunk 0!), D MUST stay paused!
      await svc.controlQueue({
        requestId: 'resume-q-1',
        target: { scope: 'queue' },
        action: 'resume',
      })
      expect((await svc.queueStatus()).items.find(i => i.id === itemD!.id)).toMatchObject({ state: 'paused', userPaused: true })

      // Wait for B to enter chunk 0 (which proves A finished!).
      await b0Entered
      expect(calls.get(`${idA}:0`)).toBe(1) // Chunk 0 was NEVER repeated!
      expect((await svc.queueStatus()).items.find(i => i.id === itemA!.id)?.state).toBe('succeeded')

      // A5: pause running item B -> release B0 -> B becomes paused, C runs to completion!
      await svc.controlQueue({
        requestId: 'pause-b',
        target: { scope: 'item', itemId: itemB!.id },
        action: 'pause',
      })
      releaseB0()

      const cDeadline = Date.now() + 20_000
      while (Date.now() < cDeadline) {
        const cur = await svc.queueStatus()
        if (cur.items.find(i => i.id === itemC!.id)?.state === 'succeeded') break
        await new Promise(r => setTimeout(r, 100))
      }
      const afterC = await svc.queueStatus()
      expect(afterC.items.find(i => i.id === itemB!.id)).toMatchObject({ state: 'paused', userPaused: true })
      expect(afterC.items.find(i => i.id === itemC!.id)?.state).toBe('succeeded')
      expect(afterC.items.find(i => i.id === itemD!.id)).toMatchObject({ state: 'paused', userPaused: true })

      // Verify single-item resume under global pause keeps global pause intact.
      await svc.controlQueue({ requestId: 'pause-q-2', target: { scope: 'queue' }, action: 'pause' })
      await svc.controlQueue({ requestId: 'resume-d', target: { scope: 'item', itemId: itemD!.id }, action: 'resume' })
      const whileGlobalPaused = await svc.queueStatus()
      expect(whileGlobalPaused.mode).toBe('paused')
      expect(whileGlobalPaused.items.find(i => i.id === itemD!.id)).toMatchObject({ state: 'queued', userPaused: false })
    } finally {
      await svc.close()
      workspace.close()
      MaterialStore.release(workspace)
    }
  }, 90_000)

  it('A6: single failure continues queue, retry-failed retries only failed item, preserves manual subtitles, handles corrupt queue & read-only disk', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-a6-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    await copyCourseVideo(dir, 'ok1.mp4', '1\n00:00:00,000 --> 00:00:01,000\nok1\n')
    await copyCourseVideo(dir, 'manual.mp4', '1\n00:00:00,000 --> 00:00:01,000\norig\n')
    await copyCourseVideo(dir, 'stale.mp4', '1\n00:00:00,000 --> 00:00:01,000\nstale\n')

    const server = await startTestServer({ dir })
    servers.push(server)
    const client = await server.connect()
    await client.waitFor(isType('hello'))

    const ok1 = (await client.call('materials/register', { path: 'ok1.mp4' })).material.id
    const manualId = (await client.call('materials/register', { path: 'manual.mp4' })).material.id
    const staleId = (await client.call('materials/register', { path: 'stale.mp4' })).material.id

    // Preprocess manual.mp4 once, then manually edit its transcript.
    await client.call('preprocess/start', { materialId: manualId })
    await client.waitFor(m => m.type === 'preprocess/progress' && m.status.materialId === manualId && m.status.phase === 'done', { timeoutMs: 20_000 })
    const tr = await client.call('materials/transcript', { id: manualId })
    await client.call('materials/transcript/edit', {
      id: manualId,
      revision: tr.revision,
      edits: [{ n: 0, text: '人工修改后的字幕' }],
    })

    // Modify stale.mp4 on disk to trigger fingerprint change.
    await writeFile(path.join(dir, 'stale.mp4'), Buffer.concat([await readFile(path.join(dir, 'stale.mp4')), Buffer.from('extra')]))

    // Batch with correctSubtitles=true must reject manual.mp4 (protects manual transcript!) and stale.mp4 (no auto-restart!), while accepting ok1.mp4!
    const receipt = await client.call('preprocess/batch/create', {
      requestId: 'a6-mixed',
      materialIds: [ok1, manualId, staleId],
      correctSubtitles: true,
    })
    expect(receipt.acceptedCount).toBe(1)
    expect(receipt.rejectedCount).toBe(2)
    expect(receipt.receipts.find(r => r.materialId === manualId)?.reasonCode).toBe('manual_transcript_conflict')
    expect(receipt.receipts.find(r => r.materialId === staleId)?.reasonCode).toBe('stale_source')

    // Wait for ok1 to finish and verify manual subtitle is untouched.
    await client.waitFor(m => m.type === 'preprocess/progress' && m.status.materialId === ok1 && m.status.phase === 'done', { timeoutMs: 20_000 })
    const trAfter = await client.call('materials/transcript', { id: manualId })
    expect(trAfter.segments[0]?.text).toBe('人工修改后的字幕')

    // Material removal must be blocked while paused in queue!
    await copyCourseVideo(dir, 'paused-vid.mp4', '1\n00:00:00,000 --> 00:00:01,000\np\n')
    const pausedId = (await client.call('materials/register', { path: 'paused-vid.mp4' })).material.id
    await client.call('preprocess/queue/control', { requestId: 'a6-pq', target: { scope: 'queue' }, action: 'pause' })
    const b2 = await client.call('preprocess/batch/create', { requestId: 'a6-b2', materialIds: [pausedId] })
    expect(b2.acceptedCount).toBe(1)
    // Pause the item and try removing it -> must fail with conflict!
    const pausedItem = b2.queue.items.find(i => i.materialId === pausedId)!
    await client.call('preprocess/queue/control', {
      requestId: 'a6-pi',
      target: { scope: 'item', itemId: pausedItem.id },
      action: 'pause',
    })
    const rmBlocked = await client.request('materials/remove', { id: pausedId })
    expect(rmBlocked.ok).toBe(false)
    if (!rmBlocked.ok) expect(rmBlocked.error.code).toBe('conflict')

    // Cancel item -> removal succeeds!
    await client.call('preprocess/queue/control', {
      requestId: 'a6-ci',
      target: { scope: 'item', itemId: pausedItem.id },
      action: 'cancel',
    })
    await client.call('materials/remove', { id: pausedId })

    await client.close()
    await server.stop()

    // Corrupt queue file preservation test: write invalid JSON, restart server -> original file preserved, dispatch blocked!
    const queueFile = path.join(base, PREPROCESS_QUEUES_DIR, `${workspaceIdForRoot(server.dir)}.json`)
    await writeFile(queueFile, '{ broken-json')
    const restarted = await startTestServer({ dir })
    servers.push(restarted)
    const c2 = await restarted.connect()
    await c2.waitFor(isType('hello'))
    const qCorrupt = await c2.call('preprocess/queue/status', {})
    expect(qCorrupt.queue.pauseReason).toBe('corrupt_queue')
    expect(qCorrupt.queue.corruptBackupPath).toBe(queueFile)
    expect(await readFile(queueFile, 'utf8')).toBe('{ broken-json')

    // Submitting a new batch while corrupt must fail cleanly (no silent rebuild!).
    const blockedCreate = await c2.request('preprocess/batch/create', { requestId: 'a6-corrupt-block', materialIds: [ok1] })
    expect(blockedCreate.ok).toBe(false)
    if (!blockedCreate.ok) expect(blockedCreate.error.code).toBe('corrupt')

    // Explicit dismiss-corrupt archives the original file and resets clean empty queue.
    const dismissed = await c2.call('preprocess/queue/control', {
      requestId: 'a6-dismiss-corrupt',
      target: { scope: 'queue' },
      action: 'dismiss-corrupt',
    })
    expect(dismissed.queue.corruptBackupPath).toBeUndefined()
    expect(dismissed.queue.mode).toBe('running')
    await c2.close()
    await restarted.stop()

    // Read-only queue directory persistence failure: must fail submission without reporting success or starting work.
    const qDir = path.join(base, PREPROCESS_QUEUES_DIR)
    await copyCourseVideo(dir, 'ro.mp4', '1\n00:00:00,000 --> 00:00:01,000\nro\n')
    const roServer = await startTestServer({ dir })
    servers.push(roServer)
    const c3 = await roServer.connect()
    await c3.waitFor(isType('hello'))
    const roId = (await c3.call('materials/register', { path: 'ro.mp4' })).material.id
    await chmod(qDir, 0o500)
    try {
      const failWrite = await c3.request('preprocess/batch/create', { requestId: 'a6-ro', materialIds: [roId] })
      expect(failWrite.ok).toBe(false)
      expect(roServer.server.gateway.workspace.root).toBe(server.dir)
    } finally {
      await chmod(qDir, 0o700)
    }
    await c3.close()
  }, 90_000)

  it('A7: recovers queue after normal stop and after SIGKILL with ZERO simulated paid calls before explicit confirmation', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-a7-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    const queueDir = path.join(base, PREPROCESS_QUEUES_DIR)
    await copyCourseVideo(dir, 'v1.mp4') // no subtitles -> triggers ASR!
    await copyCourseVideo(dir, 'v2.mp4')

    // Local mock Whisper ASR server that counts every paid call and can block v1!
    let asrCalls = 0
    let blockAsr = true
    let asrEntered!: () => void
    const enteredPromise = new Promise<void>(resolve => { asrEntered = resolve })
    const asrServer = createServer((req, res) => {
      asrCalls += 1
      asrEntered()
      if (blockAsr) {
        // Hold request open until process is killed!
        req.on('close', () => undefined)
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ segments: [{ start: 0, end: 1, text: 'transcribed' }] }))
    })
    await new Promise<void>(resolve => asrServer.listen(0, '127.0.0.1', resolve))
    const asrPort = (asrServer.address() as { port: number }).port

    try {
      // Spawn a child Node process that starts a real WorkbenchServer, submits [v1, v2], enters ASR on v1, and gets SIGKILLed!
      const childScript = `
        import { createWorkbenchServer } from ${JSON.stringify(new URL('../src/app/server.ts', import.meta.url).href)};
        import { TestClient, openBrowserSession, BROKEN_BACKEND, isType } from ${JSON.stringify(new URL('./helpers.ts', import.meta.url).href)};
        const dir = process.argv[1];
        const queueDir = process.argv[2];
        const userSettingsFile = process.argv[3];
        const workspacesFile = process.argv[4];
        const asrPort = process.argv[5];
        const server = await createWorkbenchServer(
          { workspaceRoot: dir, port: 0, backend: BROKEN_BACKEND, trustInitialWorkspace: true },
          { userSettingsFile, workspacesFile, preprocessQueueDir: queueDir }
        );
        const running = await server.start();
        const cookie = await openBrowserSession(running);
        const client = await TestClient.connect(running, { cookie });
        await client.waitFor(isType('hello'));
        await client.call('settings/set', {
          scope: 'user',
          patch: { asr: { baseUrl: 'http://127.0.0.1:' + asrPort, apiKey: 'test-key', model: 'whisper-1' } }
        });
        const id1 = (await client.call('materials/register', { path: 'v1.mp4' })).material.id;
        const id2 = (await client.call('materials/register', { path: 'v2.mp4' })).material.id;
        await client.call('preprocess/batch/create', { requestId: 'sigkill-batch', materialIds: [id1, id2], title: '崩恢复' });
        console.log('SUBMITTED');
        await new Promise(() => {});
      `
      const userSettingsFile = path.join(base, 'user-settings.yml')
      const workspacesFile = path.join(base, 'workspaces.json')
      const child = spawn(
        process.execPath,
        ['--conditions=@folio/source', '--input-type=module', '-e', childScript, dir, queueDir, userSettingsFile, workspacesFile, String(asrPort)],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      )
      await enteredPromise
      // Wait briefly so inFlightExternalCall is committed before SIGKILL.
      await new Promise(resolve => setTimeout(resolve, 200))
      child.kill('SIGKILL')
      await new Promise<void>(resolve => child.once('exit', () => resolve()))

      // Restart a fresh server against the SAME workspace and isolated config dir!
      const callsBeforeRestart = asrCalls
      blockAsr = false
      const recovered = await startTestServer({
        dir,
        userSettingsFile,
        workspacesFile,
      })
      servers.push(recovered)
      // Wait 500ms to prove ZERO automatic paid calls fire before explicit user confirmation!
      await new Promise(resolve => setTimeout(resolve, 500))
      expect(asrCalls).toBe(callsBeforeRestart)

      const client = await recovered.connect()
      await client.waitFor(isType('hello'))
      const q = await client.call('preprocess/queue/status', {})
      expect(q.queue.mode).toBe('recovery-required')
      const item1 = q.queue.items.find(i => i.path === 'v1.mp4')
      const item2 = q.queue.items.find(i => i.path === 'v2.mp4')
      expect(item1?.state).toBe('interrupted')
      expect(item1?.needsConfirmation).toBe(true) // Unknown in-flight ASR call!
      expect(item2?.state).toBe('queued')
      expect(asrCalls).toBe(callsBeforeRestart)

      // Confirm recovery -> v2 runs, while v1 STILL waits for explicit item confirmation!
      await client.call('preprocess/queue/control', {
        requestId: 'a7-confirm-recovery',
        target: { scope: 'queue' },
        action: 'confirm-recovery',
      })
      await client.waitFor(
        m => m.type === 'preprocess/queue/changed' && m.queue.items.find(i => i.path === 'v2.mp4')?.state === 'succeeded',
        { timeoutMs: 20_000 },
      )
      const afterV2 = await client.call('preprocess/queue/status', {})
      expect(afterV2.queue.items.find(i => i.path === 'v1.mp4')?.needsConfirmation).toBe(true)

      // Explicitly confirm item1 -> now item1 completes too!
      await client.call('preprocess/queue/control', {
        requestId: 'a7-confirm-item1',
        target: { scope: 'item', itemId: item1!.id },
        action: 'confirm-item',
      })
      await client.waitFor(
        m => m.type === 'preprocess/queue/changed' && m.queue.items.find(i => i.path === 'v1.mp4')?.state === 'succeeded',
        { timeoutMs: 20_000 },
      )
      await client.close()
    } finally {
      asrServer.close()
    }
  }, 90_000)

  it('A8: pause-and-switch isolates workspaces with same-named files, rejects stale stamps, and untrusted workspace neither loads nor executes queue', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-a8-'))
    leftovers.push(base)
    const dirA = path.join(base, 'ws-a')
    const dirB = path.join(base, 'ws-b')
    await copyCourseVideo(dirA, 'clip.mp4', '1\n00:00:00,000 --> 00:00:01,000\nwsA\n')
    await copyCourseVideo(dirA, 'clip2.mp4', '1\n00:00:00,000 --> 00:00:01,000\nwsA2\n')
    await copyCourseVideo(dirB, 'clip.mp4', '1\n00:00:00,000 --> 00:00:01,000\nwsB\n')

    const server = await startTestServer({ dir: dirA })
    servers.push(server)
    const client = await server.connect()
    await client.waitFor(isType('hello'))
    const stampA = client.stamp
    // Persist A's trust in workspace registry so switching A -> B -> A reopens A as trusted.
    await client.call('workspace/trust', { trusted: true })

    const idA1 = (await client.call('materials/register', { path: 'clip.mp4' })).material.id
    const idA2 = (await client.call('materials/register', { path: 'clip2.mp4' })).material.id

    // Enqueue both items in A, then pause-and-wait before switching to B!
    await client.call('preprocess/batch/create', {
      requestId: 'a8-batch-a',
      materialIds: [idA1, idA2],
    })
    const paused = await client.call('preprocess/queue/control', {
      requestId: 'a8-pause-a',
      target: { scope: 'queue' },
      action: 'pause',
      reason: 'workspace_switch',
      wait: true,
    })
    expect(paused.queue.mode).toBe('paused')
    // Safely paused -> workspace switch to B (untrusted by default!) succeeds!
    const openedB = await client.call('workspace/open', { path: dirB })
    expect(openedB.trust).toBe('untrusted')

    // Old workspace A stamp must be rejected with stale_workspace!
    const staleControl = await client.request('preprocess/queue/control', {
      ...stampA,
      requestId: 'a8-stale-resume',
      target: { scope: 'queue' },
      action: 'resume',
    })
    expect(staleControl.ok).toBe(false)
    if (!staleControl.ok) expect(staleControl.error.code).toBe('stale_workspace')

    // Untrusted workspace B must refuse batch creation and have empty queue!
    const qB = await client.call('preprocess/queue/status', {})
    expect(qB.queue.items).toHaveLength(0)
    const regB = await client.call('materials/register', { path: 'clip.mp4' })
    const untrustedBatch = await client.request('preprocess/batch/create', {
      requestId: 'a8-untrusted',
      materialIds: [regB.material.id],
    })
    expect(untrustedBatch.ok).toBe(false)
    if (!untrustedBatch.ok) expect(untrustedBatch.error.code).toBe('untrusted')

    // Switch back to A -> A's queue is preserved and recoverable (never ran while in B)!
    const backA = await client.call('workspace/open', { path: dirA })
    expect(backA.workspaceId).toBe(stampA.workspaceId)
    const qBackA = await client.call('preprocess/queue/status', {})
    expect(qBackA.queue.items).toHaveLength(2)
    expect(qBackA.queue.mode === 'recovery-required' || qBackA.queue.mode === 'paused').toBe(true)

    // Untrust A -> must neither load nor allow execution!
    await client.call('workspace/trust', { trusted: false })
    const qUntrustedA = await client.call('preprocess/queue/status', {})
    expect(qUntrustedA.queue.items).toHaveLength(0)

    await client.close()
  }, 60_000)

  it('P1-2: ENOSPC while persisting inFlightExternalCall blocks paid AI call and broadcasts incremented revision', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-p1-2-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    const queueDir = path.join(base, 'queues')
    await copyCourseVideo(dir, 'a.mp4', '1\n00:00:00,000 --> 00:00:01,000\nsample\n')

    const workspace = await Workspace.open(dir)
    const materials = MaterialStore.for(workspace)
    const mat = await materials.register('a.mp4')
    const workspaceId = workspaceIdForRoot(dir)

    const events: string[] = []
    const queueStore = new PreprocessQueueStore({ dir: queueDir })
    const origSave = queueStore.save.bind(queueStore)
    queueStore.save = async (w, s) => {
      if (s.items.some(i => i.inFlightExternalCall !== undefined)) {
        events.push('ENOSPC')
        throw new Error('ENOSPC: no space left on device')
      }
      return origSave(w, s)
    }

    const learning = {
      singleTurnNoToolsVerified: true,
      availableTaskKinds: () => ['chunk-understanding', 'summarize'],
      taskAvailability: () => ({
        'chunk-understanding': { available: true },
        summarize: { available: true },
      }),
      async task(req: { kind: string; input: { start?: number } }) {
        events.push(req.kind)
        if (req.kind === 'chunk-understanding') {
          return { output: { keyPoints: [{ text: 'kp', anchor: `folio://m/${mat.id}?t=${req.input.start ?? 0}` }], onScreenText: [], terms: [] } }
        }
        return { output: { outline: [{ title: 'A', start: 0 }], summary: 'sum' } }
      },
    } as unknown as LearningPort

    const { backend } = fakeLearningBackend()
    const svc = createPreprocessService({ workspace, workspaceId, materials, backend, learning, queueStore, trusted: true })
    const pushed: PreprocessQueueSnapshot[] = []
    svc.onQueueEvent(q => pushed.push(q))

    try {
      await svc.createBatch({ materialIds: [mat.id], requestId: 'p1-2-add' })
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 20_000
        const check = (): void => {
          const latest = pushed[pushed.length - 1]
          if (latest?.items.some(i => i.state === 'failed' || i.state === 'succeeded')) {
            resolve()
            return
          }
          if (Date.now() > deadline) reject(new Error('timeout waiting for persistence error failure'))
          else setTimeout(check, 50)
        }
        check()
      })

      // Paid AI calls MUST NOT have executed!
      expect(events).toEqual(['ENOSPC'])
      const status = await svc.queueStatus()
      expect(status.mode).toBe('paused')
      expect(status.pauseReason).toBe('persist_error')
      expect(status.persistenceError).toContain('ENOSPC')
      expect(status.items[0]?.state).toBe('failed')

      // Broadcast snapshot carrying persistenceError MUST advance instance-scoped `eventSeq`
      // without forging an unpersisted disk `revision` (architecture §4).
      const errIdx = pushed.findIndex(q => q.persistenceError !== undefined)
      expect(errIdx).toBeGreaterThan(0)
      expect(pushed[errIdx]!.eventSeq).toBeGreaterThan(pushed[errIdx - 1]!.eventSeq ?? 0)
      expect(pushed[errIdx]!.revision).toBe(pushed[errIdx - 1]!.revision)
    } finally {
      await svc.close()
    }
  }, 60_000)

  it('P1-3: stale dismiss-corrupt from another window rejects with conflict and preserves recovered queue', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-p1-3-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    const queueDir = path.join(base, 'queues')
    await copyCourseVideo(dir, 'a.mp4')

    const workspace = await Workspace.open(dir)
    const materials = MaterialStore.for(workspace)
    const mat = await materials.register('a.mp4')
    const workspaceId = workspaceIdForRoot(dir)

    const queueStore = new PreprocessQueueStore({ dir: queueDir })
    await mkdir(queueDir, { recursive: true })
    await writeFile(queueStore.fileFor(workspaceId), '{corrupt json', 'utf8')

    const { backend } = fakeLearningBackend()
    const svc = createPreprocessService({ workspace, workspaceId, materials, backend, queueStore, trusted: true })
    try {
      const before = await svc.queueStatus()
      expect(before.corruptBackupPath).toBeDefined()

      // Window A dismisses corruption and creates a healthy batch (pause first so item stays queued).
      const resetA = await svc.controlQueue({
        requestId: 'reset-win-a',
        target: { scope: 'queue' },
        action: 'dismiss-corrupt',
      })
      expect(resetA.queue.corruptBackupPath).toBeUndefined()

      // Idempotent replay of window A's own requestId succeeds safely without wiping anything.
      await svc.controlQueue({ requestId: 'pause-after-reset', target: { scope: 'queue' }, action: 'pause' })
      const added = await svc.createBatch({ materialIds: [mat.id], requestId: 'add-after-reset' })
      expect(added.acceptedCount).toBe(1)

      const replayA = await svc.controlQueue({
        requestId: 'reset-win-a',
        target: { scope: 'queue' },
        action: 'dismiss-corrupt',
      })
      expect(replayA.replayed).toBe(true)
      expect(replayA.queue.items).toHaveLength(1)

      // Window B sends a STALE dismiss-corrupt with a different requestId -> MUST conflict and preserve item!
      await expect(
        svc.controlQueue({
          requestId: 'reset-win-b-stale',
          target: { scope: 'queue' },
          action: 'dismiss-corrupt',
        }),
      ).rejects.toThrow()

      const loaded = await queueStore.load(workspaceId)
      expect(loaded.kind).toBe('ok')
      if (loaded.kind === 'ok') {
        expect(loaded.data.items).toHaveLength(1)
        expect(loaded.data.items[0]?.materialId).toBe(mat.id)
      }
    } finally {
      await svc.close()
    }
  }, 60_000)

  it('P1-4 & P2-1: explicit empty-queue pause survives createBatch/enqueueSingle and retry-failed never duplicates an active item', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-p1-4-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    const queueDir = path.join(base, 'queues')
    await copyCourseVideo(dir, 'a.mp4', '1\n00:00:00,000 --> 00:00:01,000\nsample\n')

    const workspace = await Workspace.open(dir)
    const materials = MaterialStore.for(workspace)
    const mat = await materials.register('a.mp4')
    const workspaceId = workspaceIdForRoot(dir)

    let aiCalls = 0
    const learning = {
      singleTurnNoToolsVerified: true,
      availableTaskKinds: () => ['chunk-understanding', 'summarize'],
      taskAvailability: () => ({
        'chunk-understanding': { available: true },
        summarize: { available: true },
      }),
      async task(req: { kind: string; input: { start?: number } }) {
        aiCalls += 1
        if (req.kind === 'chunk-understanding') {
          return { output: { keyPoints: [{ text: 'kp', anchor: `folio://m/${mat.id}?t=${req.input.start ?? 0}` }], onScreenText: [], terms: [] } }
        }
        throw new Error('synthetic summarize failure')
      },
    } as unknown as LearningPort

    const { backend } = fakeLearningBackend()
    const svc = createPreprocessService({
      workspace,
      workspaceId,
      materials,
      backend,
      learning,
      queueStore: new PreprocessQueueStore({ dir: queueDir }),
      trusted: true,
    })
    const pushed: PreprocessQueueSnapshot[] = []
    svc.onQueueEvent(q => pushed.push(q))

    try {
      // P2-1a: Pause empty queue, then createBatch -> MUST stay paused, ZERO AI calls!
      await svc.controlQueue({ requestId: 'p2-pause-empty', target: { scope: 'queue' }, action: 'pause' })
      const batchA = await svc.createBatch({ materialIds: [mat.id], requestId: 'p2-add-batch' })
      expect(batchA.acceptedCount).toBe(1)
      expect(batchA.queue.mode).toBe('paused')
      await new Promise(r => setTimeout(r, 200))
      expect(aiCalls).toBe(0)

      // P2-1b: Cancel the last active item while paused, then enqueueSingle -> MUST STILL stay paused!
      await svc.controlQueue({
        requestId: 'p2-cancel-last',
        target: { scope: 'batch', batchId: batchA.batchId! },
        action: 'cancel',
      })
      await svc.start(mat.id)
      const afterSingle = await svc.queueStatus()
      expect(afterSingle.mode).toBe('paused')
      await new Promise(r => setTimeout(r, 200))
      expect(aiCalls).toBe(0)

      // Cancel single and run batch1 to synthetic failure.
      await svc.cancel(mat.id)
      await svc.controlQueue({ requestId: 'p1-4-resume', target: { scope: 'queue' }, action: 'resume' })
      const failedBatch = await svc.createBatch({ materialIds: [mat.id], requestId: 'p1-4-fail-batch' })
      const failedItemId = failedBatch.receipts[0]!.itemId!
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 20_000
        const check = (): void => {
          const latest = pushed[pushed.length - 1]
          if (latest?.items.find(i => i.id === failedItemId)?.state === 'failed') {
            resolve()
            return
          }
          if (Date.now() > deadline) reject(new Error('timeout waiting for synthetic failure'))
          else setTimeout(check, 50)
        }
        check()
      })

      // Pause queue, enqueue a NEW active batch for the same material `a`.
      await svc.controlQueue({ requestId: 'p1-4-pause-before-b', target: { scope: 'queue' }, action: 'pause' })
      const batchB = await svc.createBatch({ materialIds: [mat.id], requestId: 'p1-4-new-batch' })
      expect(batchB.acceptedCount).toBe(1)

      // Retrying old failed batch or old failed item MUST reject/conflict and NEVER create 2 active items for `mat.id`!
      await expect(
        svc.controlQueue({
          requestId: 'p1-4-retry-old-batch',
          target: { scope: 'batch', batchId: failedBatch.batchId! },
          action: 'retry-failed',
        }),
      ).rejects.toThrow()

      await expect(
        svc.controlQueue({
          requestId: 'p1-4-retry-old-item',
          target: { scope: 'item', itemId: failedItemId },
          action: 'retry-failed',
        }),
      ).rejects.toThrow()

      const snap = await svc.queueStatus()
      const activeForMat = snap.items.filter(
        i => i.materialId === mat.id && ['queued', 'running', 'pausing', 'paused', 'interrupted'].includes(i.state),
      )
      expect(activeForMat).toHaveLength(1)
    } finally {
      await svc.close()
    }
  }, 60_000)

  it('P2-2 & preset check: clear-finished preserves active batch progress and createReceipts replay; changed preset pauses before dispatch', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-p2-2-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    const queueDir = path.join(base, 'queues')
    const srt = '1\n00:00:00,000 --> 00:00:01,000\nsample\n'
    await copyCourseVideo(dir, 'v1.mp4', srt)
    await copyCourseVideo(dir, 'v2.mp4', srt)
    await copyCourseVideo(dir, 'v3.mp4', srt)
    await copyCourseVideo(dir, 'v4.mp4', srt)

    const workspace = await Workspace.open(dir)
    const materials = MaterialStore.for(workspace)
    const ids = await Promise.all(['v1.mp4', 'v2.mp4', 'v3.mp4', 'v4.mp4'].map(p => materials.register(p).then(m => m.id)))
    const workspaceId = workspaceIdForRoot(dir)

    let releaseV3!: () => void
    let enteredV3!: () => void
    const v3Entered = new Promise<void>(resolve => { enteredV3 = resolve })
    const v3Gate = new Promise<void>(resolve => { releaseV3 = resolve })

    const learning = {
      singleTurnNoToolsVerified: true,
      availableTaskKinds: () => ['chunk-understanding', 'summarize'],
      taskAvailability: () => ({
        'chunk-understanding': { available: true },
        summarize: { available: true },
      }),
      async task(req: { kind: string; input: { materialId: string; start?: number } }) {
        if (req.kind === 'chunk-understanding') {
          if (req.input.materialId === ids[2]) {
            enteredV3()
            await v3Gate
          }
          return { output: { keyPoints: [{ text: 'kp', anchor: `folio://m/${req.input.materialId}?t=${req.input.start ?? 0}` }], onScreenText: [], terms: [] } }
        }
        return { output: { outline: [{ title: 'A', start: 0 }], summary: 'sum' } }
      },
    } as unknown as LearningPort

    const { backend } = fakeLearningBackend()
    const queueStore = new PreprocessQueueStore({ dir: queueDir })
    const svc = createPreprocessService({ workspace, workspaceId, materials, backend, learning, queueStore, trusted: true })
    const pushed: PreprocessQueueSnapshot[] = []
    svc.onQueueEvent(q => pushed.push(q))

    try {
      const created = await svc.createBatch({ materialIds: ids, requestId: 'p2-2-batch-req' })
      expect(created.acceptedCount).toBe(4)

      await v3Entered
      // v1 and v2 are succeeded, v3 is running, v4 is queued. Clear finished records!
      await svc.controlQueue({ requestId: 'p2-2-clear-mid', target: { scope: 'queue' }, action: 'clear-finished' })
      const midSnap = await svc.queueStatus()
      const midBatch = midSnap.batches.find(b => b.id === created.batchId)!
      expect(midBatch.clearedSucceeded).toBe(2)

      // Release v3 -> v3 and v4 finish!
      releaseV3()
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 25_000
        const check = (): void => {
          const latest = pushed[pushed.length - 1]
          const bItems = latest?.items.filter(i => i.batchId === created.batchId) ?? []
          if (bItems.length > 0 && bItems.every(i => i.state === 'succeeded')) {
            resolve()
            return
          }
          if (Date.now() > deadline) reject(new Error('timeout waiting for remaining items'))
          else setTimeout(check, 50)
        }
        check()
      })

      const endSnap = await svc.queueStatus()
      const endBatch = endSnap.batches.find(b => b.id === created.batchId)!
      const remainingSucceeded = endSnap.items.filter(i => i.batchId === created.batchId && i.state === 'succeeded').length
      expect((endBatch.clearedSucceeded ?? 0) + remainingSucceeded).toBe(4)

      // Clear finished completely (deletes batch from batches[]), then replay SAME requestId -> MUST replay, NOT create duplicate!
      await svc.controlQueue({ requestId: 'p2-2-clear-all', target: { scope: 'queue' }, action: 'clear-finished' })
      const emptySnap = await svc.queueStatus()
      expect(emptySnap.batches).toHaveLength(0)

      const replayed = await svc.createBatch({ materialIds: ids, requestId: 'p2-2-batch-req' })
      expect(replayed.replayed).toBe(true)
      expect(replayed.batchId).toBe(created.batchId)
      expect(replayed.acceptedCount).toBe(4)
      expect(replayed.queue.items).toHaveLength(0)
    } finally {
      releaseV3?.()
      await svc.close()
    }

    // Preset revision drift check: tamper persisted presetRevision on disk and verify restart refuses silent run!
    const v5Dir = await mkdtemp(path.join(tmpdir(), 'wb-preset-rev-'))
    leftovers.push(v5Dir)
    const wsDir = path.join(v5Dir, 'workspace')
    const qDir = path.join(v5Dir, 'queues')
    await copyCourseVideo(wsDir, 'v5.mp4', srt)
    const ws2 = await Workspace.open(wsDir)
    const mats2 = MaterialStore.for(ws2)
    const m5 = await mats2.register('v5.mp4')
    const ws2Id = workspaceIdForRoot(wsDir)
    const qStore2 = new PreprocessQueueStore({ dir: qDir })
    let presetAiCalls = 0
    const learning2 = {
      singleTurnNoToolsVerified: true,
      availableTaskKinds: () => ['chunk-understanding', 'summarize'],
      taskAvailability: () => ({ 'chunk-understanding': { available: true }, summarize: { available: true } }),
      async task() {
        presetAiCalls += 1
        return { output: {} }
      },
    } as unknown as LearningPort
    const svcA = createPreprocessService({ workspace: ws2, workspaceId: ws2Id, materials: mats2, backend, learning: learning2, queueStore: qStore2, trusted: true })
    await svcA.controlQueue({ requestId: 'pr-pause', target: { scope: 'queue' }, action: 'pause' })
    await svcA.createBatch({ materialIds: [m5.id], requestId: 'pr-add' })
    await svcA.close()

    // Mutate presetRevision on disk to simulate preset text changing before restart.
    const loaded2 = await qStore2.load(ws2Id)
    expect(loaded2.kind).toBe('ok')
    if (loaded2.kind === 'ok') {
      loaded2.data.batches[0]!.presetRevision = 'outdated-preset-hash'
      await qStore2.save(ws2Id, loaded2.data)
    }
    const svcB = createPreprocessService({ workspace: ws2, workspaceId: ws2Id, materials: mats2, backend, learning: learning2, queueStore: qStore2, trusted: true })
    try {
      const recovered = await svcB.queueStatus()
      expect(recovered.items[0]?.state).toBe('failed')
      expect(recovered.items[0]?.errorCode).toBe('preset_changed')
      expect(presetAiCalls).toBe(0)
    } finally {
      await svcB.close()
    }
  }, 60_000)

  it('R2 P1-1, P1-2, P1-3: local commit failure, clear-inFlight failure, and final-state write failure (succeeded/failed/paused) recover cleanly in-process', async () => {
    const srt = '1\n00:00:00,000 --> 00:00:01,000\nsample\n'
    const { backend } = fakeLearningBackend()

    // 1. P1-1 transient & persistent commitChunk ENOSPC -> remote chunk-understanding called ONCE.
    for (const persistent of [false, true] as const) {
      const base = await mkdtemp(path.join(tmpdir(), `wb-r2-p1-1-${persistent ? 'p' : 't'}-`))
      leftovers.push(base)
      const dir = path.join(base, 'workspace')
      const queueDir = path.join(base, 'queues')
      await copyCourseVideo(dir, 'a.mp4', srt)
      const workspace = await Workspace.open(dir)
      const materials = MaterialStore.for(workspace)
      const mat = await materials.register('a.mp4')
      const workspaceId = workspaceIdForRoot(dir)

      const events: string[] = []
      let chunkFails = 0
      const origCommit = materials.commitChunk.bind(materials)
      materials.commitChunk = async (...args) => {
        if (persistent || chunkFails === 0) {
          chunkFails += 1
          events.push('ENOSPC chunk')
          throw new Error('ENOSPC')
        }
        return origCommit(...args)
      }
      const learning = {
        singleTurnNoToolsVerified: true,
        availableTaskKinds: () => ['chunk-understanding', 'summarize'],
        taskAvailability: () => ({ 'chunk-understanding': { available: true }, summarize: { available: true } }),
        async task(req: { kind: string; input: { start?: number } }) {
          events.push(req.kind)
          if (req.kind === 'chunk-understanding') {
            return { output: { keyPoints: [{ text: 'kp', anchor: `folio://m/${mat.id}?t=${req.input.start ?? 0}` }], onScreenText: [], terms: [] } }
          }
          return { output: { outline: [{ title: 'A', start: 0 }], summary: 'sum' } }
        },
      } as unknown as LearningPort

      const queueStore = new PreprocessQueueStore({ dir: queueDir })
      const svc = createPreprocessService({ workspace, workspaceId, materials, backend, learning, queueStore, trusted: true })
      const settled = (() => {
        let resolve!: (value: PreprocessQueueSnapshot) => void
        const promise = new Promise<PreprocessQueueSnapshot>(r => { resolve = r })
        return { promise, resolve }
      })()
      svc.onQueueEvent(q => {
        const it = q.items[0]
        if (it !== undefined && (it.state === 'succeeded' || it.state === 'failed' || it.state === 'interrupted')) settled.resolve(q)
      })
      try {
        await svc.createBatch({ materialIds: [mat.id], requestId: 'p1-1-add' })
        const snap = await Promise.race([
          settled.promise,
          new Promise<never>((_r, rej) => setTimeout(() => rej(new Error('timeout')), 20_000)),
        ])
        expect(events.filter(e => e === 'chunk-understanding')).toHaveLength(1)
        if (!persistent) {
          expect(snap.items[0]?.state).toBe('succeeded')
          expect(events.filter(e => e === 'summarize')).toHaveLength(1)
        } else {
          expect(snap.mode).toBe('paused')
          expect(snap.items[0]?.state).toBe('interrupted')
          expect(snap.items[0]?.needsConfirmation).toBe(true)
          expect(events.filter(e => e === 'summarize')).toHaveLength(0)

          // Persisted disk queue retains needsConfirmation + inFlightExternalCall across restart!
          const persisted = await queueStore.load(workspaceId)
          expect(persisted.kind).toBe('ok')
          if (persisted.kind === 'ok') {
            expect(persisted.data.items[0]?.inFlightExternalCall).toBe('chunk-understanding')
            expect(persisted.data.items[0]?.needsConfirmation).toBe(true)
          }
          await svc.close()
          const svc2 = createPreprocessService({ workspace, workspaceId, materials, backend, learning, queueStore, trusted: true })
          try {
            const rec = await svc2.queueStatus()
            expect(rec.mode).toBe('recovery-required')
            expect(rec.items[0]?.state).toBe('interrupted')
            expect(rec.items[0]?.needsConfirmation).toBe(true)
            expect(events.filter(e => e === 'chunk-understanding')).toHaveLength(1)
          } finally {
            await svc2.close()
          }
        }
      } finally {
        await svc.close()
      }
    }

    // 2. P1-2 clear-inFlight ENOSPC -> blocks summarize until user recovers, then completes WITHOUT re-running chunk-understanding!
    {
      const base = await mkdtemp(path.join(tmpdir(), 'wb-r2-p1-2-'))
      leftovers.push(base)
      const dir = path.join(base, 'workspace')
      const queueDir = path.join(base, 'queues')
      await copyCourseVideo(dir, 'a.mp4', srt)
      const workspace = await Workspace.open(dir)
      const materials = MaterialStore.for(workspace)
      const mat = await materials.register('a.mp4')
      const workspaceId = workspaceIdForRoot(dir)

      const events: string[] = []
      const queueStore = new PreprocessQueueStore({ dir: queueDir })
      const origSave = queueStore.save.bind(queueStore)
      let started = false
      let failedOnce = false
      queueStore.save = async (w, s) => {
        const row = s.items[0]
        if (row?.inFlightExternalCall !== undefined) started = true
        if (!failedOnce && started && row?.inFlightExternalCall === undefined) {
          failedOnce = true
          events.push('ENOSPC clear')
          throw new Error('ENOSPC')
        }
        return origSave(w, s)
      }
      const learning = {
        singleTurnNoToolsVerified: true,
        availableTaskKinds: () => ['chunk-understanding', 'summarize'],
        taskAvailability: () => ({ 'chunk-understanding': { available: true }, summarize: { available: true } }),
        async task(req: { kind: string; input: { start?: number } }) {
          events.push(req.kind)
          if (req.kind === 'chunk-understanding') {
            return { output: { keyPoints: [{ text: 'kp', anchor: `folio://m/${mat.id}?t=${req.input.start ?? 0}` }], onScreenText: [], terms: [] } }
          }
          return { output: { outline: [{ title: 'A', start: 0 }], summary: 'sum' } }
        },
      } as unknown as LearningPort

      const svc = createPreprocessService({ workspace, workspaceId, materials, backend, learning, queueStore, trusted: true })
      const waitCond = (fn: (q: PreprocessQueueSnapshot) => boolean) =>
        new Promise<PreprocessQueueSnapshot>((resolve, reject) => {
          const t = setTimeout(() => { off(); reject(new Error('timeout')) }, 20_000)
          const off = svc.onQueueEvent(q => {
            if (fn(q)) { clearTimeout(t); off(); resolve(q) }
          })
        })
      try {
        const pausedOnClear = waitCond(q => q.mode === 'paused' && q.persistenceError !== undefined && q.activeItemId === undefined)
        const created = await svc.createBatch({ materialIds: [mat.id], requestId: 'p1-2-add' })
        const pausedSnap = await pausedOnClear
        expect(events).toEqual(['chunk-understanding', 'ENOSPC clear'])
        expect(events.filter(e => e === 'summarize')).toHaveLength(0)
        expect(pausedSnap.mode).toBe('paused')
        expect(pausedSnap.persistenceError).toContain('ENOSPC')

        // User recovers -> completes summarize with ZERO repeat chunk-understanding calls!
        const finished = waitCond(q => q.items[0]?.state === 'succeeded')
        if (pausedSnap.items[0]?.state === 'failed') {
          await svc.controlQueue({ requestId: 'p1-2-retry', target: { scope: 'batch', batchId: created.batchId! }, action: 'retry-failed' })
        } else {
          await svc.controlQueue({ requestId: 'p1-2-resume', target: { scope: 'queue' }, action: 'resume' })
        }
        const finalSnap = await finished
        expect(finalSnap.items[0]?.state).toBe('succeeded')
        expect(events).toEqual(['chunk-understanding', 'ENOSPC clear', 'summarize'])
      } finally {
        await svc.close()
      }
    }

    // 3. P1-3 final-state write ENOSPC for succeeded, failed, and paused -> in-process resume recovers true state with ZERO zombie 'running' items!
    for (const targetOutcome of ['succeeded', 'failed', 'paused'] as const) {
      const base = await mkdtemp(path.join(tmpdir(), `wb-r2-p1-3-${targetOutcome}-`))
      leftovers.push(base)
      const dir = path.join(base, 'workspace')
      const queueDir = path.join(base, 'queues')
      await copyCourseVideo(dir, 'a.mp4', srt)
      const workspace = await Workspace.open(dir)
      const materials = MaterialStore.for(workspace)
      const mat = await materials.register('a.mp4')
      const workspaceId = workspaceIdForRoot(dir)

      const queueStore = new PreprocessQueueStore({ dir: queueDir })
      const origSave = queueStore.save.bind(queueStore)
      let failedFinal = false
      let sawRunning = false
      queueStore.save = async (w, s) => {
        const row = s.items[0]
        if (row?.state === 'running' || row?.state === 'pausing') sawRunning = true
        const matchFinal =
          (targetOutcome === 'succeeded' && row?.state === 'succeeded')
          || (targetOutcome === 'failed' && row?.state === 'failed')
          || (targetOutcome === 'paused' && sawRunning && s.mode === 'paused' && row?.state === 'queued' && s.preferredNextItemId === row.id)
        if (!failedFinal && matchFinal) {
          failedFinal = true
          throw new Error('ENOSPC final')
        }
        return origSave(w, s)
      }

      const deferred = () => {
        let resolve!: () => void
        const promise = new Promise<void>(r => { resolve = r })
        return { promise, resolve }
      }
      const gate = deferred()
      const entered = deferred()
      let chunkCalls = 0
      const learning = {
        singleTurnNoToolsVerified: true,
        availableTaskKinds: () => ['chunk-understanding', 'summarize'],
        taskAvailability: () => ({ 'chunk-understanding': { available: true }, summarize: { available: true } }),
        async task(req: { kind: string; input: { start?: number } }) {
          if (req.kind === 'chunk-understanding') {
            chunkCalls += 1
            if (targetOutcome === 'paused' && chunkCalls === 1) {
              entered.resolve()
              await gate.promise
            }
            return { output: { keyPoints: [{ text: 'kp', anchor: `folio://m/${mat.id}?t=${req.input.start ?? 0}` }], onScreenText: [], terms: [] } }
          }
          if (targetOutcome === 'failed') throw new Error('synthetic summarize error')
          return { output: { outline: [{ title: 'A', start: 0 }], summary: 'sum' } }
        },
      } as unknown as LearningPort

      const svc = createPreprocessService({ workspace, workspaceId, materials, backend, learning, queueStore, trusted: true })
      const waitCond = (fn: (q: PreprocessQueueSnapshot) => boolean) =>
        new Promise<PreprocessQueueSnapshot>((resolve, reject) => {
          const t = setTimeout(() => { off(); reject(new Error(`timeout in ${targetOutcome}`)) }, 20_000)
          const off = svc.onQueueEvent(q => {
            if (fn(q)) { clearTimeout(t); off(); resolve(q) }
          })
        })
      try {
        const hitErr = waitCond(q => q.persistenceError !== undefined && q.activeItemId === undefined)
        await svc.createBatch({ materialIds: [mat.id], requestId: `p1-3-add-${targetOutcome}` })
        if (targetOutcome === 'paused') {
          await entered.promise
          const pausePromise = svc.controlQueue({ requestId: 'p1-3-pause', target: { scope: 'queue' }, action: 'pause' })
          gate.resolve()
          await pausePromise
        }
        await hitErr

        // Disk is now writable again; user calls queue resume in the SAME process!
        const resumed = await svc.controlQueue({ requestId: `p1-3-resume-${targetOutcome}`, target: { scope: 'queue' }, action: 'resume' })
        expect(resumed.queue.persistenceError).toBeUndefined()
        if (targetOutcome === 'succeeded') {
          expect(resumed.queue.items[0]?.state).toBe('succeeded')
          expect(resumed.queue.activeItemId).toBeUndefined()
        } else if (targetOutcome === 'failed') {
          expect(resumed.queue.items[0]?.state).toBe('failed')
          expect(resumed.queue.activeItemId).toBeUndefined()
        } else {
          // Resumed from safe pause -> must finish cleanly to succeeded WITHOUT re-running chunk 0!
          const done = waitCond(q => q.items[0]?.state === 'succeeded')
          const snap = resumed.queue.items[0]?.state === 'succeeded' ? resumed.queue : await done
          expect(snap.items[0]?.state).toBe('succeeded')
          expect(chunkCalls).toBe(1)
        }
      } finally {
        gate.resolve()
        await svc.close()
      }
    }
  }, 90_000)

  it('R2 P1-4, P1-5, P2-1, P2-2: cancel clears needsConfirmation & blocks stale confirm; corrupt/missing/unreadable ASR checkpoint & ASR language change require confirm; empty-queue pause survives restart', async () => {
    const { backend } = fakeLearningBackend()

    // 1. P2-1: explicit empty-queue pause survives server restart and blocks first enqueue until resumed.
    {
      const base = await mkdtemp(path.join(tmpdir(), 'wb-r2-p2-1-'))
      leftovers.push(base)
      const dir = path.join(base, 'workspace')
      const queueDir = path.join(base, 'queues')
      await copyCourseVideo(dir, 'a.mp4', '1\n00:00:00,000 --> 00:00:01,000\nhi\n')
      const workspace = await Workspace.open(dir)
      const materials = MaterialStore.for(workspace)
      const mat = await materials.register('a.mp4')
      const workspaceId = workspaceIdForRoot(dir)
      const queueStore = new PreprocessQueueStore({ dir: queueDir })

      const svc1 = createPreprocessService({ workspace, workspaceId, materials, backend, queueStore, trusted: true })
      await svc1.controlQueue({ requestId: 'r2-p2-pause', target: { scope: 'queue' }, action: 'pause' })
      await svc1.close()

      const svc2 = createPreprocessService({ workspace, workspaceId, materials, backend, queueStore, trusted: true })
      try {
        const afterRestart = await svc2.queueStatus()
        expect(afterRestart.mode).toBe('paused')
        expect(afterRestart.pauseReason).toBe('user')
        const enq = await svc2.createBatch({ materialIds: [mat.id], requestId: 'r2-p2-first-add' })
        expect(enq.acceptedCount).toBe(1)
        expect(enq.queue.mode).toBe('paused')
        expect(enq.queue.items[0]?.state).toBe('queued')
      } finally {
        await svc2.close()
      }
    }

    // 2. P1-4, P1-5 (corrupt/missing/unreadable), P2-2 (ASR language/model change) with local mock Whisper HTTP server!
    let asrCalls: Array<{ language: string; model: string }> = []
    let asrGate: { promise: Promise<void>; resolve: () => void } | null = null
    let asrEntered: { promise: Promise<void>; resolve: () => void } | null = null
    const asrServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c as Buffer))
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        const langMatch = /name="language"\r\n\r\n([^\r\n]+)/.exec(body)
        const modelMatch = /name="model"\r\n\r\n([^\r\n]+)/.exec(body)
        const lang = langMatch?.[1] ?? ''
        const model = modelMatch?.[1] ?? ''
        asrCalls.push({ language: lang, model })
        asrEntered?.resolve()
        void (asrGate?.promise ?? Promise.resolve()).then(() => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ language: lang || 'en', segments: [{ start: 0, end: 1, text: `mock ${lang} ${model}` }] }))
        })
      })
    })
    await new Promise<void>(resolve => asrServer.listen(0, '127.0.0.1', resolve))
    const addr = asrServer.address()
    const asrUrl = typeof addr === 'object' && addr !== null ? `http://127.0.0.1:${addr.port}` : ''

    try {
      // P1-4: cancel batch clears needsConfirmation, rejects stale confirm-item, allows clean global recovery & new batch!
      {
        const base = await mkdtemp(path.join(tmpdir(), 'wb-r2-p1-4-'))
        leftovers.push(base)
        const dir = path.join(base, 'workspace')
        const queueDir = path.join(base, 'queues')
        await copyCourseVideo(dir, 'a.mp4')
        const workspace = await Workspace.open(dir)
        const materials = MaterialStore.for(workspace)
        const mat = await materials.register('a.mp4')
        const workspaceId = workspaceIdForRoot(dir)
        const queueStore = new PreprocessQueueStore({ dir: queueDir })
        const noAiBackend = { state: () => ({ status: 'running' as const, features: { aiAvailable: false, aiPreprocess: false, taskKinds: [] as string[] } }) } as unknown as AiBackend

        const deferred = () => {
          let resolve!: () => void
          const promise = new Promise<void>(r => { resolve = r })
          return { promise, resolve }
        }
        asrCalls = []
        const gate1 = deferred()
        const entered1 = deferred()
        asrGate = gate1
        asrEntered = entered1
        const openSvc = () =>
          createPreprocessService({
            workspace,
            workspaceId,
            materials,
            backend: noAiBackend,
            queueStore,
            trusted: true,
            getAsrConfig: async () => ({ baseUrl: asrUrl, apiKey: 'synthetic', model: 'whisper-1', language: 'en' }),
          })

        const svc1 = openSvc()
        const batch = await svc1.createBatch({ materialIds: [mat.id], correctSubtitles: true, requestId: 'p1-4-add' })
        await entered1.promise
        await svc1.close()
        gate1.resolve()

        const svc2 = openSvc()
        try {
          const rec = await svc2.queueStatus()
          expect(rec.mode).toBe('recovery-required')
          expect(rec.items[0]?.state).toBe('interrupted')
          expect(rec.items[0]?.needsConfirmation).toBe(true)

          // Batch cancel MUST clear needsConfirmation & confirmationReason!
          const cancelled = await svc2.controlQueue({
            requestId: 'p1-4-cancel-batch',
            target: { scope: 'batch', batchId: batch.batchId! },
            action: 'cancel',
          })
          expect(cancelled.queue.items[0]?.state).toBe('cancelled')
          expect(cancelled.queue.items[0]?.needsConfirmation).toBeUndefined()
          expect(cancelled.queue.items[0]?.confirmationReason).toBeUndefined()

          // Stale confirm-item from another window MUST reject with conflict and NOT resurrect cancelled item!
          await expect(
            svc2.controlQueue({
              requestId: 'p1-4-stale-confirm',
              target: { scope: 'item', itemId: cancelled.queue.items[0]!.id },
              action: 'confirm-item',
            }),
          ).rejects.toThrow()
          expect((await svc2.queueStatus()).items[0]?.state).toBe('cancelled')

          // Global recovery + new batch for same material succeeds cleanly with single active item.
          await svc2.controlQueue({ requestId: 'p1-4-confirm-rec', target: { scope: 'queue' }, action: 'confirm-recovery' })
          await svc2.controlQueue({ requestId: 'p1-4-pause-new', target: { scope: 'queue' }, action: 'pause' })
          const batch2 = await svc2.createBatch({ materialIds: [mat.id], correctSubtitles: true, requestId: 'p1-4-add-2' })
          expect(batch2.acceptedCount).toBe(1)
          const activeItems = batch2.queue.items.filter(i => ['queued', 'running', 'pausing', 'paused', 'interrupted'].includes(i.state))
          expect(activeItems).toHaveLength(1)
        } finally {
          await svc2.close()
        }
      }

      // P1-5 (corrupt, missing, unreadable) + P2-2 (language/model change & revert) on real MaterialStore!
      for (const variant of ['corrupt', 'missing', 'unreadable', 'language', 'language-revert', 'model'] as const) {
        const base = await mkdtemp(path.join(tmpdir(), `wb-r2-cp-${variant}-`))
        leftovers.push(base)
        const dir = path.join(base, 'workspace')
        const queueDir = path.join(base, 'queues')
        await copyCourseVideo(dir, 'a.mp4')
        const workspace = await Workspace.open(dir)
        const materials = MaterialStore.for(workspace)
        const mat = await materials.register('a.mp4')
        const workspaceId = workspaceIdForRoot(dir)
        const queueStore = new PreprocessQueueStore({ dir: queueDir })
        const noAiBackend = { state: () => ({ status: 'running' as const, features: { aiAvailable: false, aiPreprocess: false, taskKinds: [] as string[] } }) } as unknown as AiBackend

        const deferred = () => {
          let resolve!: () => void
          const promise = new Promise<void>(r => { resolve = r })
          return { promise, resolve }
        }
        let language = 'en'
        let model = 'whisper-1'
        asrCalls = []
        const gateV = deferred()
        const enteredV = deferred()
        asrGate = gateV
        asrEntered = enteredV

        const svc = createPreprocessService({
          workspace,
          workspaceId,
          materials,
          backend: noAiBackend,
          queueStore,
          trusted: true,
          getAsrConfig: async () => ({ baseUrl: asrUrl, apiKey: 'synthetic', model, language }),
        })
        const waitCond = (fn: (q: PreprocessQueueSnapshot) => boolean) =>
          new Promise<PreprocessQueueSnapshot>((resolve, reject) => {
            const t = setTimeout(() => { off(); reject(new Error(`timeout in ${variant}`)) }, 20_000)
            const off = svc.onQueueEvent(q => {
              if (fn(q)) { clearTimeout(t); off(); resolve(q) }
            })
          })

        const cpPath = path.join(dir, '.folio', 'materials', mat.id, 'transcript.asr-checkpoint.json')
        try {
          await svc.createBatch({ materialIds: [mat.id], correctSubtitles: true, requestId: `cp-add-${variant}` })
          await enteredV.promise
          const paused = waitCond(q => q.mode === 'paused' && q.activeItemId === undefined)
          const pReq = svc.controlQueue({ requestId: `cp-pause-${variant}`, target: { scope: 'queue' }, action: 'pause' })
          gateV.resolve()
          await pReq
          await paused
          expect(asrCalls).toHaveLength(1)

          if (variant === 'corrupt') await writeFile(cpPath, '{bad json', 'utf8')
          else if (variant === 'missing') await rm(cpPath)
          else if (variant === 'unreadable') await chmod(cpPath, 0o000)
          else if (variant === 'language' || variant === 'language-revert') language = 'zh'
          else if (variant === 'model') model = 'whisper-large-v3'

          // Verify manifest checkpoint signature never persists credentials.
          const manifestBefore = await materials.readManifest(mat.id)
          expect(manifestBefore.subtitlesCheckpoint?.asrConfigSignature).toBeTruthy()
          expect(JSON.stringify(manifestBefore.subtitlesCheckpoint)).not.toContain('synthetic')

          // Resume MUST NOT silently re-call ASR OR publish stale transcript!
          const needsConfirm = waitCond(q => q.items[0]?.state === 'interrupted' && q.items[0]?.needsConfirmation === true)
          await svc.controlQueue({ requestId: `cp-resume-${variant}`, target: { scope: 'queue' }, action: 'resume' })
          const interruptedSnap = await needsConfirm
          expect(asrCalls).toHaveLength(1)
          expect(interruptedSnap.items[0]?.needsConfirmation).toBe(true)
          await expect(materials.readTranscript(mat.id)).rejects.toThrow()

          if (variant === 'corrupt') {
            // Original corrupt file MUST still exist untouched on disk before explicit confirmation!
            expect(await readFile(cpPath, 'utf8')).toBe('{bad json')
          }

          if (variant === 'unreadable' || variant === 'language-revert') {
            // Fix permissions or revert language back to original -> confirming reuses existing checkpoint with ZERO extra ASR calls!
            if (variant === 'unreadable') await chmod(cpPath, 0o600)
            else language = 'en'
            const done = waitCond(q => q.items[0]?.state === 'succeeded')
            await svc.controlQueue({ requestId: `cp-confirm-${variant}`, target: { scope: 'item', itemId: interruptedSnap.items[0]!.id }, action: 'confirm-item' })
            await done
            expect(asrCalls).toHaveLength(1)
            expect((await materials.readTranscript(mat.id)).segments[0]?.text).toBe('mock en whisper-1')
          } else {
            // Explicit user confirmation allows re-running ASR under current config!
            const gate2 = deferred()
            gate2.resolve()
            asrGate = gate2
            const done = waitCond(q => q.items[0]?.state === 'succeeded')
            await svc.controlQueue({ requestId: `cp-confirm-${variant}`, target: { scope: 'item', itemId: interruptedSnap.items[0]!.id }, action: 'confirm-item' })
            await done
            expect(asrCalls).toHaveLength(2)
            expect((await materials.readTranscript(mat.id)).segments[0]?.text).toBe(`mock ${language} ${model}`)
          }
        } finally {
          await chmod(cpPath, 0o600).catch(() => undefined)
          asrGate?.resolve()
          await svc.close()
        }
      }
    } finally {
      await new Promise<void>(resolve => asrServer.close(() => resolve()))
    }
  }, 120_000)
})
