import * as RadixSwitch from '@radix-ui/react-switch'
import { cx } from './cx.ts'
import styles from './Switch.module.css'

export interface SwitchProps {
  id?: string
  checked: boolean
  disabled?: boolean
  ariaLabel?: string
  testId?: string
  className?: string
  onCheckedChange(checked: boolean): void
}

export function Switch({
  id,
  checked,
  disabled = false,
  ariaLabel,
  testId,
  className,
  onCheckedChange,
}: SwitchProps) {
  return (
    <RadixSwitch.Root
      id={id}
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      data-testid={testId}
      className={cx(styles['root'], className)}
      onCheckedChange={onCheckedChange}
    >
      <RadixSwitch.Thumb className={styles['thumb']} />
    </RadixSwitch.Root>
  )
}
