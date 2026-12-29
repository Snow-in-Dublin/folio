import { useEffect, useLayoutEffect, useRef, useState } from 'react'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect
import type { PointerEvent as ReactPointerEvent, WheelEvent as ReactWheelEvent } from 'react'
import { Icon } from '../ui/Icon.tsx'
import { t, useLocale } from '../i18n/index.ts'
import {
  downloadMermaidSvg,
  getCachedMermaidSvg,
  getMermaidThemeSpec,
  mermaidDownloadFilename,
  mountMermaidSvg,
  renderMermaid,
  subscribeMermaidTheme,
} from './mermaid.ts'
import { closeMermaidLightbox, subscribeMermaidLightbox } from './mermaidLightbox.ts'
import type { MermaidLightboxPayload } from './mermaidLightbox.ts'
import styles from './MermaidLightbox.module.css'

const MIN_SCALE = 0.25
const MAX_SCALE = 4
const ZOOM_STEP = 0.25

function clampScale(value: number): number {
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, Math.round(value * 100) / 100))
}

export function MermaidLightbox() {
  useLocale()
  const [payload, setPayload] = useState<MermaidLightboxPayload | null>(null)
  const [themeTick, setThemeTick] = useState(0)
  const [svg, setSvg] = useState<string | null>(null)
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const [copied, setCopied] = useState(false)
  const canvasRef = useRef<HTMLDivElement>(null)
  const closeBtnRef = useRef<HTMLButtonElement>(null)
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; baseX: number; baseY: number } | null>(null)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => subscribeMermaidLightbox(next => {
    setPayload(next)
    setScale(1)
    setOffset({ x: 0, y: 0 })
    setDragging(false)
    dragRef.current = null
  }), [])

  useEffect(() => subscribeMermaidTheme(() => setThemeTick(n => n + 1)), [])

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
  }, [])

  useEffect(() => {
    if (payload === null) {
      setSvg(null)
      return
    }
    const spec = getMermaidThemeSpec()
    const cached = getCachedMermaidSvg(payload.code, spec.key)
    if (cached !== undefined) {
      setSvg(cached)
      return
    }
    let cancelled = false
    setSvg(null)
    void renderMermaid(payload.code, spec).then(outcome => {
      if (cancelled) return
      setSvg(outcome.ok ? outcome.svg : null)
    })
    return () => {
      cancelled = true
    }
  }, [payload, themeTick])

  useIsomorphicLayoutEffect(() => {
    const host = canvasRef.current
    if (host === null || svg === null) return
    mountMermaidSvg(host, svg, { fitWidth: false })
  }, [svg])

  useEffect(() => {
    if (payload === null) return
    closeBtnRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeMermaidLightbox()
      } else if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        setScale(s => clampScale(s + ZOOM_STEP))
      } else if (event.key === '-') {
        event.preventDefault()
        setScale(s => clampScale(s - ZOOM_STEP))
      } else if (event.key === '0') {
        event.preventDefault()
        setScale(1)
        setOffset({ x: 0, y: 0 })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [payload])

  if (payload === null) return null

  const onWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault()
    const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12
    setScale(prev => clampScale(prev * factor))
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      baseX: offset.x,
      baseY: offset.y,
    }
    setDragging(true)
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    setOffset({
      x: drag.baseX + (event.clientX - drag.startX),
      y: drag.baseY + (event.clientY - drag.startY),
    })
  }

  const onPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    setDragging(false)
  }

  const resetView = () => {
    setScale(1)
    setOffset({ x: 0, y: 0 })
  }

  const onCopySource = () => {
    void navigator.clipboard?.writeText(payload.code).then(() => {
      setCopied(true)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null
        setCopied(false)
      }, 1400)
    }).catch(() => undefined)
  }

  const onDownloadSvg = () => {
    if (svg === null) return
    downloadMermaidSvg(svg, mermaidDownloadFilename(payload.title))
  }

  return (
    <div
      className={styles['backdrop']}
      role="dialog"
      aria-modal="true"
      aria-label={t('mermaid.lightboxLabel')}
      data-testid="mermaid-lightbox"
      onClick={event => {
        if (event.target === event.currentTarget) closeMermaidLightbox()
      }}
    >
      <div className={styles['dialog']}>
        <div className={styles['topbar']}>
          <div className={styles['titleGroup']}>
            <Icon name="diagram" size="sm" />
            <span className={styles['title']}>{payload.title ?? t('mermaid.defaultTitle')}</span>
          </div>
          <div className={styles['controls']}>
            <button
              type="button"
              className={styles['toolBtn']}
              title={t('mermaid.zoomOut')}
              aria-label={t('mermaid.zoomOut')}
              disabled={scale <= MIN_SCALE}
              onClick={() => setScale(s => clampScale(s - ZOOM_STEP))}
            >
              <Icon name="zoom-out" size="sm" />
            </button>
            <span className={styles['zoomLabel']} data-testid="mermaid-zoom-label">
              {Math.round(scale * 100)}%
            </span>
            <button
              type="button"
              className={styles['toolBtn']}
              title={t('mermaid.zoomIn')}
              aria-label={t('mermaid.zoomIn')}
              disabled={scale >= MAX_SCALE}
              onClick={() => setScale(s => clampScale(s + ZOOM_STEP))}
            >
              <Icon name="zoom-in" size="sm" />
            </button>
            <button
              type="button"
              className={styles['toolBtn']}
              title={t('mermaid.zoomReset')}
              aria-label={t('mermaid.zoomReset')}
              onClick={resetView}
            >
              <Icon name="refresh" size="sm" />
            </button>
            <span className={styles['sep']} aria-hidden="true" />
            <button
              type="button"
              className={styles['toolBtn']}
              title={copied ? t('mermaid.copied') : t('mermaid.copySource')}
              aria-label={copied ? t('mermaid.copied') : t('mermaid.copySource')}
              onClick={onCopySource}
            >
              <Icon name={copied ? 'check' : 'copy'} size="sm" />
            </button>
            <button
              type="button"
              className={styles['toolBtn']}
              title={t('mermaid.downloadSvg')}
              aria-label={t('mermaid.downloadSvg')}
              disabled={svg === null}
              onClick={onDownloadSvg}
            >
              <Icon name="download" size="sm" />
            </button>
            <button
              ref={closeBtnRef}
              type="button"
              className={styles['toolBtn']}
              title={t('mermaid.close')}
              aria-label={t('mermaid.close')}
              data-testid="mermaid-lightbox-close"
              onClick={closeMermaidLightbox}
            >
              <Icon name="close" size="sm" />
            </button>
          </div>
        </div>
        <div
          className={styles['stage']}
          data-dragging={dragging || undefined}
          onWheel={onWheel}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          onDoubleClick={resetView}
        >
          {svg === null ? (
            <span className={styles['loading']} role="status">
              <Icon name="loader" size="sm" spin />
              <span>{t('mermaid.rendering')}</span>
            </span>
          ) : (
            <div
              ref={canvasRef}
              className={styles['canvas']}
              data-testid="mermaid-lightbox-svg"
              style={{ transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})` }}
            />
          )}
        </div>
      </div>
    </div>
  )
}
