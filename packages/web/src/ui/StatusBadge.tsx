import type { ReactNode } from 'react'
import { cx } from './cx.ts'
import styles from './StatusBadge.module.css'

export type StatusTone = 'neutral' | 'success' | 'warning' | 'danger' | 'accent' | 'unavailable'

export interface StatusBadgeProps {
  tone?: StatusTone
  dot?: boolean
  children: ReactNode
  title?: string
  className?: string
  'data-testid'?: string
  'data-status'?: string
}

/** Compact semantic status badge with tabular numbers and explicit unavailable state styling. */
export function StatusBadge({
  tone = 'neutral',
  dot = false,
  children,
  title,
  className,
  'data-testid': testId,
  'data-status': status,
}: StatusBadgeProps) {
  return (
    <span
      className={cx(styles['badge'], tone !== 'neutral' && styles[tone], className)}
      title={title}
      data-tone={tone}
      data-status={status}
      data-testid={testId}
    >
      {dot && <span className={styles['dot']} aria-hidden />}
      {children}
    </span>
  )
}
