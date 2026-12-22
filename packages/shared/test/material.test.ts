import { describe, expect, it } from 'vitest'
import {
  MaterialParseError,
  MaterialVersionError,
  chunkFile,
  isValidMaterialId,
  emptyManifest,
  frameFile,
  materialFingerprint,
  materialIdFor,
  parseChunkResult,
  parseFramesIndex,
  parseMaterialManifest,
  parseMaterialsRegistry,
  parseChunkUnderstandingOutput,
  parseOutline,
  parseProbeResult,
  parseSummarizeOutput,
  parseTranscript,
  parseIndex,
  PIPELINE_STAGES,
  validateChunkAnchors,
} from '../src/index.ts'

describe('material ids', () => {
  it('keeps a safe stem and suffixes collisions', () => {
    expect(materialIdFor('视频/lec4.mp4', [])).toBe('lec4')
    expect(materialIdFor('视频/lec4.mp4', ['lec4'])).toBe('lec4-2')
    expect(materialIdFor('视频/lec4.mp4', ['lec4', 'lec4-2'])).toBe('lec4-3')
  })

  it('hashes a stem that has no safe characters', () => {
    const id = materialIdFor('课/线代.flv', [])
    expect(id).toMatch(/^m-[0-9a-f]{8}$/)
    expect(materialIdFor('课/线代.flv', [])).toBe(id)
  })

  it('folds case and unicode normalization, and refuses Windows reserved names', () => {
    const nfc = materialIdFor('caf\u00e9.mp4', [])
    expect(materialIdFor('cafe\u0301.mp4', [])).toBe(nfc)
    expect(materialIdFor('Lecture.mp4', [])).toBe(materialIdFor('lecture.mp4', []))
    expect(materialIdFor('notes/CON.mp4', [])).toMatch(/^m-/)
    expect(materialIdFor('clip.mp4', ['COM1'])).not.toBe('com1')
    expect(materialIdFor('clip.mp4', ['CLIP'])).toBe('clip-2')
    expect(isValidMaterialId('CON')).toBe(false)
    expect(isValidMaterialId('lecture')).toBe(true)
    expect(isValidMaterialId('LEC4')).toBe(false)
  })

  it('hashes a stem that is mostly discarded, and keeps a short latin stem', () => {
    expect(materialIdFor('\u7ebf\u4ee3 \u7b2c4\u8bb2.mp4', [])).toMatch(/^m-[0-9a-f]{8}$/)
    expect(materialIdFor('caf\u00e9.mp4', [])).toBe('caf')
    expect(materialIdFor('Lecture.mp4', []).length).toBeGreaterThan(2)
  })
})

describe('fingerprint', () => {
  it('mixes size, mtime and the prefix hash', () => {
    const a = materialFingerprint({ size: 10, mtimeMs: 1 }, Buffer.from('hello'))
    const b = materialFingerprint({ size: 10, mtimeMs: 1 }, Buffer.from('hello'))
    const c = materialFingerprint({ size: 11, mtimeMs: 1 }, Buffer.from('hello'))
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a.split(':')[2]).toHaveLength(16)
  })

  it('changes when only byte 100 of an equal-size prefix changes', () => {
    const prefix = Buffer.alloc(256, 1)
    const edited = Buffer.from(prefix)
    edited[100] = 2
    const stat = { size: 4096, mtimeMs: 1_700_000_000_000 }
    expect(materialFingerprint(stat, prefix)).not.toBe(materialFingerprint(stat, edited))
  })
})

