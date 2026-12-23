import { memo } from 'react'
import { t, useLocale } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'
import type { Playback } from './playback.ts'
import { PlayerPopover } from './PlayerPopover.tsx'
import { usePlaybackState } from './usePlayback.ts'
import type { Popovers } from './usePopovers.ts'
import styles from './PlayerPopover.module.css'

export const VolumePopover = memo(function VolumePopover({ playback, popovers }: { playback: Playback; popovers: Popovers }) {
  useLocale()
  return (
    <PlayerPopover popovers={popovers} id="vol" width={52} align="center" ariaLabel={t('player.volume')}>
      <VolumeSlider playback={playback} />
    </PlayerPopover>
  )
})

function VolumeSlider({ playback }: { playback: Playback }) {
  const muted = usePlaybackState(playback, state => state.muted)
  const volume = usePlaybackState(playback, state => state.volume)
  const audible = muted ? 0 : volume
  const pct = `${Math.round(audible * 100)}%`
  return (
    <div className={styles['volPopover']}>
      <span className={styles['volPct']}>{pct}</span>
      <div className={styles['volVerticalBox']}>
        <div className={styles['volVerticalTrack']} aria-hidden>
          <div className={styles['volVerticalFill']} style={{ height: pct }} />
          <div className={styles['volVerticalThumb']} style={{ bottom: pct }} />
        </div>
        <input
          type="range"
          min={0}
          max={1}
          step={0.01}
          value={audible}
          aria-label={t('player.volume')}
          aria-orientation="vertical"
          className={styles['volVerticalInput']}
          onChange={event => playback.applyPrefs({ volume: Number(event.target.value), muted: false })}
        />
      </div>
      <button
        type="button"
        className={styles['volMuteBtn']}
        aria-label={audible === 0 ? t('player2.unmute') : t('player2.mute')}
        onClick={() => playback.applyPrefs({ muted: !muted })}
      >
        <Icon name={audible === 0 ? 'volume-mute' : 'volume'} size="xs" />
      </button>
    </div>
  )
}
