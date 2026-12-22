import type { ReactNode, RefObject } from 'react'
import { t } from '../i18n/index.ts'
import { SearchInput } from './SearchInput.tsx'
import styles from './SidebarFilterBar.module.css'

export interface SidebarFilterBarProps {
  value: string
  onChange(next: string): void
  placeholder: string
  ariaLabel: string
  clearLabel?: string
  testId?: string
  inputRef?: RefObject<HTMLInputElement>
  actions?: ReactNode
}

/**
 * Canonical sidebar filter/search bar (DS v2.2) delegating directly to SearchInput.
 */
export function SidebarFilterBar({
  value,
  onChange,
  placeholder,
  ariaLabel,
  clearLabel = t('ui.clearSearch'),
  testId,
  inputRef,
  actions,
}: SidebarFilterBarProps) {
  return (
    <div className={styles['bar']}>
      <SearchInput
        size="sm"
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        ariaLabel={ariaLabel}
        clearLabel={clearLabel}
        {...(testId === undefined ? {} : { testId })}
        {...(inputRef === undefined ? {} : { inputRef })}
      />
      {actions !== undefined && <div className={styles['actions']}>{actions}</div>}
    </div>
  )
}
