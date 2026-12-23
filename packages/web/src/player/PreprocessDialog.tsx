import { memo, useEffect, useId, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useApp } from '../app/AppContext.tsx'
import { t } from '../i18n/index.ts'
import { StaleNotice } from '../library/StaleNotice.tsx'
import { TaskCard } from '../library/TaskCard.tsx'
import { usePresets } from '../library/usePresets.ts'
import type { MaterialRow } from '../state/materials.ts'
import type { PreprocessStatus } from '../state/preprocess.ts'
import { Button } from '../ui/Button.tsx'
import { DialogFooter } from '../ui/DialogFooter.tsx'
import { Icon } from '../ui/Icon.tsx'
import shared from './playerShared.module.css'
import styles from './PreprocessDialog.module.css'

export interface PreprocessDialogProps {
  readonly open: boolean
  readonly material: MaterialRow
  readonly job: PreprocessStatus | undefined
  readonly onClose: () => void
}

/** Starts and follows the preprocessing of this video. */
export const PreprocessDialog = memo(function PreprocessDialog({ open, material, job, onClose }: PreprocessDialogProps) {
  const { client, connection } = useApp()
  const presets = usePresets(client, connection)
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()

  useEffect(() => {
    const element = ref.current
    if (element === null || element.open === open) return
    if (open) element.showModal()
    else element.close()
  }, [open])

  return createPortal(
    <dialog
      ref={ref}
      className={styles['preprocessDialog']}
      aria-labelledby={titleId}
      data-testid="preprocess-dialog"
      onCancel={event => {
        event.preventDefault()
        onClose()
      }}
    >
      <header className={styles['modalHeader']}>
        <h2 id={titleId} className={styles['modalTitle']}>
          {t('player.preprocess')} · {material.title}
        </h2>
        <button type="button" className={shared['modalClose']} aria-label={t('player.preprocessClose')} onClick={onClose}>
          <Icon name="close" size="md" />
        </button>
      </header>
      <div className={styles['preprocessBody']}>
        {material.stale && <StaleNotice materialId={material.id} title={material.title} presets={presets} />}
        <TaskCard materialId={material.id} title={material.title} status={job} presets={presets} />
      </div>
      <DialogFooter className={styles['modalFooter']}>
        <Button variant="secondary" onClick={onClose}>
          {t('common.close')}
        </Button>
      </DialogFooter>
    </dialog>,
    document.body,
  )
})
