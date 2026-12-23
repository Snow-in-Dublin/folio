import type { CSSProperties } from 'react'
import styles from './PlayerPopover.module.css'

/** A labelled row of mutually exclusive buttons inside a popover. */
export function OptionRow<T extends string | number>({
  label,
  ariaLabel,
  options,
  isActive,
  onChoose,
  style,
}: {
  label: string
  ariaLabel?: string
  options: readonly (readonly [value: T, label: string])[]
  isActive: (value: T) => boolean
  onChoose: (value: T) => void
  style?: CSSProperties
}) {
  return (
    <div className={styles['ccRow']} role={ariaLabel === undefined ? undefined : 'group'} aria-label={ariaLabel} style={style}>
      <span>{label}</span>
      <div className={styles['ccSegGroup']}>
        {options.map(([value, text]) => (
          <button key={value} type="button" className={styles['ccSegBtn']} data-active={isActive(value)} onClick={() => onChoose(value)}>
            {text}
          </button>
        ))}
      </div>
    </div>
  )
}
