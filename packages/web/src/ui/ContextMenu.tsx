import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { cx } from './cx.ts'
import styles from './ContextMenu.module.css'
import { formatKeys } from '../lib/keys.ts'

export interface MenuItem {
  label: string
  onSelect(): void
  shortcut?: string
  danger?: boolean
  disabled?: boolean
  /** Draws a separator line above this item. */
  separator?: boolean
}

export interface ContextMenuProps {
  /** Viewport coordinates of the pointer (or of the focused row for keyboard use). */
  x: number
  y: number
  items: readonly MenuItem[]
  label: string
  onClose(): void
}

/** A small popup menu: arrow keys move, Enter selects, Esc or an outside click closes. */
export function ContextMenu({ x, y, items, label, onClose }: ContextMenuProps) {
  const anchorRef = useRef<HTMLSpanElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState({ left: x, top: y })
  const [portalTarget, setPortalTarget] = useState<HTMLElement>(() => {
    if (typeof document === 'undefined') return null as unknown as HTMLElement
    const openDialog = document.activeElement instanceof HTMLElement ? document.activeElement.closest('dialog') : null
    return openDialog ?? document.body
  })

  useLayoutEffect(() => {
    const target = anchorRef.current?.closest('dialog') ?? document.body
    setPortalTarget(prev => (prev === target ? prev : target))
  }, [])

  // Keep the menu inside the viewport, then focus its first enabled item.
  useLayoutEffect(() => {
    const element = menu.current
    if (element === null) return
    const rect = element.getBoundingClientRect()
    setPosition({
      left: Math.max(4, Math.min(x, window.innerWidth - rect.width - 4)),
      top: Math.max(4, Math.min(y, window.innerHeight - rect.height - 4)),
    })
    element.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')[0]?.focus()
  }, [x, y, portalTarget])

  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      if (!menu.current?.contains(event.target as Node)) onClose()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('blur', onClose)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('blur', onClose)
    }
  }, [onClose])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const nodes = [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])') ?? [])]
    const index = nodes.indexOf(document.activeElement as HTMLElement)
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      nodes[(index + 1) % nodes.length]?.focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      nodes[(index - 1 + nodes.length) % nodes.length]?.focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      nodes[0]?.focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      nodes[nodes.length - 1]?.focus()
    } else if (event.key === 'Tab') {
      event.preventDefault()
      onClose()
    }
  }

  const content = (
    <div ref={menu} role="menu" aria-label={label} className={styles['menu']} style={position} onKeyDown={onKeyDown}>
      {items.map((item, index) => (
        <div key={item.label}>
          {item.separator === true && <div className={styles['separator']} role="separator" />}
          <div
            role="menuitem"
            tabIndex={-1}
            aria-disabled={item.disabled === true ? 'true' : undefined}
            className={cx(styles['item'], item.danger === true && styles['danger'], item.disabled === true && styles['disabled'])}
            onClick={() => {
              if (item.disabled === true) return
              onClose()
              item.onSelect()
            }}
            onKeyDown={event => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                event.stopPropagation()
                if (item.disabled !== true) {
                  onClose()
                  item.onSelect()
                }
              }
            }}
            data-index={index}
          >
            <span className={styles['itemLabel']}>{item.label}</span>
            {item.shortcut !== undefined && (
              <kbd className={styles['shortcut']} aria-hidden="true">
                {formatKeys(item.shortcut)}
              </kbd>
            )}
          </div>
        </div>
      ))}
    </div>
  )

  return (
    <>
      <span ref={anchorRef} style={{ display: 'none' }} aria-hidden="true" />
      {portalTarget ? createPortal(content, portalTarget) : content}
    </>
  )
}
