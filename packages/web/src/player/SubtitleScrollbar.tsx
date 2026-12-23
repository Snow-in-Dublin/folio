import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import styles from './SubtitleScrollbar.module.css'

export interface ScrollLandmark {
  id: string
  label: string
  meta?: string
  ratio: number
  active?: boolean
  kind: 'chapter' | 'search'
}

export interface SubtitleScrollbarProps {
  scrollerRef: RefObject<HTMLDivElement | null>
  landmarks: readonly ScrollLandmark[]
  onJumpLandmark(id: string): void
  onFadeChange?(fade: 'none' | 'top' | 'bottom' | 'both'): void
  contentKey?: string | number
}

/**
 * Custom thin overlay scrollbar (4px -> 8px on hover) keeping native scrolling 100% intact.
 * Renders proportional chapter landmark ticks and amber search-match marks with hover previews.
 */
export function SubtitleScrollbar({ scrollerRef, landmarks, onJumpLandmark, onFadeChange, contentKey }: SubtitleScrollbarProps) {
  const railRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ startY: number; startScroll: number; trackH: number; thumbH: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const [thumb, setThumb] = useState({ show: false, top: 0, height: 32 })
  const [hoverMark, setHoverMark] = useState<{ item: ScrollLandmark; topPct: number } | null>(null)

  const measure = useCallback(() => {
    const el = scrollerRef.current
    if (!el) return
    const { scrollTop, scrollHeight, clientHeight } = el
    const maxScroll = Math.max(0, scrollHeight - clientHeight)
    const hasTop = scrollTop > 3
    const hasBottom = maxScroll - scrollTop > 3
    const fade = hasTop && hasBottom ? 'both' : hasTop ? 'top' : hasBottom ? 'bottom' : 'none'
    onFadeChange?.(fade)
    el.dataset['fade'] = fade

    if (maxScroll <= 1) {
      setThumb({ show: false, top: 0, height: 32 })
      return
    }

    const trackH = Math.max(40, clientHeight - 12)
    const rawH = (clientHeight / scrollHeight) * trackH
    const height = Math.max(32, Math.min(trackH * 0.4, rawH))
    const top = (scrollTop / maxScroll) * Math.max(0, trackH - height)
    setThumb({ show: true, top, height })
  }, [scrollerRef, onFadeChange])

  useEffect(() => {
    measure()
    const el = scrollerRef.current
    if (!el) return
    const onScroll = () => measure()
    el.addEventListener('scroll', onScroll, { passive: true })
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    if (el.firstElementChild) ro.observe(el.firstElementChild)
    window.addEventListener('resize', measure)
    return () => {
      el.removeEventListener('scroll', onScroll)
      ro.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [measure, scrollerRef, contentKey])

  if (!thumb.show) return null

  return (
    <div
      ref={railRef}
      className={styles['sbRail']}
      data-drag={dragging || undefined}
      aria-hidden="true"
      onPointerLeave={() => setHoverMark(null)}
      onClick={event => {
        const target = event.target as HTMLElement
        if (target.closest(`.${styles['sbMark']}`) || target.closest(`.${styles['sbThumb']}`)) return
        const el = scrollerRef.current
        const rail = railRef.current
        if (!el || !rail) return
        const r = rail.getBoundingClientRect()
        const ratio = Math.max(0, Math.min(1, (event.clientY - r.top) / Math.max(1, r.height)))
        el.scrollTo({ top: ratio * Math.max(0, el.scrollHeight - el.clientHeight), behavior: 'smooth' })
      }}
    >
      <div className={styles['sbTrackBg']} />

      {landmarks.map(mark => (
        <button
          key={mark.id}
          type="button"
          tabIndex={-1}
          className={`${styles['sbMark']} ${mark.kind === 'search' ? styles['sbMarkSearch'] : ''} ${mark.active ? styles['sbMarkActive'] : ''}`}
          style={{ top: `${Math.max(2, Math.min(98, mark.ratio * 100))}%` }}
          onMouseEnter={() => setHoverMark({ item: mark, topPct: Math.max(10, Math.min(90, mark.ratio * 100)) })}
          onMouseLeave={() => setHoverMark(null)}
          onClick={event => {
            event.stopPropagation()
            onJumpLandmark(mark.id)
          }}
        />
      ))}

      <div
        className={styles['sbThumb']}
        style={{ top: `${thumb.top}px`, height: `${thumb.height}px` }}
        onPointerDown={event => {
          event.stopPropagation()
          const el = scrollerRef.current
          const rail = railRef.current
          if (!el || !rail) return
          event.currentTarget.setPointerCapture(event.pointerId)
          dragRef.current = {
            startY: event.clientY,
            startScroll: el.scrollTop,
            trackH: rail.clientHeight,
            thumbH: thumb.height,
          }
          setDragging(true)
        }}
        onPointerMove={event => {
          const d = dragRef.current
          const el = scrollerRef.current
          if (!d || !el) return
          const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
          const usable = Math.max(1, d.trackH - d.thumbH)
          el.scrollTop = d.startScroll + ((event.clientY - d.startY) / usable) * maxScroll
        }}
        onPointerUp={() => {
          dragRef.current = null
          setDragging(false)
        }}
        onPointerCancel={() => {
          dragRef.current = null
          setDragging(false)
        }}
      />

      {hoverMark !== null && (
        <div className={styles['sbTip']} style={{ top: `${hoverMark.topPct}%` }}>
          {hoverMark.item.meta !== undefined && (
            <span className={hoverMark.item.kind === 'search' ? styles['sbTipTimeSearch'] : styles['sbTipTime']}>
              {hoverMark.item.meta}
            </span>
          )}
          <span className={styles['sbTipLabel']}>{hoverMark.item.label}</span>
        </div>
      )}
    </div>
  )
}
