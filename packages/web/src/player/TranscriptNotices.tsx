import { t } from '../i18n/index.ts'
import { Button } from '../ui/Button.tsx'
import type { TranscriptEditing } from './useTranscriptEditing.ts'
import type { TranscriptSource } from './useTranscriptSource.ts'
import shared from './playerShared.module.css'
import styles from './TranscriptTab.module.css'

/** Messages above the transcript about drafts, loading and corrections that need a decision. */
export function TranscriptNotices({
  source,
  editing: { line, batch, draftConflict },
  noSubtitles,
}: {
  source: TranscriptSource
  editing: TranscriptEditing
  /** The empty state already explains a failed load. */
  noSubtitles: boolean
}) {
  const { list, total, loadFailed, reload } = source
  return (
    <>
      {draftConflict && (
        <div className={shared['notice']} role="alert">
          {t('player2.draftConflictNotice')}
          <Button size="sm" className={shared['inlineBtn']} onClick={line.keepDraft}>
            {t('player2.keepDraftAndReload')}
          </Button>
        </div>
      )}
      {line.keptDraft !== undefined && (
        <div className={shared['notice']}>
          <textarea aria-label={t('player2.draftReviewAria')} className={styles['draftBox']} readOnly value={line.keptDraft} />
          <Button size="sm" onClick={line.discardKeptDraft}>{t('player2.closeDraft')}</Button>
        </div>
      )}
      {loadFailed && !noSubtitles && (
        <div className={shared['notice']}>
          <Button size="sm" onClick={reload}>{t('player2.transcriptLoadFailedRetry')}</Button>
        </div>
      )}
      {list.length < total && (
        <p className={shared['notice']} role="status">{t('player2.transcriptLoadingProgress', { loaded: list.length, total })}</p>
      )}
      {batch.review.length > 0 && (
        <details className={shared['notice']} open>
          <summary>{t('player2.reviewConflictSummary')}</summary>
          {batch.review.map(({ n, before, text }) => (
            <p key={n}>{t('player2.reviewLinePrefix', { n: n + 1 })}<del>{before}</del> → <ins>{text}</ins></p>
          ))}
          <Button size="sm" onClick={batch.closeReview}>{t('player2.closeDiff')}</Button>
        </details>
      )}
    </>
  )
}
