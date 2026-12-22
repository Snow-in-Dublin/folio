import { forwardRef } from 'react'
import type { InputHTMLAttributes } from 'react'
import { cx } from './cx.ts'
import styles from './Input.module.css'

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> {
  compact?: boolean
  mono?: boolean
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { compact = false, mono = false, className, type = 'text', ...rest },
  ref,
) {
  return (
    <input
      ref={ref}
      type={type}
      className={cx(styles['input'], compact && styles['compact'], mono && styles['mono'], className)}
      {...rest}
    />
  )
})
