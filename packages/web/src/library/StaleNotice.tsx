import { useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import type { PreprocessPreset } from '../gateway/preprocess.ts'
import { t } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { useConfirm } from '../ui/Confirm.tsx'
import { resolveRestartTranscriptRevision, staleAction, staleCopy } from './materialActions.ts'
import styles from './StaleNotice.module.css'

/** Source fingerprint no longer matches the file. Restart reprocesses; refresh accepts the change. */
export function StaleNotice({
  materialId,
  title,
  presets,
}: {
  materialId: string
  title: string
  presets: readonly PreprocessPreset[]
}) {
  const { client, toast, media } = useApp()
  const confirm = useConfirm()
  const [busy, setBusy] = useState(false)

  const run = async (action: 'restart' | 'ignore'): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      let expectedTranscriptRevision: string | undefined
      if (action === 'restart') {
        const resolved = await resolveRestartTranscriptRevision(client, materialId, media.read().jobs.get(materialId)?.transcriptRevision)
        if (!media.isCurrent()) return
        if (resolved.revision === undefined) {
          toast(
            resolved.error !== undefined ? describeError(resolved.error) : t('preprocess.restartVersionUnavailable'),
            'error',
          )
          return
        }
        expectedTranscriptRevision = resolved.revision
        const choice = await confirm({
          title: t('preprocess.restartTitle'),
          message: t('preprocess.restartMessage', { title }),
          confirmLabel: t('library.staleRestart'),
          danger: true,
        })
        if (choice !== 'confirm' || !media.isCurrent()) return
      }
      await staleAction(client, media, materialId, action, presets, expectedTranscriptRevision)
    } catch (error) {
      if (media.isCurrent()) toast(describeError(error), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={styles['notice']} data-testid="material-stale" role="status">
      <p className={styles['text']}>{staleCopy()}</p>
      <div className={styles['actions']}>
        <button type="button" className={styles['restart']} disabled={busy} onClick={() => void run('restart')}>
          {t('library.staleRestart')}
        </button>
        <button type="button" className={styles['ignore']} disabled={busy} onClick={() => void run('ignore')}>
          {t('library.staleIgnore')}
        </button>
      </div>
    </div>
  )
}
