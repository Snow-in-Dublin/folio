import { formatTimestamp } from '@folio/shared'
import { useEffect, useState } from 'react'
import { activeCoveringCueIndex } from './transcript.ts'
import type { Cue } from './transcript.ts'
import { getCachedVideoFrame, requestVideoFrame } from './videoFramePreview.ts'
import type { ChapterSection } from './videoHelpers.ts'
import styles from './Timeline.module.css'

/** Wait for the pointer to settle before decoding a frame. */
const FRAME_DELAY_MS = 90
const FRAME_WIDTH = 320
const HALF_TOOLTIP_WIDTH = 108

export interface ScrubPoint {
  readonly time: number
  readonly pct: number
}

/** Position of the tooltip along the bar in percent, kept inside the player. */
export function tooltipLeft(pct: number, playerWidth: number): number {
  const width = playerWidth || 480
  const half = Math.min(HALF_TOOLTIP_WIDTH, width * 0.45)
  const centre = Math.max(half + 8, Math.min(width - half - 8, (pct / 100) * width))
  return (centre / width) * 100
}

function useVideoFrame(src: string | undefined, second: number): string | null {
  const [frame, setFrame] = useState<string | null>(null)
  useEffect(() => {
    if (!src) {
      setFrame(null)
      return
    }
    const cached = getCachedVideoFrame(src, second)
    if (cached !== undefined) {
      setFrame(cached)
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      void requestVideoFrame(src, second, FRAME_WIDTH).then(url => {
        if (!cancelled) setFrame(url)
      })
    }, FRAME_DELAY_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [src, second])
  return frame
}

/** What is at the hovered position: a frame, the time, the chapter and the cue. */
export function ScrubTooltip({
  point,
  src,
  cues,
  chapters,
  playerWidth,
}: {
  point: ScrubPoint
  src: string | undefined
  cues: readonly Cue[]
  chapters: readonly ChapterSection[]
  playerWidth: number
}) {
  const frame = useVideoFrame(src, Math.floor(point.time))
  const cue = cues[activeCoveringCueIndex(cues, point.time)]
  const chapter = chapters.findLast(item => point.time >= item.start)
  return (
    <div className={styles['scrubTooltip']} style={{ left: `${tooltipLeft(point.pct, playerWidth)}%` }} data-testid="scrub-hover-tooltip">
      {frame !== null && <img src={frame} alt="" className={styles['scrubTooltipFrame']} />}
      <div className={styles['scrubTooltipHead']}>
        <span className={styles['scrubTooltipTime']}>{formatTimestamp(point.time)}</span>
        {chapter !== undefined && (
          <span className={styles['scrubTooltipCh']}>{chapter.index} · {chapter.title}</span>
        )}
      </div>
      {cue !== undefined && <span className={styles['scrubTooltipText']}>{cue.text}</span>}
    </div>
  )
}
