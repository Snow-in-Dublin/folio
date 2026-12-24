import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { captureFrameWith } from '../src/frame.ts'
import { frameSignature, signatureDistance } from '../src/media.ts'
import { execCommand } from '../src/exec.ts'
import { planChunks } from '../src/chunking.ts'
import { selectChunkFrames } from '../src/frames-plan.ts'
import { hashStage, fillPrompt, resolvedParams, PipelinePresetError, DEFAULT_PIPELINE_PRESET } from '../src/preset.ts'
import type { PipelinePreset } from '../src/types.ts'
import { PipelineRunner } from '../src/runner.ts'
import { MemoryStore } from './memory-store.ts'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

function ffmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', args, { timeout: 40_000 }, error => (error === null ? resolve() : reject(error)))
  })
}

async function banded(dir: string): Promise<string> {
  const file = path.join(dir, 'band.mp4')
  await ffmpeg([
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=10:d=20',
    '-f', 'lavfi', '-i', 'color=c=white:s=64x64:r=10:d=20',
    '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
    '-map', '[v]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file,
  ])
  return file
}

function mean(bytes: Uint8Array): number {
  let sum = 0
  for (const b of bytes) sum += b
  return sum / bytes.length
}

function pngCount(buf: Buffer): number {
  let n = 0
  for (let i = 0; i + 8 <= buf.length; i += 1) {
    if (buf[i] === 0x89 && buf[i + 1] === 0x50 && buf[i + 2] === 0x4e && buf[i + 3] === 0x47) n += 1
  }
  return n
}

describe('capture signature', () => {
  it('returns one PNG of the requested instant, matching frameSignature', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'wb-sig-'))
    dirs.push(dir)
    const file = await banded(dir)
    const white = await captureFrameWith(file, 25, { signature: true })
    const black = await captureFrameWith(file, 5, { signature: true })
    expect(pngCount(white.png)).toBe(1)
    expect(pngCount(black.png)).toBe(1)
    expect(mean(white.signature ?? new Uint8Array())).toBeGreaterThan(247)
    expect(mean(black.signature ?? new Uint8Array())).toBeLessThan(8)
    const again = await frameSignature(white.png)
    expect(signatureDistance(white.signature ?? new Uint8Array(), again)).toBeLessThanOrEqual(2)
    // Exercise the file-backed signature transport used on Windows (where pipe:3 yields EBADF).
    const viaFile = await captureFrameWith(file, 25, { signature: true, signatureTransport: 'file' })
    expect(pngCount(viaFile.png)).toBe(1)
    expect(viaFile.signature?.length).toBe(256)
    expect(signatureDistance(viaFile.signature ?? new Uint8Array(), again)).toBeLessThanOrEqual(2)
    const doubled = Buffer.concat([white.png, white.png])
    await expect(frameSignature(doubled)).rejects.toThrow(/one PNG/)
  }, 40_000)
})

