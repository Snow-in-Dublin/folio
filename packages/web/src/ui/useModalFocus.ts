import { useEffect, useRef } from 'react'

function canReceiveFocus(el: HTMLElement | null): el is HTMLElement {
  if (el === null || !el.isConnected || el.hasAttribute('disabled')) return false
  if (el.closest('[hidden]') !== null) return false
  if (typeof el.checkVisibility === 'function') return el.checkVisibility()
  return el.getClientRects().length > 0
}

/**
 * Remembers the focused element when a modal dialog opens and restores focus to it
 * when the modal closes, falling back to `fallbackSelector` if the opener is hidden.
 */
export function useModalFocusRestore(active = true, fallbackSelector?: string): void {
  const openerRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!active) return
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    return () => {
      const target = openerRef.current
      openerRef.current = null
      queueMicrotask(() => {
        if (canReceiveFocus(target)) {
          target.focus()
          return
        }
        if (fallbackSelector !== undefined) {
          const fallback = document.querySelector<HTMLElement>(fallbackSelector)
          if (canReceiveFocus(fallback)) fallback.focus()
        }
      })
    }
  }, [active, fallbackSelector])
}
