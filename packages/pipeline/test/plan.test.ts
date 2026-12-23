import { describe, expect, it } from 'vitest'
import { emptyManifest, pendingStage } from '@folio/shared'
import type { MaterialManifest, PipelineStage, StageStatus } from '@folio/shared'
import { planChunks } from '../src/chunking.ts'
import { decideRerun } from '../src/decide.ts'
import { isDuplicate, signatureDistance } from '../src/media.ts'
import { numberOrUndefined, normalizeProbe, parseFrameRate } from '../src/probe.ts'
import { DEFAULT_PIPELINE_PRESET, hashStage } from '../src/preset.ts'
import { sampleTimes } from '../src/frames-plan.ts'
import { pickEmbeddedStream, windowText } from '../src/subtitles.ts'
import type { PipelinePreset } from '../src/types.ts'

describe('windowText', () => {
  it('uses a half-open window so a cue that starts exactly at end stays out', () => {
    const segments = [
      { start: 0, end: 10, text: '开头' },
      { start: 10, end: 12, text: '下一段' },
    ]
    expect(windowText(segments, 0, 10)).toBe('[0:00] 开头')
    expect(windowText(segments, 10, 20)).toContain('下一段')
    expect(windowText(segments, 0, 10)).not.toContain('下一段')
  })
})

describe('planChunks', () => {
  it('cuts a fixed grid when there are no subtitles and covers the whole duration', () => {
    const plans = planChunks(400, [], { targetSec: 180, minSec: 60, maxSec: 300 })
    expect(plans.map(plan => [plan.start, plan.end])).toEqual([[0, 180], [180, 360], [360, 400]])
    expect(plans[0]?.start).toBe(0)
    expect(plans.at(-1)?.end).toBe(400)
  })

  it('aligns a cut to a sentence boundary instead of the hard target', () => {
    const segments = [
      { start: 30, end: 40, text: '太早。' },
      { start: 90, end: 100, text: '到这里结束。' },
      { start: 160, end: 170, text: '更接近目标。' },
      { start: 171, end: 178, text: '下一句' },
    ]
    const plans = planChunks(400, segments, { targetSec: 180, minSec: 60, maxSec: 300 })
    expect(plans[0]).toMatchObject({ start: 0, end: 170 })
    expect(plans.at(-1)?.end).toBe(400)
    for (let i = 1; i < plans.length; i += 1) expect(plans[i]?.start).toBe(plans[i - 1]?.end)
  })

  it('picks the sentence boundary closest to the target, not the earliest', () => {
    const segments = [
      { start: 60, end: 70, text: '早。' },
      { start: 175, end: 185, text: '接近。' },
    ]
    const plans = planChunks(1000, segments, { targetSec: 180, minSec: 60, maxSec: 300 })
    expect(plans[0]?.end).toBe(185)
  })

  it('merges a tail shorter than half the minimum', () => {
    // 200 cuts at 180 and leaves 20, under half of 60, so it folds back into one window.
    expect(planChunks(200, [], { targetSec: 180, minSec: 60, maxSec: 300 })).toEqual([{ n: 0, start: 0, end: 200 }])
    // 380 leaves 20 after 360; 400 leaves 40, which stays.
    expect(planChunks(380, [], { targetSec: 180, minSec: 60, maxSec: 300 }).map(plan => plan.end)).toEqual([180, 380])
    expect(planChunks(400, [], { targetSec: 180, minSec: 60, maxSec: 300 }).map(plan => plan.end)).toEqual([180, 360, 400])
  })

  it('is deterministic', () => {
    const segments = [{ start: 0, end: 2, text: 'a.' }, { start: 90, end: 91, text: 'b?' }]
    expect(planChunks(240, segments)).toEqual(planChunks(240, segments))
  })
})

describe('dedupe and sample times', () => {
  it('drops a frame only when it is closer than the threshold to the previous kept frame', () => {
    const a = new Uint8Array([10, 10, 10, 10])
    const b = new Uint8Array([12, 11, 10, 13])
    const c = new Uint8Array([200, 10, 10, 10])
    expect(signatureDistance(a, b)).toBeLessThan(3)
    expect(isDuplicate(undefined, a, 3)).toBe(false)
    expect(isDuplicate(a, b, 3)).toBe(true)
    expect(isDuplicate(a, c, 3)).toBe(false)
  })

  it('starts at 0 and stops half a second before the end', () => {
    expect(sampleTimes(60, 30)).toEqual([0, 30])
    expect(sampleTimes(90.6, 30)).toEqual([0, 30, 60, 90])
  })
})

