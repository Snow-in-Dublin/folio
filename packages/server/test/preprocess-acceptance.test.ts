import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { AiBackend } from '../src/agent/ai-backend.ts'
import type { LearningPort } from '../src/learning/index.ts'
import type { PreprocessQueueSnapshot } from '../src/gateway.ts'
import { MaterialStore } from '../src/media/materials.ts'
import { createPreprocessService } from '../src/media/preprocess.ts'
import { PREPROCESS_QUEUE_DISK_VERSION, PreprocessQueueStore } from '../src/media/preprocess-queue-store.ts'
import { Workspace } from '../src/workspace/workspace.ts'
import { workspaceIdForRoot } from '../src/workspace/workspace-switch.ts'
import { isType, startTestServer, type TestServer } from './helpers.ts'

const leftovers: string[] = []
const servers: TestServer[] = []
let sharedDir = ''
let shortClip = ''
let longClip = ''

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', ['-y', '-v', 'error', ...args], { timeout: 40_000 }, error =>
      error === null ? resolve() : reject(error),
    )
  })
}

async function seedClip(dir: string, rel: string, srt?: string, long = false): Promise<void> {
  const full = path.join(dir, rel)
  await mkdir(path.dirname(full), { recursive: true })
  await copyFile(long ? longClip : shortClip, full)
  if (srt !== undefined) {
    await writeFile(full.replace(/\.mp4$/, '.srt'), srt, 'utf8')
  }
}

function fakeBackend(withAi = true): AiBackend {
  return {
    state: () => ({
      status: 'running' as const,
      features: {
        aiAvailable: withAi,
        aiPreprocess: withAi,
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
}

function waitQueue(
  svc: ReturnType<typeof createPreprocessService>,
  pred: (q: PreprocessQueueSnapshot) => boolean,
  timeoutMs = 20_000,
  label = 'queue snapshot',
): Promise<PreprocessQueueSnapshot> {
  return new Promise((resolve, reject) => {
    let last: PreprocessQueueSnapshot | undefined
    const timer = setTimeout(() => {
      off()
      reject(new Error(`timeout waiting for ${label} (last=${JSON.stringify(last ? { mode: last.mode, pauseReason: last.pauseReason, persistenceError: last.persistenceError, items: last.items.map(i => ({ id: i.id, mode: i.mode, state: i.state, needsConfirmation: i.needsConfirmation, confirmationKind: i.confirmationKind, errorCode: i.errorCode, error: i.error })) } : null)})`))
    }, timeoutMs)
    const off = svc.onQueueEvent(q => {
      last = q
      if (pred(q)) {
        clearTimeout(timer)
        off()
        resolve(q)
      }
    })
  })
}

beforeAll(async () => {
  sharedDir = await mkdtemp(path.join(tmpdir(), 'wb-accept-clips-'))
  shortClip = path.join(sharedDir, 'short.mp4')
  longClip = path.join(sharedDir, 'long.mp4')
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=size=32x32:rate=5:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
    shortClip,
  ])
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=size=32x32:rate=5:duration=125',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=125',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
    longClip,
  ])
}, 60_000)

