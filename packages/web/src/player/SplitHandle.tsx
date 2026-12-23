import { memo, useRef } from 'react'
import { t, useLocale } from '../i18n/index.ts'
import { SPLIT_KEY_STEP, SPLIT_RANGE } from './playerLayout.ts'
import styles from './VideoPlayer.module.css'

/** Drag handle between video and transcript in the stacked layout. */
export const SplitHandle = memo(function SplitHandle({
  ratio,
  available,
  onChange,
}: {
  ratio: number
  /** Height divided between the two, in pixels. */
  available: number
  onChange: (ratio: number) => void
}) {
  useLocale()
  const drag = useRef<{ startY: number; startRatio: number; available: number } | null>(null)
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="horizontal"
      aria-label={t('player2.splitHandleAria')}
      aria-valuemin={SPLIT_RANGE.min * 100}
      aria-valuemax={SPLIT_RANGE.max * 100}
      aria-valuenow={Math.round(ratio * 100)}
      className={styles['splitHandle']}
      data-testid="video-split-handle"
      onPointerDown={event => {
        if (event.button !== 0) return
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { startY: event.clientY, startRatio: ratio, available }
      }}
      onPointerMove={event => {
        const from = drag.current
        if (from !== null) onChange(from.startRatio + (event.clientY - from.startY) / from.available)
      }}
      onPointerUp={() => { drag.current = null }}
      onPointerCancel={() => { drag.current = null }}
      onLostPointerCapture={() => { drag.current = null }}
      onKeyDown={event => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        event.preventDefault()
        onChange(ratio + (event.key === 'ArrowUp' ? -SPLIT_KEY_STEP : SPLIT_KEY_STEP))
      }}
    />
  )
})