describe('stage hashes', () => {
  const base: PipelinePreset = {
    ...DEFAULT_PIPELINE_PRESET,
    params: { ...DEFAULT_PIPELINE_PRESET.params },
    prompts: { ...DEFAULT_PIPELINE_PRESET.prompts },
  }
  it('changes only the stage that owns the parameter', () => {
    const frames = { ...base, params: { ...base.params, intervalSec: 15 } }
    expect(hashStage(frames, 'frames')).not.toBe(hashStage(base, 'frames'))
    expect(hashStage(frames, 'chunks')).toBe(hashStage(base, 'chunks'))
    expect(hashStage(frames, 'summary')).toBe(hashStage(base, 'summary'))
    const summary = { ...base, prompts: { ...base.prompts, summarize: '别的提示' } }
    expect(hashStage(summary, 'summary')).not.toBe(hashStage(base, 'summary'))
    expect(hashStage(summary, 'understanding')).toBe(hashStage(base, 'understanding'))
    expect(hashStage(summary, 'frames')).toBe(hashStage(base, 'frames'))
  })
})

function manifest(statuses: Partial<Record<PipelineStage, StageStatus>>, hashes: Partial<Record<PipelineStage, string>>, extra?: Partial<MaterialManifest>): MaterialManifest {
  const base = emptyManifest('clip', { id: 'p', hash: 'h' }, '2026-01-01T00:00:00.000Z')
  for (const [stage, status] of Object.entries(statuses)) {
    base.stages[stage] = { ...pendingStage(), status: status as StageStatus }
    if (hashes[stage as PipelineStage] !== undefined) base.stagePreset[stage] = { id: 'p', hash: hashes[stage as PipelineStage], params: {} }
  }
  return { ...base, ...extra, stages: base.stages, stagePreset: base.stagePreset }
}

describe('decideRerun', () => {
  const preset = DEFAULT_PIPELINE_PRESET
  const hashes = Object.fromEntries(['probe', 'subtitles', 'frames', 'chunks', 'understanding', 'summary', 'index'].map(stage => [stage, hashStage(preset, stage as PipelineStage)])) as Record<PipelineStage, string>
  const done = Object.fromEntries(['probe', 'subtitles', 'frames', 'chunks', 'understanding', 'summary', 'index'].map(stage => [stage, 'done'])) as Record<PipelineStage, StageStatus>
  const now = Date.parse('2026-01-01T00:10:00.000Z')
  const call = (m: MaterialManifest, source = 'fp') => decideRerun({ manifest: { ...m, sourceFingerprint: m.sourceFingerprint ?? 'fp' }, preset, sourceFingerprint: source, nowMs: now, heartbeatIntervalMs: 5000, runId: 'new' })

  it.each([
    ['all done, same preset', manifest(done, hashes, { sourceFingerprint: 'fp' }), 'fp', 'index'],
    ['summary prompt would differ', manifest(done, { ...hashes, summary: 'old' }, { sourceFingerprint: 'fp' }), 'fp', 'summary'],
    ['failed understanding', manifest({ ...done, understanding: 'failed', summary: 'pending', index: 'pending' }, hashes, { sourceFingerprint: 'fp' }), 'fp', 'understanding'],
    ['cancelled frames', manifest({ probe: 'done', subtitles: 'done', frames: 'cancelled' }, hashes, { sourceFingerprint: 'fp' }), 'fp', 'frames'],
    ['fingerprint changed', manifest(done, hashes, { sourceFingerprint: 'old' }), 'new', 'reset-all'],
  ] as const)('%s', (_label, m, source, expected) => {
    const action = call(m, source)
    if (expected === 'reset-all') expect(action).toEqual({ kind: 'reset-all' })
    else expect(action).toEqual({ kind: 'from', stage: expected })
  })

  it('takes over a stale running stage and conflicts while the heartbeat is fresh', () => {
    const stale = manifest({ probe: 'running' }, hashes, { sourceFingerprint: 'fp' })
    stale.stages.probe = { ...pendingStage(), status: 'running', runId: 'other', heartbeatAt: '2026-01-01T00:00:00.000Z' }
    expect(call(stale)).toEqual({ kind: 'from', stage: 'probe' })
    const fresh = manifest({ probe: 'running' }, hashes, { sourceFingerprint: 'fp' })
    fresh.stages.probe = { ...pendingStage(), status: 'running', runId: 'other', heartbeatAt: '2026-01-01T00:09:55.000Z' }
    expect(call(fresh)).toEqual({ kind: 'conflict' })
  })
})

