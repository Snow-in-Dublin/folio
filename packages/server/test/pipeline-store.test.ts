import { execFile } from 'node:child_process'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { materialPath } from '@folio/shared'
import { PipelineConflictError, PipelineRunner } from '@folio/pipeline'
import type { PipelineStore } from '@folio/pipeline'
import { MaterialStore } from '../src/media/materials.ts'
import { Workspace } from '../src/workspace/workspace.ts'

/** MaterialStore is a PipelineStore. The extra `framePath` is not on the store; the runner takes `frameDir`. */
function asPipelineStore(store: MaterialStore): PipelineStore {
  return store
}

describe('MaterialStore as PipelineStore', () => {
  let base: string
  let store: MaterialStore

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'wb-pstore-'))
    const ws = await Workspace.open(base)
    store = new MaterialStore(ws)
    const video = path.join(base, 'clip.mp4')
    await new Promise<void>((resolve, reject) => {
      execFile('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=32x32:rate=5:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', video], { timeout: 30_000 }, error => (error === null ? resolve() : reject(error)))
    })
    await writeFile(path.join(base, 'clip.srt'), '1\n00:00:00,000 --> 00:00:01,000\n你好。\n')
    await store.register('clip.mp4')
  }, 40_000)

  afterAll(async () => {
    await rm(base, { recursive: true, force: true })
  })

  it('runs probe and subtitles through the real store', async () => {
    const pipeline = asPipelineStore(store)
    const runner = new PipelineRunner(pipeline, {
      ai: {
        async chunkUnderstanding(input) {
          return { keyPoints: [{ text: 'a', anchor: `folio://m/${input.materialId}?t=0` }], onScreenText: [], terms: [] }
        },
        async summarize() {
          return { outline: [{ title: 't', start: 0 }], summary: 's' }
        },
      },
      listDir: async relative => {
        if (path.isAbsolute(relative)) throw new Error(`absolute ${relative}`)
        return readdir(base)
      },
      statSidecar: async relative => {
        const { stat } = await import('node:fs/promises')
        const info = await stat(path.join(base, relative))
        return { size: info.size, mtimeMs: info.mtimeMs }
      },
      readSubtitleFile: async file => {
        if (path.isAbsolute(file)) throw new Error(`absolute ${file}`)
        return (await import('node:fs/promises')).readFile(path.join(base, file), 'utf8')
      },
      frameDir: async id => path.join(base, materialPath(id, 'frames')),
      heartbeatIntervalMs: 60_000,
      backoff: async () => undefined,
    })
    const summary = await runner.start('clip', {
      id: 'video-default',
      params: { intervalSec: 1, chunkTargetSec: 12, chunkMinSec: 10, chunkMaxSec: 20, maxAttempts: 1 },
      prompts: { chunkUnderstanding: '理解', summarize: '汇总' },
    })
    expect(summary.outcome).toBe('done')
    const manifest = await store.readManifest('clip')
    expect(manifest.stages.probe?.status).toBe('done')
    expect(manifest.probe?.video?.codec).toBeTruthy()
    const transcript = await store.readTranscript('clip')
    expect(transcript.segments[0]?.text).toContain('你好')
    expect(await store.readSummary('clip')).toBe('s')
    await runner.close()
  }, 60_000)

  it('takes over a frames stage whose heartbeat expired an hour ago', async () => {
    const own = await mkdtemp(path.join(tmpdir(), 'wb-takeover-'))
    try {
    const ownStore = new MaterialStore(await Workspace.open(own))
    const video = path.join(own, 'clip.mp4')
    await new Promise<void>((resolve, reject) => {
      execFile('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=32x32:r=5:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', video], { timeout: 30_000 }, error => (error === null ? resolve() : reject(error)))
    })
    await ownStore.register('clip.mp4')
    const stale = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    await ownStore.updateManifest('clip', manifest => {
      manifest.probe = { durationSec: 2, durationSource: 'format', container: 'mp4', video: { codec: 'h264', width: 32, height: 32 }, subtitles: [] }
      manifest.stages.probe = { status: 'done', attempts: 1 }
      manifest.stages.subtitles = { status: 'skipped', attempts: 1 }
      manifest.stages.frames = { status: 'running', attempts: 1, runId: 'dead', heartbeatAt: stale }
    })
    const runner = new PipelineRunner(asPipelineStore(ownStore), {
      ai: {
        async chunkUnderstanding(input) {
          return { keyPoints: [{ text: 'a', anchor: `folio://m/${input.materialId}?t=0` }], onScreenText: [], terms: [] }
        },
        async summarize() { return { outline: [], summary: 's' } },
      },
      listDir: async relative => {
        if (path.isAbsolute(relative)) throw new Error(`absolute ${relative}`)
        return readdir(own)
      },
      readSubtitleFile: async file => {
        if (path.isAbsolute(file)) throw new Error(`absolute ${file}`)
        return (await import('node:fs/promises')).readFile(path.join(own, file), 'utf8')
      },
      frameDir: async id => path.join(own, materialPath(id, 'frames')),
      heartbeatIntervalMs: 60_000,
      backoff: async () => undefined,
    })
    const summary = await runner.start('clip', {
      id: 'video-default',
      params: { intervalSec: 1, chunkTargetSec: 12, chunkMinSec: 10, chunkMaxSec: 20, maxAttempts: 1 },
      prompts: { chunkUnderstanding: '理解', summarize: '汇总' },
    })
    expect(summary.outcome).toBe('done')
    await runner.close()

    await ownStore.updateManifest('clip', manifest => {
      manifest.stages.frames = { status: 'running', attempts: 1, runId: 'live', heartbeatAt: new Date().toISOString() }
    })
    const blocked = new PipelineRunner(asPipelineStore(ownStore), {
      ai: {
        async chunkUnderstanding() { return { keyPoints: [], onScreenText: [], terms: [] } },
        async summarize() { return { outline: [], summary: '' } },
      },
      listDir: async relative => {
        if (path.isAbsolute(relative)) throw new Error(`absolute ${relative}`)
        return readdir(own)
      },
      readSubtitleFile: async file => {
        if (path.isAbsolute(file)) throw new Error(`absolute ${file}`)
        return (await import('node:fs/promises')).readFile(path.join(own, file), 'utf8')
      },
      frameDir: async id => path.join(own, materialPath(id, 'frames')),
      heartbeatIntervalMs: 60_000,
    })
    await expect(blocked.start('clip', {
      id: 'video-default', params: { intervalSec: 1 }, prompts: { chunkUnderstanding: '', summarize: '' },
    })).rejects.toBeInstanceOf(PipelineConflictError)
    await blocked.close()
    } finally {
      await rm(own, { recursive: true, force: true })
    }
  }, 60_000)
})
