import { unlink } from 'node:fs/promises'
import { findSidecarSubtitles, formatTimestamp, normalizeLanguageTag, parseSubtitles } from '@folio/shared'
import type { ProbeResult, Transcript } from '@folio/shared'
import type { TranscriptSegment } from '@folio/protocol'
import type { AiTasks } from './types.ts'

export interface SubtitleChoice {
  transcript: Transcript
  /** Sidecar path, or `embedded:<index>`. Absent when there were no subtitles. */
  used?: string
  skipped: boolean
}

const TEXT_CODECS = new Set(['subrip', 'ass', 'ssa', 'webvtt', 'mov_text', 'text', 'srt'])

const PRIMARY_LANGUAGE_ALIAS: Record<string, string> = {
  chi: 'zh',
  zho: 'zh',
  cmn: 'zh',
  chs: 'zh',
  cht: 'zh',
  eng: 'en',
  jpn: 'ja',
  jp: 'ja',
}

function canonicalLanguageTag(tag: string): string {
  const parts = tag.toLowerCase().replaceAll('_', '-').split('-').filter(Boolean)
  if (parts.length === 0) return ''
  parts[0] = PRIMARY_LANGUAGE_ALIAS[parts[0]!] ?? parts[0]!
  return parts.join('-')
}

function languageMatchesPreference(language: string, preference: string): boolean {
  const cand = canonicalLanguageTag(language)
  const want = canonicalLanguageTag(preference)
  if (cand === '' || want === '') return false
  if (cand === want || cand.startsWith(`${want}-`)) return true
  if (want.startsWith('zh-')) {
    return normalizeLanguageTag(language) === normalizeLanguageTag(preference)
  }
  return false
}

/**
 * Position in the user's order of preference. Containers use three-letter codes (`chi`), presets
 * two-letter ones (`zh`). Sidecar ranking in `@folio/shared` differs on purpose: it only asks hit or miss.
 */
function languageRank(language: string | undefined, preferred: readonly string[]): number {
  if (language === undefined) return preferred.length
  const index = preferred.findIndex(item => languageMatchesPreference(language, item))
  return index < 0 ? preferred.length + 1 : index
}

/** First suitable subtitle stream: `default` first, then a preferred language (Chinese by default). */
export function pickEmbeddedStream(probe: ProbeResult, preferred: readonly string[]): number | undefined {
  const usable = probe.subtitles.filter(stream => TEXT_CODECS.has(stream.codec) || stream.codec === 'unknown')
  if (usable.length === 0) return undefined
  const ranked = [...usable].sort((a, b) => {
    const def = Number(b.default === true) - Number(a.default === true)
    if (def !== 0) return def
    return languageRank(a.language, preferred) - languageRank(b.language, preferred)
  })
  return ranked[0]?.index
}

/** Cue text overlapping the half-open window `[start, end)`, matching frame selection. */
export function windowText(segments: readonly TranscriptSegment[], start: number, end: number): string {
  const lines: string[] = []
  for (const segment of segments) {
    if (segment.end <= start || segment.start >= end) continue
    lines.push(`[${formatTimestamp(segment.start)}] ${segment.text}`)
  }
  return lines.join('\n')
}

export function emptyTranscript(durationSec: number | undefined): Transcript {
  return {
    version: 1,
    source: 'external',
    segments: [],
    coverageEnd: 0,
    ...(durationSec !== undefined ? { videoDurationSec: durationSec } : {}),
  }
}

export function buildTranscript(segments: TranscriptSegment[], source: Transcript['source'], durationSec: number | undefined, language?: string): Transcript {
  const coverageEnd = segments.reduce((max, segment) => Math.max(max, segment.end), 0)
  return {
    version: 1,
    source,
    segments,
    coverageEnd,
    ...(language !== undefined ? { language } : {}),
    ...(durationSec !== undefined ? { videoDurationSec: durationSec } : {}),
  }
}

/**
 * Applies corrected lines onto a copy of `segments`. `n` is the index into `segments`; the server
 * batches the requests and shifts each batch's local numbers before calling this. Out-of-range,
 * repeated, empty and unchanged rows are skipped, so a confused model cannot blank a line.
 */
export function mergeCorrection(
  segments: readonly TranscriptSegment[],
  rows: readonly { n: number; text: string }[],
): { segments: TranscriptSegment[]; changed: number } {
  const out = segments.map(segment => ({ ...segment }))
  const seen = new Set<number>()
  let changed = 0
  for (const row of rows) {
    if (seen.has(row.n)) continue
    seen.add(row.n)
    const target = out[row.n]
    if (target === undefined) continue
    const text = row.text.trim()
    if (text === '' || text === target.text) continue
    target.text = text
    changed += 1
  }
  return { segments: out, changed }
}

export interface ResolveSubtitlesInput {
  videoPath: string
  probe: ProbeResult
  entries: readonly string[]
  readSubtitleFile(path: string): Promise<string>
  extractEmbedded?(streamIndex: number): Promise<string>
  ai: AiTasks
  extractAudio?: (signal: AbortSignal) => Promise<string>
  shouldPause?: () => boolean
  preferredLanguages: readonly string[]
  signal: AbortSignal
}

/** Sidecar, then an embedded text stream, then ASR when `transcribe` exists, otherwise a skipped empty transcript. */
export async function resolveSubtitles(input: ResolveSubtitlesInput): Promise<SubtitleChoice> {
  const duration = typeof input.probe.durationSec === 'number' ? input.probe.durationSec : undefined
  const sidecars = findSidecarSubtitles(input.videoPath, input.entries, { preferredLanguages: [...input.preferredLanguages] })
  const sidecar = sidecars[0]
  if (sidecar !== undefined) {
    const text = await input.readSubtitleFile(sidecar.path)
    const segments = parseSubtitles(text, sidecar.format)
    return { transcript: buildTranscript(segments, 'external', duration), used: sidecar.path, skipped: false }
  }
  const embedded = pickEmbeddedStream(input.probe, input.preferredLanguages)
  if (embedded !== undefined && input.extractEmbedded !== undefined) {
    const text = await input.extractEmbedded(embedded)
    const segments = parseSubtitles(text, 'srt')
    return { transcript: buildTranscript(segments, 'embedded', duration), used: `embedded:${embedded}`, skipped: false }
  }
  if (input.ai.transcribe !== undefined && input.extractAudio !== undefined) {
    input.signal.throwIfAborted()
    if (input.shouldPause?.() === true) {
      return { transcript: emptyTranscript(duration), skipped: true }
    }
    const audioPath = await input.extractAudio(input.signal)
    try {
      input.signal.throwIfAborted()
      if (input.shouldPause?.() === true) {
        return { transcript: emptyTranscript(duration), skipped: true }
      }
      const result = await input.ai.transcribe({ audioPath }, input.signal)
      return { transcript: buildTranscript(result.segments, 'asr', duration, result.language), skipped: false }
    } finally {
      await unlink(audioPath).catch(() => undefined)
    }
  }
  return { transcript: emptyTranscript(duration), skipped: true }
}
