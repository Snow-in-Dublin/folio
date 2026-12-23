import { Icon } from '../ui/Icon.tsx'
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from 'react'
import { AppContext } from '../app/AppContext.tsx'
import { InvalidPDFException, PasswordException, PasswordResponses, getDocument } from 'pdfjs-dist'
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist'
import { t } from '../i18n/index.ts'
import { basename } from '../lib/files.ts'
import { readJson, writeJson } from '../lib/storage.ts'
import { Button } from '../ui/Button.tsx'
import { cx } from '../ui/cx.ts'
import { BookSelectionToolbar } from './BookSelectionToolbar.tsx'
import { PdfPageView } from './PdfPageView.tsx'
import {
  DEFAULT_PAGE_SIZE,
  MAX_ZOOM,
  MIN_ZOOM,
  RENDER_WINDOW_RADIUS,
  ZOOM_STEP,
  clampPage,
  clampZoom,
  ensurePdfWorkerConfigured,
  extractOutlineEntries,
  formatPdfExcerpt,
  isAbortLikeError,
  parseSavedPdfState,
  readerStorageKey,
  workspaceFileUrl,
} from './pdfHelpers.ts'
import type {
  CachedPageText,
  LoadErrorState,
  PdfOutlineEntry,
  PdfPageMetrics,
  PdfSearchMatch,
  SavedPdfState,
} from './pdfHelpers.ts'
import type { BookReaderProps } from './registry.ts'
import styles from './PdfReader.module.css'

export { clampPage, clampZoom, formatPdfExcerpt, parseSavedPdfState, readerStorageKey, workspaceFileUrl }
export type { SavedPdfState }

