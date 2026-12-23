export interface Size {
  readonly width: number
  readonly height: number
}

/** Player width from which video and transcript can sit side by side. */
export const WIDE_SPLIT_MIN_WIDTH = 860
export const SPLIT_RANGE = { min: 0.3, max: 0.76 } as const
export const SPLIT_KEY_STEP = 0.04

const HANDLE_HEIGHT = 5
const MIN_STAGE_HEIGHT = 140
const MIN_PANE_HEIGHT = 160
/** Room kept for the tab bar and the empty-transcript card when there are no subtitles. */
const NO_SUBTITLES_PANE_HEIGHT = 130

export function clampSplit(ratio: number): number {
  return Math.max(SPLIT_RANGE.min, Math.min(SPLIT_RANGE.max, Math.round(ratio * 1000) / 1000))
}

/** Height shared by the stage and the transcript when they are stacked. */
export function splitHeight(player: Size, controlsHeight: number): number {
  return Math.max(220, player.height - controlsHeight - HANDLE_HEIGHT)
}

/** Height of the video in the stacked layout. Without subtitles the video takes what its shape allows. */
export function stackedStageHeight({
  player,
  controlsHeight,
  splitRatio,
  noSubtitles,
  aspect,
}: {
  player: Size
  controlsHeight: number
  splitRatio: number
  noSubtitles: boolean
  /** Width divided by height of the video, 0 while unknown. */
  aspect: number
}): number {
  if (noSubtitles) {
    const natural = player.width > 0 ? Math.round(player.width / (aspect > 0 ? aspect : 16 / 9)) : player.height
    return Math.max(MIN_STAGE_HEIGHT, Math.min(player.height - controlsHeight - NO_SUBTITLES_PANE_HEIGHT, natural))
  }
  const available = splitHeight(player, controlsHeight)
  return Math.max(MIN_STAGE_HEIGHT, Math.min(available - MIN_PANE_HEIGHT, Math.round(available * splitRatio)))
}

/** Stage size plus the aspect ratio of the picture in it, 0 while unknown. */
export interface StageCanvas extends Size {
  readonly aspect: number
}

export function measureCanvas(stage: HTMLElement, video: HTMLVideoElement): StageCanvas {
  const { width, height } = stage.getBoundingClientRect()
  return { width, height, aspect: video.videoHeight ? video.videoWidth / video.videoHeight : 0 }
}