describe('preset hash stability', () => {
  it('hashes explicit defaults the same as omitted defaults and ignores maxAttempts', () => {
    const omitted: PipelinePreset = { id: 'video-default', params: {}, prompts: DEFAULT_PIPELINE_PRESET.prompts }
    const explicit: PipelinePreset = {
      ...DEFAULT_PIPELINE_PRESET,
      params: { ...DEFAULT_PIPELINE_PRESET.params },
    }
    for (const stage of ['probe', 'subtitles', 'frames', 'chunks', 'understanding', 'summary', 'index'] as const) {
      expect(hashStage(explicit, stage)).toBe(hashStage(omitted, stage))
    }
    const more = { ...explicit, params: { ...explicit.params, maxAttempts: 5 } }
    expect(hashStage(more, 'understanding')).toBe(hashStage(explicit, 'understanding'))
    const sources = { ...explicit, subtitleSources: 'abc', transcribe: true }
    expect(hashStage(sources, 'subtitles')).not.toBe(hashStage(explicit, 'subtitles'))
    expect(hashStage({ ...explicit, params: { ...explicit.params, intervalSec: 15 } }, 'subtitles')).toBe(hashStage(explicit, 'subtitles'))
    const indexed = { ...explicit, buildIndex: true }
    expect(hashStage(indexed, 'index')).not.toBe(hashStage(explicit, 'index'))
    expect(resolvedParams(explicit).preferredLanguages).toEqual(['zh', 'zh-Hans', 'zh-CN'])
  })

  it('rejects a tiny chunkMinSec and a non-positive timeout', () => {
    expect(() => resolvedParams({ ...DEFAULT_PIPELINE_PRESET, params: { chunkMinSec: 0.001, chunkTargetSec: 0.001, chunkMaxSec: 1 } })).toThrow(/chunkMinSec/)
    expect(() => planChunks(89 * 60, [], { targetSec: 0.001, minSec: 0.001, maxSec: 1 })).toThrow(/5000/)
    return expect(execCommand('true', [], { timeoutMs: Number.NaN })).rejects.toThrow(/timeoutMs/)
  })
})

describe('fillPrompt', () => {
  it('does not treat $& or $1 as replacement patterns', () => {
    const text = fillPrompt('id={materialId} t={start} {transcriptHint}', {
      materialId: 'a$&b$1{materialId}', start: 1, end: 2, hasTranscript: false,
    })
    expect(text).toContain('a$&b$1{materialId}')
    expect(text).not.toContain('id=id=')
    expect(text).toContain('本片没有字幕')
  })
})

describe('selectChunkFrames edges', () => {
  it('keeps scene frames and the ends when the budget is tight', () => {
    const frames = [0, 1, 2, 3, 4].map(t => ({ t, scene: t === 2 }))
    expect(selectChunkFrames(frames, 0)).toEqual([])
    expect(selectChunkFrames(frames, 2).map(frame => frame.t)).toEqual([0, 2])
    expect(selectChunkFrames([], 3)).toEqual([])
  })
})

describe('close abandons a stuck AI call', () => {
  it('stops the heartbeat and lets the next runner start', async () => {
    const store = new MemoryStore()
    store.source = '/tmp/none.mp4'
    store.manifest = undefined
    let beats = 0
    const orig = store.updateManifest.bind(store)
    store.updateManifest = async (id, mutator) => {
      const next = await orig(id, mutator)
      if (next.stages.probe?.heartbeatAt !== undefined) beats += 1
      return next
    }
    const runner = new PipelineRunner(store, {
      ai: {
        chunkUnderstanding: () => new Promise(() => undefined),
        summarize: () => new Promise(() => undefined),
      },
      listDir: async () => [],
      readSubtitleFile: async () => '',
      frameDir: async () => '/tmp',
      heartbeatIntervalMs: 250,
      media: {
        async probe() { return { format: { duration: '12' }, streams: [{ codec_type: 'video', codec_name: 'h264', width: 8, height: 8, index: 0 }] } },
        async extractFrame() { return { png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]), signature: new Uint8Array(256) } },
        async frameSignature() { return new Uint8Array(256) },
        async extractEmbeddedSubtitle() { return '' },
      },
    })
    const pending = runner.start('clip', { ...DEFAULT_PIPELINE_PRESET, params: { chunkMinSec: 10, chunkTargetSec: 12, chunkMaxSec: 20, intervalSec: 30 } })
    await new Promise(resolve => setTimeout(resolve, 400))
    const before = beats
    await runner.close(300)
    await new Promise(resolve => setTimeout(resolve, 800))
    const after = beats
    await new Promise(resolve => setTimeout(resolve, 800))
    expect(beats).toBe(after)
    expect(after).toBeGreaterThanOrEqual(before)
    expect(runner.status().find(item => item.materialId === 'clip')?.phase).toBe('cancelled')
    const next = new PipelineRunner(store, {
      ai: {
        async chunkUnderstanding(input) { return { keyPoints: [{ text: 'a', anchor: `folio://m/${input.materialId}?t=0` }], onScreenText: [], terms: [] } },
        async summarize() { return { outline: [], summary: 's' } },
      },
      listDir: async () => [],
      readSubtitleFile: async () => '',
      frameDir: async () => '/tmp',
      heartbeatIntervalMs: 60_000,
      media: {
        async probe() { return { format: { duration: '12' }, streams: [{ codec_type: 'video', codec_name: 'h264', width: 8, height: 8, index: 0 }] } },
        async extractFrame() { return { png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]), signature: new Uint8Array(256) } },
        async frameSignature() { return new Uint8Array(256) },
        async extractEmbeddedSubtitle() { return '' },
      },
    })
    const summary = await next.start('clip', DEFAULT_PIPELINE_PRESET)
    expect(summary.outcome === 'done' || summary.outcome === 'failed').toBe(true)
    await next.close()
    await pending
  }, 20_000)
})

