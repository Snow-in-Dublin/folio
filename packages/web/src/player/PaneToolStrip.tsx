import { memo } from 'react'
import { t, useLocale } from '../i18n/index.ts'
import { overallPercent } from '../state/preprocess.ts'
import type { PreprocessStatus } from '../state/preprocess.ts'
import { Icon } from '../ui/Icon.tsx'
import shared from './playerShared.module.css'
import styles from './ReadingPane.module.css'

type Tone = 'danger' | 'accent' | 'warning' | 'success'

/** Label and dot colour for the preprocessing state. A running job outranks a stale result. */
export function preprocessBadge(job: PreprocessStatus | undefined, stale: boolean): { tone: Tone | undefined; running: boolean; label: string } {
  const phase = job?.phase
  if (phase === 'failed' || phase === 'interrupted') return { tone: 'danger', running: false, label: t('player2.statusFailed') }
  if (phase === 'pausing') return { tone: 'warning', running: true, label: t('preprocess.phase.pausing') }
  if (phase === 'paused') return { tone: 'warning', running: false, label: t('preprocess.phase.paused') }
  if (job !== undefined && (phase === 'running' || phase === 'queued')) return { tone: 'accent', running: true, label: `${overallPercent(job)}%` }
  if (stale) return { tone: 'warning', running: false, label: t('player2.statusStale') }
  if (phase === 'done') return { tone: 'success', running: false, label: t('player2.statusDone') }
  return { tone: undefined, running: false, label: t('player2.statusPreprocess') }
}

export interface PaneToolStripProps {
  readonly keyPointsShown: boolean
  readonly onToggleKeyPoints: () => void
  readonly job: PreprocessStatus | undefined
  readonly stale: boolean
  readonly preprocessOpen: boolean
  readonly onOpenPreprocess: () => void
}

/** Key-points toggle and preprocessing status under the tabs. */
export const PaneToolStrip = memo(function PaneToolStrip({
  keyPointsShown,
  onToggleKeyPoints,
  job,
  stale,
  preprocessOpen,
  onOpenPreprocess,
}: PaneToolStripProps) {
  useLocale()
  const { tone, running, label } = preprocessBadge(job, stale)
  const compactChip = `${shared['chip']} ${shared['chipCompact']}`
  return (
    <div className={styles['tether']}>
      <button
        type="button"
        className={compactChip}
        data-testid="keypoints-trigger"
        data-active={keyPointsShown || undefined}
        aria-pressed={keyPointsShown}
        title={keyPointsShown ? t('player2.hideKeypointsTitle') : t('player2.showKeypointsTitle')}
        onClick={onToggleKeyPoints}
      >
        <Icon name="outline" size="xs" />
        <span>{t('player2.keypoints')}</span>
      </button>
      <button
        type="button"
        className={compactChip}
        data-testid="preprocess-trigger"
        aria-haspopup="dialog"
        aria-expanded={preprocessOpen}
        title={tone === 'danger' ? t('player.preprocessErrorBadge') : t('player.preprocess')}
        onClick={onOpenPreprocess}
      >
        {running && <Icon name="loader" size="xs" className="wb-spin" />}
        {!running && tone !== undefined && <span className={styles['statusDot']} data-tone={tone} aria-hidden />}
        <span>{label}</span>
      </button>
    </div>
  )
})
