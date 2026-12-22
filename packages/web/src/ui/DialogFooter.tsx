import type { ReactNode } from 'react'
import { cx } from './cx.ts'
import styles from './DialogFooter.module.css'

export interface DialogFooterProps {
  /** Optional status or selection count aligned to the left. */
  summary?: ReactNode
  /** Modal actions in standard order: cancel on the left, confirm/primary on the right. */
  children: ReactNode
  className?: string
}

/** Shared modal dialog footer enforcing consistent spacing and Cancel-left / Confirm-right order. */
export function DialogFooter({ summary, children, className }: DialogFooterProps) {
  return (
    <footer className={cx(styles['footer'], className)}>
      {summary !== undefined && <div className={styles['summary']}>{summary}</div>}
      <div className={styles['actions']}>{children}</div>
    </footer>
  )
}
