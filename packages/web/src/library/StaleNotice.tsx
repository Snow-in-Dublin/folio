import { useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import type { PreprocessPreset } from '../gateway/preprocess.ts'
import { t } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { useConfirm } from '../ui/Confirm.tsx'
import { staleAction, staleCopy } from './materialActions.ts'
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
    if (action === 'restart') {
      const choice = await confirm({
        title: t('preprocess.restartTitle'),
        message: t('preprocess.restartMessage', { title }),
        confirmLabel: t('library.staleRestart'),
        danger: true,
      })
      if (choice !== 'confirm' || !media.isCurrent()) return
    }
    setBusy(true)
    try {
      await staleAction(client, media, materialId, action, presets)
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
