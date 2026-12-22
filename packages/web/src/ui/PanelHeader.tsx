import type { ReactNode } from 'react'
import { cx } from './cx.ts'
import styles from './PanelHeader.module.css'

export interface PanelHeaderProps {
  title: string
  icon?: ReactNode
  actions?: ReactNode
  className?: string
}

/** Unified 36px panel header shared across sidebar panels and right-hand drawers. */
export function PanelHeader({ title, icon, actions, className }: PanelHeaderProps) {
  return (
    <div className={cx(styles['header'], className)}>
      {icon !== undefined && <span className={styles['icon']}>{icon}</span>}
      <h2 className={styles['title']}>{title}</h2>
      {actions !== undefined && <div className={styles['actions']}>{actions}</div>}
    </div>
  )
}
