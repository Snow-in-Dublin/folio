import { execFile } from 'node:child_process'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChunkUnderstandingInput } from '../src/types.ts'
import { PipelineConflictError, PipelineRunner } from '../src/runner.ts'
import { DEFAULT_PIPELINE_PRESET } from '../src/preset.ts'
import type { PipelinePreset } from '../src/types.ts'
import { MemoryStore } from './memory-store.ts'

const dirs: string[] = []

async function makeVideo(): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'wb-pipe-'))
  dirs.push(dir)
  const file = path.join(dir, 'clip.mp4')
  // 24 s so chunkMinSec 10 still yields two windows. The second half is a frozen frame.
  await new Promise<void>((resolve, reject) => {
    execFile('ffmpeg', [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=8:duration=12',
      '-f', 'lavfi', '-i', 'color=c=gray:s=64x64:r=8:d=12',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=24',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
      '-map', '[v]', '-map', '2:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file,
    ], { timeout: 40_000 }, error => (error === null ? resolve() : reject(error)))
  })
  const srt = [
    '1', '00:00:00,000 --> 00:00:01,500', '第一句。', '',
    '2', '00:00:12,500 --> 00:00:14,000', '第二句。', '',
  ].join('\n')
  await writeFile(path.join(dir, 'clip.srt'), srt)
  return { dir, file }
}

function preset(overrides?: Partial<PipelinePreset['params']>, prompts?: Partial<PipelinePreset['prompts']>): PipelinePreset {
  return {
    ...DEFAULT_PIPELINE_PRESET,
    params: { ...DEFAULT_PIPELINE_PRESET.params, intervalSec: 1, chunkTargetSec: 12, chunkMinSec: 10, chunkMaxSec: 20, ...overrides },
    prompts: { ...DEFAULT_PIPELINE_PRESET.prompts, ...prompts },
  }
}

function fakeAi(seen: ChunkUnderstandingInput[], fail: (input: ChunkUnderstandingInput, attempt: number) => boolean) {
  const attempts = new Map<number, number>()
  return {
    attempts,
    tasks: {
      async chunkUnderstanding(input: ChunkUnderstandingInput) {
        const n = (attempts.get(input.n) ?? 0) + 1
        attempts.set(input.n, n)
        seen.push(input)
        if (fail(input, n)) throw new Error(`boom ${input.n}`)
        return {
          keyPoints: [{ text: `要点 ${input.n}`, anchor: `folio://m/${input.materialId}?t=${input.start}` }, { text: '坏锚点', anchor: 'folio://m/other?t=1' }],
          onScreenText: ['板书'],
          terms: ['术语'],
        }
      },
      async summarize() {
        return { outline: [{ title: '全片', start: 0 }], summary: '总结正文' }
      },
    },
  }
}

function runner(store: MemoryStore, ai: ReturnType<typeof fakeAi>, file: string) {
  return new PipelineRunner(store, {
    ai: ai.tasks,
    listDir: async relative => {
      if (path.isAbsolute(relative)) throw new Error(`listDir got an absolute path: ${relative}`)
      return readdir(path.dirname(file))
    },
    statSidecar: async relative => {
      if (path.isAbsolute(relative)) throw new Error(`stat got an absolute path: ${relative}`)
      const { stat } = await import('node:fs/promises')
      const info = await stat(path.join(path.dirname(file), path.basename(relative)))
      return { size: info.size, mtimeMs: info.mtimeMs }
    },
    readSubtitleFile: async name => {
      if (path.isAbsolute(name)) throw new Error(`readSubtitleFile got an absolute path: ${name}`)
      const { readFile } = await import('node:fs/promises')
      return readFile(path.join(path.dirname(file), path.basename(name)), 'utf8')
    },
    frameDir: async () => path.join(path.dirname(file), 'frames'),
    heartbeatIntervalMs: 60_000,
    backoff: async () => undefined,
  })
}

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

