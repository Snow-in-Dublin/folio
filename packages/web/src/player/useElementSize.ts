import { useLayoutEffect } from 'react'
import type { RefObject } from 'react'

/** Calls `measure` with the element before paint and again whenever its size changes. `key` re-attaches it. */
export function useElementSize(ref: RefObject<HTMLElement | null>, measure: (element: HTMLElement) => void, key?: unknown): void {
  useLayoutEffect(() => {
    const element = ref.current
    if (element === null) return
    measure(element)
    const observer = new ResizeObserver(() => measure(element))
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref, measure, key])
}
