import { useCallback, useEffect, useRef, useState } from 'react'
import { TextLayer } from 'pdfjs-dist'
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist'
import { t } from '../i18n/index.ts'
import { cx } from '../ui/cx.ts'
import { applySearchHighlightsToTextLayer, isAbortLikeError } from './pdfHelpers.ts'
import type { CachedPageText, PdfPageMetrics, PdfSearchMatch } from './pdfHelpers.ts'
import styles from './PdfReader.module.css'

export interface PdfPageViewProps {
  pdf: PDFDocumentProxy
  pageNumber: number
  width: number
  height: number
  scale: number
  shouldRender: boolean
  searchQuery: string
  matches: ReadonlyArray<PdfSearchMatch>
  activeMatchIndex: number
  jumpHighlight?: boolean
  onMeasure: (pageNumber: number, metrics: PdfPageMetrics) => void
  onRegisterNode: (pageNumber: number, node: HTMLDivElement | null) => void
  onPageTextLoaded: (pageNumber: number, cached: CachedPageText) => void
}

export function PdfPageView({
  pdf,
  pageNumber,
  width,
  height,
  scale,
  shouldRender,
  searchQuery,
  matches,
  activeMatchIndex,
  jumpHighlight = false,
  onMeasure,
  onRegisterNode,
  onPageTextLoaded,
}: PdfPageViewProps) {
  const frameRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const textLayerRef = useRef<HTMLDivElement | null>(null)
  const offsetsRef = useRef<Array<{ start: number; end: number }> | undefined>(undefined)
  const [rendered, setRendered] = useState(false)

  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      frameRef.current = node
      onRegisterNode(pageNumber, node)
    },
    [onRegisterNode, pageNumber],
  )

  useEffect(() => {
    const canvas = canvasRef.current
    const textDiv = textLayerRef.current
    if (!shouldRender) {
      setRendered(false)
      if (canvas !== null) {
        canvas.width = 0
        canvas.height = 0
      }
      if (textDiv !== null) {
        textDiv.replaceChildren()
      }
      return
    }
    if (canvas === null || textDiv === null) return

    let cancelled = false
    let renderTask: RenderTask | null = null
    let textLayer: TextLayer | null = null
    let pageProxy: PDFPageProxy | null = null

    const run = async (): Promise<void> => {
      try {
        pageProxy = await pdf.getPage(pageNumber)
        if (cancelled) return

        const baseViewport = pageProxy.getViewport({ scale: 1 })
        onMeasure(pageNumber, { width: baseViewport.width, height: baseViewport.height })

        const viewport = pageProxy.getViewport({ scale })
        const dpr = Math.min(typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1, 2)
        const targetWidth = Math.max(1, Math.floor(viewport.width * dpr))
        const targetHeight = Math.max(1, Math.floor(viewport.height * dpr))

        canvas.width = targetWidth
        canvas.height = targetHeight
        canvas.style.width = `${Math.floor(viewport.width)}px`
        canvas.style.height = `${Math.floor(viewport.height)}px`

        renderTask = pageProxy.render({
          canvas,
          viewport,
          transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0],
        })
        await renderTask.promise
        if (cancelled) return

        textDiv.replaceChildren()
        textDiv.style.setProperty('--total-scale-factor', String(viewport.scale))
        const textContent = await pageProxy.getTextContent()
        if (cancelled) return

        let cursor = 0
        let joined = ''
        const offsets: Array<{ start: number; end: number }> = []
        for (const item of textContent.items) {
          if ('str' in item) {
            const str = item.str
            const start = cursor
            joined += str
            cursor += str.length
            offsets.push({ start, end: cursor })
            if (item.hasEOL) {
              joined += '\n'
              cursor += 1
            } else {
              joined += ' '
              cursor += 1
            }
          }
        }
        offsetsRef.current = offsets
        onPageTextLoaded(pageNumber, { text: joined, offsets })

        textLayer = new TextLayer({
          textContentSource: textContent,
          container: textDiv,
          viewport,
        })
        await textLayer.render()
        if (cancelled) return

        applySearchHighlightsToTextLayer(textDiv, pageNumber, searchQuery, matches, activeMatchIndex)
        setRendered(true)
      } catch (error) {
        if (!cancelled && !isAbortLikeError(error)) {
          setRendered(false)
        }
      }
    }

    void run()

    return () => {
      cancelled = true
      renderTask?.cancel()
      textLayer?.cancel()
      pageProxy?.cleanup()
    }
    // Highlight updates run in a dedicated effect below to avoid re-rasterizing the canvas.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdf, pageNumber, scale, shouldRender, onMeasure, onPageTextLoaded])

  useEffect(() => {
    const textDiv = textLayerRef.current
    if (textDiv === null || !rendered) return
    applySearchHighlightsToTextLayer(textDiv, pageNumber, searchQuery, matches, activeMatchIndex)
  }, [pageNumber, rendered, searchQuery, matches, activeMatchIndex])

  return (
    <div
      ref={setRef}
      data-page-number={pageNumber}
      className={cx(styles['pageFrame'], jumpHighlight && styles['pageFrameJumpHighlight'])}
      style={{
        width: `${Math.floor(width)}px`,
        height: `${Math.floor(height)}px`,
        ['--total-scale-factor' as string]: String(scale),
      }}
    >
      <canvas ref={canvasRef} className={styles['pageCanvas']} aria-label={t('reader2.pdfPageAria', { page: pageNumber })} />
      {!rendered && <div className={styles['pagePlaceholder']}>{t('reader2.pageN', { page: pageNumber })}</div>}
      <div ref={textLayerRef} className={styles['textLayer']} />
    </div>
  )
}
