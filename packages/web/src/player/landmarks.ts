import { formatTimestamp } from '@folio/shared'
import type { ScrollLandmark } from './SubtitleScrollbar.tsx'
import type { Cue } from './transcript.ts'
import type { ChapterSection } from './videoHelpers.ts'

export type LandmarkTarget = { kind: 'chapter'; id: string } | { kind: 'cue'; row: number }

/** Marks on the transcript scrollbar: chapter starts, then search matches. */
export function buildLandmarks({
  cues,
  chapterRows,
  currentChapterId,
  matches,
  matchPosition,
}: {
  cues: readonly Cue[]
  chapterRows: ReadonlyMap<number, ChapterSection>
  currentChapterId: string | undefined
  /** Rows matching the open search; empty while it is closed. */
  matches: readonly number[]
  matchPosition: number
}): ScrollLandmark[] {
  const count = Math.max(1, cues.length)
  const marks: ScrollLandmark[] = []
  for (const [row, chapter] of chapterRows) {
    marks.push({
      id: `ch:${chapter.id}`,
      label: chapter.title,
      meta: formatTimestamp(chapter.start),
      ratio: (row + 0.3) / count,
      active: currentChapterId === chapter.id,
      kind: 'chapter',
    })
  }
  matches.forEach((row, position) => {
    const cue = cues[row]
    if (cue === undefined) return
    marks.push({
      id: `sm:${row}`,
      label: cue.text.slice(0, 22),
      meta: formatTimestamp(cue.start),
      ratio: (row + 0.5) / count,
      active: position === matchPosition % matches.length,
      kind: 'search',
    })
  })
  return marks
}

export function landmarkTarget(id: string): LandmarkTarget {
  return id.startsWith('ch:') ? { kind: 'chapter', id: id.slice(3) } : { kind: 'cue', row: Number(id.slice(3)) }
}
