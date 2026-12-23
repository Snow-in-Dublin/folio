import { t } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'
import type { NoteCapture } from './useNoteCapture.ts'
import styles from './ReadingPane.module.css'

/** Says where the last excerpt went, with links to look at it or take it back. */
export function ReceiptBar({ notes }: { notes: NoteCapture }) {
  const { receipt, viewReceipt, undoReceipt, closeReceipt } = notes
  if (receipt === null) return null
  return (
    <div className={styles['receipt']} role="status" data-testid="excerpt-receipt">
      <span className={styles['receiptLabel']}>{receipt.label}</span>
      <button type="button" className={styles['receiptAction']} onClick={viewReceipt}>
        {t('player2.receiptView')}
      </button>
      {receipt.undo !== undefined && (
        <button type="button" className={styles['receiptAction']} onClick={undoReceipt}>
          {t('player2.receiptUndo')}
        </button>
      )}
      <button type="button" className={styles['receiptClose']} aria-label={t('player2.closeReceiptAria')} onClick={closeReceipt}>
        <Icon name="close" size="xs" />
      </button>
    </div>
  )
}
