import { useRef } from 'react'
import type { KeyboardEvent } from 'react'
import { cx } from './cx.ts'
import styles from './SegmentedControl.module.css'

export type SegmentTone = 'neutral' | 'success' | 'warning' | 'danger'

export interface SegmentOption<T extends string> {
  value: T
  label: string
  tone?: SegmentTone
}

export interface SegmentedControlProps<T extends string> {
  ariaLabel: string
  options: readonly SegmentOption<T>[]
  value: T
  disabled?: boolean
  onChange(next: T): void
  className?: string
}

/** Roving-tabindex `radiogroup` control: single Tab stop per group, Arrow/Home/End navigation. */
export function SegmentedControl<T extends string>({
  ariaLabel,
  options,
  value,
  disabled = false,
  onChange,
  className,
}: SegmentedControlProps<T>) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([])

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    let nextIndex: number | undefined
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = (index + 1) % options.length
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = (index - 1 + options.length) % options.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = options.length - 1
    if (nextIndex === undefined) return
    event.preventDefault()
    const target = options[nextIndex]
    if (target === undefined) return
    buttons.current[nextIndex]?.focus()
    if (!disabled && target.value !== value) onChange(target.value)
  }

  return (
    <div className={cx(styles['group'], className)} role="radiogroup" aria-label={ariaLabel}>
      {options.map((option, index) => {
        const selected = option.value === value
        return (
          <button
            key={option.value}
            ref={node => {
              buttons.current[index] = node
            }}
            type="button"
            role="radio"
            tabIndex={selected ? 0 : -1}
            aria-checked={selected}
            disabled={disabled}
            data-tone={option.tone ?? 'neutral'}
            className={styles['option']}
            onClick={() => {
              if (!disabled && option.value !== value) onChange(option.value)
            }}
            onKeyDown={event => onKeyDown(event, index)}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}
