import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { AppContext } from '../app/AppContext.tsx'
import editorStyles from '../editor/MarkdownEditor.module.css'
import { t } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'

export interface BookSelectionToolbarProps {
  containerRef: RefObject<HTMLElement | null>
  kind?: 'pdf' | 'epub'
  path?: string
  page?: number
  cfi?: string
  onHighlight?(selectedText: string): void
  onExcerpt(selectedText: string): void
  onAskAgent?(selectedText: string): void
}

interface BarPosition {
  top: number
  left: number
  text: string
  rectTop: number
  rectBottom: number
  rectLeft: number
  rectWidth: number
  hostTop: number
  hostLeft: number
  hostWidth: number
  hostHeight: number
}

const TOOLBAR_CLEARANCE = 44
const MIN_SPACE_ABOVE = 48
const EDGE_PADDING = 8

export function computeBarCoords(
  rectTop: number,
  rectBottom: number,
  rectLeft: number,
  rectWidth: number,
  hostTop: number,
  hostLeft: number,
  hostWidth: number,
  hostHeight: number,
  barWidth: number,
  barHeight: number,
): { top: number; left: number } {
  const spaceAboveInHost = rectTop - hostTop - TOOLBAR_CLEARANCE
  const flipBelow = spaceAboveInHost < MIN_SPACE_ABOVE || rectTop < MIN_SPACE_ABOVE
  const rawTop = flipBelow ? rectBottom - hostTop + EDGE_PADDING : rectTop - hostTop - barHeight - EDGE_PADDING
  const maxTop = Math.max(EDGE_PADDING, hostHeight - barHeight - EDGE_PADDING)
  const top = Math.max(EDGE_PADDING, Math.min(maxTop, rawTop))
  const maxLeft = Math.max(EDGE_PADDING, hostWidth - barWidth - EDGE_PADDING)
  const left = Math.max(EDGE_PADDING, Math.min(maxLeft, rectLeft - hostLeft + rectWidth / 2 - barWidth / 2))
  return { top, left }
}

/** Floating selection toolbar for PDF/EPUB readers, reusing MarkdownEditor's selBar style tokens. */
export function BookSelectionToolbar({ containerRef, kind, path, page, cfi, onHighlight, onExcerpt, onAskAgent }: BookSelectionToolbarProps) {
  const appCtx = useContext(AppContext)
  const pluginActions = (appCtx?.pluginSnapshot.readerSelectionActions ?? []).filter(
    item => item.spec.kinds === undefined || kind === undefined || item.spec.kinds.includes(kind),
  )
  const barRef = useRef<HTMLDivElement | null>(null)
  const [bar, setBar] = useState<BarPosition | null>(null)

  const update = useCallback(() => {
    const container = containerRef.current
    if (!container) {
      setBar(null)
      return
    }
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setBar(null)
      return
    }
    const text = sel.toString().trim()
    if (text === '') {
      setBar(null)
      return
    }
    const range = sel.getRangeAt(0)
    if (!container.contains(range.commonAncestorContainer)) {
      setBar(null)
      return
    }
    const rect = range.getBoundingClientRect()
    const hostRect = container.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) {
      setBar(null)
      return
    }
    if (rect.bottom < hostRect.top + TOOLBAR_CLEARANCE || rect.top > hostRect.bottom) {
      setBar(null)
      return
    }
    const barW = barRef.current?.offsetWidth || 200
    const barH = barRef.current?.offsetHeight || 36
    const { top, left } = computeBarCoords(
      rect.top,
      rect.bottom,
      rect.left,
      rect.width,
      hostRect.top,
      hostRect.left,
      hostRect.width,
      hostRect.height,
      barW,
      barH,
    )
    setBar({
      top,
      left,
      text,
      rectTop: rect.top,
      rectBottom: rect.bottom,
      rectLeft: rect.left,
      rectWidth: rect.width,
      hostTop: hostRect.top,
      hostLeft: hostRect.left,
      hostWidth: hostRect.width,
      hostHeight: hostRect.height,
    })
  }, [containerRef])

  useEffect(() => {
    document.addEventListener('selectionchange', update)
    document.addEventListener('mouseup', update)
    document.addEventListener('pointerup', update)
    document.addEventListener('touchend', update)
    window.addEventListener('resize', update)
    document.addEventListener('scroll', update, true)
    return () => {
      document.removeEventListener('selectionchange', update)
      document.removeEventListener('mouseup', update)
      document.removeEventListener('pointerup', update)
      document.removeEventListener('touchend', update)
      window.removeEventListener('resize', update)
      document.removeEventListener('scroll', update, true)
    }
  }, [update])

  useLayoutEffect(() => {
    const el = barRef.current
    if (bar === null || el === null) return
    const barW = el.offsetWidth
    const barH = el.offsetHeight
    if (barW === 0 && barH === 0) return
    const next = computeBarCoords(
      bar.rectTop,
      bar.rectBottom,
      bar.rectLeft,
      bar.rectWidth,
      bar.hostTop,
      bar.hostLeft,
      bar.hostWidth,
      bar.hostHeight,
      barW,
      barH,
    )
    if (Math.abs(next.left - bar.left) > 1 || Math.abs(next.top - bar.top) > 1) {
      setBar(prev => (prev === null ? null : { ...prev, top: next.top, left: next.left }))
    }
  }, [bar])

  if (bar === null) return null

  return (
    <div
      ref={barRef}
      role="toolbar"
      aria-label={t('reader2.selectionToolbarAria')}
      data-testid="book-selection-toolbar"
      className={editorStyles['selBar']}
      style={{ left: bar.left, top: bar.top }}
      onMouseDown={event => event.preventDefault()}
    >
      {onHighlight !== undefined && (
        <>
          <button
            type="button"
            className={editorStyles['selBtn']}
            title={t('reader2.highlightTitle')}
            data-testid="book-highlight-btn"
            onClick={() => {
              onHighlight(bar.text)
              window.getSelection()?.removeAllRanges()
              setBar(null)
            }}
          >
            <Icon name="highlight" size="xs" /> {t('reader2.highlight')}
          </button>
          <span className={editorStyles['selSep']} aria-hidden />
        </>
      )}
      <button
        type="button"
        className={editorStyles['selBtn']}
        title={t('reader2.excerptTitle')}
        onClick={() => {
          onExcerpt(bar.text)
          window.getSelection()?.removeAllRanges()
          setBar(null)
        }}
      >
        <Icon name="file-note" size="xs" /> {t('reader2.excerpt')}
      </button>
      {onAskAgent !== undefined && (
        <>
          <span className={editorStyles['selSep']} aria-hidden />
          <button
            type="button"
            className={editorStyles['selBtn']}
            title={t('reader2.askAiTitle')}
            onClick={() => {
              onAskAgent(bar.text)
              window.getSelection()?.removeAllRanges()
              setBar(null)
            }}
          >
            <Icon name="ai" size="xs" /> {t('reader2.askAi')}
          </button>
        </>
      )}
      {pluginActions.map(act => (
        <span key={`${act.pluginId}:${act.spec.id}`} style={{ display: 'contents' }}>
          <span className={editorStyles['selSep']} aria-hidden />
          <button
            type="button"
            className={editorStyles['selBtn']}
            onClick={() => {
              void act.spec.run(bar.text, {
                kind: kind ?? 'pdf',
                path: path ?? '',
                ...(page === undefined ? {} : { page }),
                ...(cfi === undefined ? {} : { cfi }),
              })
              window.getSelection()?.removeAllRanges()
              setBar(null)
            }}
          >
            {act.spec.label}
          </button>
        </span>
      ))}
    </div>
  )
}
