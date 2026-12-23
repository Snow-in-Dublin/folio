import { formatTimestamp } from '@folio/shared'
import { memo } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { t, useLocale } from '../i18n/index.ts'
import type { Playback } from './playback.ts'
import { PlayerPopover } from './PlayerPopover.tsx'
import { usePlaybackClock, usePlaybackState } from './usePlayback.ts'
import type { Popovers } from './usePopovers.ts'
import shared from './playerShared.module.css'
import styles from './PlayerPopover.module.css'

interface LoopPopoverProps {
  readonly playback: Playback
  readonly popovers: Popovers
}

export const LoopPopover = memo(function LoopPopover({ playback, popovers }: LoopPopoverProps) {
  useLocale()
  return (
    <PlayerPopover popovers={popovers} id="ab" width={196} align="end" ariaLabel={t('player2.abLoopAria')}>
      <LoopMenu playback={playback} onClose={popovers.close} />
    </PlayerPopover>
  )
})

/** Playhead to a tenth of a second, the precision loop points are kept in. */
const playhead = (playback: Playback): number => Math.round(playback.currentTime() * 10) / 10

function LoopMenu({ playback, onClose }: { playback: Playback; onClose: () => void }) {
  const { toast } = useApp()
  const now = usePlaybackClock(playback)
  const loopA = usePlaybackState(playback, state => state.loopA)
  const loopB = usePlaybackState(playback, state => state.loopB)

  const setStart = (): void => {
    const a = playhead(playback)
    playback.setLoop({ loopA: a, ...(loopB !== null && loopB <= a + 0.1 ? { loopB: null } : {}) })
    toast(t('player2.abSetAToast', { time: formatTimestamp(a) }), 'info')
  }
  const setEnd = (): void => {
    if (loopA === null) return
    const b = playhead(playback)
    if (b <= loopA + 0.1) {
      toast(t('player2.abBAfterA'), 'warning')
      return
    }
    playback.setLoop({ loopB: b })
    onClose()
    toast(t('player2.abStartedToast', { a: formatTimestamp(loopA), b: formatTimestamp(b) }), 'success')
  }

  return (
    <>
      <div className={styles['popTitle']}><span>{t('player2.abLoopTitle')}</span></div>
      <button type="button" className={styles['menuItem']} onClick={setStart}>
        <span className={styles['menuLabel']}>{loopA !== null ? t('player2.abResetA', { time: formatTimestamp(loopA) }) : t('player2.abSetA')}</span>
        <span className={styles['menuKbd']}>{now}</span>
      </button>
      <button type="button" className={styles['menuItem']} disabled={loopA === null} onClick={setEnd}>
        <span className={styles['menuLabel']}>{loopB !== null ? t('player2.abResetB', { time: formatTimestamp(loopB) }) : t('player2.abSetB')}</span>
        <span className={styles['menuKbd']}>{now}</span>
      </button>
      {(loopA !== null || loopB !== null) && (
        <>
          <div className={shared['popDivider']} />
          <button
            type="button"
            className={styles['menuItem']}
            data-danger="true"
            onClick={() => {
              playback.setLoop({ loopA: null, loopB: null })
              onClose()
            }}
          >
            <span className={styles['menuLabel']}>{t('player2.abClear')}</span>
          </button>
        </>
      )}
    </>
  )
}
