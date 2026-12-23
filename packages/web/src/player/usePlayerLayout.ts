import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type { Playback } from './playback.ts'
import { WIDE_SPLIT_MIN_WIDTH, clampSplit, measureCanvas, splitHeight, stackedStageHeight } from './playerLayout.ts'
import type { Size, StageCanvas } from './playerLayout.ts'
import { useElementSize } from './useElementSize.ts'
import { useEvent } from './useEvent.ts'
import { usePlaybackState } from './usePlayback.ts'
import { VIDEO_SPLIT_STORAGE_KEY, WIDE_SPLIT_STORAGE_KEY, readFlag, readVideoSplit, writeSetting } from './videoHelpers.ts'

export interface PlayerLayout {
  readonly rootRef: RefObject<HTMLDivElement>
  readonly mediaColRef: RefObject<HTMLElement>
  readonly stageRef: RefObject<HTMLDivElement>
  readonly controlsRef: RefObject<HTMLDivElement>
  readonly playerWidth: number
  readonly canvas: StageCanvas
  /** Only the tab bar of the reading pane is shown. */
  readonly folded: boolean
  readonly fullscreen: boolean
  /** The user asked for video and transcript side by side; `sideBySide` also needs the room for it. */
  readonly wideSplit: boolean
  readonly sideBySide: boolean
  /** Share of the stacked height given to the video. */
  readonly splitRatio: number
  readonly splitHeight: number
  /** Fixed stage height in the stacked layout, `undefined` where CSS decides. */
  readonly stageHeight: number | undefined
  toggleFold(): void
  /** Shows the pane without remembering it as the user's choice. */
  unfold(): void
  toggleFullscreen(): void
  toggleWideSplit(): void
  setSplitRatio(ratio: number): void
}

const foldKey = (materialId: string): string => `folio:sub-fold:${materialId}`

/** Sizes of the player's parts and the choices that arrange them. */
export function usePlayerLayout({
  materialId,
  playback,
  active,
  noSubtitles,
}: {
  materialId: string
  playback: Playback
  active: boolean
  noSubtitles: boolean
}): PlayerLayout {
  const rootRef = useRef<HTMLDivElement>(null)
  const mediaColRef = useRef<HTMLElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const controlsRef = useRef<HTMLDivElement>(null)
  const [player, setPlayer] = useState<Size>({ width: 0, height: 0 })
  const [controlsHeight, setControlsHeight] = useState(64)
  const [canvas, setCanvas] = useState<StageCanvas>({ width: 0, height: 0, aspect: 0 })
  const [fullscreen, setFullscreen] = useState(false)
  const [folded, setFolded] = useState(() => readFlag(foldKey(materialId)))
  const [wideSplit, setWideSplit] = useState(() => readFlag(WIDE_SPLIT_STORAGE_KEY))
  const [splitRatio, setRatio] = useState(readVideoSplit)
  const sourceVersion = usePlaybackState(playback, state => state.sourceVersion)

  useElementSize(rootRef, useEvent(element => setPlayer({ width: element.clientWidth, height: element.clientHeight })), active)
  useElementSize(controlsRef, useEvent(element => {
    if (element.offsetHeight > 0) setControlsHeight(element.offsetHeight)
  }))

  useLayoutEffect(() => {
    const stage = stageRef.current
    const video = playback.videoRef.current
    if (stage === null || video === null) return
    const measure = (): void => setCanvas(measureCanvas(stage, video))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(stage)
    video.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      video.removeEventListener('resize', measure)
    }
  }, [playback, sourceVersion])

  useEffect(() => {
    const onChange = (): void => {
      const element = document.fullscreenElement
      setFullscreen(element === mediaColRef.current || element === stageRef.current)
    }
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])

  const toggleFold = useEvent((): void => {
    setFolded(!folded)
    writeSetting(foldKey(materialId), folded ? '0' : '1')
  })
  const unfold = useEvent((): void => setFolded(false))
  const toggleWideSplit = useEvent((): void => {
    setWideSplit(!wideSplit)
    writeSetting(WIDE_SPLIT_STORAGE_KEY, wideSplit ? '0' : '1')
  })
  const setSplitRatio = useEvent((ratio: number): void => {
    const next = clampSplit(ratio)
    setRatio(next)
    writeSetting(VIDEO_SPLIT_STORAGE_KEY, String(next))
  })
  const toggleFullscreen = useEvent((): void => {
    const target = mediaColRef.current ?? stageRef.current
    if (target === null) return
    if (document.fullscreenElement === target || document.fullscreenElement === stageRef.current) {
      void document.exitFullscreen().catch(() => undefined)
    } else if (typeof target.requestFullscreen === 'function') {
      void target.requestFullscreen().catch(() => undefined)
    }
  })

  const sideBySide = player.width >= WIDE_SPLIT_MIN_WIDTH && wideSplit && !folded
  const stageHeight = sideBySide || fullscreen || folded || player.height <= 0
    ? undefined
    : stackedStageHeight({ player, controlsHeight, splitRatio, noSubtitles, aspect: canvas.aspect })
  const available = splitHeight(player, controlsHeight)

  return useMemo(
    () => ({
      rootRef, mediaColRef, stageRef, controlsRef,
      playerWidth: player.width, canvas, folded, fullscreen, wideSplit, sideBySide, splitRatio, splitHeight: available, stageHeight,
      toggleFold, unfold, toggleFullscreen, toggleWideSplit, setSplitRatio,
    }),
    [
      player.width, canvas, folded, fullscreen, wideSplit, sideBySide, splitRatio, available, stageHeight,
      toggleFold, unfold, toggleFullscreen, toggleWideSplit, setSplitRatio,
    ],
  )
}
