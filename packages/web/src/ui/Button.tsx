import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { Icon } from './Icon.tsx'
import { cx } from './cx.ts'
import styles from './Button.module.css'

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost'
export type ButtonSize = 'md' | 'sm'

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
  busy?: boolean
  icon?: ReactNode
}

/** Shared action button with unified 28px/24px height, WCAG contrast tokens, and busy/disabled states. */
export function Button({
  variant = 'secondary',
  size = 'md',
  busy = false,
  icon,
  disabled,
  className,
  type = 'button',
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      disabled={disabled === true || busy}
      aria-busy={busy || undefined}
      data-variant={variant}
      data-size={size}
      data-busy={busy || undefined}
      className={cx(
        styles['button'],
        variant !== 'secondary' && styles[variant],
        size === 'sm' && styles['sm'],
        className,
      )}
    >
      {busy ? <Icon name="loader" size="xs" className="wb-spin" /> : icon}
      {children}
    </button>
  )
}