describe('parse material files', () => {
  it('round-trips a registry, manifest, transcript, frames, chunk and outline', () => {
    const registry = parseMaterialsRegistry({
      version: 1,
      materials: [{ id: 'lec4', kind: 'video', path: '课/lec4.mp4', title: 'lec4.mp4', addedAt: '2026-01-01T00:00:00.000Z', fingerprint: '1:2:abcdabcdabcdabcd' }],
    }, '.folio/materials.json')
    expect(registry.materials[0]?.id).toBe('lec4')

    const manifest = emptyManifest('lec4', { id: 'default', hash: 'h' }, '2026-01-01T00:00:00.000Z')
    expect(manifest.pipelineVersion).toBeUndefined()
    expect(parseMaterialManifest(manifest).stages.probe?.status).toBe('pending')

    expect(parseProbeResult({
      durationSec: 1, container: 'mp4',
      video: { codec: 'h264', width: 16, height: 16, fps: 25 },
      audio: { codec: 'aac', channels: 2, sampleRate: 48000 },
      subtitles: [{ index: 0, codec: 'ass', language: 'zh' }],
    }).video?.codec).toBe('h264')

    expect(parseTranscript({ version: 1, source: 'external', segments: [{ start: 0, end: 1, text: 'hi' }] }).segments).toHaveLength(1)
    expect(parseFramesIndex({ version: 1, intervalSec: 10, frames: [{ t: 0, file: '0.png', hash: 'aa', keep: true }] }).frames[0]?.keep).toBe(true)
    expect(parseChunkResult({
      version: 1, n: 0, start: 0, end: 30,
      keyPoints: [{ text: 'a', anchor: 'folio://m/lec4?t=1' }],
      onScreenText: [], terms: [], frames: [{ t: 1, file: '1.png' }],
    }).keyPoints[0]?.anchor).toBe('folio://m/lec4?t=1')
    expect(parseOutline({ version: 1, outline: [{ title: '开场', start: 0 }] }).outline[0]?.title).toBe('开场')
  })

  it('names the file when data is bad', () => {
    expect(() => parseMaterialsRegistry({ version: 1, materials: [{ id: '../x' }] }, '.folio/materials.json')).toThrow(MaterialParseError)
    expect(() => parseTranscript({ version: 2 }, 'materials/m/transcript.json')).toThrow(/transcript.json/)
    expect(() => parseFramesIndex({ version: 1, intervalSec: 1, frames: [{ t: 0, file: '../x.png', hash: 'a', keep: true }] })).toThrow(MaterialParseError)
    expect(() => parseMaterialsRegistry({ version: 1, materials: [{ id: 'lec4', kind: 'video', path: '..\\..\\secret.mp4', title: 'x', addedAt: 't', fingerprint: 'f' }] })).toThrow(MaterialParseError)
    for (const path of ['C:\\videos\\lec.mp4', 'a\\..\\..\\b.mp4', '.folio/materials/x/frames/1.png', 'a//b.mp4', ' x.mp4']) {
      expect(() => parseMaterialsRegistry({ version: 1, materials: [{ id: 'lec4', kind: 'video', path, title: 'x', addedAt: 't', fingerprint: 'f' }] }), path).toThrow(MaterialParseError)
    }
  })

  it('does not share stage preset objects', () => {
    const a = emptyManifest('lec4', { id: 'p', hash: 'h' }, 't')
    const b = emptyManifest('lec5', { id: 'p', hash: 'h' }, 't')
    a.stagePreset.probe = { id: 'changed', hash: 'h2' }
    expect(b.stagePreset.probe).toEqual({})
    const presets = PIPELINE_STAGES.map(stage => a.stagePreset[stage])
    expect(new Set(presets).size).toBe(PIPELINE_STAGES.length)
    const first = parseMaterialManifest({ version: 1, materialId: 'lec4', preset: { id: 'p', hash: 'h' }, chunks: [], updatedAt: 't' })
    const second = parseMaterialManifest({ version: 1, materialId: 'lec4', preset: { id: 'p', hash: 'h' }, chunks: [], updatedAt: 't' })
    first.stagePreset.probe = { id: 'x', hash: 'y' }
    expect(second.stagePreset.probe).toEqual({})
    const kept = parseMaterialManifest({ version: 1, materialId: 'lec4', preset: { id: 'p', hash: 'h' }, chunks: [], updatedAt: 't', stages: { future: { status: 'done' } }, stagePreset: { future: { id: 'q', hash: 'r' } } })
    expect(kept.stages.probe?.status).toBe('pending')
    expect(kept.stages.future?.status).toBe('done')
    expect(kept.stagePreset.future).toEqual({ id: 'q', hash: 'r' })
  })

  it('rejects a bare frame name and an anchor for another material', () => {
    expect(() => parseChunkResult({ version: 1, n: 0, start: 0, end: 1, keyPoints: [], onScreenText: [], terms: [], frames: ['0.png'] })).toThrow(MaterialParseError)
    const output = { keyPoints: [{ text: 'a', anchor: 'folio://m/other?t=1' }], onScreenText: [], terms: [] }
    expect(() => validateChunkAnchors(output, 'lec4')).toThrow(MaterialParseError)
    expect(validateChunkAnchors({ ...output, keyPoints: [{ text: 'a', anchor: 'folio://m/lec4?t=1' }] }, 'lec4').keyPoints).toHaveLength(1)
    expect(parseIndex({ version: 1, algorithm: 'bm25', tokenizer: 'bigram', tokenizerVersion: '1', builtAt: 't', docCount: 0 }).algorithm).toBe('bm25')
    // Postings must point at a stored document and carry a positive finite term frequency.
    const doc = { id: 'a', materialId: 'lec4', start: 0, end: 1, text: 'x', source: 'transcript', length: 1 }
    const base = { version: 1, algorithm: 'bm25', tokenizer: 'bigram', tokenizerVersion: '1', builtAt: 't', docCount: 1, documents: [doc] }
    expect(parseIndex({ ...base, postings: { x: [{ doc: 0, tf: 1 }] } }).docCount).toBe(1)
    expect(() => parseIndex({ ...base, postings: { x: [{ doc: 1, tf: 1 }] } })).toThrow(MaterialParseError)
    expect(() => parseIndex({ ...base, postings: { x: [{ doc: 0, tf: 0 }] } })).toThrow(MaterialParseError)
    expect(() => parseIndex({ ...base, postings: { x: [{ doc: 0, tf: Infinity }] } })).toThrow(MaterialParseError)
    expect(parseProbeResult({ container: 'mp4', durationSec: 'N/A', video: { codec: 'h264', width: 2, height: 2, bitrate: null, streamIndex: 0 }, subtitles: [] }).durationSec).toBeUndefined()
  })

  it('rejects a newer file version without calling it a parse error', () => {
    expect(() => parseMaterialsRegistry({ version: 2, materials: [] })).toThrow(MaterialVersionError)
    expect(() => parseTranscript({ version: 2, source: 'asr', segments: [] })).toThrow(MaterialVersionError)
    expect(() => parseOutline({ version: 9, outline: [] })).toThrow(MaterialVersionError)
  })

  it('keeps unknown fields so a rewrite does not drop them', () => {
    const parsed = parseMaterialsRegistry({ version: 1, materials: [], retired: ['old'], extra: 1 })
    expect(parsed.retired).toEqual(['old'])
    expect((parsed as { extra?: number }).extra).toBe(1)
  })

  it('accepts a probe that omits duration and fps', () => {
    const probe = parseProbeResult({ durationSec: undefined, container: 'mpegts', video: { codec: 'h264', width: 16, height: 16 }, subtitles: [{ index: 0, codec: 'ass', title: 'CHS', default: true, forced: false }] })
    expect(probe.durationSec).toBeUndefined()
    expect(probe.video?.fps).toBeUndefined()
  })

  // Copied from taskOutput() in packages/backend-mock/src/fixtures.ts. shared cannot depend on that package.
  it('accepts the mock task outputs', () => {
    const chunkUnderstanding = {
      keyPoints: [
        { text: 'Defines the rank of a matrix', anchor: 'folio://m/demo?t=750' },
        { text: 'States the rank-nullity theorem', anchor: 'folio://m/demo?t=790' },
      ],
      onScreenText: ['rank(A) + nullity(A) = n'],
      terms: ['rank', 'nullity', 'kernel'],
    }
    const summarize = {
      outline: [
        { title: 'Rank', start: 0 },
        { title: 'Nullity', start: 120 },
        { title: 'Rank-nullity theorem', start: 300 },
      ],
      summary: 'Mock summary of the material.',
    }
    expect(parseChunkUnderstandingOutput(chunkUnderstanding).terms).toEqual(['rank', 'nullity', 'kernel'])
    expect(parseSummarizeOutput(summarize).outline[2]?.title).toBe('Rank-nullity theorem')
  })
})

describe('frame paths', () => {
  it('places a frame under frames/', () => {
    expect(frameFile('lec4', '0001.png')).toBe('.folio/materials/lec4/frames/0001.png')
    expect(chunkFile('lec4', 0)).toBe('.folio/materials/lec4/chunks/0.json')
    expect(() => frameFile('lec4', '../x.png')).toThrow(RangeError)
  })
})
