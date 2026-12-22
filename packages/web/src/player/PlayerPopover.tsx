import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import styles from './VideoPlayer.module.css'

export interface PlayerPopoverProps {
  open: boolean
  anchorRef: RefObject<HTMLElement | null>
  boundaryRef: RefObject<HTMLElement | null>
  width?: number
  align?: 'center' | 'end' | 'start'
  placement?: 'top' | 'bottom' | 'auto'
  testId?: string
  ariaLabel?: string
  onClose(): void
  children: ReactNode
}

/**
 * Bounded popover anchored inside the player's own column box (never covers adjacent note/chat panes).
 * Flips above/below, clamps horizontally within 8px inset, and caps maxHeight with internal scroll.
 */
export function PlayerPopover({
  open,
  anchorRef,
  boundaryRef,
  width = 220,
  align = 'end',
  placement = 'auto',
  testId,
  ariaLabel,
  onClose,
  children,
}: PlayerPopoverProps) {
  const popRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number; maxH: number }>({ left: 8, top: 44, maxH: 260 })

  useLayoutEffect(() => {
    if (!open) return
    const place = () => {
      const anchor = anchorRef.current
      const box = boundaryRef.current
      const pop = popRef.current
      if (!anchor || !box) return
      const ar = anchor.getBoundingClientRect()
      const br = box.getBoundingClientRect()
      const pad = 8
      const w = Math.min(width, Math.max(44, br.width - pad * 2))
      const popH = pop?.offsetHeight ?? 200

      const spaceBelow = br.bottom - ar.bottom - 6 - pad
      const spaceAbove = ar.top - br.top - 6 - pad
      const flipUp =
        placement === 'top'
          ? spaceAbove >= popH || spaceAbove > spaceBelow
          : placement === 'bottom'
            ? spaceBelow < popH && spaceAbove > spaceBelow
            : spaceBelow < popH && spaceAbove > spaceBelow
      const maxH = Math.max(100, flipUp ? spaceAbove : spaceBelow)
      const renderedH = Math.min(popH, maxH)

      const rawLeft =
        align === 'center'
          ? ar.left + ar.width / 2 - br.left - w / 2
          : align === 'start'
            ? ar.left - br.left
            : ar.right - br.left - w
      const left = Math.max(pad, Math.min(br.width - w - pad, rawLeft))
      const top = flipUp
        ? Math.max(pad, ar.top - br.top - 6 - renderedH)
        : Math.min(br.height - pad - renderedH, ar.bottom - br.top + 6)

      setPos({ left, top, maxH })
    }
    place()
    const raf = requestAnimationFrame(place)
    window.addEventListener('resize', place)
    const ro = new ResizeObserver(place)
    if (boundaryRef.current) ro.observe(boundaryRef.current)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', place)
      ro.disconnect()
    }
  }, [open, anchorRef, boundaryRef, width, align, placement])

  useEffect(() => {
    if (!open) return
    const onDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (popRef.current?.contains(target) || anchorRef.current?.contains(target)) return
      onClose()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
        anchorRef.current?.focus()
      }
    }
    document.addEventListener('pointerdown', onDown, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [open, onClose, anchorRef])

  if (!open) return null
  return (
    <div
      ref={popRef}
      role="dialog"
      aria-label={ariaLabel}
      data-testid={testId}
      className={styles['popover']}
      style={{
        left: pos.left,
        top: pos.top,
        width: `min(${width}px, calc(100% - 16px))`,
        maxHeight: pos.maxH,
      }}
    >
      {children}
    </div>
  )
}
