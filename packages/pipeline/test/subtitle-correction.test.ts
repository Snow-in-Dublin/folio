import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_PIPELINE_PRESET, STAGE_PARAM_KEYS, hashStage, stagePresetOf } from '../src/preset.ts'
import { PipelineRunner } from '../src/runner.ts'
import { mergeCorrection } from '../src/subtitles.ts'
import { MemoryStore } from './memory-store.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })))
})

const SRT = [
  '1',
  '00:00:00,000 --> 00:00:01,000',
  '矩阵的秩',
  '',
  '2',
  '00:00:01,000 --> 00:00:02,000',
  '矩阵的零空间',
  '',
].join('\n')

async function fixture(): Promise<{ dir: string, store: MemoryStore, file: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'wb-corr-pipe-'))
  dirs.push(dir)
  const file = path.join(dir, 'clip.mp4')
  await new Promise<void>((resolve, reject) => {
    execFile('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=32x32:rate=5:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file], { timeout: 30_000 }, error => (error === null ? resolve() : reject(error)))
  })
  await writeFile(path.join(dir, 'clip.srt'), SRT)
  const store = new MemoryStore()
  store.source = file
  return { dir, store, file }
}

function runnerFor(dir: string, store: MemoryStore, correct: ((input: { segments: { start: number, end: number, text: string }[] }, signal: AbortSignal) => Promise<{ segments: { n: number, text: string }[] }>) | undefined) {
  return new PipelineRunner(store, {
    ai: correct === undefined ? {} : { correctSubtitles: correct },
    listDir: async () => ['clip.mp4', 'clip.srt'] as string[],
    readSubtitleFile: async () => SRT,
    frameDir: async () => path.join(dir, 'frames'),
    heartbeatIntervalMs: 60_000,
  })
}

const PRESET = {
  ...DEFAULT_PIPELINE_PRESET,
  params: { ...DEFAULT_PIPELINE_PRESET.params, intervalSec: 1, chunkMinSec: 10, chunkTargetSec: 12, chunkMaxSec: 20, correctSubtitles: true },
}

describe('mergeCorrection', () => {
  const segments = [
    { start: 0, end: 1, text: '甲' },
    { start: 1, end: 2, text: '乙' },
    { start: 2, end: 3, text: '丙' },
  ]

  it('applies changed lines and ignores unchanged, empty, repeated and out-of-range ones', () => {
    const { segments: merged, changed } = mergeCorrection(segments, [
      { n: 0, text: '甲' },
      { n: 1, text: '  ' },
      { n: 1, text: '乙，改' },
      { n: 9, text: '不存在' },
      { n: 2, text: '丙。' },
    ])
    // The first answer for a line wins, so the empty row for line 1 is what gets kept and dropped.
    expect(changed).toBe(1)
    expect(merged.map(segment => segment.text)).toEqual(['甲', '乙', '丙。'])
    // The input is not mutated.
    expect(segments[1]?.text).toBe('乙')
  })
})

describe('subtitles stage: correctSubtitles', () => {
  it('calls the correction once with the whole transcript and writes the result back', async () => {
    const { dir, store } = await fixture()
    const calls: number[] = []
    const runner = runnerFor(dir, store, async input => {
      calls.push(input.segments.length)
      return { segments: input.segments.map((segment, n) => ({ n, text: `${segment.text}。` })) }
    })
    const summary = await runner.start('clip', PRESET)
    expect(summary.outcome).toBe('done')
    expect(calls).toEqual([2])
    const transcript = await store.readTranscript()
    expect(transcript.segments.map(segment => segment.text)).toEqual(['矩阵的秩。', '矩阵的零空间。'])
    expect(transcript.corrected?.by).toBe('pipeline')
    expect((await store.readManifest()).stages.subtitles?.warning).toBeUndefined()
  })

  it('keeps the original transcript and records a warning when the model fails, and the run still finishes', async () => {
    const { dir, store } = await fixture()
    const runner = runnerFor(dir, store, async () => {
      throw new Error('upstream fetch failed')
    })
    const summary = await runner.start('clip', PRESET)
    expect(summary.outcome).toBe('done')
    const transcript = await store.readTranscript()
    expect(transcript.segments.map(segment => segment.text)).toEqual(['矩阵的秩', '矩阵的零空间'])
    expect(transcript.corrected).toBeUndefined()
    const manifest = await store.readManifest()
    expect(manifest.stages.subtitles?.status).toBe('done')
    expect(manifest.stages.subtitles?.warning).toContain('字幕纠错失败')
  })

  it('does not call the correction when the switch is off or the backend has no such task', async () => {
    const { dir, store } = await fixture()
    let called = 0
    const off = runnerFor(dir, store, async () => {
      called += 1
      return { segments: [] }
    })
    const summary = await off.start('clip', { ...PRESET, params: { ...PRESET.params, correctSubtitles: false } })
    expect(summary.outcome).toBe('done')
    expect(called).toBe(0)
    expect((await store.readTranscript()).corrected).toBeUndefined()

    const second = await fixture()
    const unavailable = runnerFor(second.dir, second.store, undefined)
    const done = await unavailable.start('clip', PRESET)
    expect(done.outcome).toBe('done')
    expect((await second.store.readTranscript()).corrected).toBeUndefined()
  })

  it('writes the backup only when the transcript actually changed', async () => {
    const { dir, store } = await fixture()
    const writes: string[] = []
    ;(store as unknown as { writeCorrectionBackup: (id: string, transcript: { segments: { text: string }[] }) => Promise<void> }).writeCorrectionBackup = async (_id, transcript) => {
      writes.push(transcript.segments.map(segment => segment.text).join('|'))
    }
    const runner = runnerFor(dir, store, async () => ({ segments: [] }))
    const summary = await runner.start('clip', PRESET)
    expect(summary.outcome).toBe('done')
    expect(writes).toEqual([])
  })
})

describe('STAGE_PARAM_KEYS', () => {
  it('puts correctSubtitles in the subtitles stage, so toggling it reruns subtitles and after', () => {
    expect(STAGE_PARAM_KEYS.subtitles).toContain('correctSubtitles')
    const on = { ...DEFAULT_PIPELINE_PRESET, params: { ...DEFAULT_PIPELINE_PRESET.params, correctSubtitles: true } }
    const off = { ...DEFAULT_PIPELINE_PRESET, params: { ...DEFAULT_PIPELINE_PRESET.params, correctSubtitles: false } }
    expect(hashStage(on, 'subtitles')).not.toBe(hashStage(off, 'subtitles'))
    expect(hashStage(on, 'frames')).toBe(hashStage(off, 'frames'))
    expect(stagePresetOf(on, 'subtitles').params).toMatchObject({ correctSubtitles: true })
  })

  it('reruns the subtitles stage when the switch changed between runs', async () => {
    const { dir, store } = await fixture()
    let calls = 0
    const runner = runnerFor(dir, store, async input => {
      calls += 1
      return { segments: input.segments.map((segment, n) => ({ n, text: `${segment.text}。` })) }
    })
    await runner.start('clip', PRESET)
    const first = await store.readTranscript()
    expect(first.corrected?.by).toBe('pipeline')
    // Turning it off invalidates the subtitles stage, which regenerates the plain transcript.
    const off = await runner.start('clip', { ...PRESET, params: { ...PRESET.params, correctSubtitles: false } })
    expect(off.outcome).toBe('done')
    const second = await store.readTranscript()
    expect(second.segments.map(segment => segment.text)).toEqual(['矩阵的秩', '矩阵的零空间'])
    expect(second.corrected).toBeUndefined()
    expect(calls).toBe(1)
  })
})
