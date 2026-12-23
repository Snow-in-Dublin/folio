import { formatTimestamp } from '@folio/shared'
import { memo } from 'react'
import { t, useLocale } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'
import type { Playback } from './playback.ts'
import { usePlaybackClock, usePlaybackState } from './usePlayback.ts'
import type { PlayerLayout } from './usePlayerLayout.ts'
import type { Popovers } from './usePopovers.ts'
import shared from './playerShared.module.css'
import styles from './ControlBar.module.css'

export interface ControlBarProps {
  readonly playback: Playback
  readonly popovers: Popovers
  readonly layout: PlayerLayout
  readonly subtitleVisible: boolean
  /** Saves the current frame to the note next to the video; `undefined` when there is none. */
  readonly onCaptureFrame: (() => void) | undefined
}

/** Play button, clock and the row of chips under the scrub bar. */
export const ControlBar = memo(function ControlBar({ playback, popovers, layout, subtitleVisible, onCaptureFrame }: ControlBarProps) {
  useLocale()
  const playing = usePlaybackState(playback, state => state.playing)
  const { open, anchors, toggle } = popovers
  const { fullscreen, wideSplit } = layout

  return (
    <div className={styles['ctrlRow']}>
      <div className={styles['ctrlLeft']}>
        <button
          type="button"
          className={styles['playBtn']}
          data-playing={playing}
          aria-label={playing ? t('player.pause') : t('player.play')}
          onClick={playback.togglePlay}
        >
          <Icon name={playing ? 'pause' : 'play'} size="xs" fill="currentColor" />
        </button>
        <Clock playback={playback} />
      </div>

      <div className={styles['ctrlRight']}>
        <LoopChip playback={playback} popovers={popovers} />
        <SpeedChip playback={playback} popovers={popovers} />
        <VolumeChip playback={playback} popovers={popovers} />
        <button
          ref={anchors.cc}
          type="button"
          className={shared['chip']}
          data-active={open === 'cc' || subtitleVisible || undefined}
          aria-haspopup="dialog"
          aria-expanded={open === 'cc'}
          aria-label={t('player.ccTitle')}
          title={t('player.ccTitle')}
          data-testid="cc-trigger"
          onClick={() => toggle('cc')}
        >
          <b>{t('player.cc')}</b>
        </button>

        {onCaptureFrame !== undefined && (
          <button
            type="button"
            className={shared['chip']}
            data-icon-only="true"
            aria-label={t('player2.captureFrame')}
            title={t('player2.captureFrame')}
            onClick={onCaptureFrame}
          >
            <Icon name="camera" size="xs" />
          </button>
        )}

        <button
          type="button"
          className={`${shared['chip']} ${styles['qShowWide']}`}
          data-icon-only="true"
          data-active={wideSplit || undefined}
          aria-label={t('player2.toggleWideSplit')}
          title={t('player2.toggleWideSplit')}
          onClick={layout.toggleWideSplit}
        >
          <Icon name="split" size="xs" />
        </button>

        <button
          type="button"
          className={`${shared['chip']} ${styles['qHideSm']}`}
          data-icon-only="true"
          data-testid="player-fullscreen"
          aria-label={fullscreen ? t('player2.exitFullscreen') : t('player2.fullscreen')}
          title={fullscreen ? t('player2.exitFullscreenShortcut') : t('player2.fullscreenShortcut')}
          onClick={layout.toggleFullscreen}
        >
          <Icon name={fullscreen ? 'minimize' : 'maximize'} size="xs" />
        </button>

        <button
          ref={anchors.more}
          type="button"
          className={shared['chip']}
          data-icon-only="true"
          data-active={open === 'more' || undefined}
          aria-haspopup="menu"
          aria-expanded={open === 'more'}
          aria-label={t('player.more')}
          title={t('player.more')}
          onClick={() => toggle('more')}
        >
          <Icon name="more" size="sm" />
        </button>
      </div>
    </div>
  )
})

function Clock({ playback }: { playback: Playback }) {
  const now = usePlaybackClock(playback)
  const duration = usePlaybackState(playback, state => state.duration)
  return (
    <span className={styles['time']} data-testid="player-time">
      <b className={styles['timeNow']}>{now}</b>
      <span className={`${styles['timeDur']} ${styles['qHideXs']}`}> / {formatTimestamp(duration || 0)}</span>
    </span>
  )
}

interface ChipProps {
  playback: Playback
  popovers: Popovers
}

function LoopChip({ playback, popovers: { open, anchors, toggle } }: ChipProps) {
  const loopA = usePlaybackState(playback, state => state.loopA)
  const loopB = usePlaybackState(playback, state => state.loopB)
  return (
    <button
      ref={anchors.ab}
      type="button"
      className={`${shared['chip']} ${styles['qHideXs']}`}
      data-pill="true"
      data-active={loopA !== null || open === 'ab' || undefined}
      aria-haspopup="dialog"
      aria-expanded={open === 'ab'}
      title={t('player2.abLoopTitle')}
      onClick={() => toggle('ab')}
    >
      <Icon name="repeat" size="xs" />
      <span>{loopA !== null && loopB !== null ? `${formatTimestamp(loopA)}–${formatTimestamp(loopB)}` : 'A–B'}</span>
    </button>
  )
}

function SpeedChip({ playback, popovers: { open, anchors, toggle } }: ChipProps) {
  const rate = usePlaybackState(playback, state => state.rate)
  return (
    <button
      ref={anchors.speed}
      type="button"
      className={`${shared['chip']} ${shared['chipMono']}`}
      data-pill="true"
      data-active={open === 'speed' || rate !== 1 || undefined}
      aria-haspopup="dialog"
      aria-expanded={open === 'speed'}
      aria-label={t('player.speed')}
      title={t('player2.speedButtonTitle')}
      data-testid="player-speed"
      onClick={() => toggle('speed')}
    >
      {rate}×
    </button>
  )
}

function VolumeChip({ playback, popovers: { open, anchors, toggle } }: ChipProps) {
  const silent = usePlaybackState(playback, state => state.muted || state.volume === 0)
  return (
    <button
      ref={anchors.vol}
      type="button"
      className={shared['chip']}
      data-icon-only="true"
      data-active={open === 'vol' || undefined}
      aria-haspopup="dialog"
      aria-expanded={open === 'vol'}
      aria-label={silent ? t('player2.unmuteShortcut') : t('player2.volumeShortcut')}
      title={t('player2.volumeMuteTitle')}
      onClick={() => toggle('vol')}
    >
      <Icon name={silent ? 'volume-mute' : 'volume'} size="sm" />
    </button>
  )
}
