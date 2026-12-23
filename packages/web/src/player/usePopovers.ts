import { useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { useEvent } from './useEvent.ts'
import type { PopId } from './videoHelpers.ts'

export type PopoverId = NonNullable<PopId>

export interface Popovers {
  readonly open: PopId
  /** Buttons the popovers hang from. */
  readonly anchors: Readonly<Record<PopoverId, RefObject<HTMLButtonElement>>>
  /** Element the popovers must stay inside. */
  readonly boundaryRef: RefObject<HTMLElement>
  show(id: PopoverId): void
  toggle(id: PopoverId): void
  close(): void
}

/** The control bar's popovers, of which at most one is open. */
export function usePopovers(boundaryRef: RefObject<HTMLElement>): Popovers {
  const [open, setOpen] = useState<PopId>(null)
  const ab = useRef<HTMLButtonElement>(null)
  const speed = useRef<HTMLButtonElement>(null)
  const vol = useRef<HTMLButtonElement>(null)
  const cc = useRef<HTMLButtonElement>(null)
  const more = useRef<HTMLButtonElement>(null)
  const show = useEvent((id: PopoverId): void => setOpen(id))
  const toggle = useEvent((id: PopoverId): void => setOpen(current => (current === id ? null : id)))
  const close = useEvent((): void => setOpen(null))
  return useMemo(
    () => ({ open, anchors: { ab, speed, vol, cc, more }, boundaryRef, show, toggle, close }),
    [open, boundaryRef, show, toggle, close],
  )
}
