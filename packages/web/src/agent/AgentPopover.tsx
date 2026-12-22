import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import { createPortal } from 'react-dom'
import styles from './AgentPanel.module.css'

export interface AgentPopoverProps {
  open: boolean
  anchorRef: RefObject<HTMLElement | null>
  boundaryRef: RefObject<HTMLElement | null>
  width?: number
  align?: 'start' | 'center' | 'end'
  side?: 'auto' | 'top' | 'bottom'
  ariaLabel?: string
  testId?: string
  onClose(): void
  children: ReactNode
}

/** Bounded popover strictly contained within the Agent column bounds. */
export function AgentPopover({
  open,
  anchorRef,
  boundaryRef,
  width = 248,
  align = 'start',
  side = 'auto',
  ariaLabel,
  testId,
  onClose,
  children,
}: AgentPopoverProps) {
  const popRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number; maxH: number }>({ left: 8, top: 48, maxH: 300 })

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
      const w = Math.min(width, Math.max(80, br.width - pad * 2))
      const popH = pop?.offsetHeight ?? 200

      const spaceBelow = br.bottom - ar.bottom - 6 - pad
      const spaceAbove = ar.top - br.top - 6 - pad
      const flipUp = side === 'top' ? true : side === 'bottom' ? false : spaceBelow < Math.min(popH, 160) && spaceAbove > spaceBelow
      const maxH = Math.max(100, flipUp ? spaceAbove : spaceBelow)
      const renderedH = Math.min(popH, maxH)

      const rawLeft =
        align === 'center'
          ? ar.left + ar.width / 2 - br.left - w / 2
          : align === 'end'
            ? ar.right - br.left - w
            : ar.left - br.left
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
  }, [open, anchorRef, boundaryRef, width, align, side])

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
  const content = (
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
  return boundaryRef.current ? createPortal(content, boundaryRef.current) : content
}
