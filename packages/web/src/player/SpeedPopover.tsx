import { memo, useEffect, useState } from 'react'
import { t, useLocale } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'
import type { Playback } from './playback.ts'
import { PlayerPopover } from './PlayerPopover.tsx'
import { usePlaybackState } from './usePlayback.ts'
import type { Popovers } from './usePopovers.ts'
import { RATE_RANGE, SPEEDS_DESC, parseRate } from './videoHelpers.ts'
import shared from './playerShared.module.css'
import styles from './PlayerPopover.module.css'

export const SpeedPopover = memo(function SpeedPopover({ playback, popovers }: { playback: Playback; popovers: Popovers }) {
  useLocale()
  return (
    <PlayerPopover popovers={popovers} id="speed" width={136} align="center" ariaLabel={t('player.speed')}>
      <SpeedMenu playback={playback} onClose={popovers.close} />
    </PlayerPopover>
  )
})

function SpeedMenu({ playback, onClose }: { playback: Playback; onClose: () => void }) {
  const rate = usePlaybackState(playback, state => state.rate)
  const [draft, setDraft] = useState(() => String(rate))
  const [invalid, setInvalid] = useState(false)

  // The `[` and `]` keys change the rate while the menu is open.
  useEffect(() => {
    setDraft(String(rate))
    setInvalid(false)
  }, [rate])

  const apply = (next: number): void => {
    playback.applyPrefs({ rate: next })
    onClose()
  }

  return (
    <>
      <div className={styles['popTitle']}><span>{t('player2.speedTitle')}</span></div>
      <div className={styles['speedList']} role="menu" aria-label={t('player.speed')}>
        {SPEEDS_DESC.map(speed => {
          const current = Math.abs(rate - speed) < 0.001
          return (
            <button
              key={speed}
              type="button"
              role="menuitemradio"
              aria-checked={current}
              className={styles['speedItem']}
              data-active={current}
              onClick={() => apply(speed)}
            >
              <span>{speed}×</span>
              {current && <Icon name="check" size="xs" />}
            </button>
          )
        })}
      </div>
      <div className={shared['popDivider']} />
      <form
        className={styles['speedCustomRow']}
        onSubmit={event => {
          event.preventDefault()
          const next = parseRate(draft)
          if (next === null) setInvalid(true)
          else apply(next)
        }}
      >
        <div className={styles['speedCustomWrap']}>
          <input
            type="number"
            inputMode="decimal"
            min={RATE_RANGE.min}
            max={RATE_RANGE.max}
            step={0.05}
            value={draft}
            placeholder={t('player2.speedCustomPlaceholder')}
            aria-label={t('player.speedCustomValue')}
            className={styles['speedCustomInput']}
            onChange={event => {
              setDraft(event.target.value)
              setInvalid(false)
            }}
            onKeyDown={event => event.stopPropagation()}
          />
          <span className={styles['speedCustomUnit']}>×</span>
        </div>
        <button type="submit" className={styles['speedApplyBtn']}>{t('player2.apply')}</button>
      </form>
      {invalid && <p className={styles['speedError']} role="alert">{t('player2.speedRangeError')}</p>}
    </>
  )
}
