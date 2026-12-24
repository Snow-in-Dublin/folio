import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { PipelineRunner } from '../src/runner.ts'
import { DEFAULT_PIPELINE_PRESET } from '../src/preset.ts'
import { MemoryStore } from './memory-store.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })))
})

describe('AI unavailable', () => {
  it('skips understanding and summary and still finishes', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'wb-skip-'))
    dirs.push(dir)
    const file = path.join(dir, 'clip.mp4')
    await new Promise<void>((resolve, reject) => {
      execFile('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=32x32:rate=5:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file], { timeout: 30_000 }, error => (error === null ? resolve() : reject(error)))
    })
    await writeFile(path.join(dir, 'clip.srt'), '1\n00:00:00,000 --> 00:00:01,000\nhello.\n')
    const store = new MemoryStore()
    store.source = file
    const runner = new PipelineRunner(store, {
      ai: {},
      listDir: async () => ['clip.mp4', 'clip.srt'] as string[],
      readSubtitleFile: async () => '1\n00:00:00,000 --> 00:00:01,000\nhello.\n',
      frameDir: async () => path.join(dir, 'frames'),
      heartbeatIntervalMs: 60_000,
    })
    const summary = await runner.start('clip', { ...DEFAULT_PIPELINE_PRESET, params: { ...DEFAULT_PIPELINE_PRESET.params, intervalSec: 1, chunkMinSec: 10, chunkTargetSec: 12, chunkMaxSec: 20 } })
    expect(summary.outcome).toBe('done')
    const manifest = await store.readManifest()
    expect(manifest.stages.understanding?.status).toBe('skipped')
    expect(manifest.stages.summary?.status).toBe('skipped')
    expect(manifest.stages.index?.status).toBe('skipped')
  })
})
