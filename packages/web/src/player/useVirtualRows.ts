import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { useEvent } from './useEvent.ts'
import {
  FALLBACK_ROW_HEIGHT,
  OVERSCAN_ROWS,
  VIRTUAL_THRESHOLD,
  computeTranscriptOffsets,
  computeVirtualRange,
} from './videoHelpers.ts'
import type { VirtualRange } from './videoHelpers.ts'

/** Space left above a row that was scrolled to, enough to clear the sticky chapter header. */
export const HEADER_CLEARANCE = 46

export interface VirtualRows {
  readonly virtualized: boolean
  readonly range: VirtualRange
  /** Wraps the rows inside the scroller. */
  readonly containerRef: RefObject<HTMLDivElement>
  setRow(index: number, node: HTMLDivElement | null): void
  isVisible(index: number): boolean
  scrollToRow(index: number, offset?: number): void
  scrollTo(top: number, behavior?: ScrollBehavior): void
  /** Call on every scroll event. True when the scroll came from the user, not from the methods above. */
  onScroll(top: number): boolean
}

/**
 * Scrolling of the transcript. Long lists only render the rows near the viewport; their heights are
 * estimated until measured, so scrolling to a row settles once it has rendered.
 */
export function useVirtualRows({
  count,
  scrollerRef,
  mounted,
  visible,
  keepHeight,
}: {
  count: number
  scrollerRef: RefObject<HTMLDivElement | null>
  /** The scroller is in the document; folding the pane removes it. */
  mounted: boolean
  visible: boolean
  /** Row whose measured height must not be updated, because it is showing an editor. */
  keepHeight: number | undefined
}): VirtualRows {
  const virtualized = count > VIRTUAL_THRESHOLD
  const containerRef = useRef<HTMLDivElement>(null)
  const rows = useRef(new Map<number, HTMLDivElement>())
  const heights = useRef(new Map<number, number>())
  const measureFrame = useRef<number | undefined>(undefined)
  /** Position set by code; the scroll event it causes is not the user's. */
  const expectedTop = useRef<number | undefined>(undefined)
  const pendingRow = useRef<{ index: number; offset: number } | null>(null)
  // A new wrapper marks the heights as changed; the map itself is shared with the ref.
  const [measured, setMeasured] = useState(() => ({ heights: heights.current }))
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(500)

  useEffect(() => {
    const node = scrollerRef.current
    if (!mounted || node === null) return
    const measure = (): void => {
      if (node.clientHeight > 0) setViewportHeight(node.clientHeight)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [scrollerRef, mounted, visible])

  // Unfolding or showing a hidden tab can leave the scroller at a different scrollTop without a scroll event.
  useLayoutEffect(() => {
    if (mounted && visible && scrollerRef.current !== null) setScrollTop(scrollerRef.current.scrollTop)
  }, [scrollerRef, mounted, visible])

  useEffect(() => () => {
    if (measureFrame.current !== undefined) cancelAnimationFrame(measureFrame.current)
  }, [])

  const offsets = useMemo(
    () => (virtualized ? computeTranscriptOffsets(count, measured.heights, FALLBACK_ROW_HEIGHT) : null),
    [virtualized, count, measured],
  )
  const range = useMemo<VirtualRange>(
    () => (offsets !== null
      ? computeVirtualRange(offsets, scrollTop, viewportHeight, OVERSCAN_ROWS)
      : { start: 0, end: count, topSpacer: 0, bottomSpacer: 0, totalHeight: 0 }),
    [offsets, scrollTop, viewportHeight, count],
  )

  const jumpTo = (node: HTMLDivElement, wanted: number, contentHeight: number): void => {
    const top = Math.min(Math.max(0, contentHeight - node.clientHeight), Math.max(0, wanted))
    expectedTop.current = top
    node.scrollTop = top
    if (virtualized) setScrollTop(top)
  }

  const isVisible = useEvent((index: number): boolean => {
    const node = scrollerRef.current
    if (node === null) return false
    const row = rows.current.get(index)
    let top: number
    let bottom: number
    if (row !== undefined) {
      top = row.offsetTop
      bottom = top + row.offsetHeight
    } else if (offsets !== null && index >= 0 && index < count) {
      const base = containerRef.current?.offsetTop ?? 0
      top = base + offsets[index]!
      bottom = base + offsets[index + 1]!
    } else {
      return false
    }
    return top >= node.scrollTop && bottom <= node.scrollTop + node.clientHeight
  })

  const scrollToRow = useEvent((index: number, offset: number = HEADER_CLEARANCE): void => {
    const node = scrollerRef.current
    if (node === null || index < 0 || index >= count) return
    const row = rows.current.get(index)
    if (row !== undefined) {
      jumpTo(node, row.offsetTop - offset, node.scrollHeight)
      pendingRow.current = null
    } else if (offsets !== null) {
      const base = containerRef.current?.offsetTop ?? 0
      jumpTo(node, base + offsets[index]! - offset, base + offsets[count]!)
      pendingRow.current = { index, offset }
    }
  })

  // The jump above used estimated heights. Correct it once the row itself is on screen.
  useLayoutEffect(() => {
    const pending = pendingRow.current
    const node = scrollerRef.current
    if (pending === null || node === null) return
    const row = rows.current.get(pending.index)
    if (row === undefined) return
    pendingRow.current = null
    const top = Math.min(Math.max(0, node.scrollHeight - node.clientHeight), Math.max(0, row.offsetTop - pending.offset))
    if (Math.abs(node.scrollTop - top) > 2) {
      expectedTop.current = top
      node.scrollTop = top
      setScrollTop(top)
    }
  }, [scrollerRef, range.start, range.end, measured])

  const setRow = useEvent((index: number, node: HTMLDivElement | null): void => {
    if (node === null) {
      rows.current.delete(index)
      return
    }
    rows.current.set(index, node)
    if (index === keepHeight) return
    const height = node.getBoundingClientRect().height
    if (!Number.isFinite(height) || height <= 0) return
    const previous = heights.current.get(index)
    if (previous !== undefined && Math.abs(previous - height) <= 1) return
    heights.current.set(index, height)
    // Many rows are measured in one commit; recompute the offsets once for all of them.
    measureFrame.current ??= requestAnimationFrame(() => {
      measureFrame.current = undefined
      setMeasured({ heights: heights.current })
    })
  })

  const scrollTo = useEvent((top: number, behavior?: ScrollBehavior): void => {
    const node = scrollerRef.current
    if (node === null) return
    expectedTop.current = top
    if (behavior === undefined) node.scrollTop = top
    else node.scrollTo({ top, behavior })
  })

  const onScroll = useEvent((top: number): boolean => {
    if (virtualized) setScrollTop(top)
    const expected = expectedTop.current
    expectedTop.current = undefined
    return expected === undefined || Math.abs(top - expected) >= 2
  })

  return useMemo(
    () => ({ virtualized, range, containerRef, setRow, isVisible, scrollToRow, scrollTo, onScroll }),
    [virtualized, range, setRow, isVisible, scrollToRow, scrollTo, onScroll],
  )
}
