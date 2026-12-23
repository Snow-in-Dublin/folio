import { t } from '../i18n/index.ts'

export interface Cue {
  /** Row in the persisted transcript, before sorting by start time. */
  n?: number
  start: number
  end: number
  text: string
}

/**
 * Index of the cue covering `time`: among every cue with `start <= time <= end`,
 * the one that started last. Before the first cue, the first; after the last, the last;
 * in a gap, the upcoming cue. Cues must be sorted by `start`.
 */
export function cueIndexAt(cues: readonly Cue[], time: number): number {
  if (cues.length === 0) return -1
  let index = indexes.get(cues)
  if (!index) {
    index = buildTimeIndex(cues)
    indexes.set(cues, index)
  }
  return index(time)
}

/**
 * Index of the cue strictly covering `time` (`start <= time <= end`), or `-1` in intros, gaps, and outros.
 */
export function activeCoveringCueIndex(cues: readonly Cue[], time: number): number {
  const candidate = cueIndexAt(cues, time)
  if (candidate < 0) return -1
  const cue = cues[candidate]
  return cue !== undefined && time >= cue.start && time <= cue.end ? candidate : -1
}

// Each immutable cue array owns one max-end tree. Search only the prefix that
// has started and skip expired subtrees, even with long nested intervals.
const indexes = new WeakMap<readonly Cue[], (time: number) => number>()

function buildTimeIndex(cues: readonly Cue[]): (time: number) => number {
  let size = 1
  while (size < cues.length) size *= 2
  const ends = new Float64Array(2 * size).fill(-Infinity)
  cues.forEach((cue, i) => { ends[size + i] = cue.end })
  for (let i = size - 1; i > 0; i--) ends[i] = Math.max(ends[2 * i]!, ends[2 * i + 1]!)
  return time => {
    let lo = 0
    let hi = cues.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (cues[mid]!.start <= time) lo = mid + 1
      else hi = mid
    }
    // Visit the latest possible interval first. Only one subtree crosses lo.
    const find = (node: number, start: number, width: number): number => {
      if (start >= lo || ends[node]! < time) return -1
      if (width === 1) return start
      const right = find(node * 2 + 1, start + width / 2, width / 2)
      return right >= 0 ? right : find(node * 2, start, width / 2)
    }
    const covering = find(1, 0, size)
    if (covering >= 0) return covering
    return Math.min(lo, cues.length - 1)
  }
}

export interface TranscriptPage {
  revision: string
  segments: Cue[]
  total: number
  nextOffset?: number
  corrected?: { at: string, by: 'manual' | 'model' | 'pipeline' }
}

export async function readPages(
  request: (offset: number, revision?: string) => Promise<TranscriptPage>,
  publish: (cues: Cue[], first: TranscriptPage) => void,
  current: () => boolean,
): Promise<void> {
  const cues: Cue[] = []
  let first: TranscriptPage | undefined
  while (current()) {
    const page = await request(cues.length, first?.revision)
    if (!current()) return
    first ??= page
    if (page.revision !== first.revision || page.total !== first.total) throw new Error(t('player2.transcriptVersionUpdated'))
    for (const cue of page.segments) cues.push({ ...cue, n: cues.length })
    const complete = cues.length === first.total
    if (!complete && (!page.segments.length || page.nextOffset !== cues.length || cues.length > first.total)) {
      throw new Error(t('player2.transcriptIncompletePage'))
    }
    if (complete || page === first) {
      const view = complete ? cues : cues.slice()
      if (!cuesSorted(view)) view.sort((a, b) => a.start - b.start)
      publish(view, first)
    }
    if (complete) return
  }
}

/** True when every cue starts at or after the one before it. */
export function cuesSorted(cues: readonly Cue[]): boolean {
  for (let index = 1; index < cues.length; index++) {
    if ((cues[index] as Cue).start < (cues[index - 1] as Cue).start) return false
  }
  return true
}

export interface Window {
  start: number
  end: number
}

/** A slice of `total` rows around `index`, at most `size` long. */
export function windowAround(total: number, index: number, size: number): Window {
  if (total <= 0 || size <= 0) return { start: 0, end: 0 }
  const length = Math.min(size, total)
  let start = Math.max(0, index - Math.floor(length / 3))
  if (start + length > total) start = total - length
  return { start, end: start + length }
}

/** Rows whose text contains `query`, ignoring case. An empty query matches nothing. */
export function findCues(cues: readonly Cue[], query: string): number[] {
  const wanted = query.trim().toLowerCase()
  if (wanted === '') return []
  return cues.flatMap((cue, index) => (cue.text.toLowerCase().includes(wanted) ? [index] : []))
}
