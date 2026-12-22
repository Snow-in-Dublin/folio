import type { RefObject } from 'react'
import { t } from '../i18n/index.ts'
import { cx } from './cx.ts'
import { Icon } from './Icon.tsx'
import styles from './SearchInput.module.css'

export interface SearchInputProps {
  value: string
  onChange(next: string): void
  placeholder: string
  ariaLabel: string
  size?: 'sm' | 'md'
  autoFocus?: boolean
  clearLabel?: string
  testId?: string
  className?: string
  inputRef?: RefObject<HTMLInputElement>
}

/**
 * Canonical SearchInput primitive (DS v2.2).
 * Standardizes height, font family/size/weight, vertical centering, search glyph,
 * clear button, border radius, and focus-within ring across all pages and sidebars.
 */
export function SearchInput({
  value,
  onChange,
  placeholder,
  ariaLabel,
  size = 'md',
  autoFocus = false,
  clearLabel = t('ui.clearSearch'),
  testId,
  className,
  inputRef,
}: SearchInputProps) {
  return (
    <div className={cx(styles['wrap'], size === 'sm' && styles['compact'], className)}>
      <Icon name="search" size="xs" className={styles['icon']} />
      <input
        ref={inputRef}
        type="text"
        autoFocus={autoFocus}
        className={styles['input']}
        aria-label={ariaLabel}
        data-testid={testId}
        placeholder={placeholder}
        value={value}
        onChange={event => onChange(event.target.value)}
      />
      {value !== '' && (
        <button type="button" className={styles['clearBtn']} aria-label={clearLabel} onClick={() => onChange('')}>
          <Icon name="close" size="xs" />
        </button>
      )}
    </div>
  )
}
