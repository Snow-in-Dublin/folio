import { memo, useEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { t, useLocale } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { Button } from '../ui/Button.tsx'
import type { Playback, PlaybackError } from './playback.ts'
import type { StageCanvas } from './playerLayout.ts'
import { SubtitleOverlay } from './SubtitleOverlay.tsx'
import type { Cue } from './transcript.ts'
import { useCurrentChapter, usePlaybackState } from './usePlayback.ts'
import type { SubtitleStyle } from './useSubtitleStyle.ts'
import type { ChapterSection } from './videoHelpers.ts'
import styles from './VideoStage.module.css'

/** A second click within this time makes it a double click, which toggles fullscreen instead of playback. */
const CLICK_DELAY_MS = 180

const ERROR_TEXT: Record<PlaybackError, MessageKey> = {
  unsupported: 'player.mediaUnsupported',
  network: 'player.mediaNetwork',
  decode: 'player.mediaDecode',
  generic: 'player.mediaGeneric',
}

export interface VideoStageProps {
  readonly playback: Playback
  readonly stageRef: RefObject<HTMLDivElement>
  /** Media URL, `undefined` for a video that is no longer registered. */
  readonly src: string | undefined
  /** Fixed height in the stacked layout. */
  readonly height: number | undefined
  readonly canvas: StageCanvas
  readonly cues: readonly Cue[]
  readonly chapters: readonly ChapterSection[]
  readonly subtitle: SubtitleStyle
  /** The scrub preview is open and needs the space of the subtitle. */
  readonly subtitleHidden: boolean
  readonly onToggleFullscreen: () => void
}

/** The picture and everything drawn over it. */
export const VideoStage = memo(function VideoStage({
  playback,
  stageRef,
  src,
  height,
  canvas,
  cues,
  chapters,
  subtitle,
  subtitleHidden,
  onToggleFullscreen,
}: VideoStageProps) {
  useLocale()
  const sourceVersion = usePlaybackState(playback, state => state.sourceVersion)
  const error = usePlaybackState(playback, state => state.error)
  const buffering = usePlaybackState(playback, state => state.buffering)
  const clickTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(clickTimer.current), [])

  return (
    <div
      ref={stageRef}
      className={styles['stage']}
      data-testid="video-stage"
      style={height === undefined ? undefined : { height: `${height}px`, aspectRatio: 'auto' }}
    >
      <video
        ref={playback.videoRef}
        key={sourceVersion}
        className={styles['video']}
        src={src}
        preload="metadata"
        {...playback.videoEvents}
        onClick={() => {
          clearTimeout(clickTimer.current)
          clickTimer.current = setTimeout(playback.togglePlay, CLICK_DELAY_MS)
        }}
        onDoubleClick={() => {
          clearTimeout(clickTimer.current)
          onToggleFullscreen()
        }}
      />
      <ChapterBadge playback={playback} chapters={chapters} />
      {error !== null ? (
        <div className={styles['overlay']} role="alert" data-testid="video-media-error">
          <p>{t(ERROR_TEXT[error])}</p>
          <Button size="sm" onClick={playback.retry}>
            {t('player.mediaRetry')}
          </Button>
        </div>
      ) : (
        <>
          {buffering && (
            <p className={styles['buffer']} role="status" data-testid="video-buffering">
              {t('player.buffering')}
            </p>
          )}
          <SubtitleOverlay playback={playback} cues={cues} canvas={canvas} subtitle={subtitle} hidden={subtitleHidden} />
        </>
      )}
    </div>
  )
})

function ChapterBadge({ playback, chapters }: { playback: Playback; chapters: readonly ChapterSection[] }) {
  const current = useCurrentChapter(playback, chapters)
  if (current === undefined) return null
  return (
    <div className={styles['stageBadge']}>
      <span className={styles['stageBadgeDot']} aria-hidden />
      <span>
        {current.index} / {String(chapters.length).padStart(2, '0')}
      </span>
    </div>
  )
}
