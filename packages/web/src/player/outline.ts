import type { Cue } from './transcript.ts'
import type { ChapterSection, OutlineItem } from './videoHelpers.ts'

/** Key points, terms and on-screen text of one preprocessed stretch of the video. */
export interface OutlineChunk {
  n: number
  start: number
  end: number
  keyPoints: { t: number; text: string }[]
  terms: string[]
  onScreenText: string[]
}

/** Outline items with a usable start time, in playback order, each ending where the next one starts. */
export function buildChapters(items: readonly OutlineItem[], duration: number): ChapterSection[] {
  const valid = items
    .filter((item): item is OutlineItem & { start: number } => typeof item.start === 'number' && Number.isFinite(item.start) && item.start >= 0)
    .sort((a, b) => a.start - b.start)
  return valid.map((item, idx) => ({
    id: `ch-${idx}`,
    index: String(idx + 1).padStart(2, '0'),
    title: item.title,
    start: item.start,
    end: item.end ?? valid[idx + 1]?.start ?? (duration > item.start ? duration : undefined),
  }))
}

/** The last chapter that has started at `time`; the first one before any has. */
export function chapterAt(chapters: readonly ChapterSection[], time: number): ChapterSection | undefined {
  let current = chapters[0]
  for (const chapter of chapters) {
    if (time >= chapter.start) current = chapter
  }
  return current
}

/** Row that shows something starting at `start`: the first cue from there on, or the last cue. */
function rowFrom(cues: readonly Cue[], start: number): number {
  const index = cues.findIndex(cue => cue.start >= start)
  return index < 0 ? cues.length - 1 : index
}

/** Maps each chapter to the transcript row carrying its header. The first chapter wins a shared row. */
export function chaptersByRow(chapters: readonly ChapterSection[], cues: readonly Cue[]): Map<number, ChapterSection> {
  const map = new Map<number, ChapterSection>()
  if (cues.length === 0) return map
  for (const chapter of chapters) {
    const row = rowFrom(cues, chapter.start)
    if (!map.has(row)) map.set(row, chapter)
  }
  return map
}

/** Maps chunks that have something to show to the transcript row they appear above. */
export function chunksByRow(chunks: readonly OutlineChunk[], cues: readonly Cue[]): Map<number, OutlineChunk[]> {
  const map = new Map<number, OutlineChunk[]>()
  if (cues.length === 0) return map
  for (const chunk of chunks) {
    if (chunk.keyPoints.length === 0 && chunk.terms.length === 0 && chunk.onScreenText.length === 0) continue
    const row = rowFrom(cues, chunk.start)
    const bucket = map.get(row)
    if (bucket === undefined) map.set(row, [chunk])
    else bucket.push(chunk)
  }
  return map
}

export interface TimelineSegment {
  id: string
  start: number
  end: number
}

/** Pieces of the scrub track: one per chapter plus a lead-in, or a single full-width one. */
export function timelineSegments(chapters: readonly ChapterSection[], duration: number): TimelineSegment[] {
  const first = chapters[0]
  if (first === undefined || !(duration > 0)) return [{ id: 'full', start: 0, end: Math.max(1, duration) }]
  const segments: TimelineSegment[] = []
  if (first.start > 1) segments.push({ id: 'lead', start: 0, end: first.start })
  chapters.forEach((chapter, idx) => {
    const end = chapter.end ?? chapters[idx + 1]?.start ?? duration
    if (end > chapter.start) segments.push({ id: chapter.id, start: chapter.start, end })
  })
  return segments.length > 0 ? segments : [{ id: 'full', start: 0, end: duration }]
}

/** How much of `segment` lies before `position`, both measured on a timeline of `duration`, in percent. */
export function segmentFill(segment: TimelineSegment, duration: number, positionPct: number): number {
  const startPct = duration > 0 ? (segment.start / duration) * 100 : 0
  const endPct = duration > 0 ? (segment.end / duration) * 100 : 100
  if (positionPct <= startPct) return 0
  if (positionPct >= endPct) return 100
  return ((positionPct - startPct) / Math.max(0.01, endPct - startPct)) * 100
}

/** `t` of a key point: a number of seconds, or the `t` parameter of a `folio://` link. */
function keyPointTime(anchor: unknown, fallback: number): number {
  if (typeof anchor === 'number' && Number.isFinite(anchor)) return anchor
  if (typeof anchor === 'string') {
    const match = /[?&]t=(\d+(?:\.\d+)?)/.exec(anchor)
    if (match) return Number(match[1])
  }
  return fallback
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

/** Reads a chunk file written by the preprocessor. Its fields come from a model, so none is trusted. */
export function parseChunk(body: Readonly<Record<string, unknown>>, n: number): OutlineChunk {
  const start = typeof body['start'] === 'number' ? body['start'] : 0
  const keyPoints = Array.isArray(body['keyPoints']) ? (body['keyPoints'] as ({ text?: unknown; anchor?: unknown } | null)[]) : []
  return {
    n: typeof body['n'] === 'number' ? body['n'] : n,
    start,
    end: typeof body['end'] === 'number' ? body['end'] : start,
    keyPoints: keyPoints.flatMap(point =>
      typeof point?.text === 'string' && point.text.trim() !== '' ? [{ t: keyPointTime(point.anchor, start), text: point.text.trim() }] : []),
    terms: strings(body['terms']),
    onScreenText: strings(body['onScreenText']),
  }
}