describe('normalizeProbe', () => {
  it('drops N/A and 0/0 and marks an unknown duration', () => {
    expect(numberOrUndefined('N/A')).toBeUndefined()
    expect(parseFrameRate('0/0')).toBeUndefined()
    expect(parseFrameRate('30000/1001')).toBeCloseTo(29.97, 2)
    const probe = normalizeProbe({
      format: { duration: 'N/A', format_name: 'mpegts' },
      streams: [
        { codec_type: 'video', codec_name: 'h264', width: 320, height: 240, avg_frame_rate: '0/0', duration: 'N/A', index: 0 },
        { codec_type: 'audio', codec_name: 'aac', channels: 2, sample_rate: '44100', index: 1 },
      ],
    })
    expect(probe.durationSec).toBeUndefined()
    expect(probe.durationSource).toBe('unknown')
    expect(probe.video?.fps).toBeUndefined()
    expect(probe.audio?.sampleRate).toBe(44100)
  })

  it('keeps a format duration and ranks subtitle streams', () => {
    const probe = normalizeProbe({
      format: { duration: '12.5', format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
      streams: [
        { codec_type: 'video', codec_name: 'h264', width: 16, height: 16, avg_frame_rate: '25/1', duration: '12.0', index: 0 },
        { codec_type: 'subtitle', codec_name: 'mov_text', index: 2, tags: { language: 'eng' } },
        { codec_type: 'subtitle', codec_name: 'mov_text', index: 3, tags: { language: 'chi' }, disposition: { default: 1 } },
      ],
    })
    expect(probe.durationSec).toBe(12.5)
    expect(probe.durationSource).toBe('format')
    expect(probe.subtitles.map(stream => stream.index)).toEqual([2, 3])
    expect(probe.subtitles[1]?.default).toBe(true)
  })

  it('recognises the three-letter language codes containers use when it ranks subtitle streams', () => {
    const pick = (languages: string[], preferred: string[]) => pickEmbeddedStream(normalizeProbe({
      format: { duration: '1', format_name: 'matroska,webm' },
      streams: languages.map((language, index) => ({ codec_type: 'subtitle', codec_name: 'subrip', index, tags: { language } })),
    }), preferred)
    const preferred = DEFAULT_PIPELINE_PRESET.params.preferredLanguages ?? []
    expect(pick(['eng', 'chi'], preferred)).toBe(1)
    expect(pick(['eng', 'zho'], preferred)).toBe(1)
    expect(pick(['eng', 'zh-TW'], preferred)).toBe(1)
    expect(pick(['eng', 'zh_TW'], preferred)).toBe(1)
    expect(pick(['eng', 'cht'], preferred)).toBe(1)
    expect(pick(['eng', 'cmn-Hans'], preferred)).toBe(1)
    expect(pick(['chi', 'jpn', 'eng'], ['en', 'ja'])).toBe(2)
    expect(pick(['en-US', 'en-GB'], ['en-GB', 'en-US'])).toBe(1)
    expect(pick(['en-US', 'jpn'], ['en-GB', 'ja'])).toBe(1)
    expect(pick(['fre', 'ger'], preferred)).toBe(0)
  })

  it('accepts audio only', () => {
    const probe = normalizeProbe({ format: { duration: '3', format_name: 'mp4' }, streams: [{ codec_type: 'audio', codec_name: 'aac', channels: 1, sample_rate: '8000', index: 0 }] })
    expect(probe.video).toBeUndefined()
    expect(probe.durationSource).toBe('format')
  })
})