describe('pipeline integration', () => {
  it('runs every stage and drops a near-duplicate frame', async () => {
    const { file } = await makeVideo()
    const store = new MemoryStore()
    store.source = file
    const seen: ChunkUnderstandingInput[] = []
    const ai = fakeAi(seen, () => false)
    const run = runner(store, ai, file)
    const summary = await run.start('clip', preset())
    if (summary.outcome !== 'done') throw new Error(`${summary.failedStage}: ${summary.error}`)
    expect(summary.outcome).toBe('done')
    const manifest = await store.readManifest()
    for (const stage of ['probe', 'subtitles', 'frames', 'chunks', 'understanding', 'summary'] as const) {
      expect(manifest.stages[stage]?.status, stage).toBe('done')
    }
    expect(manifest.stages.index?.status).toBe('skipped')
    expect(store.transcript?.segments.length).toBeGreaterThan(0)
    expect(manifest.artifacts?.subtitleFiles?.[0]).toMatch(/clip\.srt$/)
    const dropped = store.framesIndex?.frames.filter(frame => !frame.keep) ?? []
    expect(dropped.length).toBeGreaterThan(0)
    for (const frame of dropped) expect(store.frames.has(frame.file)).toBe(false)
    expect(store.chunks.size).toBe(manifest.chunks.length)
    expect(store.outline?.outline[0]?.title).toBe('全片')
    expect(store.summary).toBe('总结正文')
    const first = seen[0]
    expect(first?.transcript).toContain('[0:00] 第一句。')
    expect(first?.frames.length).toBeGreaterThan(0)
    for (const frame of first?.frames ?? []) {
      expect(store.frames.has(path.basename(frame.path)), frame.path).toBe(true)
    }
    const chunk = await store.readChunk('clip', 0)
    expect(chunk.keyPoints.map(point => point.anchor)).toEqual([expect.stringContaining('folio://m/clip')])
    await run.close()
  }, 60_000)

  it('retries a chunk inside a run, then a later start redoes every segment', async () => {
    const { file } = await makeVideo()
    const store = new MemoryStore()
    store.source = file
    const seen: ChunkUnderstandingInput[] = []
    const ai = fakeAi(seen, (input, attempt) => input.n === 1 && attempt === 1)
    const run = runner(store, ai, file)
    await run.start('clip', preset())
    expect(ai.attempts.get(1)).toBe(2)
    const manifest = await store.readManifest()
    expect(manifest.chunks.find(chunk => chunk.n === 1)?.attempts).toBe(2)
    expect(manifest.stages.understanding?.status).toBe('done')

    const always = fakeAi([], (input) => input.n === 1)
    const failing = runner(store, always, file)
    store.manifest = await store.readManifest()
    const chunk = store.manifest.chunks.find(row => row.n === 1)
    if (chunk !== undefined) {
      chunk.status = 'failed'
      chunk.error = 'boom'
      chunk.inputHash = (await store.readManifest()).chunks.find(row => row.n === 1)?.inputHash
    }
    store.manifest.stages.understanding = { status: 'failed', attempts: 1, error: 'boom' }
    store.manifest.stages.summary = { status: 'pending', attempts: 0 }
    store.manifest.stages.index = { status: 'pending', attempts: 0 }
    const frameCount = store.frames.size
    const again = await failing.start('clip', preset({ maxAttempts: 1 }))
    expect(again.outcome).toBe('failed')
    // The next start redoes every segment, including ones that already succeeded.
    expect(always.attempts.get(0)).toBe(1)
    expect(always.attempts.get(1)).toBe(1)
    expect((await store.readManifest()).stages.probe?.status).toBe('done')
    expect(store.frames.size).toBe(frameCount)
    await run.close()
    await failing.close()
  }, 60_000)

  it('after a failed segment, cancel then start redoes understanding from the first window', async () => {
    const { file } = await makeVideo()
    const store = new MemoryStore()
    store.source = file
    const first = runner(store, fakeAi([], () => false), file)
    await first.start('clip', preset())
    await first.close()
    store.manifest = await store.readManifest()
    const failed = store.manifest.chunks.find(row => row.n === 1)
    if (failed === undefined) throw new Error('expected a second chunk')
    failed.status = 'failed'
    failed.attempts = 3
    failed.error = 'boom'
    store.manifest.stages.understanding = { status: 'cancelled', attempts: 1, cancelRequested: true }
    const seen: number[] = []
    const second = runner(store, fakeAi([], input => {
      seen.push(input.n)
      return false
    }), file)
    const done = await second.start('clip', preset())
    expect(done.outcome).toBe('done')
    expect(seen[0]).toBe(0)
    expect(seen).toContain(1)
    expect((await store.readManifest()).chunks.every(chunk => chunk.status === 'done')).toBe(true)
    await second.close()
  }, 60_000)

  it('retryExhausted resets a chunk that used up maxAttempts and counts the next run from 1', async () => {
    const { file } = await makeVideo()
    const store = new MemoryStore()
    store.source = file
    const stuck = fakeAi([], input => input.n === 1)
    const first = runner(store, stuck, file)
    const failed = await first.start('clip', preset({ maxAttempts: 2 }))
    expect(failed.outcome).toBe('failed')
    expect((await store.readManifest()).chunks.find(row => row.n === 1)?.attempts).toBe(2)
    await first.close()
    const again = fakeAi([], () => false)
    const second = runner(store, again, file)
    const done = await second.start('clip', preset({ maxAttempts: 2 }), { retryExhausted: true })
    expect(done.outcome).toBe('done')
    const chunk = (await store.readManifest()).chunks.find(row => row.n === 1)
    expect(chunk?.status).toBe('done')
    expect(chunk?.attempts).toBe(1)
    await second.close()
  }, 60_000)

  it('cancels inside a chunk and resumes there', async () => {
    const { file } = await makeVideo()
    const store = new MemoryStore()
    store.source = file
    const calls: number[] = []
    const run: PipelineRunner = new PipelineRunner(store, {
      ai: {
        async chunkUnderstanding(input, signal) {
          calls.push(input.n)
          if (input.n === 1 && calls.filter(n => n === 1).length === 1) {
            await run.cancel('clip')
            await new Promise(resolve => setTimeout(resolve, 20))
            if (signal.aborted) throw new Error('aborted')
          }
          return { keyPoints: [{ text: 'a', anchor: `folio://m/clip?t=${input.start}` }], onScreenText: [], terms: [] }
        },
        async summarize() {
          return { outline: [], summary: 'ok' }
        },
      },
      listDir: async relative => {
        if (path.isAbsolute(relative)) throw new Error(`absolute ${relative}`)
        return readdir(path.dirname(file))
      },
      readSubtitleFile: async name => {
        if (path.isAbsolute(name)) throw new Error(`absolute ${name}`)
        return (await import('node:fs/promises')).readFile(path.join(path.dirname(file), path.basename(name)), 'utf8')
      },
      frameDir: async () => path.join(path.dirname(file), 'frames'),
      heartbeatIntervalMs: 60_000,
      backoff: async () => undefined,
    })
    const summary = await run.start('clip', preset())
    expect(summary.outcome).toBe('cancelled')
    expect((await store.readManifest()).stages.understanding?.status).toBe('cancelled')
    const resumed = runner(store, fakeAi([], () => false), file)
    const second = await resumed.start('clip', preset())
    expect(second.outcome).toBe('done')
    await run.close()
    await resumed.close()
  }, 60_000)

  it('reruns only the summary when that prompt changes, and everything when the fingerprint changes', async () => {
    const { file } = await makeVideo()
    const store = new MemoryStore()
    store.source = file
    const seen: ChunkUnderstandingInput[] = []
    const ai = fakeAi(seen, () => false)
    const run = runner(store, ai, file)
    await run.start('clip', preset())
    const calls = seen.length
    const frameCount = store.frames.size
    seen.length = 0
    await run.start('clip', preset({}, { summarize: '只改汇总' }))
    expect(seen).toHaveLength(0)
    expect(store.frames.size).toBe(frameCount)
    store.fingerprint = 'changed'
    await run.start('clip', preset({}, { summarize: '只改汇总' }))
    expect(seen.length).toBe(calls)
    await run.close()
  }, 90_000)

  it('refuses a manifest another process is still heartbeating', async () => {
    const { file } = await makeVideo()
    const store = new MemoryStore()
    store.source = file
    const run = runner(store, fakeAi([], () => false), file)
    await store.updateManifest('clip', manifest => {
      manifest.sourceFingerprint = 'fp'
      manifest.stages.probe = { status: 'running', attempts: 1, runId: 'other', heartbeatAt: new Date().toISOString() }
    })
    await expect(run.start('clip', preset())).rejects.toBeInstanceOf(PipelineConflictError)
    await run.close()
  })

  it('rejects a preset whose chunkTargetSec is outside its range before any stage', async () => {
    const store = new MemoryStore()
    const run = runner(store, fakeAi([], () => false), 'unused')
    await expect(run.start('clip', preset({ chunkTargetSec: 0 }))).rejects.toThrow(/chunkTargetSec/)
    expect(store.manifest).toBeUndefined()
    await run.close()
  })

  it('finishes even when an event listener throws', async () => {
    const { file } = await makeVideo()
    const store = new MemoryStore()
    store.source = file
    const run = runner(store, fakeAi([], () => false), file)
    run.onEvent(() => { throw new Error('listener') })
    const summary = await run.start('clip', preset())
    expect(summary.outcome).toBe('done')
    await expect(run.close()).resolves.toBeUndefined()
  }, 60_000)

  it('keeps the terminal status after the job ends and never throttles it', async () => {
    const { file } = await makeVideo()
    const store = new MemoryStore()
    store.source = file
    const run = runner(store, fakeAi([], () => false), file)
    const events: string[] = []
    run.onEvent(event => { events.push(event.type) })
    await run.start('clip', preset())
    expect(events).toContain('done')
    expect(run.status().find(item => item.materialId === 'clip')?.phase).toBe('done')
    await run.close()
  }, 60_000)
})