export function PdfReader({ path, workspaceId, materialId, initialPage, onPositionChange, onExcerpt, onAskAgent }: BookReaderProps) {
  const appCtx = useContext(AppContext)
  const storageKey = useMemo(() => readerStorageKey(path, workspaceId), [path, workspaceId])
  const saved = useMemo(() => parseSavedPdfState(readJson(storageKey)), [storageKey])
  const [annotationsOpen, setAnnotationsOpen] = useState(false)
  const [annotations, setAnnotations] = useState<{ id: string; page?: number; quote: string; createdAt: number }[]>([])

  useEffect(() => {
    if (!appCtx) return
    let cancelled = false
    void appCtx.client.request('annotations/list', { path }).then(
      res => { if (!cancelled) setAnnotations(res.annotations) },
      () => undefined,
    )
    return () => { cancelled = true }
  }, [appCtx, path])

  const [excerptFeedback, setExcerptFeedback] = useState<string | null>(null)

  const showFeedback = useCallback((message: string) => {
    setExcerptFeedback(message)
    if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current)
    feedbackTimerRef.current = window.setTimeout(() => {
      setExcerptFeedback(null)
      feedbackTimerRef.current = null
    }, 2400)
  }, [])

  const addHighlight = useCallback((selectedText: string) => {
    if (!appCtx || appCtx.workspaceStamp === null) return
    void appCtx.client
      .request('annotations/add', {
        ...appCtx.workspaceStamp,
        path,
        kind: 'pdf',
        page: currentPageRef.current,
        quote: selectedText,
        color: 'yellow',
      })
      .then(
        res => {
          setAnnotations(prev => [...prev, res.annotation])
          showFeedback(t('reader2.highlightSaved'))
        },
        () => undefined,
      )
  }, [appCtx, path, showFeedback])

  const rootRef = useRef<HTMLDivElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const pageNodesRef = useRef(new Map<number, HTMLDivElement>())
  const textCacheRef = useRef(new Map<number, CachedPageText>())
  const visibleSetRef = useRef(new Set<number>())
  const currentPageRef = useRef(initialPage ?? saved.page)
  const loadedKeyRef = useRef<string | null>(null)
  const ignoreScrollUntilRef = useRef(0)
  const feedbackTimerRef = useRef<number | null>(null)
  const initialJumpDoneRef = useRef(false)
  const searchSeqRef = useRef(0)

  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null)
  const [numPages, setNumPages] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadProgress, setLoadProgress] = useState<number | null>(null)
  const [error, setError] = useState<LoadErrorState | null>(null)
  const [passwordDraft, setPasswordDraft] = useState('')
  const [submittedPassword, setSubmittedPassword] = useState<string | undefined>(undefined)
  const [reloadSeq, setReloadSeq] = useState(0)

  const [currentPage, setCurrentPage] = useState(() => initialPage ?? saved.page)
  const [pageInput, setPageInput] = useState(() => String(initialPage ?? saved.page))

  useEffect(() => {
    onPositionChange?.({ page: currentPage })
  }, [currentPage, onPositionChange])
  const [zoom, setZoom] = useState(saved.zoom)
  const [fitWidth, setFitWidth] = useState(saved.fitWidth)
  const [viewportWidth, setViewportWidth] = useState(0)

  const [baseSize, setBaseSize] = useState<PdfPageMetrics>(DEFAULT_PAGE_SIZE)
  const [pageSizes, setPageSizes] = useState<Record<number, PdfPageMetrics>>({})
  const [renderedCenterPage, setRenderedCenterPage] = useState(() => initialPage ?? saved.page)
  const [visiblePages, setVisiblePages] = useState<ReadonlySet<number>>(() => new Set([initialPage ?? saved.page]))

  const [tocOpen, setTocOpen] = useState(false)
  const [outline, setOutline] = useState<PdfOutlineEntry[]>([])

  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [matches, setMatches] = useState<PdfSearchMatch[]>([])
  const [activeMatchIndex, setActiveMatchIndex] = useState(-1)

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current)
    }
  }, [])

  // Reset state cleanly when switching files.
  useEffect(() => {
    const nextSaved = parseSavedPdfState(readJson(storageKey))
    const startPage = initialPage ?? nextSaved.page
    textCacheRef.current.clear()
    pageNodesRef.current.clear()
    visibleSetRef.current.clear()
    loadedKeyRef.current = null
    initialJumpDoneRef.current = false
    setSubmittedPassword(undefined)
    setPasswordDraft('')
    setCurrentPage(startPage)
    setPageInput(String(startPage))
    setRenderedCenterPage(startPage)
    setVisiblePages(new Set([startPage]))
    setZoom(nextSaved.zoom)
    setFitWidth(nextSaved.fitWidth)
    setPageSizes({})
    setBaseSize(DEFAULT_PAGE_SIZE)
    setOutline([])
    setMatches([])
    setActiveMatchIndex(-1)
    setSearchQuery('')
  }, [path, initialPage, storageKey])

  // Track viewport width for fit-width scaling.
  useEffect(() => {
    const el = viewportRef.current
    if (el === null) return
    const update = () => setViewportWidth(el.clientWidth)
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [loading, numPages, tocOpen])

  // Load PDF document from authenticated same-origin endpoint with offline worker.
  useEffect(() => {
    ensurePdfWorkerConfigured()
    let cancelled = false
    let loadedDoc: PDFDocumentProxy | null = null
    let loadingTask: PDFDocumentLoadingTask | null = null

    loadedKeyRef.current = null
    setLoading(true)
    setLoadProgress(null)
    setError(null)
    setPdf(null)
    setNumPages(0)
    setOutline([])
    textCacheRef.current.clear()

    // pdfjs-dist 6.5.438 removed eval-based font/postscript execution (no isEvalSupported/disableEval
    // option exists) and keeps PDF JavaScript actions disabled unless enableScripting is wired.
    loadingTask = getDocument({
      url: workspaceFileUrl(path),
      withCredentials: true,
      enableXfa: false,
      disableWorkerRendering: true,
      disableRange: true,
      useWorkerFetch: false,
      ...(submittedPassword === undefined ? {} : { password: submittedPassword }),
    })

    loadingTask.onProgress = (progress: { loaded: number; total: number }) => {
      if (cancelled) return
      if (progress.total > 0) {
        setLoadProgress(Math.min(100, Math.round((progress.loaded / progress.total) * 100)))
      }
    }

    loadingTask.onPassword = (_updatePassword: (pw: string) => void, reason: number) => {
      if (cancelled) return
      setLoading(false)
      setError({
        kind: 'password',
        message: reason === PasswordResponses.INCORRECT_PASSWORD ? t('reader2.pdfWrongPassword') : t('reader2.pdfEncrypted'),
        wrongPassword: reason === PasswordResponses.INCORRECT_PASSWORD,
      })
      void loadingTask?.destroy()
    }

    const run = async (): Promise<void> => {
      try {
        const doc = await loadingTask!.promise
        if (cancelled) {
          await doc.loadingTask.destroy()
          return
        }
        loadedDoc = doc
        let firstSize = DEFAULT_PAGE_SIZE
        if (doc.numPages > 0) {
          const page1 = await doc.getPage(1)
          if (!cancelled) {
            const vp = page1.getViewport({ scale: 1 })
            firstSize = { width: vp.width, height: vp.height }
            page1.cleanup()
          }
        }
        if (cancelled) {
          await doc.loadingTask.destroy()
          return
        }
        loadedKeyRef.current = storageKey
        setBaseSize(firstSize)
        setPageSizes(doc.numPages > 0 ? { 1: firstSize } : {})
        setPdf(doc)
        setNumPages(doc.numPages)
        setLoading(false)
        setLoadProgress(100)

        const outlineEntries = await extractOutlineEntries(doc)
        if (!cancelled) setOutline(outlineEntries)
      } catch (err) {
        if (cancelled || isAbortLikeError(err)) return
        setLoading(false)
        if (err instanceof PasswordException) {
          setError({
            kind: 'password',
            message: err.code === PasswordResponses.INCORRECT_PASSWORD ? t('reader2.pdfWrongPassword') : t('reader2.pdfEncrypted'),
            wrongPassword: err.code === PasswordResponses.INCORRECT_PASSWORD,
          })
          return
        }
        if (err instanceof InvalidPDFException) {
          setError({ kind: 'corrupt', message: t('reader2.pdfCorrupt') })
          return
        }
        const status =
          typeof err === 'object' && err !== null && 'status' in err ? Number((err as { status: unknown }).status) : NaN
        if (status === 401 || status === 403) {
          setError({ kind: 'network', message: t('reader2.httpAccessDenied', { status }) })
          return
        }
        if (status === 404) {
          setError({ kind: 'network', message: t('reader2.pdfNotFound') })
          return
        }
        const detail = err instanceof Error && err.message !== '' ? err.message : t('reader2.loadFailed')
        setError({ kind: Number.isFinite(status) ? 'network' : 'generic', message: detail })
      }
    }

    void run()

    return () => {
      cancelled = true
      if (loadedDoc !== null) {
        void loadedDoc.loadingTask.destroy()
      } else if (loadingTask !== null) {
        void loadingTask.destroy()
      }
    }
  }, [path, reloadSeq, submittedPassword, storageKey])

  const effectiveScale = useMemo(() => {
    if (fitWidth && viewportWidth > 0 && baseSize.width > 0) {
      const available = Math.max(240, viewportWidth - 48)
      return clampZoom(available / baseSize.width)
    }
    return clampZoom(zoom)
  }, [fitWidth, viewportWidth, baseSize.width, zoom])

  const handleMeasure = useCallback((pageNumber: number, metrics: PdfPageMetrics) => {
    setPageSizes(prev => {
      const existing = prev[pageNumber]
      if (existing !== undefined && Math.abs(existing.width - metrics.width) < 0.5 && Math.abs(existing.height - metrics.height) < 0.5) {
        return prev
      }
      return { ...prev, [pageNumber]: metrics }
    })
  }, [])

  const handlePageTextLoaded = useCallback((pageNumber: number, cached: CachedPageText) => {
    textCacheRef.current.set(pageNumber, cached)
  }, [])

  const registerPageNode = useCallback((pageNumber: number, node: HTMLDivElement | null) => {
    if (node === null) pageNodesRef.current.delete(pageNumber)
    else pageNodesRef.current.set(pageNumber, node)
  }, [])

  const scrollToPage = useCallback(
    (page: number, behavior: ScrollBehavior = 'auto') => {
      if (numPages <= 0) return
      const target = clampPage(page, numPages)
      ignoreScrollUntilRef.current = Date.now() + 350
      setCurrentPage(target)
      setPageInput(String(target))
      setRenderedCenterPage(target)
      const node = pageNodesRef.current.get(target)
      if (node !== undefined) {
        node.scrollIntoView({ block: 'start', behavior })
      }
    },
    [numPages],
  )

  // Jump to initialPage / restored reading position once the PDF pages are mounted.
  useEffect(() => {
    if (pdf === null || numPages <= 0 || initialJumpDoneRef.current || loadedKeyRef.current !== storageKey) return
    initialJumpDoneRef.current = true
    const target = clampPage(initialPage ?? saved.page, numPages)
    setCurrentPage(target)
    setPageInput(String(target))
    setRenderedCenterPage(target)
    if (target > 1) {
      window.requestAnimationFrame(() => {
        scrollToPage(target, 'auto')
      })
    }
  }, [pdf, numPages, initialPage, saved.page, scrollToPage, storageKey])

  // Respond when parent changes initialPage dynamically (e.g., clicking a citation link).
  useEffect(() => {
    if (pdf === null || numPages <= 0 || initialPage === undefined || !initialJumpDoneRef.current || loadedKeyRef.current !== storageKey) return
    scrollToPage(initialPage, 'smooth')
  }, [pdf, numPages, initialPage, scrollToPage, storageKey])

  // Persist reading position & zoom after initial load.
  useEffect(() => {
    if (pdf === null || numPages <= 0 || !initialJumpDoneRef.current || loadedKeyRef.current !== storageKey) return
    writeJson(storageKey, {
      page: clampPage(currentPage, numPages),
      zoom: clampZoom(fitWidth ? zoom : effectiveScale),
      fitWidth,
    } satisfies SavedPdfState)
  }, [storageKey, pdf, numPages, currentPage, zoom, effectiveScale, fitWidth])

  useEffect(() => {
    currentPageRef.current = currentPage
  }, [currentPage])

  // Observe visible pages to lazy-render only near-viewport canvases and track currentPage.
  useEffect(() => {
    const viewport = viewportRef.current
    if (viewport === null || pdf === null || numPages <= 0) return

    if (typeof IntersectionObserver === 'undefined') {
      setVisiblePages(new Set([currentPageRef.current]))
      return
    }

    const observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          const raw = (entry.target as HTMLElement).dataset['pageNumber']
          const pageNo = raw === undefined ? NaN : Number(raw)
          if (!Number.isInteger(pageNo)) continue
          if (entry.isIntersecting) visibleSetRef.current.add(pageNo)
          else visibleSetRef.current.delete(pageNo)
        }
        const nextSet = new Set(visibleSetRef.current)
        setVisiblePages(nextSet)
        if (nextSet.size > 0 && Date.now() >= ignoreScrollUntilRef.current) {
          const viewportRect = viewport.getBoundingClientRect()
          const targetY = viewportRect.top + viewportRect.height * 0.35
          let bestPage = currentPageRef.current
          let bestDistance = Number.POSITIVE_INFINITY
          for (const pageNo of nextSet) {
            const node = pageNodesRef.current.get(pageNo)
            if (node === undefined) continue
            const rect = node.getBoundingClientRect()
            const centerDist = Math.abs(rect.top + Math.min(rect.height, viewportRect.height) * 0.35 - targetY)
            if (centerDist < bestDistance) {
              bestDistance = centerDist
              bestPage = pageNo
            }
          }
          setRenderedCenterPage(bestPage)
          setCurrentPage(prev => {
            if (prev === bestPage) return prev
            setPageInput(String(bestPage))
            return bestPage
          })
        }
      },
      {
        root: viewport,
        rootMargin: '420px 0px',
        threshold: [0, 0.1, 0.5],
      },
    )

    for (const node of pageNodesRef.current.values()) {
      observer.observe(node)
    }

    return () => observer.disconnect()
  }, [pdf, numPages, effectiveScale])

  // Debounced in-document text search across lazily extracted page text.
  useEffect(() => {
    const query = searchQuery.trim().toLowerCase()
    if (pdf === null || numPages <= 0 || query === '') {
      setSearching(false)
      setMatches([])
      setActiveMatchIndex(-1)
      return
    }

    const seq = ++searchSeqRef.current
    const timer = window.setTimeout(() => {
      void (async () => {
        setSearching(true)
        const found: PdfSearchMatch[] = []
        for (let pageNo = 1; pageNo <= numPages; pageNo++) {
          if (seq !== searchSeqRef.current) return
          let cached = textCacheRef.current.get(pageNo)
          if (cached === undefined) {
            try {
              const pageProxy = await pdf.getPage(pageNo)
              if (seq !== searchSeqRef.current) {
                pageProxy.cleanup()
                return
              }
              const content = await pageProxy.getTextContent()
              pageProxy.cleanup()
              let cursor = 0
              let joined = ''
              const offsets: Array<{ start: number; end: number }> = []
              for (const item of content.items) {
                if ('str' in item) {
                  const start = cursor
                  joined += item.str
                  cursor += item.str.length
                  offsets.push({ start, end: cursor })
                  joined += item.hasEOL ? '\n' : ' '
                  cursor += 1
                }
              }
              cached = { text: joined, offsets }
              textCacheRef.current.set(pageNo, cached)
            } catch {
              continue
            }
          }
          const haystack = cached.text.toLowerCase()
          let from = 0
          while (from <= haystack.length - query.length) {
            const idx = haystack.indexOf(query, from)
            if (idx === -1) break
            found.push({ page: pageNo, start: idx, end: idx + query.length })
            from = idx + Math.max(1, query.length)
            if (found.length >= 1000) break
          }
          if (found.length >= 1000) break
        }
        if (seq !== searchSeqRef.current) return
        setMatches(found)
        setSearching(false)
        if (found.length > 0) {
          setActiveMatchIndex(0)
          scrollToPage(found[0]!.page, 'smooth')
        } else {
          setActiveMatchIndex(-1)
        }
      })()
    }, 220)

    return () => window.clearTimeout(timer)
  }, [pdf, numPages, searchQuery, scrollToPage])

  const stepMatch = useCallback(
    (delta: number) => {
      if (matches.length === 0) return
      const next = (activeMatchIndex + delta + matches.length) % matches.length
      setActiveMatchIndex(next)
      scrollToPage(matches[next]!.page, 'smooth')
    },
    [matches, activeMatchIndex, scrollToPage],
  )

  const handlePageSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (pageInput.trim() === '') {
      setPageInput(String(currentPage))
      return
    }
    const parsed = Number(pageInput)
    if (!Number.isFinite(parsed) || parsed < 1) {
      setPageInput(String(currentPage))
      return
    }
    scrollToPage(parsed, 'auto')
  }

  const adjustZoom = (delta: number) => {
    const next = clampZoom((fitWidth ? effectiveScale : zoom) + delta)
    setFitWidth(false)
    setZoom(next)
  }

  const handleExcerpt = async (): Promise<void> => {
    let selected = ''
    const sel = typeof window === 'undefined' ? null : window.getSelection()
    if (sel !== null && !sel.isCollapsed && rootRef.current !== null && sel.anchorNode !== null) {
      if (rootRef.current.contains(sel.anchorNode)) {
        selected = sel.toString()
      }
    }
    const markdown = formatPdfExcerpt(path, currentPage, selected, materialId)
    if (onExcerpt !== undefined) {
      const inserted = onExcerpt(markdown)
      if (inserted !== false) {
        showFeedback(selected.trim() === '' ? t('reader2.insertedPageAnchor', { page: currentPage }) : t('reader2.excerptedToNote'))
      }
      return
    }
    try {
      await navigator.clipboard.writeText(markdown)
      showFeedback(selected.trim() === '' ? t('reader2.copiedPageAnchor', { page: currentPage }) : t('reader2.copiedExcerptMarkdown'))
    } catch {
      showFeedback(t('reader2.copyFailed'))
    }
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null
    const inInput = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA'
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault()
      setSearchOpen(true)
      window.requestAnimationFrame(() => searchInputRef.current?.focus())
      return
    }
    if ((event.metaKey || event.ctrlKey) && (event.key === '=' || event.key === '+')) {
      event.preventDefault()
      adjustZoom(ZOOM_STEP)
      return
    }
    if ((event.metaKey || event.ctrlKey) && event.key === '-') {
      event.preventDefault()
      adjustZoom(-ZOOM_STEP)
      return
    }
    if (event.key === 'Escape') {
      if (searchOpen) setSearchOpen(false)
      else if (annotationsOpen) setAnnotationsOpen(false)
      else if (tocOpen) setTocOpen(false)
      return
    }
    if (inInput) return
    if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
      event.preventDefault()
      scrollToPage(currentPage - 1, 'auto')
    } else if (event.key === 'ArrowRight' || event.key === 'PageDown') {
      event.preventDefault()
      scrollToPage(currentPage + 1, 'auto')
    }
  }

  const handleRetry = () => {
    setReloadSeq(seq => seq + 1)
  }

  const handlePasswordSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (passwordDraft === '') return
    setSubmittedPassword(passwordDraft)
    setReloadSeq(seq => seq + 1)
  }

  const pages = useMemo(() => Array.from({ length: numPages }, (_, index) => index + 1), [numPages])

  const activeTocKey = useMemo(() => {
    let best: string | null = null
    for (const entry of outline) {
      if (entry.page !== null && entry.page <= currentPage) best = entry.key
    }
    return best
  }, [outline, currentPage])

  return (
    <div
      ref={rootRef}
      className={styles['reader']}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      data-testid="pdf-reader"
      aria-label={t('reader2.pdfReaderAria', { name: basename(path) })}
    >
      <div className={styles['toolbar']} role="toolbar" aria-label={t('reader2.pdfToolbarAria')}>
        <div className={styles['group']}>
          <button
            type="button"
            className={cx(styles['toolBtn'], tocOpen && styles['toolBtnActive'])}
            onClick={() => {
              const next = !tocOpen
              setTocOpen(next)
              if (next) setAnnotationsOpen(false)
            }}
            title={t('reader2.pdfTocTitle')}
            aria-label={t('reader2.pdfTocToggleAria')}
            aria-pressed={tocOpen}
            disabled={loading || pdf === null}
          >
            <Icon name="outline" size="sm" />
            <span>{t('reader2.toc')}</span>
          </button>
          <span className={styles['divider']} aria-hidden />
          <button
            type="button"
            className={styles['toolBtn']}
            onClick={() => scrollToPage(currentPage - 1, 'auto')}
            disabled={numPages === 0 || currentPage <= 1}
            title={t('reader2.prevPage')}
            aria-label={t('reader2.prevPage')}
          >
            <Icon name="chevron-left" size="sm" />
          </button>
          <form onSubmit={handlePageSubmit}>
            <input
              type="text"
              inputMode="numeric"
              className={styles['pageInput']}
              value={pageInput}
              onChange={event => setPageInput(event.target.value)}
              onBlur={() => {
                const parsed = Number(pageInput)
                if (Number.isFinite(parsed) && numPages > 0) scrollToPage(parsed, 'auto')
                else setPageInput(String(currentPage))
              }}
              aria-label={t('reader2.currentPageAria')}
              disabled={numPages === 0}
            />
          </form>
          <span className={styles['pageTotal']}>/ {numPages || '–'}</span>
          <button
            type="button"
            className={styles['toolBtn']}
            onClick={() => scrollToPage(currentPage + 1, 'auto')}
            disabled={numPages === 0 || currentPage >= numPages}
            title={t('reader2.nextPage')}
            aria-label={t('reader2.nextPage')}
          >
            <Icon name="chevron-right" size="sm" />
          </button>
        </div>

        <span className={styles['divider']} aria-hidden />

        <div className={styles['group']}>
          <button
            type="button"
            className={styles['toolBtn']}
            onClick={() => adjustZoom(-ZOOM_STEP)}
            disabled={numPages === 0 || effectiveScale <= MIN_ZOOM}
            title={t('reader2.zoomOut')}
            aria-label={t('reader2.zoomOut')}
          >
            <Icon name="zoom-out" size="sm" />
          </button>
          <button
            type="button"
            className={styles['zoomLabel']}
            onClick={() => setFitWidth(true)}
            disabled={numPages === 0}
            title={t('reader2.clickFitWidth')}
            aria-label={t('reader2.zoomRatioAria')}
          >
            {Math.round(effectiveScale * 100)}%
          </button>
          <button
            type="button"
            className={styles['toolBtn']}
            onClick={() => adjustZoom(ZOOM_STEP)}
            disabled={numPages === 0 || effectiveScale >= MAX_ZOOM}
            title={t('reader2.zoomIn')}
            aria-label={t('reader2.zoomIn')}
          >
            <Icon name="zoom-in" size="sm" />
          </button>
          <button
            type="button"
            className={cx(styles['toolBtn'], fitWidth && styles['toolBtnActive'])}
            onClick={() => setFitWidth(prev => !prev)}
            disabled={numPages === 0}
            title={t('reader2.fitWidth')}
            aria-label={t('reader2.fitWidth')}
            aria-pressed={fitWidth}
          >
            <Icon name="maximize" size="xs" />
            <span>{t('reader2.fitWidth')}</span>
          </button>
        </div>

        <span className={styles['spacer']} />

        <div className={styles['group']}>
          {searchOpen ? (
            <div className={styles['searchBar']}>
              <Icon name="search" size="xs" />
              <input
                ref={searchInputRef}
                type="search"
                className={styles['searchInput']}
                placeholder={t('reader2.pdfSearchPlaceholder')}
                value={searchQuery}
                onChange={event => setSearchQuery(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    stepMatch(event.shiftKey ? -1 : 1)
                  }
                }}
                aria-label={t('reader2.pdfSearchAria')}
              />
              <span className={styles['searchCount']}>
                {searching ? '…' : matches.length > 0 ? `${activeMatchIndex + 1}/${matches.length}` : searchQuery.trim() !== '' ? '0/0' : ''}
              </span>
              <button
                type="button"
                className={styles['toolBtn']}
                onClick={() => stepMatch(-1)}
                disabled={matches.length === 0}
                title={t('reader2.prevMatch')}
                aria-label={t('reader2.prevMatch')}
              >
                <Icon name="chevron-up" size="xs" />
              </button>
              <button
                type="button"
                className={styles['toolBtn']}
                onClick={() => stepMatch(1)}
                disabled={matches.length === 0}
                title={t('reader2.nextMatch')}
                aria-label={t('reader2.nextMatch')}
              >
                <Icon name="chevron-down" size="xs" />
              </button>
              <button
                type="button"
                className={styles['toolBtn']}
                onClick={() => {
                  setSearchOpen(false)
                  setSearchQuery('')
                }}
                title={t('reader2.closeSearch')}
                aria-label={t('reader2.closeSearch')}
              >
                <Icon name="close" size="xs" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              className={styles['toolBtn']}
              onClick={() => {
                setSearchOpen(true)
                window.requestAnimationFrame(() => searchInputRef.current?.focus())
              }}
              disabled={numPages === 0}
              title={t('reader2.pdfFindShortcut')}
              aria-label={t('reader2.pdfFindAria')}
            >
              <Icon name="search" size="sm" />
            </button>
          )}
          <button
            type="button"
            className={cx(styles['toolBtn'], annotationsOpen && styles['toolBtnActive'])}
            onClick={() => {
              const next = !annotationsOpen
              setAnnotationsOpen(next)
              if (next) setTocOpen(false)
            }}
            title={t('reader2.annotationsBtnTitle')}
            data-testid="pdf-annotations-btn"
          >
            <Icon name="highlight" size="xs" />
            <span>{t('reader2.annotations')}{annotations.length > 0 ? ` (${annotations.length})` : ''}</span>
          </button>
          <button
            type="button"
            className={styles['toolBtn']}
            onClick={() => void handleExcerpt()}
            disabled={numPages === 0}
            title={t('reader2.pdfExcerptBtnTitle')}
            data-testid="pdf-excerpt-btn"
          >
            <Icon name="quote" size="xs" />
            <span>{t('reader2.pdfExcerptBtn')}</span>
          </button>
          {excerptFeedback !== null && (
            <span className={styles['excerptFeedback']} role="status">
              {excerptFeedback}
            </span>
          )}
        </div>
      </div>

      <div className={styles['body']}>
        {annotationsOpen && (
          <aside className={styles['tocDrawer']} aria-label={t('reader2.pdfAnnotationsAria')} data-testid="pdf-annotations-drawer">
            <div className={styles['tocHeader']}>
              <span>{t('reader2.annotationsHeader', { n: annotations.length })}</span>
              {annotations.length > 0 && onExcerpt !== undefined && (
                <button
                  type="button"
                  className={styles['toolBtn']}
                  onClick={() => {
                    const md = annotations.map(a => formatPdfExcerpt(path, a.page ?? 1, a.quote, materialId)).join('\n')
                    onExcerpt(md)
                    showFeedback(t('reader2.exportedAnnotations', { n: annotations.length }))
                  }}
                >
                  {t('reader2.exportToNote')}
                </button>
              )}
              <button type="button" className={styles['toolBtn']} onClick={() => setAnnotationsOpen(false)} aria-label={t('reader2.closeAnnotationsAria')}>
                <Icon name="close" size="xs" />
              </button>
            </div>
            <div className={styles['tocList']}>
              {annotations.length === 0 ? (
                <p className={styles['tocEmpty']}>{t('reader2.annotationsEmpty')}</p>
              ) : (
                annotations.map(ann => (
                  <div key={ann.id} className={styles['tocItem']}>
                    <button
                      type="button"
                      className={styles['toolBtn']}
                      onClick={() => { if (ann.page !== undefined) scrollToPage(ann.page) }}
                    >
                      {t('reader2.pdfAnnotationItem', { page: ann.page ?? 1, quote: ann.quote.slice(0, 60) })}
                    </button>
                    {appCtx?.workspaceStamp && (
                      <button
                        type="button"
                        className={styles['toolBtn']}
                        aria-label={t('reader2.deleteAnnotationAria')}
                        onClick={() => {
                          void appCtx.client.request('annotations/remove', { ...appCtx.workspaceStamp!, path, id: ann.id }).then(() => {
                            setAnnotations(prev => prev.filter(a => a.id !== ann.id))
                          })
                        }}
                      >
                        ×
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          </aside>
        )}
        {tocOpen && (
          <aside className={styles['tocDrawer']} aria-label={t('reader2.pdfTocDrawerAria')}>
            <div className={styles['tocHeader']}>
              <span>{t('reader2.pdfTocTitle')}</span>
              <button type="button" className={styles['toolBtn']} onClick={() => setTocOpen(false)} aria-label={t('reader2.closeTocAria')}>
                <Icon name="close" size="xs" />
              </button>
            </div>
            <div className={styles['tocList']}>
              {outline.length === 0 ? (
                <p className={styles['tocEmpty']}>{t('reader2.pdfTocEmpty')}</p>
              ) : (
                outline.map(item => (
                  <button
                    key={item.key}
                    type="button"
                    className={cx(styles['tocItem'], activeTocKey === item.key && styles['tocItemActive'])}
                    style={{ paddingLeft: `${8 + item.depth * 14}px` }}
                    disabled={item.page === null}
                    onClick={() => {
                      if (item.page !== null) scrollToPage(item.page, 'auto')
                      if (rootRef.current !== null && rootRef.current.clientWidth < 560) {
                        setTocOpen(false)
                      }
                    }}
                  >
                    <span className={styles['tocTitle']}>{item.title}</span>
                    {item.page !== null && <span className={styles['tocPage']}>{item.page}</span>}
                  </button>
                ))
              )}
            </div>
          </aside>
        )}

        {loading ? (
          <div className={styles['stateBox']} role="status">
            <Icon name="loader" size="lg" className="wb-spin" />
            <p className={styles['stateTitle']}>{t('reader2.pdfLoading', { name: basename(path) })}</p>
            {loadProgress !== null && (
              <>
                <div className={styles['progressTrack']} aria-hidden>
                  <div className={styles['progressFill']} style={{ width: `${loadProgress}%` }} />
                </div>
                <p className={styles['stateDetail']}>{loadProgress}%</p>
              </>
            )}
          </div>
        ) : error !== null ? (
          <div className={styles['stateBox']} role="alert">
            <Icon name="file-warn" size="lg" className={styles['errorIcon']} />
            <p className={styles['stateTitle']}>{error.kind === 'password' ? t('reader2.pdfPasswordRequired') : t('reader2.pdfOpenFailed')}</p>
            <p className={styles['stateDetail']}>{error.message}</p>
            {error.kind === 'password' ? (
              <form className={styles['passwordForm']} onSubmit={handlePasswordSubmit}>
                <input
                  type="password"
                  className={styles['passwordInput']}
                  value={passwordDraft}
                  onChange={event => setPasswordDraft(event.target.value)}
                  placeholder={t('reader2.pdfPasswordPlaceholder')}
                  aria-label={t('reader2.pdfPasswordAria')}
                  autoFocus
                />
                <Button type="submit" size="sm" variant="primary" disabled={passwordDraft === ''}>
                  {t('reader2.pdfUnlock')}
                </Button>
              </form>
            ) : (
              <Button size="sm" variant="secondary" icon={<Icon name="refresh" size="xs" />} onClick={handleRetry}>
                {t('common.retry')}
              </Button>
            )}
          </div>
        ) : pdf === null || numPages === 0 ? (
          <div className={styles['stateBox']}>
            <p className={styles['stateTitle']}>{t('reader2.pdfEmptyTitle')}</p>
            <p className={styles['stateDetail']}>{t('reader2.pdfEmptyDetail')}</p>
          </div>
        ) : (
          <div ref={viewportRef} className={styles['viewport']}>
            <div className={styles['pages']}>
              {pages.map(pageNumber => {
                const metrics = pageSizes[pageNumber] ?? baseSize
                const shouldRender =
                  visiblePages.has(pageNumber) || Math.abs(pageNumber - renderedCenterPage) <= RENDER_WINDOW_RADIUS
                return (
                  <PdfPageView
                    key={pageNumber}
                    pdf={pdf}
                    pageNumber={pageNumber}
                    width={metrics.width * effectiveScale}
                    height={metrics.height * effectiveScale}
                    scale={effectiveScale}
                    shouldRender={shouldRender}
                    searchQuery={searchQuery}
                    matches={matches}
                    activeMatchIndex={activeMatchIndex}
                    onMeasure={handleMeasure}
                    onRegisterNode={registerPageNode}
                    onPageTextLoaded={handlePageTextLoaded}
                  />
                )
              })}
            </div>
          </div>
        )}
      </div>
      <BookSelectionToolbar
        containerRef={rootRef}
        kind="pdf"
        path={path}
        page={currentPage}
        onHighlight={appCtx ? addHighlight : undefined}
        onExcerpt={selectedText => {
          const markdown = formatPdfExcerpt(path, currentPage, selectedText, materialId)
          if (onExcerpt !== undefined) {
            const inserted = onExcerpt(markdown)
            if (inserted !== false) showFeedback(t('reader2.excerptedToNote'))
            return
          }
          void navigator.clipboard
            .writeText(markdown)
            .then(() => showFeedback(t('reader2.copiedExcerptMarkdown')))
            .catch(() => showFeedback(t('reader2.copyFailed')))
        }}
        onAskAgent={onAskAgent}
      />
    </div>
  )
}