describe('frame timeout is retried once', () => {
  it('succeeds when the first extract times out and the second returns a frame', async () => {
    const store = new MemoryStore()
    store.source = '/tmp/none.mp4'
    let calls = 0
    const runner = new PipelineRunner(store, {
      ai: {},
      listDir: async () => [],
      readSubtitleFile: async () => '',
      frameDir: async () => '/tmp',
      heartbeatIntervalMs: 60_000,
      media: {
        async probe() { return { format: { duration: '2' }, streams: [{ codec_type: 'video', codec_name: 'h264', width: 8, height: 8, index: 0 }] } },
        async extractFrame() {
          calls += 1
          if (calls === 1) throw new Error('ffmpeg timed out after 30s')
          return { png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]), signature: new Uint8Array(256) }
        },
        async frameSignature() { return new Uint8Array(256) },
        async extractEmbeddedSubtitle() { return '' },
      },
    })
    const summary = await runner.start('clip', { ...DEFAULT_PIPELINE_PRESET, params: { intervalSec: 30, chunkMinSec: 10, chunkTargetSec: 30, chunkMaxSec: 60 } })
    expect(summary.failedStage === undefined || summary.failedStage !== 'frames').toBe(true)
    expect((await store.readManifest()).stages.frames?.status).toBe('done')
    expect(calls).toBeGreaterThan(1)
    await runner.close()
  }, 20_000)
})

describe('fromStage refuses unfinished upstream', () => {
  it('throws instead of summarizing an empty understanding', async () => {
    const store = new MemoryStore()
    await store.updateManifest('clip', () => undefined)
    const runner = new PipelineRunner(store, {
      ai: {
        async chunkUnderstanding() { return { keyPoints: [], onScreenText: [], terms: [] } },
        async summarize() { return { outline: [], summary: 'empty' } },
      },
      listDir: async () => [],
      readSubtitleFile: async () => '',
      frameDir: async () => '/tmp',
    })
    await expect(runner.start('clip', DEFAULT_PIPELINE_PRESET, { fromStage: 'summary', force: true })).rejects.toBeInstanceOf(PipelinePresetError)
    await runner.close()
  })
})

