import { t } from '../i18n/index.ts'
import { Button } from '../ui/Button.tsx'
import { Icon } from '../ui/Icon.tsx'
import type { Cue } from './transcript.ts'
import type { TranscriptEditing } from './useTranscriptEditing.ts'
import type { TranscriptSource } from './useTranscriptSource.ts'
import styles from './TranscriptTab.module.css'

/** Actions on the selected rows: excerpt, correct with the model, restore the original. */
export function BatchBar({
  source: { list, total, corrected },
  editing: { line, batch },
  onExcerpt,
}: {
  source: TranscriptSource
  editing: TranscriptEditing
  onExcerpt: (cues: (Cue & { index: number })[]) => void
}) {
  const { selected, correcting, restoring } = batch
  const editing = line.editing !== null
  const excerptSelected = (): void => {
    const rows = [...selected].sort((a, b) => a - b)
    onExcerpt(rows.flatMap(index => {
      const cue = list[index]
      return cue === undefined ? [] : [{ index, start: cue.start, end: cue.end, text: cue.text }]
    }))
  }
  return (
    <div className={styles['subbar']} data-testid="transcript-bar">
      <label className={styles['selectAll']}>
        <input
          type="checkbox"
          disabled={correcting || restoring}
          checked={selected.size > 0 && selected.size === list.length}
          aria-label={t('player.selectAll')}
          onChange={batch.toggleAllRows}
        />
        <span>
          {t('player2.selectAllLines', { total })}{selected.size > 0 && ` · ${t('player.selected', { n: selected.size })}`}
        </span>
      </label>
      {selected.size > 0 && (
        <Button size="sm" variant="secondary" data-testid="insert-selected-cues" onClick={excerptSelected}>
          {t('player2.excerpt')}
        </Button>
      )}
      <Button
        size="sm"
        variant="primary"
        disabled={line.saving || restoring || editing || (!correcting && selected.size === 0)}
        icon={<Icon name="ai" size="xs" />}
        data-testid="correct-selected"
        onClick={batch.correctOrCancel}
      >
        {correcting ? t('common.cancel') : t('player.correct')}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={line.saving || correcting || editing || restoring || corrected === undefined}
        icon={<Icon name="undo" size="xs" />}
        onClick={batch.restoreOriginal}
      >
        {t('player2.restoreShort')}
      </Button>
      {corrected !== undefined && (
        <span className={styles['correctedNote']} data-testid="corrected-note">
          <Icon name="check" size="xs" /> {t(`player.correctedBy.${corrected.by}`)}
        </span>
      )}
      {line.saving && <span className={styles['correctedNote']}>{t('player.saving')}</span>}
    </div>
  )
}
