import type { TranscriptSegment } from '@folio/protocol'

/** Hard cap. A tiny target on a long video otherwise allocates millions of windows. */
export const MAX_CHUNKS = 5000

export interface ChunkPlan {
  n: number
  start: number
  end: number
}

export interface ChunkPlanParams {
  targetSec?: number
  minSec?: number
  maxSec?: number
}

const SENTENCE_END = /[。！？.!?]$/

/** A cue end is a sentence boundary when the next cue starts ≥ 0.8 s later, or the text ends a sentence. */
export function isSentenceBoundary(segment: TranscriptSegment, next: TranscriptSegment | undefined): boolean {
  if (SENTENCE_END.test(segment.text.trim())) return true
  if (next === undefined) return false
  return next.start - segment.end >= 0.8
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000
}

function assertPlanInputs(durationSec: number, target: number, min: number, max: number): void {
  if (!Number.isFinite(durationSec) || !Number.isFinite(target) || !Number.isFinite(min) || !Number.isFinite(max)) {
    throw new RangeError('分段参数必须是有限数字')
  }
  if (!(target > 0) || !(min > 0) || !(max > 0)) throw new RangeError('分段步长必须为正数')
}

/**
 * Cuts `[0, durationSec]` into windows. With subtitles, a cut lands on the
 * sentence boundary inside `[start+min, start+max]` closest to `start+target`.
 * Without a boundary the cut is exactly `start+target`. A tail shorter than
 * half of `min` merges into the previous window. Same input, same output.
 */
export function planChunks(durationSec: number, segments: readonly TranscriptSegment[], params?: ChunkPlanParams): ChunkPlan[] {
  const target = params?.targetSec ?? 180
  const min = params?.minSec ?? 60
  const max = params?.maxSec ?? 300
  if (!Number.isFinite(durationSec)) throw new RangeError('分段时长必须是有限数字')
  if (!(durationSec > 0)) return [{ n: 0, start: 0, end: 0 }]
  assertPlanInputs(durationSec, target, min, max)
  const cuts: number[] = [0]
  let start = 0
  const sorted = [...segments].sort((a, b) => a.end - b.end || a.start - b.start)
  while (start < durationSec - 1e-6) {
    const room = durationSec - start
    // A remainder no longer than one target step is the last window. Anything
    // longer is cut, and a tail under half of `min` is merged afterwards.
    if (room <= Math.min(target, max)) {
      cuts.push(durationSec)
      break
    }
    const desired = Math.min(start + target, start + max)
    let cut = desired
    if (sorted.length > 0) {
      const windowEnd = start + max
      const earliest = start + Math.min(min, target)
      const candidates = sorted.filter((segment, index) => {
        const next = sorted[index + 1]
        return segment.end >= earliest - 1e-9 && segment.end <= windowEnd + 1e-9 && isSentenceBoundary(segment, next)
      })
      const chosen = candidates.reduce<TranscriptSegment | undefined>((best, segment) => {
        if (best === undefined) return segment
        const better = Math.abs(segment.end - desired) < Math.abs(best.end - desired) - 1e-9
        const tieEarlier = Math.abs(segment.end - desired) <= Math.abs(best.end - desired) + 1e-9 && segment.end < best.end
        return better || tieEarlier ? segment : best
      }, undefined)
      cut = chosen !== undefined ? chosen.end : desired
    }
    if (cut >= durationSec) cut = durationSec
    if (cut <= start) cut = Math.min(durationSec, start + target)
    cuts.push(round(cut))
    if (cuts.length - 1 > MAX_CHUNKS) {
      throw new RangeError(`Chunk count exceeds limit (${MAX_CHUNKS}); increase chunkTargetSec`)
    }
    start = cut
  }
  if (cuts.at(-1) !== durationSec) cuts.push(durationSec)
  if (cuts.length - 1 > MAX_CHUNKS) {
    throw new RangeError(`Chunk count ${cuts.length - 1} exceeds limit (${MAX_CHUNKS}); increase chunkTargetSec`)
  }
  const halfMin = min / 2
  if (cuts.length >= 3) {
    const last = cuts.at(-1) ?? durationSec
    const prev = cuts.at(-2) ?? 0
    const before = cuts.at(-3) ?? 0
    if (last - prev < halfMin && last - before <= max) cuts.splice(-2, 1)
  }
  const plans: ChunkPlan[] = []
  for (let i = 0; i < cuts.length - 1; i += 1) {
    plans.push({ n: i, start: round(cuts[i] ?? 0), end: round(cuts[i + 1] ?? durationSec) })
  }
  return plans
}
