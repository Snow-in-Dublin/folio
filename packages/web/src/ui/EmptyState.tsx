import type { ReactNode } from 'react'
import { cx } from './cx.ts'
import styles from './EmptyState.module.css'

export interface EmptyStateProps {
  icon?: ReactNode
  title: string
  description?: string
  badge?: ReactNode
  actions?: ReactNode
  extra?: ReactNode
  compact?: boolean
  className?: string
  'data-testid'?: string
}

/** Unified empty/unavailable state layout with clear primary actions and optional secondary details. */
export function EmptyState({
  icon,
  title,
  description,
  badge,
  actions,
  extra,
  compact = false,
  className,
  'data-testid': testId,
}: EmptyStateProps) {
  return (
    <div className={cx(styles['empty'], compact && styles['compact'], className)} data-testid={testId}>
      {icon !== undefined && <span className={styles['icon']}>{icon}</span>}
      {badge}
      <p className={styles['title']}>{title}</p>
      {description !== undefined && <p className={styles['description']}>{description}</p>}
      {actions !== undefined && <div className={styles['actions']}>{actions}</div>}
      {extra !== undefined && <div className={styles['extra']}>{extra}</div>}
    </div>
  )
}