afterEach(async () => {
  while (servers.length > 0) await servers.pop()?.stop()
  while (leftovers.length > 0) {
    const dir = leftovers.pop()!
    await chmod(dir, 0o700).catch(() => undefined)
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

afterAll(async () => {
  if (sharedDir !== '') await rm(sharedDir, { recursive: true, force: true })
})

describe('architecture acceptance suite (U1-U3, S1-S3, R1-R3, E1-E3, M1)', () => {
  it('U1: editing transcript via real gateway after queuing restart preserves manual subtitle & backup and blocks destructive reset', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-u1-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    await seedClip(dir, 'a.mp4', '1\n00:00:00,000 --> 00:00:01,000\nsample\n')

    const server = await startTestServer({ dir })
    servers.push(server)
    const client = await server.connect()
    await client.waitFor(isType('hello'))

    const id = (await client.call('materials/register', { path: 'a.mp4' })).material.id

    // Complete initial run.
    await client.call('preprocess/start', { materialId: id, mode: 'continue' })
    await client.waitFor(
      m => m.type === 'preprocess/queue/changed' && m.queue.items.at(-1)?.state === 'succeeded',
      { timeoutMs: 20_000 },
    )
    const before = await client.call('materials/transcript', { id })
    const manifestBefore = (await client.call('materials/get', { id })).manifest!
    expect(before.segments[0]?.text).toBe('sample')

    // Pause queue -> enqueue restart (freezes `before.revision`) -> edit transcript -> resume queue.
    await client.call('preprocess/queue/control', {
      requestId: 'u1-pause',
      target: { scope: 'queue' },
      action: 'pause',
    })
    await client.call('preprocess/start', {
      materialId: id,
      mode: 'restart',
      expectedTranscriptRevision: before.revision,
    })

    await client.call('materials/transcript/edit', {
      id,
      revision: before.revision,
      edits: [{ n: 0, text: 'manual after approval' }],
    })
    const edited = await client.call('materials/transcript', { id })
    expect(edited.segments[0]?.text).toBe('manual after approval')
    expect(edited.revision).not.toBe(before.revision)

    // Resume queue -> MUST detect transcript conflict BEFORE destructive reset!
    await client.call('preprocess/queue/control', {
      requestId: 'u1-resume',
      target: { scope: 'queue' },
      action: 'resume',
    })
    const conflictEvent = await client.waitFor(
      (m): m is Extract<typeof m, { type: 'preprocess/queue/changed' }> =>
        m.type === 'preprocess/queue/changed'
        && m.queue.items[1]?.state === 'interrupted'
        && m.queue.items[1]?.needsConfirmation === true,
      { timeoutMs: 15_000 },
    )
    const restartItem = conflictEvent.queue.items[1]!
    expect(restartItem.confirmationKind).toBe('transcript_conflict')
    expect(restartItem.confirmationTarget?.transcriptRevision).toBe(edited.revision)
    expect(restartItem.runId).toBeUndefined()

    // Manual edit AND backup remain completely untouched; manifest was NOT reset!
    const afterConflict = await client.call('materials/transcript', { id })
    expect(afterConflict.segments[0]?.text).toBe('manual after approval')
    const backup = JSON.parse(
      await readFile(path.join(dir, '.folio', 'materials', id, 'transcript.original.json'), 'utf8'),
    ) as { segments: Array<{ text: string }> }
    expect(backup.segments[0]?.text).toBe('sample')
    const manifestAfter = (await client.call('materials/get', { id })).manifest!
    expect(manifestAfter.execution?.itemId).toBe(manifestBefore.execution?.itemId)
    expect(manifestAfter.stages.frames?.status).toBe('done')

    // Choosing "keep current transcript" ends this overwrite request while keeping edited transcript & backup!
    const kept = await client.call('preprocess/queue/control', {
      requestId: 'u1-keep',
      target: { scope: 'item', itemId: restartItem.id, expectedAttempt: restartItem.attempt },
      action: 'cancel',
      reason: 'keep_transcript',
    })
    expect(kept.queue.items[1]?.state).toBe('cancelled')
    expect(kept.queue.items[1]?.needsConfirmation).toBeUndefined()
    expect((await client.call('materials/transcript', { id })).segments[0]?.text).toBe('manual after approval')
    await client.close()
  }, 60_000)

  it('U2: triggers transcript version conflict at modal-open, post-approval queue, and pre-publish execution; unmodified control completes once', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-u2-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    await seedClip(dir, 'a.mp4', '1\n00:00:00,000 --> 00:00:01,000\noriginal\n')

    const server = await startTestServer({ dir })
    servers.push(server)
    const win1 = await server.connect()
    const win2 = await server.connect()
    await win1.waitFor(isType('hello'))
    await win2.waitFor(isType('hello'))

    const id = (await win1.call('materials/register', { path: 'a.mp4' })).material.id
    await win1.call('preprocess/start', { materialId: id, mode: 'continue' })
    await win1.waitFor(
      m => m.type === 'preprocess/queue/changed' && m.queue.items.at(-1)?.state === 'succeeded',
      { timeoutMs: 20_000 },
    )

    // 1. Moment 1: modal opens (win1 observes rev0), win2 edits transcript -> rev1, win1 submits with rev0 -> REJECTED!
    const rev0 = (await win1.call('materials/get', { id })).transcriptRevision!
    expect(rev0).toHaveLength(64)
    const edit1 = await win2.call('materials/transcript/edit', {
      id,
      revision: rev0,
      edits: [{ n: 0, text: 'edit while modal open' }],
    })
    const staleStart = await win1.request('preprocess/start', {
      materialId: id,
      mode: 'restart',
      expectedTranscriptRevision: rev0,
    })
    expect(staleStart.ok).toBe(false)
    if (!staleStart.ok) expect(staleStart.error.code).toBe('conflict')
    expect((await win1.call('materials/transcript', { id })).segments[0]?.text).toBe('edit while modal open')

    // 2. Moment 2: approved with rev1 while paused, win2 edits -> rev2, resume -> conflict BEFORE reset!
    // Also verify confirming with stale rev1 fails and refreshes prompt to rev2!
    await win1.call('preprocess/queue/control', { requestId: 'u2-p1', target: { scope: 'queue' }, action: 'pause' })
    await win1.call('preprocess/start', {
      materialId: id,
      mode: 'restart',
      expectedTranscriptRevision: edit1.revision,
    })
    const edit2 = await win2.call('materials/transcript/edit', {
      id,
      revision: edit1.revision,
      edits: [{ n: 0, text: 'edit while queued' }],
    })
    await win1.call('preprocess/queue/control', { requestId: 'u2-r1', target: { scope: 'queue' }, action: 'resume' })
    const conflict2 = await win1.waitFor(
      (m): m is Extract<typeof m, { type: 'preprocess/queue/changed' }> =>
        m.type === 'preprocess/queue/changed'
        && m.queue.items.at(-1)?.confirmationKind === 'transcript_conflict',
      { timeoutMs: 15_000 },
    )
    const item2 = conflict2.queue.items.at(-1)!
    expect(item2.confirmationTarget?.transcriptRevision).toBe(edit2.revision)

    // Edit AGAIN while confirmation prompt is open (rev2 -> rev3); old confirm with rev2 must reject and refresh target!
    const edit3 = await win2.call('materials/transcript/edit', {
      id,
      revision: edit2.revision,
      edits: [{ n: 0, text: 'edit during conflict prompt' }],
    })
    const staleConfirm = await win1.request('preprocess/queue/control', {
      requestId: 'u2-stale-confirm',
      target: { scope: 'item', itemId: item2.id, expectedAttempt: item2.attempt },
      action: 'confirm-item',
      confirmationContext: { kind: 'transcript_conflict', transcriptRevision: edit2.revision },
    })
    expect(staleConfirm.ok).toBe(false)
    if (!staleConfirm.ok) expect(staleConfirm.error.code).toBe('conflict')
    const refreshedSnap = await win1.call('preprocess/queue/status', {})
    expect(refreshedSnap.queue.items.find(i => i.id === item2.id)?.confirmationTarget?.transcriptRevision).toBe(edit3.revision)

    // Cancel item2 cleanly before testing Moment 3 + control group.
    await win1.call('preprocess/queue/control', {
      requestId: 'u2-cancel-2',
      target: { scope: 'item', itemId: item2.id },
      action: 'cancel',
      reason: 'keep_transcript',
    })
    await win1.close()
    await win2.close()
    await server.stop()

    // 3. Moment 3: edit during execution right BEFORE publishTranscript -> publishTranscript rejects conflict & preserves edit!
    const workspace = await Workspace.open(dir)
    const materials = MaterialStore.for(workspace)
    const queueDir = path.join(base, 'u2-queues')
    const queueStore = new PreprocessQueueStore({ dir: queueDir })
    const workspaceId = workspaceIdForRoot(dir)

    let injectedMidRunEdit = false
    const origPublish = materials.publishTranscript.bind(materials)
    materials.publishTranscript = async (matId, expected, nextTr, origTr, signal, opts) => {
      if (!injectedMidRunEdit) {
        injectedMidRunEdit = true
        // Simulate another window editing transcript AFTER reset started, right before publishTranscript checks revision!
        await materials.commitTranscript(matId, expected, {
          by: 'manual',
          lines: [{ n: 0, before: 'edit during conflict prompt', text: 'edit mid-execution before publish' }],
        })
      }
      return origPublish(matId, expected, nextTr, origTr, signal, opts)
    }

    const svc = createPreprocessService({
      workspace,
      workspaceId,
      materials,
      backend: fakeBackend(false),
      queueStore,
      trusted: true,
    })
    try {
      const revBeforeRun = await materials.transcriptRevision(id)
      const waitConflict = waitQueue(svc, q => q.items.at(-1)?.confirmationKind === 'transcript_conflict')
      await svc.start(id, { mode: 'restart', expectedTranscriptRevision: revBeforeRun })
      const midConflict = await waitConflict
      const midItem = midConflict.items.at(-1)!
      expect(midItem.state).toBe('interrupted')
      expect(midItem.needsConfirmation).toBe(true)
      expect((await materials.readTranscript(id)).segments[0]?.text).toBe('edit mid-execution before publish')

      // Cancel midItem, then run unmodified control group -> completes ONCE cleanly!
      await svc.controlQueue({
        requestId: 'u2-cancel-mid',
        target: { scope: 'item', itemId: midItem.id },
        action: 'cancel',
        reason: 'keep_transcript',
      })
      const revControl = await materials.transcriptRevision(id)
      let publishCount = 0
      materials.publishTranscript = async (...args) => {
        publishCount += 1
        return origPublish(...args)
      }
      const waitDone = waitQueue(svc, q => q.items.at(-1)?.state === 'succeeded')
      await svc.start(id, { mode: 'restart', expectedTranscriptRevision: revControl })
      const doneSnap = await waitDone
      const controlItem = doneSnap.items.at(-1)!
      expect(controlItem.state).toBe('succeeded')
      expect(publishCount).toBe(1)
      expect((await materials.readTranscript(id)).segments[0]?.text).toBe('original')
      const finalManifest = await materials.readManifest(id)
      expect(finalManifest.execution?.itemId).toBe(controlItem.id)
      expect(finalManifest.execution?.phase).toBe('completed')
      expect(finalManifest.execution?.publishedTranscriptRevision).toBe(controlItem.publishedTranscriptRevision)
    } finally {
      await svc.close()
      workspace.close()
      MaterialStore.release(workspace)
    }
  }, 60_000)

  it('S1: stale A with 1x, 3x, and continuous ENOSPC exits dispatch immediately, starts B zero times until resume, and never blocks status or close', async () => {
    for (const failLimit of [1, 3, Number.POSITIVE_INFINITY] as const) {
      const base = await mkdtemp(path.join(tmpdir(), `wb-s1-${Number.isFinite(failLimit) ? failLimit : 'inf'}-`))
      leftovers.push(base)
      const dir = path.join(base, 'workspace')
      const queueDir = path.join(base, 'queues')
      await seedClip(dir, 'a.mp4', '1\n00:00:00,000 --> 00:00:01,000\na\n')
      await seedClip(dir, 'b.mp4', '1\n00:00:00,000 --> 00:00:01,000\nb\n')

      const workspace = await Workspace.open(dir)
      const materials = MaterialStore.for(workspace)
      const idA = (await materials.register('a.mp4')).id
      const idB = (await materials.register('b.mp4')).id
      const workspaceId = workspaceIdForRoot(dir)
      const queueStore = new PreprocessQueueStore({ dir: queueDir })
      const origSave = queueStore.save.bind(queueStore)

      let saveFaults = 0
      let bStarted = 0
      let injectFaults = false
      let continuousTripped = false
      const events: PreprocessQueueSnapshot[] = []
      queueStore.save = async (w, s) => {
        if (s.items.find(i => i.materialId === idB)?.state === 'running') bStarted += 1
        const savingFailedA = s.items.find(i => i.materialId === idA)?.state === 'failed'
        if (injectFaults && (savingFailedA || continuousTripped)) {
          if (!Number.isFinite(failLimit)) {
            continuousTripped = true
            saveFaults += 1
            throw new Error('ENOSPC: persistent disk full')
          }
          if (saveFaults < failLimit) {
            saveFaults += 1
            throw new Error('ENOSPC: no space left on device')
          }
        }
        return origSave(w, s)
      }

      const svc = createPreprocessService({
        workspace,
        workspaceId,
        materials,
        backend: fakeBackend(false),
        queueStore,
        trusted: true,
      })
      svc.onQueueEvent(q => events.push(q))

      try {
        await svc.controlQueue({ requestId: 's1-pause', target: { scope: 'queue' }, action: 'pause' })
        await svc.createBatch({ requestId: 's1-add', materialIds: [idA, idB] })
        await appendFile(path.join(dir, 'a.mp4'), 'stale-bytes')

        injectFaults = true
        const sawPersistFault = waitQueue(svc, q => q.persistenceError !== undefined)
        await svc.controlQueue({ requestId: 's1-resume-trigger', target: { scope: 'queue' }, action: 'resume' })
        const faultSnap = await sawPersistFault

        // Dispatch MUST exit on the VERY FIRST save failure (never loops 3x or starts B!).
        expect(saveFaults).toBe(1)
        expect(bStarted).toBe(0)
        expect(faultSnap.mode).toBe('paused')
        expect(faultSnap.pauseReason).toBe('persist_error')
        expect(faultSnap.persistenceError).toContain('ENOSPC')

        // Wait a tick and check status — must return immediately and B still 0!
        const statusWhileFaulted = await svc.queueStatus()
        expect(statusWhileFaulted.persistenceError).toContain('ENOSPC')
        expect(statusWhileFaulted.items.find(i => i.materialId === idB)?.state).toBe('queued')
        expect(bStarted).toBe(0)

        if (Number.isFinite(failLimit)) {
          // Even if disk becomes writable again, an unrelated write (clear-finished) MUST NOT clear the fault or start B!
          injectFaults = false
          await svc.controlQueue({ requestId: 's1-unrelated-clear', target: { scope: 'queue' }, action: 'clear-finished' })
          expect((await svc.queueStatus()).persistenceError).toContain('ENOSPC')
          expect(bStarted).toBe(0)

          // Explicit user resume clears fault -> A fails stale_source cleanly, B starts and succeeds!
          const bDone = waitQueue(svc, q => q.items.find(i => i.materialId === idB)?.state === 'succeeded')
          await svc.controlQueue({ requestId: 's1-user-recover', target: { scope: 'queue' }, action: 'resume' })
          const finalSnap = await bDone
          expect(finalSnap.persistenceError).toBeUndefined()
          expect(finalSnap.items.find(i => i.materialId === idA)?.state).toBe('failed')
          expect(finalSnap.items.find(i => i.materialId === idA)?.errorCode).toBe('stale_source')
          expect(finalSnap.items.find(i => i.materialId === idB)?.state).toBe('succeeded')
          expect(bStarted).toBe(1)
        } else {
          // Continuous ENOSPC: close() MUST NOT hang or block!
          const startClose = Date.now()
          await svc.close()
          expect(Date.now() - startClose).toBeLessThan(5_000)
          expect(bStarted).toBe(0)
        }
      } finally {
        await svc.close()
        workspace.close()
        MaterialStore.release(workspace)
      }
    }
  }, 60_000)

  it('S3: temporary MaterialStore.get EIO preserves task on both startup recovery and normal dispatch; true deletion cancels as removed', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-s3-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    const queueDir = path.join(base, 'queues')
    await seedClip(dir, 'a.mp4', '1\n00:00:00,000 --> 00:00:01,000\nsample\n')
    await seedClip(dir, 'del.mp4', '1\n00:00:00,000 --> 00:00:01,000\ndel\n')

    const workspace = await Workspace.open(dir)
    const materials = MaterialStore.for(workspace)
    const idA = (await materials.register('a.mp4')).id
    const idDel = (await materials.register('del.mp4')).id
    const workspaceId = workspaceIdForRoot(dir)
    const queueStore = new PreprocessQueueStore({ dir: queueDir })
    const origGet = materials.get.bind(materials)

    const openSvc = () =>
      createPreprocessService({
        workspace,
        workspaceId,
        materials,
        backend: fakeBackend(false),
        queueStore,
        trusted: true,
      })

    // Part 1: startup recovery EIO preserves queued item (`read_error`), never cancels as removed!
    const svc1 = openSvc()
    await svc1.controlQueue({ requestId: 's3-p1', target: { scope: 'queue' }, action: 'pause' })
    const created = await svc1.createBatch({ requestId: 's3-add', materialIds: [idA] })
    const itemAId = created.receipts[0]!.itemId!
    await svc1.close()

    materials.get = async () => {
      throw Object.assign(new Error('EIO: temporary I/O failure'), { code: 'EIO' })
    }
    const svc2 = openSvc()
    try {
      const snap = await svc2.queueStatus()
      const itemA = snap.items.find(i => i.id === itemAId)!
      expect(itemA.state).toBe('interrupted')
      expect(itemA.needsConfirmation).toBe(true)
      expect(itemA.confirmationKind).toBe('read_error')
      expect(itemA.skipReason).toBeUndefined()

      // Restore read -> confirm retry-read + confirm-recovery -> completes cleanly!
      materials.get = origGet
      await svc2.controlQueue({
        requestId: 's3-retry-read-1',
        target: { scope: 'item', itemId: itemAId },
        action: 'confirm-item',
        confirmationContext: { kind: 'read_error' },
      })
      const done1 = waitQueue(svc2, q => q.items.find(i => i.id === itemAId)?.state === 'succeeded')
      await svc2.controlQueue({ requestId: 's3-rec-1', target: { scope: 'queue' }, action: 'confirm-recovery' })
      expect((await done1).items.find(i => i.id === itemAId)?.state).toBe('succeeded')
    } finally {
      materials.get = origGet
      await svc2.close()
    }

    // Part 2: normal dispatch EIO preserves task (`read_error`) and pauses queue, then retry-read finishes it!
    const svc3 = openSvc()
    try {
      await svc3.controlQueue({ requestId: 's3-p2', target: { scope: 'queue' }, action: 'pause' })
      const b2 = await svc3.createBatch({ requestId: 's3-add-2', materialIds: [idDel] })
      const itemDelId = b2.receipts[0]!.itemId!
      materials.get = async () => {
        throw Object.assign(new Error('EIO: disk glitch during dispatch'), { code: 'EIO' })
      }
      const hitReadErr = waitQueue(
        svc3,
        q => q.items.find(i => i.id === itemDelId)?.confirmationKind === 'read_error',
      )
      await svc3.controlQueue({ requestId: 's3-r2', target: { scope: 'queue' }, action: 'resume' })
      const errSnap = await hitReadErr
      expect(errSnap.mode).toBe('paused')
      expect(errSnap.pauseReason).toBe('read_error')
      expect(errSnap.items.find(i => i.id === itemDelId)?.state).toBe('interrupted')

      // Restore read, then simulate true deletion (registry returns undefined) -> retry-read cancels as removed!
      materials.get = async () => undefined
      const afterMissing = await svc3.controlQueue({
        requestId: 's3-retry-missing',
        target: { scope: 'item', itemId: itemDelId },
        action: 'confirm-item',
        confirmationContext: { kind: 'read_error' },
      })
      const cancelledItem = afterMissing.queue.items.find(i => i.id === itemDelId)!
      expect(cancelledItem.state).toBe('cancelled')
      expect(cancelledItem.skipReason).toContain('移除')
    } finally {
      materials.get = origGet
      await svc3.close()
      workspace.close()
      MaterialStore.release(workspace)
    }
  }, 60_000)

  it('R1: complete old manifest never proves a queued restart succeeded across service restart; resuming executes the new round', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-r1-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    const queueDir = path.join(base, 'queues')
    await seedClip(dir, 'a.mp4', '1\n00:00:00,000 --> 00:00:01,000\nsample\n')

    const workspace = await Workspace.open(dir)
    const materials = MaterialStore.for(workspace)
    const id = (await materials.register('a.mp4')).id
    const workspaceId = workspaceIdForRoot(dir)
    const queueStore = new PreprocessQueueStore({ dir: queueDir })
    const openSvc = () =>
      createPreprocessService({ workspace, workspaceId, materials, backend: fakeBackend(false), queueStore, trusted: true })

    const svc1 = openSvc()
    const done1 = waitQueue(svc1, q => q.items[0]?.state === 'succeeded')
    await svc1.start(id)
    const snap1 = await done1
    const oldItemId = snap1.items[0]!.id
    expect((await materials.readManifest(id)).execution?.itemId).toBe(oldItemId)

    // Pause -> submit restart -> close WITHOUT resuming!
    await svc1.controlQueue({ requestId: 'r1-pause', target: { scope: 'queue' }, action: 'pause' })
    await svc1.start(id, { mode: 'restart', expectedTranscriptRevision: await materials.transcriptRevision(id) })
    const beforeRestart = await svc1.queueStatus()
    const newItemId = beforeRestart.items[1]!.id
    expect(beforeRestart.items[1]?.mode).toBe('restart')
    expect(beforeRestart.items[1]?.state).toBe('queued')
    expect(beforeRestart.items[1]?.runId).toBeUndefined()
    await svc1.close()

    // Reopen service -> restart item MUST remain queued (NOT succeeded!) and queue stays paused!
    const svc2 = openSvc()
    try {
      const afterRestart = await svc2.queueStatus()
      expect(afterRestart.mode).toBe('paused')
      expect(afterRestart.userPaused).toBe(true)
      const item2 = afterRestart.items.find(i => i.id === newItemId)!
      expect(item2.mode).toBe('restart')
      expect(item2.state).toBe('queued')
      expect(item2.runId).toBeUndefined()

      // Resume -> executes THIS round and updates manifest.execution.itemId to newItemId!
      const done2 = waitQueue(svc2, q => q.items.find(i => i.id === newItemId)?.state === 'succeeded')
      await svc2.controlQueue({ requestId: 'r1-resume', target: { scope: 'queue' }, action: 'resume' })
      const finalSnap = await done2
      const finishedItem = finalSnap.items.find(i => i.id === newItemId)!
      expect(finishedItem.state).toBe('succeeded')
      expect(finishedItem.runId).toBeTruthy()
      const manifestAfter = await materials.readManifest(id)
      expect(manifestAfter.execution?.itemId).toBe(newItemId)
      expect(manifestAfter.execution?.phase).toBe('completed')
    } finally {
      await svc2.close()
      workspace.close()
      MaterialStore.release(workspace)
    }
  }, 60_000)

  it('R2: real child-process SIGKILL crash recovery at dispatch_intent, resetting, cleanup_mid, prepared, first_result, completed, and inflight_call', async () => {
    // External mock AI HTTP server running in the parent test process OUTSIDE every killed child!
    const aiLog: Array<{ caseName: string; kind: string; materialId: string; n?: number }> = []
    let activeCase = ''
    let blockInFlight = false
    let inFlightArrived: (() => void) | undefined

    const aiServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c as Buffer))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          kind: string
          input: { materialId: string; n?: number; start?: number }
        }
        aiLog.push({ caseName: activeCase, kind: body.kind, materialId: body.input.materialId, n: body.input.n })
        if (blockInFlight && body.kind === 'chunk-understanding') {
          inFlightArrived?.()
          req.on('close', () => undefined)
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        if (body.kind === 'chunk-understanding') {
          res.end(JSON.stringify({
            output: {
              keyPoints: [{ text: `kp-${body.input.n ?? 0}`, anchor: `folio://m/${body.input.materialId}?t=${body.input.start ?? 0}` }],
              onScreenText: [],
              terms: [],
            },
          }))
        } else {
          res.end(JSON.stringify({ output: { outline: [{ title: '章', start: 0 }], summary: 'summary-v2' } }))
        }
      })
    })
    await new Promise<void>(resolve => aiServer.listen(0, '127.0.0.1', resolve))
    const aiPort = (aiServer.address() as { port: number }).port

    const crashPoints = [
      'dispatch_intent',
      'resetting',
      'cleanup_mid',
      'prepared',
      'first_result',
      'completed',
      'inflight_call',
    ] as const

    const childHelperSource = `
      import { Workspace } from ${JSON.stringify(new URL('../src/workspace/workspace.ts', import.meta.url).href)};
      import { MaterialStore } from ${JSON.stringify(new URL('../src/media/materials.ts', import.meta.url).href)};
      import { workspaceIdForRoot } from ${JSON.stringify(new URL('../src/workspace/workspace-switch.ts', import.meta.url).href)};
      import { PreprocessQueueStore } from ${JSON.stringify(new URL('../src/media/preprocess-queue-store.ts', import.meta.url).href)};
      import { createPreprocessService } from ${JSON.stringify(new URL('../src/media/preprocess.ts', import.meta.url).href)};

      const [dir, queueDir, materialId, crashPoint, aiPort] = process.argv.slice(1);
      const workspace = await Workspace.open(dir);
      const materials = MaterialStore.for(workspace);
      const workspaceId = workspaceIdForRoot(dir);
      const queueStore = new PreprocessQueueStore({ dir: queueDir });

      const dieNow = (tag) => {
        process.stdout.write('CRASH_AT:' + tag + '\\n');
        process.kill(process.pid, 'SIGKILL');
      };

      const origSave = queueStore.save.bind(queueStore);
      queueStore.save = async (w, s) => {
        const saved = await origSave(w, s);
        const target = saved.items.find(i => i.mode === 'restart');
        if (crashPoint === 'dispatch_intent' && target?.state === 'running' && target.runId) {
          dieNow('dispatch_intent');
        }
        return saved;
      };

      const origUpdate = materials.updateManifest.bind(materials);
      materials.updateManifest = async (id, mutator) => {
        const updated = await origUpdate(id, mutator);
        if (crashPoint === 'resetting' && updated.execution?.requestedMode === 'restart' && updated.execution.phase === 'resetting') {
          dieNow('resetting');
        }
        if (crashPoint === 'prepared' && updated.execution?.requestedMode === 'restart' && updated.execution.phase === 'prepared') {
          dieNow('prepared');
        }
        if (crashPoint === 'completed' && updated.execution?.requestedMode === 'restart' && updated.execution.phase === 'completed') {
          dieNow('completed');
        }
        return updated;
      };

      const origClear = materials.clearStage.bind(materials);
      let clearedOnce = false;
      materials.clearStage = async (id, stage, opts) => {
        await origClear(id, stage, opts);
        if (crashPoint === 'cleanup_mid' && !clearedOnce && stage === 'frames') {
          clearedOnce = true;
          dieNow('cleanup_mid');
        }
      };

      const origCommitChunk = materials.commitChunk.bind(materials);
      materials.commitChunk = async (id, chunk, st, opts) => {
        await origCommitChunk(id, chunk, st, opts);
        if (crashPoint === 'first_result' && chunk.n === 0) {
          dieNow('first_result');
        }
      };

      const backend = {
        state: () => ({
          status: 'running',
          features: { aiAvailable: true, aiPreprocess: true, taskKinds: [], chat: false, completion: false, roles: false, presets: false, transcribe: false },
          capabilities: null,
          starts: 1,
          command: 'fake',
        }),
      };
      const learning = {
        singleTurnNoToolsVerified: true,
        availableTaskKinds: () => ['chunk-understanding', 'summarize'],
        taskAvailability: () => ({ 'chunk-understanding': { available: true }, summarize: { available: true } }),
        async task(req) {
          const res = await fetch('http://127.0.0.1:' + aiPort + '/task', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(req),
          });
          return res.json();
        },
      };

      const svc = createPreprocessService({ workspace, workspaceId, materials, backend, learning, queueStore, trusted: true });
      await svc.start(materialId, { mode: 'restart', expectedTranscriptRevision: await materials.transcriptRevision(materialId) });
      await new Promise(() => {});
    `

    try {
      for (const crashPoint of crashPoints) {
        activeCase = crashPoint
        blockInFlight = false

        const base = await mkdtemp(path.join(tmpdir(), `wb-r2-${crashPoint}-`))
        leftovers.push(base)
        const dir = path.join(base, 'workspace')
        const queueDir = path.join(base, 'queues')
        await seedClip(dir, 'a.mp4', '1\n00:00:00,000 --> 00:00:01,000\nsample\n')

        const workspace = await Workspace.open(dir)
        const materials = MaterialStore.for(workspace)
        const id = (await materials.register('a.mp4')).id
        const workspaceId = workspaceIdForRoot(dir)
        const queueStore = new PreprocessQueueStore({ dir: queueDir })
        const makeLearning = (): LearningPort =>
          ({
            singleTurnNoToolsVerified: true,
            availableTaskKinds: () => ['chunk-understanding', 'summarize'],
            taskAvailability: () => ({ 'chunk-understanding': { available: true }, summarize: { available: true } }),
            async task(req: { kind: string; input: unknown }) {
              const res = await fetch(`http://127.0.0.1:${aiPort}/task`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(req),
              })
              return res.json()
            },
          }) as unknown as LearningPort

        // Step 1: Complete old initial run so disk has a full completed old manifest!
        const seedSvc = createPreprocessService({
          workspace,
          workspaceId,
          materials,
          backend: fakeBackend(true),
          learning: makeLearning(),
          queueStore,
          trusted: true,
        })
        const seedDone = waitQueue(seedSvc, q => q.items[0]?.state === 'succeeded')
        await seedSvc.start(id)
        const seedSnap = await seedDone
        const oldItemId = seedSnap.items[0]!.id
        await seedSvc.close()
        workspace.close()
        MaterialStore.release(workspace)

        const aiBeforeCrash = aiLog.filter(e => e.caseName === crashPoint).length

        // Step 2: Spawn REAL child process that submits `restart` and dies with SIGKILL at `crashPoint`!
        blockInFlight = crashPoint === 'inflight_call'
        let arrivedResolve!: () => void
        const arrivedPromise = new Promise<void>(resolve => { arrivedResolve = resolve })
        inFlightArrived = arrivedResolve

        const child = spawn(
          process.execPath,
          ['--conditions=@folio/source', '--input-type=module', '-e', childHelperSource, dir, queueDir, id, crashPoint, String(aiPort)],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        )
        let childOut = ''
        let childErr = ''
        child.stdout.on('data', d => { childOut += String(d) })
        child.stderr.on('data', d => { childErr += String(d) })

        if (crashPoint === 'inflight_call') {
          await arrivedPromise
          child.kill('SIGKILL')
        }

        const exitInfo = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
          child.once('exit', (code, signal) => resolve({ code, signal }))
        })
        expect(exitInfo.signal, `stdout=${childOut} stderr=${childErr}`).toBe('SIGKILL')
        blockInFlight = false

        const aiAtCrash = aiLog.filter(e => e.caseName === crashPoint).length

        // Step 3: Fresh process opens the SAME workspace & queueDir and reconciles!
        const wsRec = await Workspace.open(dir)
        const matsRec = MaterialStore.for(wsRec)
        const recSvc = createPreprocessService({
          workspace: wsRec,
          workspaceId,
          materials: matsRec,
          backend: fakeBackend(true),
          learning: makeLearning(),
          queueStore: new PreprocessQueueStore({ dir: queueDir }),
          trusted: true,
        })
        try {
          const recSnap = await recSvc.queueStatus()
          const restartItem = recSnap.items.find(i => i.mode === 'restart')!
          expect(restartItem).toBeDefined()
          expect(restartItem.id).not.toBe(oldItemId)

          // Verify zero automatic AI calls fired during startup recovery!
          expect(aiLog.filter(e => e.caseName === crashPoint).length).toBe(aiAtCrash)

          const manifestOnRecovery = await matsRec.readManifest(id)

          if (crashPoint === 'completed') {
            // Completed manifest for THIS item -> immediately promoted to succeeded with ZERO new AI calls!
            expect(restartItem.state).toBe('succeeded')
            expect(manifestOnRecovery.execution?.itemId).toBe(restartItem.id)
            expect(manifestOnRecovery.execution?.phase).toBe('completed')
            expect(aiLog.filter(e => e.caseName === crashPoint).length).toBe(aiAtCrash)
          } else if (crashPoint === 'inflight_call') {
            // Pending unknown external call -> waits for explicit item confirmation; confirm-recovery does NOT run it!
            expect(recSnap.mode).toBe('recovery-required')
            expect(restartItem.state).toBe('interrupted')
            expect(restartItem.needsConfirmation).toBe(true)
            expect(restartItem.confirmationKind).toBe('unknown_external_call')

            await recSvc.controlQueue({ requestId: `r2-rec-${crashPoint}`, target: { scope: 'queue' }, action: 'confirm-recovery' })
            const afterQueueRec = await recSvc.queueStatus()
            expect(afterQueueRec.items.find(i => i.id === restartItem.id)?.needsConfirmation).toBe(true)
            expect(aiLog.filter(e => e.caseName === crashPoint).length).toBe(aiAtCrash)

            const done = waitQueue(recSvc, q => q.items.find(i => i.id === restartItem.id)?.state === 'succeeded', 20_000, `R2:${crashPoint}:confirm-item`)
            await recSvc.controlQueue({
              requestId: `r2-confirm-${crashPoint}`,
              target: { scope: 'item', itemId: restartItem.id },
              action: 'confirm-item',
            })
            expect((await done).items.find(i => i.id === restartItem.id)?.state).toBe('succeeded')
          } else {
            // dispatch_intent / resetting / cleanup_mid / prepared / first_result:
            // Must enter recovery-required + interrupted (NEVER falsely succeeded from old manifest!).
            expect(recSnap.mode).toBe('recovery-required')
            expect(restartItem.state).toBe('interrupted')
            expect(restartItem.needsConfirmation).toBeUndefined()

            if (crashPoint === 'dispatch_intent') {
              expect(manifestOnRecovery.execution?.itemId).toBe(oldItemId)
            } else if (crashPoint === 'resetting' || crashPoint === 'cleanup_mid') {
              expect(manifestOnRecovery.execution?.itemId).toBe(restartItem.id)
              expect(manifestOnRecovery.execution?.phase).toBe('resetting')
            } else if (crashPoint === 'prepared' || crashPoint === 'first_result') {
              expect(manifestOnRecovery.execution?.itemId).toBe(restartItem.id)
              expect(manifestOnRecovery.execution?.phase).toBe('prepared')
            }

            const chunkCallsBeforeConfirm = aiLog.filter(e => e.caseName === crashPoint && e.kind === 'chunk-understanding').length
            const done = waitQueue(recSvc, q => q.items.find(i => i.id === restartItem.id)?.state === 'succeeded', 20_000, `R2:${crashPoint}:confirm-recovery`)
            await recSvc.controlQueue({ requestId: `r2-rec-${crashPoint}`, target: { scope: 'queue' }, action: 'confirm-recovery' })
            const finished = await done
            expect(finished.items.find(i => i.id === restartItem.id)?.state).toBe('succeeded')

            const finalManifest = await matsRec.readManifest(id)
            expect(finalManifest.execution?.itemId).toBe(restartItem.id)
            expect(finalManifest.execution?.phase).toBe('completed')

            if (crashPoint === 'first_result') {
              // Chunk 0 was already committed during the crashed run — recovery MUST reuse it (ZERO repeat chunk calls!).
              const chunkCallsAfterFinish = aiLog.filter(e => e.caseName === crashPoint && e.kind === 'chunk-understanding').length
              expect(chunkCallsAfterFinish).toBe(chunkCallsBeforeConfirm)
              expect(chunkCallsAfterFinish - 1).toBe(1) // 1 from seed + 1 from restart (never 2 from restart!)
            } else {
              // Exactly 1 chunk-understanding call for the new restart round (after seed's 1 call).
              const totalNewAi = aiLog.filter(e => e.caseName === crashPoint).length - aiBeforeCrash
              expect(totalNewAi).toBe(2) // 1 chunk-understanding + 1 summarize
            }
          }
        } finally {
          await recSvc.close()
          wsRec.close()
          MaterialStore.release(wsRec)
        }
      }
    } finally {
      aiServer.close()
    }
  }, 120_000)

  it('E3: checkpoint archive failure preserves original checkpoint bytes & manifest ref with 0 new ASR calls; retrying archive runs 1 new ASR', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-e3-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    const queueDir = path.join(base, 'queues')
    await seedClip(dir, 'a.mp4') // no sidecar -> uses ASR

    const asrCalls: string[] = []
    const makeDeferred = () => {
      let resolve!: () => void
      const promise = new Promise<void>(r => { resolve = r })
      return { promise, resolve }
    }
    const gate = makeDeferred()
    const entered = makeDeferred()

    const asrServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c as Buffer))
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        const lang = /name="language"\r\n\r\n([^\r\n]+)/.exec(body)?.[1] ?? ''
        asrCalls.push(lang)
        entered.resolve()
        void gate.promise.then(() => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ language: lang || 'en', segments: [{ start: 0, end: 1, text: `asr-${lang}` }] }))
        })
      })
    })
    await new Promise<void>(resolve => asrServer.listen(0, '127.0.0.1', resolve))
    const asrPort = (asrServer.address() as { port: number }).port

    const workspace = await Workspace.open(dir)
    const materials = MaterialStore.for(workspace)
    const id = (await materials.register('a.mp4')).id
    const workspaceId = workspaceIdForRoot(dir)
    const queueStore = new PreprocessQueueStore({ dir: queueDir })
    let language = 'en'

    const svc = createPreprocessService({
      workspace,
      workspaceId,
      materials,
      backend: fakeBackend(false),
      queueStore,
      trusted: true,
      getAsrConfig: async () => ({ baseUrl: `http://127.0.0.1:${asrPort}`, apiKey: 'synthetic', model: 'whisper-1', language }),
    })

    const cpPath = path.join(dir, '.folio', 'materials', id, 'transcript.asr-checkpoint.json')
    try {
      const created = await svc.createBatch({ requestId: 'e3-add', materialIds: [id], correctSubtitles: true })
      const itemId = created.receipts[0]!.itemId!
      await entered.promise

      // Pause safely after English ASR checkpoint is saved.
      const paused = waitQueue(svc, q => q.mode === 'paused' && q.activeItemId === undefined)
      const pauseReq = svc.controlQueue({ requestId: 'e3-pause', target: { scope: 'queue' }, action: 'pause' })
      gate.resolve()
      await pauseReq
      await paused
      expect(asrCalls).toEqual(['en'])

      const originalCpBytes = await readFile(cpPath)
      const manifestWithCp = await materials.readManifest(id)
      expect(manifestWithCp.subtitlesCheckpoint?.opId).toBeTruthy()
      const origOpId = manifestWithCp.subtitlesCheckpoint!.opId!

      // Switch language to `zh` -> resume hits `asr_config_changed`.
      language = 'zh'
      const hitChanged = waitQueue(svc, q => q.items[0]?.confirmationKind === 'asr_config_changed')
      await svc.controlQueue({ requestId: 'e3-resume-zh', target: { scope: 'queue' }, action: 'resume' })
      const changedSnap = await hitChanged
      expect(asrCalls).toEqual(['en'])

      // Confirm language change while injecting ENOSPC into archiveSubtitlesCheckpoint!
      const origArchive = materials.archiveSubtitlesCheckpoint.bind(materials)
      materials.archiveSubtitlesCheckpoint = async () => {
        throw new Error('ENOSPC: archive copy failed')
      }
      const hitArchiveFail = waitQueue(svc, q => q.items[0]?.confirmationKind === 'checkpoint_archive_failed')
      await svc.controlQueue({
        requestId: 'e3-confirm-fail',
        target: { scope: 'item', itemId },
        action: 'confirm-item',
        confirmationContext: {
          kind: 'asr_config_changed',
          asrConfigSignature: changedSnap.items[0]?.confirmationTarget?.asrConfigSignature,
        },
      })
      const archiveFailSnap = await hitArchiveFail

      // Original checkpoint bytes & manifest reference MUST be intact, and new ASR calls MUST be 0!
      expect(archiveFailSnap.items[0]?.state).toBe('interrupted')
      expect(archiveFailSnap.items[0]?.needsConfirmation).toBe(true)
      expect(await readFile(cpPath)).toEqual(originalCpBytes)
      expect((await materials.readManifest(id)).subtitlesCheckpoint?.opId).toBe(origOpId)
      expect(asrCalls).toEqual(['en'])

      // Restore archiving and retry -> verifiable opId archive created, active path cleaned, Chinese ASR runs ONCE!
      materials.archiveSubtitlesCheckpoint = origArchive
      const done = waitQueue(svc, q => q.items[0]?.state === 'succeeded')
      await svc.controlQueue({
        requestId: 'e3-retry-archive',
        target: { scope: 'item', itemId },
        action: 'confirm-item',
        confirmationContext: {
          kind: 'checkpoint_archive_failed',
          asrConfigSignature: archiveFailSnap.items[0]?.confirmationTarget?.asrConfigSignature,
        },
      })
      expect((await done).items[0]?.state).toBe('succeeded')
      expect(asrCalls).toEqual(['en', 'zh'])
      expect((await materials.readTranscript(id)).segments[0]?.text).toBe('asr-zh')

      // Verify opId-named archive copy exists on disk with exact original bytes and is referenced in manifest!
      const matFiles = await readdir(path.join(dir, '.folio', 'materials', id))
      const archiveFile = matFiles.find(name => name.includes(origOpId) && name.startsWith('transcript.asr-checkpoint.archived-'))
      expect(archiveFile).toBeTruthy()
      expect(await readFile(path.join(dir, '.folio', 'materials', id, archiveFile!))).toEqual(originalCpBytes)
      const finalManifest = await materials.readManifest(id)
      expect(finalManifest.archivedSubtitlesCheckpoints?.some(entry => entry.opId === origOpId)).toBe(true)
    } finally {
      gate.resolve()
      await svc.close()
      workspace.close()
      MaterialStore.release(workspace)
      asrServer.close()
    }
  }, 60_000)

  it('M1: migrates v1 queue with user pause, legacy restartApplied, in-flight call, and receipts; protects against migration write failure and unknown v99', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-m1-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    await seedClip(dir, 'v1.mp4', '1\n00:00:00,000 --> 00:00:01,000\nv1\n')
    await seedClip(dir, 'v2.mp4', '1\n00:00:00,000 --> 00:00:01,000\nv2\n')
    await seedClip(dir, 'v3.mp4', '1\n00:00:00,000 --> 00:00:01,000\nv3\n')

    const workspace = await Workspace.open(dir)
    const materials = MaterialStore.for(workspace)
    const m1 = await materials.register('v1.mp4')
    const m2 = await materials.register('v2.mp4')
    const m3 = await materials.register('v3.mp4')
    const workspaceId = workspaceIdForRoot(dir)

    // Complete v1 first so a legacy `restartApplied=true` item exists alongside an old completed manifest!
    const seedQueueDir = path.join(base, 'seed-q')
    const seedSvc = createPreprocessService({
      workspace,
      workspaceId,
      materials,
      backend: fakeBackend(false),
      queueStore: new PreprocessQueueStore({ dir: seedQueueDir }),
      trusted: true,
    })
    const seedDone = waitQueue(seedSvc, q => q.items[0]?.state === 'succeeded')
    await seedSvc.start(m1.id)
    await seedDone
    await seedSvc.close()

    const presetRev = (await new PreprocessQueueStore({ dir: seedQueueDir }).load(workspaceId))
    expect(presetRev.kind).toBe('ok')
    const realPresetRevision = presetRev.kind === 'ok' ? presetRev.data.batches[0]!.presetRevision : 'rev'

    const v1State = {
      version: 1,
      workspaceId,
      revision: 7,
      mode: 'paused',
      pauseReason: 'user',
      nextOrder: 6,
      batches: [
        {
          id: 'batch-v1',
          requestId: 'req-v1-create',
          requestDigest: 'digest-v1',
          title: '旧版批次',
          source: 'batch',
          createdAt: 1000,
          presetId: 'video-default',
          presetRevision: realPresetRevision,
          correctSubtitles: false,
          mode: 'continue',
          acceptedCount: 5,
          skippedCount: 0,
          rejectedCount: 0,
          clearedSucceeded: 2,
          receipts: [{ materialId: m2.id, disposition: 'accepted', itemId: 'item-v1-inflight' }],
        },
        {
          id: 'batch-v1-restart',
          requestId: 'req-v1-restart',
          requestDigest: 'digest-v1-r',
          title: '旧版重做',
          source: 'single',
          createdAt: 1100,
          presetId: 'video-default',
          presetRevision: realPresetRevision,
          correctSubtitles: false,
          mode: 'restart',
          acceptedCount: 1,
          skippedCount: 0,
          rejectedCount: 0,
          receipts: [{ materialId: m1.id, disposition: 'accepted', itemId: 'item-v1-restart' }],
        },
      ],
      items: [
        {
          id: 'item-v1-restart',
          batchId: 'batch-v1-restart',
          materialId: m1.id,
          title: m1.title,
          path: m1.path,
          order: 1,
          state: 'queued',
          userPaused: false,
          attempt: 1,
          mode: 'restart',
          restartApplied: true,
          sourceFingerprint: m1.fingerprint,
          createdAt: 1100,
          updatedAt: 1100,
        },
        {
          id: 'item-v1-inflight',
          batchId: 'batch-v1',
          materialId: m2.id,
          title: m2.title,
          path: m2.path,
          order: 2,
          state: 'running',
          userPaused: false,
          attempt: 1,
          runId: 'old-run-2',
          mode: 'continue',
          sourceFingerprint: m2.fingerprint,
          createdAt: 1000,
          updatedAt: 1000,
          inFlightExternalCall: 'chunk-understanding',
        },
        {
          id: 'item-v1-queued',
          batchId: 'batch-v1',
          materialId: m3.id,
          title: m3.title,
          path: m3.path,
          order: 5,
          state: 'queued',
          userPaused: false,
          attempt: 1,
          mode: 'continue',
          sourceFingerprint: m3.fingerprint,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
      controlReceipts: [
        { requestId: 'ctl-v1-pause', digest: 'd1', revision: 7, affectedItemIds: [], at: 1200 },
      ],
      createReceipts: [
        {
          requestId: 'req-v1-create',
          requestDigest: 'digest-v1',
          batchId: 'batch-v1',
          revision: 6,
          acceptedCount: 5,
          skippedCount: 0,
          rejectedCount: 0,
          receipts: [{ materialId: m2.id, disposition: 'accepted', itemId: 'item-v1-inflight' }],
          at: 1000,
        },
      ],
    }
    const rawV1 = `${JSON.stringify(v1State, null, 2)}\n`

    // Part A: Successful v1 -> v2 migration with backup, preserved receipts/pause/order, and authorization gates!
    {
      const qDir = path.join(base, 'm1-ok')
      await mkdir(qDir, { recursive: true })
      const queueStore = new PreprocessQueueStore({ dir: qDir })
      await writeFile(queueStore.fileFor(workspaceId), rawV1, 'utf8')

      const svc = createPreprocessService({ workspace, workspaceId, materials, backend: fakeBackend(false), queueStore, trusted: true })
      try {
        const snap = await svc.queueStatus()
        expect(snap.migrationBackupPath).toBeTruthy()
        expect(await readFile(snap.migrationBackupPath!, 'utf8')).toBe(rawV1)
        expect(snap.userPaused).toBe(true)

        // Disk file is now v2 with all receipts, clearedSucceeded, and item order preserved!
        const diskV2 = JSON.parse(await readFile(queueStore.fileFor(workspaceId), 'utf8')) as {
          version: number
          userPaused: boolean
          batches: Array<{ id: string; clearedSucceeded?: number }>
          controlReceipts: Array<{ requestId: string }>
          createReceipts: Array<{ requestId: string }>
          items: Array<{ id: string; order: number; state: string; needsConfirmation?: boolean; confirmationKind?: string }>
        }
        expect(diskV2.version).toBe(PREPROCESS_QUEUE_DISK_VERSION)
        expect(diskV2.userPaused).toBe(true)
        expect(diskV2.batches.find(b => b.id === 'batch-v1')?.clearedSucceeded).toBe(2)
        expect(diskV2.controlReceipts.some(r => r.requestId === 'ctl-v1-pause')).toBe(true)
        expect(diskV2.createReceipts.some(r => r.requestId === 'req-v1-create')).toBe(true)

        // Legacy `restartApplied=true` lacking execution evidence MUST NOT auto-wipe or mark succeeded!
        const migratedRestart = snap.items.find(i => i.id === 'item-v1-restart')!
        expect(migratedRestart.order).toBe(1)
        expect(migratedRestart.state).toBe('interrupted')
        expect(migratedRestart.needsConfirmation).toBe(true)
        expect(migratedRestart.confirmationKind).toBe('legacy_migration_authorization')

        // Pending external call preserved & requires confirmation!
        const migratedInflight = snap.items.find(i => i.id === 'item-v1-inflight')!
        expect(migratedInflight.order).toBe(2)
        expect(migratedInflight.state).toBe('interrupted')
        expect(migratedInflight.needsConfirmation).toBe(true)
        expect(migratedInflight.confirmationKind).toBe('unknown_external_call')

        // Queued item order preserved!
        const migratedQueued = snap.items.find(i => i.id === 'item-v1-queued')!
        expect(migratedQueued.order).toBe(5)
        expect(migratedQueued.state).toBe('queued')
      } finally {
        await svc.close()
      }
    }

    // Part B: Migration write failure keeps original v1 file untouched, blocks dispatch, and is NOT treated as corrupt!
    {
      const qDir = path.join(base, 'm1-fail')
      await mkdir(qDir, { recursive: true })
      const queueStore = new PreprocessQueueStore({ dir: qDir })
      await writeFile(queueStore.fileFor(workspaceId), rawV1, 'utf8')
      queueStore.save = async () => {
        throw new Error('ENOSPC: migration save failed')
      }

      const svc = createPreprocessService({ workspace, workspaceId, materials, backend: fakeBackend(false), queueStore, trusted: true })
      try {
        const snap = await svc.queueStatus()
        expect(snap.persistenceError).toContain('ENOSPC')
        expect(snap.corruptBackupPath).toBeUndefined()
        expect(snap.mode).toBe('paused')
        // Original v1 file on disk MUST be completely unchanged!
        expect(await readFile(queueStore.fileFor(workspaceId), 'utf8')).toBe(rawV1)
        // Cannot dismiss as corrupt!
        await expect(
          svc.controlQueue({ requestId: 'm1-no-corrupt', target: { scope: 'queue' }, action: 'dismiss-corrupt' }),
        ).rejects.toThrow()
      } finally {
        await svc.close()
      }
    }

    // Part C: Unknown newer disk version (v99) preserves file, blocks dispatch, refuses dismiss-corrupt!
    {
      const qDir = path.join(base, 'm1-v99')
      await mkdir(qDir, { recursive: true })
      const queueStore = new PreprocessQueueStore({ dir: qDir })
      const v99Raw = `${JSON.stringify({ version: 99, workspaceId, revision: 1, mode: 'running', batches: [], items: [] }, null, 2)}\n`
      await writeFile(queueStore.fileFor(workspaceId), v99Raw, 'utf8')

      const svc = createPreprocessService({ workspace, workspaceId, materials, backend: fakeBackend(false), queueStore, trusted: true })
      try {
        const snap = await svc.queueStatus()
        expect(snap.unsupportedVersion).toEqual({
          found: 99,
          supported: PREPROCESS_QUEUE_DISK_VERSION,
          filePath: queueStore.fileFor(workspaceId),
        })
        expect(snap.corruptBackupPath).toBeUndefined()
        expect(snap.mode).toBe('paused')
        expect(snap.pauseReason).toBe('unsupported_version')
        expect(await readFile(queueStore.fileFor(workspaceId), 'utf8')).toBe(v99Raw)

        await expect(svc.createBatch({ requestId: 'm1-v99-add', materialIds: [m3.id] })).rejects.toThrow(/版本/)
        await expect(
          svc.controlQueue({ requestId: 'm1-v99-dismiss', target: { scope: 'queue' }, action: 'dismiss-corrupt' }),
        ).rejects.toThrow(/更新版本/)
        expect(await readFile(queueStore.fileFor(workspaceId), 'utf8')).toBe(v99Raw)
      } finally {
        await svc.close()
      }
    }

    workspace.close()
    MaterialStore.release(workspace)
  }, 60_000)

  it('S2 extra: clearing a temporary fault (persist_error) restores explicit userPaused intent instead of auto-starting', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-s2-userpause-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    const queueDir = path.join(base, 'queues')
    await seedClip(dir, 'a.mp4', '1\n00:00:00,000 --> 00:00:01,000\nsample\n')

    const workspace = await Workspace.open(dir)
    const materials = MaterialStore.for(workspace)
    const id = (await materials.register('a.mp4')).id
    const workspaceId = workspaceIdForRoot(dir)
    const queueStore = new PreprocessQueueStore({ dir: queueDir })
    const svc = createPreprocessService({ workspace, workspaceId, materials, backend: fakeBackend(false), queueStore, trusted: true })

    try {
      // User explicitly pauses queue, then adds item A (which stays queued while userPaused=true).
      await svc.controlQueue({ requestId: 's2-up-pause', target: { scope: 'queue' }, action: 'pause' })
      await svc.createBatch({ requestId: 's2-up-add', materialIds: [id] })
      const q1 = await svc.queueStatus()
      expect(q1.mode).toBe('paused')
      expect(q1.userPaused).toBe(true)

      // Clear finished history while paused -> MUST NOT clear userPaused!
      await svc.controlQueue({ requestId: 's2-up-clear', target: { scope: 'queue' }, action: 'clear-finished' })
      const q2 = await svc.queueStatus()
      expect(q2.mode).toBe('paused')
      expect(q2.userPaused).toBe(true)
      expect(q2.items[0]?.state).toBe('queued')
    } finally {
      await svc.close()
      workspace.close()
      MaterialStore.release(workspace)
    }
  }, 60_000)

  it('E1 unknown outcome: timeout and ECONNRESET preserve inFlightCall and require explicit item confirm (never auto-retry or bypass via resume/restart/confirm-recovery); distinguishes not-sent & definite rejection', async () => {
    const srt = '1\n00:00:00,000 --> 00:00:01,000\nsample\n'

    // Part A: Unknown outcomes (runner local timeout & ECONNRESET after mock backend produced output).
    for (const scenario of ['timeout', 'econnreset'] as const) {
      const base = await mkdtemp(path.join(tmpdir(), `wb-e1-unk-${scenario}-`))
      leftovers.push(base)
      const dir = path.join(base, 'workspace')
      const queueDir = path.join(base, 'queues')
      await seedClip(dir, 'a.mp4', srt)

      const workspace = await Workspace.open(dir)
      const materials = MaterialStore.for(workspace)
      const id = (await materials.register('a.mp4')).id
      const workspaceId = workspaceIdForRoot(dir)
      const queueStore = new PreprocessQueueStore({ dir: queueDir })

      let chunkCalls = 0
      let summaryCalls = 0
      let injected = false
      const makeLearning = (): LearningPort =>
        ({
          singleTurnNoToolsVerified: true,
          availableTaskKinds: () => ['chunk-understanding', 'summarize'],
          taskAvailability: () => ({ 'chunk-understanding': { available: true }, summarize: { available: true } }),
          async task(req: { kind: string; input: { start?: number } }, signal: AbortSignal) {
            if (req.kind === 'chunk-understanding') {
              chunkCalls += 1
              if (!injected) {
                injected = true
                if (scenario === 'timeout') {
                  return new Promise<never>(() => {
                    signal.addEventListener('abort', () => undefined, { once: true })
                  })
                }
                throw Object.assign(new Error('socket hang up / response lost'), { code: 'ECONNRESET' })
              }
              return {
                output: {
                  keyPoints: [{ text: 'kp', anchor: `folio://m/${id}?t=${req.input.start ?? 0}` }],
                  onScreenText: [],
                  terms: [],
                },
              }
            }
            summaryCalls += 1
            return { output: { outline: [{ title: 'A', start: 0 }], summary: 'sum' } }
          },
        }) as unknown as LearningPort

      const nativeSetTimeout = globalThis.setTimeout
      if (scenario === 'timeout') {
        globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
          if (ms === 120_000 && String(fn).includes('AI 调用超时')) {
            return nativeSetTimeout(fn, 60, ...args)
          }
          return nativeSetTimeout(fn, ms, ...args)
        }) as typeof setTimeout
      }

      const openSvc = () =>
        createPreprocessService({
          workspace,
          workspaceId,
          materials,
          backend: fakeBackend(true),
          learning: makeLearning(),
          queueStore,
          trusted: true,
        })

      let svc = openSvc()
      try {
        const hitUnknown = waitQueue(
          svc,
          q => q.items[0]?.state === 'interrupted' && q.items[0]?.needsConfirmation === true,
          15_000,
          `E1:${scenario}:unknown`,
        )
        await svc.createBatch({ requestId: `e1-add-${scenario}`, materialIds: [id] })
        const snap = await hitUnknown

        // Restore real setTimeout before subsequent calls.
        globalThis.setTimeout = nativeSetTimeout

        expect(chunkCalls).toBe(1)
        expect(summaryCalls).toBe(0)
        expect(snap.items[0]?.confirmationKind).toBe('unknown_external_call')
        expect(snap.items[0]?.needsConfirmation).toBe(true)

        // Disk queue MUST preserve the original inFlightCall opId!
        const loadedBefore = await queueStore.load(workspaceId)
        expect(loadedBefore.kind).toBe('ok')
        const opIdBefore = loadedBefore.kind === 'ok' ? loadedBefore.data.items[0]?.inFlightCall?.opId : undefined
        expect(opIdBefore).toBeTruthy()
        expect(loadedBefore.kind === 'ok' ? loadedBefore.data.items[0]?.inFlightExternalCall : undefined).toBe('chunk-understanding')

        // Global resume MUST NOT bypass item confirmation!
        await svc.controlQueue({ requestId: `e1-resume-${scenario}`, target: { scope: 'queue' }, action: 'resume' })
        expect(chunkCalls).toBe(1)
        expect(summaryCalls).toBe(0)
        expect((await svc.queueStatus()).items[0]?.needsConfirmation).toBe(true)

        // Service restart + global confirm-recovery MUST STILL preserve opId and keep calls at 1 / 0!
        await svc.close()
        svc = openSvc()
        const recSnap = await svc.queueStatus()
        expect(recSnap.mode).toBe('recovery-required')
        expect(recSnap.items[0]?.state).toBe('interrupted')
        expect(recSnap.items[0]?.needsConfirmation).toBe(true)
        expect(recSnap.items[0]?.confirmationKind).toBe('unknown_external_call')

        const loadedAfterRestart = await queueStore.load(workspaceId)
        expect(loadedAfterRestart.kind === 'ok' ? loadedAfterRestart.data.items[0]?.inFlightCall?.opId : undefined).toBe(opIdBefore)

        await svc.controlQueue({ requestId: `e1-conf-rec-${scenario}`, target: { scope: 'queue' }, action: 'confirm-recovery' })
        expect(chunkCalls).toBe(1)
        expect(summaryCalls).toBe(0)
        expect((await svc.queueStatus()).items[0]?.needsConfirmation).toBe(true)

        // Only explicit item-level confirmation for `unknown_external_call` allows retrying and completing!
        const item = (await svc.queueStatus()).items[0]!
        const done = waitQueue(svc, q => q.items[0]?.state === 'succeeded', 15_000, `E1:${scenario}:done`)
        await svc.controlQueue({
          requestId: `e1-conf-item-${scenario}`,
          target: { scope: 'item', itemId: item.id, expectedAttempt: item.attempt },
          action: 'confirm-item',
          confirmationContext: { kind: 'unknown_external_call' },
        })
        expect((await done).items[0]?.state).toBe('succeeded')
        expect(chunkCalls).toBe(2)
        expect(summaryCalls).toBe(1)
      } finally {
        globalThis.setTimeout = nativeSetTimeout
        await svc.close()
        workspace.close()
        MaterialStore.release(workspace)
      }
    }

    // Part B: Proven-not-sent (ECONNREFUSED) and definite rejection (HTTP 429) clear inFlightCall cleanly and do NOT enter unknown_external_call.
    for (const kind of ['econnrefused', 'http429'] as const) {
      const base = await mkdtemp(path.join(tmpdir(), `wb-e1-def-${kind}-`))
      leftovers.push(base)
      const dir = path.join(base, 'workspace')
      const queueDir = path.join(base, 'queues')
      await seedClip(dir, 'a.mp4', srt)

      const workspace = await Workspace.open(dir)
      const materials = MaterialStore.for(workspace)
      const id = (await materials.register('a.mp4')).id
      const workspaceId = workspaceIdForRoot(dir)
      const queueStore = new PreprocessQueueStore({ dir: queueDir })

      let calls = 0
      const learning = {
        singleTurnNoToolsVerified: true,
        availableTaskKinds: () => ['chunk-understanding', 'summarize'],
        taskAvailability: () => ({ 'chunk-understanding': { available: true }, summarize: { available: true } }),
        async task(req: { kind: string; input: { start?: number } }) {
          if (req.kind === 'chunk-understanding') {
            calls += 1
            if (calls === 1 && kind === 'econnrefused') {
              throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9999'), { code: 'ECONNREFUSED' })
            }
            if (kind === 'http429') {
              throw Object.assign(new Error('HTTP 429 rate limit exceeded'), { status: 429 })
            }
            return {
              output: {
                keyPoints: [{ text: 'kp', anchor: `folio://m/${id}?t=${req.input.start ?? 0}` }],
                onScreenText: [],
                terms: [],
              },
            }
          }
          return { output: { outline: [{ title: 'A', start: 0 }], summary: 'sum' } }
        },
      } as unknown as LearningPort

      const svc = createPreprocessService({
        workspace,
        workspaceId,
        materials,
        backend: fakeBackend(true),
        learning,
        queueStore,
        trusted: true,
      })
      try {
        const settled = waitQueue(
          svc,
          q => q.items[0]?.state === 'succeeded' || q.items[0]?.state === 'failed',
          15_000,
          `E1:${kind}:settled`,
        )
        await svc.createBatch({ requestId: `e1-def-add-${kind}`, materialIds: [id] })
        const snap = await settled
        expect(snap.items[0]?.confirmationKind).not.toBe('unknown_external_call')
        expect(snap.items[0]?.needsConfirmation).toBeUndefined()
        if (kind === 'econnrefused') {
          // Proven never sent -> retry succeeds without unknown_external_call confirmation.
          expect(snap.items[0]?.state).toBe('succeeded')
          expect(calls).toBe(2)
        } else {
          // Definite 429 rejection -> fails with quota_error (not unknown_external_call), inFlight cleared.
          expect(snap.items[0]?.state).toBe('failed')
          expect(snap.items[0]?.errorCode).toBe('quota_error')
        }
        const disk = await queueStore.load(workspaceId)
        expect(disk.kind === 'ok' ? disk.data.items[0]?.inFlightCall : undefined).toBeUndefined()
      } finally {
        await svc.close()
        workspace.close()
        MaterialStore.release(workspace)
      }
    }
  }, 90_000)

  it('M1 combined: single legacy v1 item with both restartApplied and inFlightExternalCall requires separate confirmations and survives restart & confirm-recovery', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-m1-combo-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    const queueDir = path.join(base, 'queues')
    await seedClip(dir, 'a.mp4', '1\n00:00:00,000 --> 00:00:01,000\nsample\n')

    const workspace = await Workspace.open(dir)
    const materials = MaterialStore.for(workspace)
    const id = (await materials.register('a.mp4')).id
    const workspaceId = workspaceIdForRoot(dir)
    const queueStore = new PreprocessQueueStore({ dir: queueDir })

    const aiCalls: string[] = []
    const makeLearning = (): LearningPort =>
      ({
        singleTurnNoToolsVerified: true,
        availableTaskKinds: () => ['chunk-understanding', 'summarize'],
        taskAvailability: () => ({ 'chunk-understanding': { available: true }, summarize: { available: true } }),
        async task(req: { kind: string; input: { start?: number } }) {
          aiCalls.push(req.kind)
          if (req.kind === 'chunk-understanding') {
            return {
              output: {
                keyPoints: [{ text: 'kp', anchor: `folio://m/${id}?t=${req.input.start ?? 0}` }],
                onScreenText: [],
                terms: [],
              },
            }
          }
          return { output: { outline: [{ title: 'A', start: 0 }], summary: 'sum' } }
        },
      }) as unknown as LearningPort

    const openSvc = () =>
      createPreprocessService({
        workspace,
        workspaceId,
        materials,
        backend: fakeBackend(true),
        learning: makeLearning(),
        queueStore,
        trusted: true,
      })

    // Seed a realistic v1 queue item that has BOTH `restartApplied: true` (no acceptedTranscriptRevision)
    // AND `inFlightExternalCall: 'chunk-understanding'`.
    let svc = openSvc()
    await svc.controlQueue({ requestId: 'm1c-pause', target: { scope: 'queue' }, action: 'pause' })
    await svc.start(id, { mode: 'restart', expectedTranscriptRevision: await materials.transcriptRevision(id) })
    await svc.close()

    const qFile = queueStore.fileFor(workspaceId)
    const raw = JSON.parse(await readFile(qFile, 'utf8')) as {
      version: number
      mode: string
      userPaused?: boolean
      userPauseReason?: string
      pauseReason?: string
      items: Array<Record<string, unknown>>
    }
    raw.version = 1
    raw.mode = 'running'
    delete raw.userPaused
    delete raw.userPauseReason
    delete raw.pauseReason
    delete raw.items[0]!['acceptedTranscriptRevision']
    Object.assign(raw.items[0]!, {
      state: 'running',
      restartApplied: true,
      runId: 'legacy-run',
      inFlightExternalCall: 'chunk-understanding',
    })
    await writeFile(qFile, JSON.stringify(raw, null, 2), 'utf8')

    // Also inject temporary EIO on the FIRST startup so we test a 3-layer confirmation chain on ONE item:
    // read_error -> legacy_migration_authorization -> unknown_external_call!
    const origGet = materials.get.bind(materials)
    let failGet = true
    materials.get = async matId => {
      if (failGet) throw new Error('EIO: temporary read error')
      return origGet(matId)
    }

    svc = openSvc()
    try {
      // Layer 1: read_error surfaced FIRST while preserving both legacyMigrationNeedsConfirm and inFlightExternalCall!
      const qReadErr = await svc.queueStatus()
      expect(qReadErr.mode).toBe('recovery-required')
      expect(qReadErr.items[0]?.state).toBe('interrupted')
      expect(qReadErr.items[0]?.confirmationKind).toBe('read_error')
      expect(aiCalls).toEqual([])

      // Restore storage & confirm `read_error` -> MUST transition to `legacy_migration_authorization`, NOT queued!
      failGet = false
      const item1 = qReadErr.items[0]!
      const afterReadConfirm = await svc.controlQueue({
        requestId: 'm1c-confirm-read',
        target: { scope: 'item', itemId: item1.id, expectedAttempt: item1.attempt },
        action: 'confirm-item',
        confirmationContext: { kind: 'read_error' },
      })
      expect(afterReadConfirm.queue.items[0]?.state).toBe('interrupted')
      expect(afterReadConfirm.queue.items[0]?.needsConfirmation).toBe(true)
      expect(afterReadConfirm.queue.items[0]?.confirmationKind).toBe('legacy_migration_authorization')
      expect(aiCalls).toEqual([])

      // Layer 2: confirm ONLY `legacy_migration_authorization` -> MUST preserve `inFlightExternalCall` and transition to `unknown_external_call`!
      const item2 = afterReadConfirm.queue.items[0]!
      const liveRev = await materials.transcriptRevision(id)
      const afterLegacyConfirm = await svc.controlQueue({
        requestId: 'm1c-confirm-legacy',
        target: { scope: 'item', itemId: item2.id, expectedAttempt: item2.attempt },
        action: 'confirm-item',
        confirmationContext: { kind: 'legacy_migration_authorization', transcriptRevision: liveRev },
      })
      expect(afterLegacyConfirm.queue.items[0]?.state).toBe('interrupted')
      expect(afterLegacyConfirm.queue.items[0]?.needsConfirmation).toBe(true)
      expect(afterLegacyConfirm.queue.items[0]?.confirmationKind).toBe('unknown_external_call')
      const diskAfterLegacy = await queueStore.load(workspaceId)
      expect(diskAfterLegacy.kind === 'ok' ? diskAfterLegacy.data.items[0]?.inFlightExternalCall : undefined).toBe('chunk-understanding')
      expect(aiCalls).toEqual([])

      // Restart the service after confirming legacy subtitle authorization -> `unknown_external_call` MUST still survive!
      await svc.close()
      svc = openSvc()
      const afterRestart = await svc.queueStatus()
      expect(afterRestart.mode).toBe('recovery-required')
      expect(afterRestart.items[0]?.state).toBe('interrupted')
      expect(afterRestart.items[0]?.needsConfirmation).toBe(true)
      expect(afterRestart.items[0]?.confirmationKind).toBe('unknown_external_call')
      const diskAfterRestart = await queueStore.load(workspaceId)
      expect(diskAfterRestart.kind === 'ok' ? diskAfterRestart.data.items[0]?.inFlightExternalCall : undefined).toBe('chunk-understanding')
      expect(aiCalls).toEqual([])

      // Global `confirm-recovery` MUST NOT run the item while `unknown_external_call` is unconfirmed!
      await svc.controlQueue({ requestId: 'm1c-confirm-recovery', target: { scope: 'queue' }, action: 'confirm-recovery' })
      expect((await svc.queueStatus()).items[0]?.needsConfirmation).toBe(true)
      expect(aiCalls).toEqual([])

      // Layer 3: explicitly confirm `unknown_external_call` -> now item queues and completes!
      const item3 = (await svc.queueStatus()).items[0]!
      const done = waitQueue(svc, q => q.items[0]?.state === 'succeeded', 15_000, 'M1:combo:done')
      await svc.controlQueue({
        requestId: 'm1c-confirm-unknown',
        target: { scope: 'item', itemId: item3.id, expectedAttempt: item3.attempt },
        action: 'confirm-item',
        confirmationContext: { kind: 'unknown_external_call' },
      })
      expect((await done).items[0]?.state).toBe('succeeded')
      expect(aiCalls).toEqual(['chunk-understanding', 'summarize'])
    } finally {
      materials.get = origGet
      await svc.close()
      workspace.close()
      MaterialStore.release(workspace)
    }
  }, 60_000)

  it('U2 gateway authorization: restart overwriting existing transcript rejects missing version and stale version without reset, and succeeds once with current version', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-u2-gw-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    await seedClip(dir, 'a.mp4', '1\n00:00:00,000 --> 00:00:01,000\nsample\n')

    const server = await startTestServer({ dir })
    servers.push(server)
    const client = await server.connect()
    await client.waitFor(isType('hello'))

    const id = (await client.call('materials/register', { path: 'a.mp4' })).material.id
    await client.call('preprocess/start', { materialId: id, mode: 'continue' })
    await client.waitFor(
      m => m.type === 'preprocess/queue/changed' && m.queue.items.at(-1)?.state === 'succeeded',
      { timeoutMs: 20_000 },
    )

    const before = await client.call('materials/transcript', { id })
    const oldRev = before.revision
    const manifestBefore = (await client.call('materials/get', { id })).manifest!

    await client.call('materials/transcript/edit', {
      id,
      revision: oldRev,
      edits: [{ n: 0, text: 'manual while dialog open' }],
    })
    const edited = await client.call('materials/transcript', { id })
    expect(edited.segments[0]?.text).toBe('manual while dialog open')
    expect(edited.revision).not.toBe(oldRev)

    // Case 1: Missing `expectedTranscriptRevision` on destructive restart -> MUST be rejected with conflict, NO reset, manual subtitle & backup intact!
    const missingVer = await client.request('preprocess/start', { materialId: id, mode: 'restart' })
    expect(missingVer.ok).toBe(false)
    if (!missingVer.ok) expect(missingVer.error.code).toBe('conflict')
    expect((await client.call('materials/transcript', { id })).segments[0]?.text).toBe('manual while dialog open')
    expect((await client.call('materials/get', { id })).manifest?.execution?.itemId).toBe(manifestBefore.execution?.itemId)
    expect((await client.call('preprocess/queue/status', {})).queue.items).toHaveLength(1)

    // Case 2: Stale `expectedTranscriptRevision` -> MUST be rejected with conflict, NO reset, manual subtitle & backup intact!
    const staleVer = await client.request('preprocess/start', {
      materialId: id,
      mode: 'restart',
      expectedTranscriptRevision: oldRev,
    })
    expect(staleVer.ok).toBe(false)
    if (!staleVer.ok) expect(staleVer.error.code).toBe('conflict')
    expect((await client.call('materials/transcript', { id })).segments[0]?.text).toBe('manual while dialog open')
    expect((await client.call('materials/get', { id })).manifest?.execution?.itemId).toBe(manifestBefore.execution?.itemId)
    expect((await client.call('preprocess/queue/status', {})).queue.items).toHaveLength(1)

    // Case 3: Matching current `expectedTranscriptRevision` -> accepted and executes restart ONCE!
    const okStart = await client.call('preprocess/start', {
      materialId: id,
      mode: 'restart',
      expectedTranscriptRevision: edited.revision,
    })
    expect(['queued', 'running', 'done']).toContain(okStart.status.phase)
    await client.waitFor(
      m => m.type === 'preprocess/queue/changed' && m.queue.items.length === 2 && m.queue.items[1]?.state === 'succeeded',
      { timeoutMs: 20_000 },
    )
    const afterRestart = await client.call('materials/transcript', { id })
    expect(afterRestart.segments[0]?.text).toBe('sample')
    const manifestAfter = (await client.call('materials/get', { id })).manifest!
    expect(manifestAfter.execution?.itemId).not.toBe(manifestBefore.execution?.itemId)
    expect(manifestAfter.execution?.phase).toBe('completed')

    await client.close()
  }, 60_000)
})
