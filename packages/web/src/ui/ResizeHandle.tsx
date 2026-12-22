import { useRef } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import { cx } from './cx.ts'
import styles from './ResizeHandle.module.css'

export interface ResizeHandleProps {
  /** Accessible name, e.g. "调整侧边栏宽度". */
  label: string
  value: number
  min: number
  max: number
  /** Keyboard step in value units (Shift multiplies by 4). */
  step: number
  /** `1` when dragging right grows the value (handle on the right edge of the pane), `-1` for the opposite. */
  direction: 1 | -1
  /** Value units per pixel; read when a drag starts (a ratio needs the container width). Default 1. */
  unitsPerPixel?: () => number
  onChange(next: number): void
  /** Optional double-click reset handler. */
  onReset?: () => void
  /** Text for `aria-valuetext`. */
  valueText?: (value: number) => string
}

/** A draggable, keyboard-operable vertical divider between two panes (`role="separator"`). */
export function ResizeHandle({ label, value, min, max, step, direction, unitsPerPixel, onChange, onReset, valueText }: ResizeHandleProps) {
  const drag = useRef<{ startX: number; startValue: number; scale: number } | null>(null)
  const dragging = useRef(false)

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { startX: event.clientX, startValue: value, scale: unitsPerPixel?.() ?? 1 }
    dragging.current = true
    event.currentTarget.dataset['dragging'] = 'true'
    event.preventDefault()
  }
  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const state = drag.current
    if (state === null) return
    const next = state.startValue + (event.clientX - state.startX) * direction * state.scale
    onChange(Math.min(max, Math.max(min, next)))
  }
  const end = (event: PointerEvent<HTMLDivElement>): void => {
    drag.current = null
    dragging.current = false
    delete event.currentTarget.dataset['dragging']
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const amount = event.shiftKey ? step * 4 : step
    let next: number | undefined
    if (event.key === 'ArrowLeft') next = value - amount * direction
    else if (event.key === 'ArrowRight') next = value + amount * direction
    else if (event.key === 'Home') next = min
    else if (event.key === 'End') next = max
    if (next === undefined) return
    event.preventDefault()
    onChange(Math.min(max, Math.max(min, next)))
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={Math.round(value * 100) / 100}
      aria-valuemin={min}
      aria-valuemax={max}
      {...(valueText === undefined ? {} : { 'aria-valuetext': valueText(value) })}
      tabIndex={0}
      className={cx(styles['handle'])}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={onReset === undefined ? undefined : () => onReset()}
      onKeyDown={onKeyDown}
    />
  )
}
