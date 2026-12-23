import { useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type { Playback } from './playback.ts'
import { activeCoveringCueIndex, cueIndexAt } from './transcript.ts'
import type { Cue } from './transcript.ts'
import { useEvent } from './useEvent.ts'
import { HEADER_CLEARANCE } from './useVirtualRows.ts'
import type { VirtualRows } from './useVirtualRows.ts'

/** Slightly longer than the row's flash animation. */
const FLASH_MS = 1450
export const FOLLOW_CLEARANCE = 56

/** Highlights the cue being spoken and keeps it in view until the user scrolls away. */
export function useFollowPlayback({
  playback,
  cues,
  rows,
  scrollerRef,
  visible,
  paused,
}: {
  playback: Playback
  cues: readonly Cue[]
  rows: VirtualRows
  scrollerRef: RefObject<HTMLElement | null>
  /** The subtitles tab is the selected one. */
  visible: boolean
  /** Rows are being edited or selected, so the list must hold still. */
  paused: boolean
}) {
  /** Row covering the playhead, -1 between cues. */
  const [activeRow, setActiveRow] = useState(0)
  /** The active row was just jumped to. */
  const [flash, setFlash] = useState(false)
  const [following, setFollowing] = useState(true)
  const [offScreen, setOffScreen] = useState(false)
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => clearTimeout(flashTimer.current), [])

  const onTick = useEvent((time: number): void => {
    if (cues.length === 0) return
    setActiveRow(activeCoveringCueIndex(cues, time))
    const node = scrollerRef.current
    if (node === null) return
    const nearest = cueIndexAt(cues, time)
    const inView = rows.isVisible(nearest)
    if (visible && following && !paused && playback.videoRef.current?.paused === false) {
      if (!inView) rows.scrollToRow(nearest, Math.max(HEADER_CLEARANCE, node.clientHeight / 3))
      setOffScreen(false)
    } else {
      setOffScreen(!inView)
    }
  })

  const onSeek = useEvent((time: number): void => {
    if (cues.length === 0) return
    setActiveRow(activeCoveringCueIndex(cues, time))
    setFlash(true)
    clearTimeout(flashTimer.current)
    flashTimer.current = setTimeout(() => setFlash(false), FLASH_MS)
    setFollowing(true)
    const nearest = cueIndexAt(cues, time)
    if (visible && !rows.isVisible(nearest)) rows.scrollToRow(nearest)
    setOffScreen(false)
  })

  useEffect(() => playback.listen({ onTick, onSeek }), [playback, onTick, onSeek])

  const onScroll = useEvent((top: number): void => {
    if (!rows.onScroll(top)) return
    setFollowing(false)
    if (cues.length > 0) setOffScreen(!rows.isVisible(cueIndexAt(cues, playback.currentTime())))
  })

  const stop = useEvent((): void => setFollowing(false))
  const resume = useEvent((): void => {
    setFollowing(true)
    rows.scrollToRow(cueIndexAt(cues, playback.currentTime()), FOLLOW_CLEARANCE)
    setOffScreen(false)
  })

  return { activeRow, flash, astray: !following && offScreen, onScroll, stop, resume }
}