describe('frame resume', () => {
  it('grabs only the remaining times after a cancel and regrabs when maxWidth changes', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'wb-resume-'))
    dirs.push(dir)
    const file = path.join(dir, 'clip.mp4')
    await ffmpeg(['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=32x32:r=5:d=40', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file])
    const store = new MemoryStore()
    store.source = file
    store.frameDirectory = path.join(dir, 'frames')
    const pngFile = path.join(dir, 'one.png')
    await ffmpeg(['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=16x16:d=1', '-frames:v', '1', pngFile])
    const { readFile } = await import('node:fs/promises')
    const png = await readFile(pngFile)
    let grabs = 0
    let stopAt = 12
    const media = {
      async probe() {
        return { format: { duration: '40', format_name: 'mp4' }, streams: [{ codec_type: 'video', codec_name: 'h264', width: 32, height: 32, index: 0 }] }
      },
      async extractFrame(_p: string, t: number) {
        grabs += 1
        if (grabs === stopAt) throw new Error('stopped')
        const signature = new Uint8Array(256)
        signature[0] = Math.round(t) % 255
        return { png, signature }
      },
      async frameSignature() { return new Uint8Array(256) },
      async extractEmbeddedSubtitle() { return '' },
    }
    const preset: PipelinePreset = { ...DEFAULT_PIPELINE_PRESET, params: { ...DEFAULT_PIPELINE_PRESET.params, intervalSec: 1, dedupeThreshold: 0, chunkMinSec: 10, chunkTargetSec: 20, chunkMaxSec: 40 } }
    const first = new PipelineRunner(store, {
      ai: { async chunkUnderstanding() { return { keyPoints: [], onScreenText: [], terms: [] } }, async summarize() { return { outline: [], summary: '' } } },
      listDir: async () => [], readSubtitleFile: async () => '', frameDir: async () => store.frameDirectory, media, heartbeatIntervalMs: 60_000,
    })
    const failed = await first.start('clip', preset)
    expect(failed.outcome).toBe('failed')

    const used = grabs
    expect(store.frames.size).toBeGreaterThan(0)
    grabs = 0
    stopAt = 10_000
    const second = new PipelineRunner(store, {
      ai: {
        async chunkUnderstanding(input) { return { keyPoints: [{ text: 'a', anchor: `folio://m/${input.materialId}?t=${input.start}` }], onScreenText: [], terms: [] } },
        async summarize() { return { outline: [], summary: 's' } },
      },
      listDir: async () => [], readSubtitleFile: async () => '', frameDir: async () => store.frameDirectory, media, heartbeatIntervalMs: 60_000,
    })
    const again = await second.start('clip', preset)
    expect(again.outcome, again.error).toBe('done')
    expect(grabs).toBeGreaterThan(0)
    expect(grabs).toBeLessThan(40)
    expect(used).toBe(12)
    const before = grabs
    grabs = 0
    const third = new PipelineRunner(store, {
      ai: {
        async chunkUnderstanding(input) { return { keyPoints: [{ text: 'a', anchor: `folio://m/${input.materialId}?t=${input.start}` }], onScreenText: [], terms: [] } },
        async summarize() { return { outline: [], summary: 's' } },
      },
      listDir: async () => [], readSubtitleFile: async () => '', frameDir: async () => store.frameDirectory, media, heartbeatIntervalMs: 60_000,
    })
    await third.start('clip', { ...preset, params: { ...preset.params, maxWidth: 640 } })
    expect(grabs).toBeGreaterThan(before)
    await first.close(); await second.close(); await third.close()
  }, 30_000)
})

describe('listener rejection', () => {
  it('forwards an async listener rejection to onListenerError', async () => {
    const store = new MemoryStore()
    const errors: unknown[] = []
    const runner = new PipelineRunner(store, {
      ai: { async chunkUnderstanding() { return { keyPoints: [], onScreenText: [], terms: [] } }, async summarize() { return { outline: [], summary: '' } } },
      listDir: async () => [],
      readSubtitleFile: async () => '',
      frameDir: async () => '/tmp',
      onListenerError: error => { errors.push(error) },
      media: {
        async probe() { throw new Error('stop') },
        async extractFrame() { return { png: Buffer.alloc(0), signature: new Uint8Array() } },
        async frameSignature() { return new Uint8Array() },
        async extractEmbeddedSubtitle() { return '' },
      },
    })
    runner.onEvent(() => Promise.reject(new Error('async-listener')))
    await runner.start('clip', DEFAULT_PIPELINE_PRESET)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(errors.some(error => error instanceof Error && error.message === 'async-listener')).toBe(true)
    await runner.close()
  })
})
