import { formatTimestamp } from '@folio/shared'
import { memo, useMemo, useState } from 'react'
import { t, useLocale } from '../i18n/index.ts'
import { segmentFill, timelineSegments } from './outline.ts'
import type { Playback } from './playback.ts'
import { ScrubTooltip } from './ScrubTooltip.tsx'
import type { ScrubPoint } from './ScrubTooltip.tsx'
import type { Cue } from './transcript.ts'
import { usePlaybackState } from './usePlayback.ts'
import type { ChapterSection, VideoBookmark } from './videoHelpers.ts'
import styles from './Timeline.module.css'

export interface TimelineProps {
  readonly playback: Playback
  readonly src: string | undefined
  readonly cues: readonly Cue[]
  readonly chapters: readonly ChapterSection[]
  readonly bookmarks: readonly VideoBookmark[]
  readonly playerWidth: number
  /** The pointer started or stopped previewing a position. */
  readonly onPreviewChange: (previewing: boolean) => void
}

/** Scrub bar with chapter segments, the A-B loop, bookmarks and a hover preview. */
export const Timeline = memo(function Timeline({ playback, src, cues, chapters, bookmarks, playerWidth, onPreviewChange }: TimelineProps) {
  useLocale()
  const time = usePlaybackState(playback, state => state.time)
  const duration = usePlaybackState(playback, state => state.duration)
  const bufferedEnd = usePlaybackState(playback, state => state.bufferedEnd)
  const [hover, setHover] = useState<ScrubPoint | null>(null)
  const segments = useMemo(() => timelineSegments(chapters, duration), [chapters, duration])
  const playedPct = duration > 0 ? Math.max(0, Math.min(100, (time / duration) * 100)) : 0
  const bufferedPct = duration > 0 ? Math.max(playedPct, Math.min(100, (bufferedEnd / duration) * 100)) : 0

  return (
    <div
      className={styles['scrubWrap']}
      onPointerMove={event => {
        if (!(duration > 0)) return
        const rect = event.currentTarget.getBoundingClientRect()
        if (rect.width <= 0) return
        const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
        setHover({ time: ratio * duration, pct: ratio * 100 })
        onPreviewChange(true)
      }}
      onPointerLeave={() => {
        setHover(null)
        onPreviewChange(false)
      }}
    >
      <div className={styles['track']} aria-hidden>
        {segments.map(segment => (
          <div key={segment.id} className={styles['seg']} style={{ flex: Math.max(1, segment.end - segment.start) }}>
            <div className={styles['segBuf']} style={{ width: `${segmentFill(segment, duration, bufferedPct)}%` }} />
            <div className={styles['segFill']} style={{ width: `${segmentFill(segment, duration, playedPct)}%` }} />
          </div>
        ))}
      </div>

      {duration > 0 && <LoopMarks playback={playback} duration={duration} />}

      <input
        className={styles['scrub']}
        type="range"
        min={0}
        max={duration || 0}
        step={0.1}
        value={Math.min(time, duration || time)}
        aria-label={t('player.scrub')}
        onChange={event => playback.seek(Number(event.target.value))}
      />
      <div className={styles['thumb']} style={{ left: `${playedPct}%` }} aria-hidden />

      {duration > 0 && <BookmarkPins bookmarks={bookmarks} duration={duration} onSeek={playback.seek} />}
      {hover !== null && <ScrubTooltip point={hover} src={src} cues={cues} chapters={chapters} playerWidth={playerWidth} />}
    </div>
  )
})

const LoopMarks = memo(function LoopMarks({ playback, duration }: { playback: Playback; duration: number }) {
  const loopA = usePlaybackState(playback, state => state.loopA)
  const loopB = usePlaybackState(playback, state => state.loopB)
  if (loopA === null || (loopB !== null && loopB <= loopA)) return null
  const left = `${(loopA / duration) * 100}%`
  return (
    <>
      {loopB === null ? (
        <div className={styles['loopMarkA']} style={{ left }} aria-hidden />
      ) : (
        <div className={styles['loopSpan']} style={{ left, width: `${((loopB - loopA) / duration) * 100}%` }} aria-hidden />
      )}
      <div className={styles['loopCap']} style={{ left }} aria-hidden>A</div>
      {loopB !== null && <div className={styles['loopCap']} style={{ left: `${(loopB / duration) * 100}%` }} aria-hidden>B</div>}
    </>
  )
})

const BookmarkPins = memo(function BookmarkPins({
  bookmarks,
  duration,
  onSeek,
}: {
  bookmarks: readonly VideoBookmark[]
  duration: number
  onSeek: (time: number) => void
}) {
  useLocale()
  return bookmarks.map(({ time, label }) => {
    const desc = label ? `${formatTimestamp(time)} · ${label}` : formatTimestamp(time)
    return (
      <button
        key={time}
        type="button"
        className={styles['bmPin']}
        style={{ left: `${Math.max(0, Math.min(100, (time / duration) * 100))}%` }}
        title={t('player2.bookmarkPinTitle', { desc })}
        aria-label={t('player2.bookmarkPinAria', { desc })}
        data-testid="scrub-bookmark-dot"
        onClick={event => {
          event.stopPropagation()
          onSeek(time)
        }}
      />
    )
  })
})
