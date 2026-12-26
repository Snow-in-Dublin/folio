import * as RadixCheckbox from '@radix-ui/react-checkbox'
import { cx } from './cx.ts'
import { Icon } from './Icon.tsx'
import styles from './Checkbox.module.css'

export interface CheckboxProps {
  id?: string
  checked: boolean | 'indeterminate'
  disabled?: boolean
  ariaLabel?: string
  testId?: string
  className?: string
  onCheckedChange(checked: boolean): void
}

export function Checkbox({
  id,
  checked,
  disabled = false,
  ariaLabel,
  testId,
  className,
  onCheckedChange,
}: CheckboxProps) {
  return (
    <RadixCheckbox.Root
      id={id}
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      data-testid={testId}
      className={cx(styles['root'], className)}
      onCheckedChange={value => onCheckedChange(value === true)}
    >
      <RadixCheckbox.Indicator className={styles['indicator']}>
        {checked === 'indeterminate' ? <span className={styles['dash']} aria-hidden /> : <Icon name="check" size="xs" />}
      </RadixCheckbox.Indicator>
    </RadixCheckbox.Root>
  )
}
