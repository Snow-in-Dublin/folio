import { Icon } from '../ui/Icon.tsx'
import JSZip from 'jszip'
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react'
import { AppContext } from '../app/AppContext.tsx'
import { t, useLocale } from '../i18n/index.ts'
import { basename } from '../lib/files.ts'
import { readJson, writeJson } from '../lib/storage.ts'
import { Button } from '../ui/Button.tsx'
import { cx } from '../ui/cx.ts'
import { SearchInput } from '../ui/SearchInput.tsx'
import { BookSelectionToolbar } from './BookSelectionToolbar.tsx'
import {
  ANCHOR_ID_PREFIX,
  MAX_CHAPTER_IMAGE_TOTAL_BYTES,
  MAX_FONT_SIZE,
  MAX_IMAGE_BYTES,
  MIN_FONT_SIZE,
  clampFontSize,
  extractImageRefs,
  flattenToc,
  formatEpubExcerpt,
  guessImageMime,
  lookupZipEntry,
  parseContainerXml,
  parseNavXhtml,
  parseNcxXml,
  parseOpfDocument,
  parseSavedEpubState,
  readZipEntryText,
  resolveEpubPath,
  splitHrefAndFragment,
  stripControlAndLeadingWhitespace,
} from './epubParser.ts'
import type {
  EpubManifestBook,
  EpubManifestItem,
  EpubSpineItem,
  EpubTocItem,
  LoadedEpub,
  SavedEpubState,
} from './epubParser.ts'
import { escapeHtmlText, sanitizeAnchorId, sanitizeEpubHtml, sanitizeEpubUrl } from './epubSanitizer.ts'
import type { SanitizeEpubHtmlOptions, SanitizedEpubUrlResult } from './epubSanitizer.ts'
import { readerStorageKey, workspaceFileUrl } from './pdfHelpers.ts'
import type { BookReaderProps } from './registry.ts'
import styles from './EpubReader.module.css'

export {
  clampFontSize,
  formatEpubExcerpt,
  parseContainerXml,
  parseNavXhtml,
  parseNcxXml,
  parseOpfDocument,
  parseSavedEpubState,
  resolveEpubPath,
  sanitizeEpubHtml,
  sanitizeEpubUrl,
}
export type {
  EpubManifestBook,
  EpubManifestItem,
  EpubSpineItem,
  EpubTocItem,
  SanitizeEpubHtmlOptions,
  SanitizedEpubUrlResult,
  SavedEpubState,
}

export function EpubReader({ path, workspaceId, materialId, initialSection, onPositionChange, onExcerpt, onAskAgent }: BookReaderProps) {
  const locale = useLocale()
  const appCtx = useContext(AppContext)
  const storageKey = useMemo(() => readerStorageKey(path, workspaceId), [path, workspaceId])
  const initialSaved = useMemo(() => parseSavedEpubState(readJson(storageKey)), [storageKey])
  const [annotationsOpen, setAnnotationsOpen] = useState(false)
  const [annotations, setAnnotations] = useState<{ id: string; section?: string; quote: string; createdAt: number }[]>([])

  useEffect(() => {
    if (!appCtx) return
    let cancelled = false
    void appCtx.client.request('annotations/list', { path }).then(
      res => { if (!cancelled) setAnnotations(res.annotations) },
      () => undefined,
    )
    return () => { cancelled = true }
  }, [appCtx, path])

  const rootRef = useRef<HTMLDivElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const articleRef = useRef<HTMLElement | null>(null)
  const activeBlobUrlsRef = useRef(new Set<string>())
  const pendingFragmentRef = useRef<string | null>(null)
  const restoreScrollRatioRef = useRef<number | null>(initialSaved.scrollRatio)
  const feedbackTimerRef = useRef<number | null>(null)
  const initialSectionRef = useRef(initialSection)
  initialSectionRef.current = initialSection
  const scrollRafRef = useRef<number | null>(null)
  const chapterReadyRef = useRef(false)

  const [loaded, setLoaded] = useState<LoadedEpub | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)

  const [chapterIndex, setChapterIndex] = useState(initialSaved.chapterIndex)

  useEffect(() => {
    const spinePath = loaded?.book.spine[chapterIndex]?.path
    if (spinePath !== undefined) onPositionChange?.({ cfi: spinePath })
  }, [chapterIndex, loaded, onPositionChange])
  const [chapterHtml, setChapterHtml] = useState('')
  const [chapterLoading, setChapterLoading] = useState(false)
  const [scrollRatio, setScrollRatio] = useState(initialSaved.scrollRatio)

  const [tocOpen, setTocOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchMatches, setSearchMatches] = useState<{ chapterIndex: number; label: string; excerpt: string }[]>([])
  const [searching, setSearching] = useState(false)
  const [fontSize, setFontSize] = useState(initialSaved.fontSize)
  const [wide, setWide] = useState(initialSaved.wide)
  const [excerptFeedback, setExcerptFeedback] = useState<string | null>(null)

  const revokeActiveBlobUrls = useCallback(() => {
    for (const url of activeBlobUrlsRef.current) {
      URL.revokeObjectURL(url)
    }
    activeBlobUrlsRef.current.clear()
  }, [])

  const showFeedback = useCallback((message: string) => {
    setExcerptFeedback(message)
    if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current)
    feedbackTimerRef.current = window.setTimeout(() => {
      setExcerptFeedback(null)
      feedbackTimerRef.current = null
    }, 2400)
  }, [])

  useEffect(() => {
    return () => {
      revokeActiveBlobUrls()
      if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current)
      if (scrollRafRef.current !== null) window.cancelAnimationFrame(scrollRafRef.current)
    }
  }, [revokeActiveBlobUrls])

  // Reset per-file preferences when switching EPUB files.
  useEffect(() => {
    const nextSaved = parseSavedEpubState(readJson(storageKey))
    chapterReadyRef.current = false
    restoreScrollRatioRef.current = nextSaved.scrollRatio
    setChapterIndex(nextSaved.chapterIndex)
    setFontSize(nextSaved.fontSize)
    setScrollRatio(nextSaved.scrollRatio)
    setWide(nextSaved.wide)
    setChapterHtml('')
  }, [path, storageKey])

  // Load and parse EPUB zip from authenticated same-origin endpoint.
  useEffect(() => {
    const controller = new AbortController()
    let cancelled = false

    setLoading(true)
    setError(null)
    setLoaded(null)
    setChapterHtml('')
    revokeActiveBlobUrls()

    const run = async (): Promise<void> => {
      try {
        const response = await fetch(workspaceFileUrl(path), {
          credentials: 'same-origin',
          signal: controller.signal,
        })
        if (!response.ok) {
          if (response.status === 401 || response.status === 403) {
            throw new Error(t('reader2.httpAccessDenied', { status: response.status }))
          }
          if (response.status === 404) {
            throw new Error(t('reader2.epubNotFound'))
          }
          throw new Error(t('reader2.httpLoadFailed', { status: response.status }))
        }
        const buffer = await response.arrayBuffer()
        if (cancelled) return

        const zip = await JSZip.loadAsync(buffer)
        if (cancelled) return

        const zipEntries = new Map<string, JSZip.JSZipObject>()
        zip.forEach((relPath, entry) => {
          if (entry.dir) return
          const normalized = resolveEpubPath('', relPath)
          if (normalized !== undefined) {
            zipEntries.set(normalized, entry)
            zipEntries.set(normalized.normalize('NFC'), entry)
          }
        })

        const containerEntry = lookupZipEntry(zipEntries, 'META-INF/container.xml')
        if (containerEntry === undefined) throw new Error(t('reader2.epubMissingContainer'))
        const opfPath = parseContainerXml(await readZipEntryText(containerEntry))
        if (opfPath === undefined) throw new Error(t('reader2.epubMissingOpfPath'))

        const opfEntry = lookupZipEntry(zipEntries, opfPath)
        if (opfEntry === undefined) throw new Error(t('reader2.epubMissingOpfFile', { path: opfPath }))
        const book = parseOpfDocument(await readZipEntryText(opfEntry), opfPath)

        let tocItems: EpubTocItem[] = []
        if (book.navPath !== undefined) {
          const navEntry = lookupZipEntry(zipEntries, book.navPath)
          if (navEntry !== undefined) {
            tocItems = parseNavXhtml(await readZipEntryText(navEntry), book.navPath)
          }
        }
        if (tocItems.length === 0 && book.ncxPath !== undefined) {
          const ncxEntry = lookupZipEntry(zipEntries, book.ncxPath)
          if (ncxEntry !== undefined) {
            tocItems = parseNcxXml(await readZipEntryText(ncxEntry), book.ncxPath)
          }
        }
        const flattened =
          tocItems.length > 0
            ? flattenToc(tocItems)
            : book.spine.map((item, idx) => ({
                key: `spine-${idx}`,
                label: t('reader2.chapterN', { n: idx + 1 }),
                path: item.path,
                depth: 0,
              }))

        const manifestByPath = new Map<string, EpubManifestItem>()
        for (const item of book.manifest.values()) {
          manifestByPath.set(item.resolvedPath, item)
          manifestByPath.set(item.resolvedPath.normalize('NFC'), item)
        }

        if (cancelled) return

        const savedState = parseSavedEpubState(readJson(storageKey))
        let startIndex = Math.max(0, Math.min(Math.max(0, book.spine.length - 1), savedState.chapterIndex))
        const initSec = initialSectionRef.current
        if (initSec !== undefined && initSec !== '') {
          const { pathPart, fragment } = splitHrefAndFragment(initSec)
          const matchIdx = book.spine.findIndex(
            item => item.path === pathPart || item.path.endsWith(`/${pathPart}`) || item.idref === pathPart,
          )
          if (matchIdx !== -1) {
            startIndex = matchIdx
            pendingFragmentRef.current = fragment ?? null
            restoreScrollRatioRef.current = null
          }
        }

        setChapterIndex(startIndex)
        setLoaded({ zip, zipEntries, book, manifestByPath, toc: flattened })
        setLoading(false)
      } catch (err) {
        if (cancelled || controller.signal.aborted) return
        setLoading(false)
        setError(err instanceof Error && err.message !== '' ? err.message : t('reader2.epubParseFailed'))
      }
    }

    void run()

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [path, reloadSeq, revokeActiveBlobUrls, storageKey])

  // Jump when the parent updates initialSection without re-downloading the archive.
  useEffect(() => {
    if (loaded === null || initialSection === undefined || initialSection === '') return
    const { pathPart, fragment } = splitHrefAndFragment(initialSection)
    const matchIdx = loaded.book.spine.findIndex(
      item => item.path === pathPart || item.path.endsWith(`/${pathPart}`) || item.idref === pathPart,
    )
    if (matchIdx === -1) return
    pendingFragmentRef.current = fragment ?? null
    restoreScrollRatioRef.current = null
    setChapterIndex(matchIdx)
  }, [loaded, initialSection])

  // Render active chapter HTML strictly sanitized with DOMPurify and local zip blob URLs.
  useEffect(() => {
    if (loaded === null || loaded.book.spine.length === 0) return
    const safeIdx = Math.max(0, Math.min(loaded.book.spine.length - 1, chapterIndex))
    if (safeIdx !== chapterIndex) {
      setChapterIndex(safeIdx)
      return
    }
    const spineItem = loaded.book.spine[safeIdx]!
    let cancelled = false
    const chapterBlobs: string[] = []

    setChapterLoading(true)

    const run = async (): Promise<void> => {
      try {
        const chapterEntry = lookupZipEntry(loaded.zipEntries, spineItem.path)
        if (chapterEntry === undefined) {
          throw new Error(t('reader2.epubChapterNotFound', { path: spineItem.path }))
        }
        const rawHtml = await readZipEntryText(chapterEntry)
        if (cancelled) return

        const imageUrls = new Map<string, string>()
        let totalImageBytes = 0
        for (const ref of extractImageRefs(rawHtml)) {
          if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(stripControlAndLeadingWhitespace(ref))) continue
          const resolved = resolveEpubPath(spineItem.path, ref)
          if (resolved === undefined || imageUrls.has(resolved)) continue
          const imgEntry = lookupZipEntry(loaded.zipEntries, resolved)
          if (imgEntry === undefined) continue
          const rawMime = guessImageMime(resolved, loaded.manifestByPath)
          const mime = rawMime.split(';')[0]!.trim().toLowerCase()
          // Avoid embedding raw SVG or non-raster blobs as active content; only allow known raster image MIME types.
          if (
            mime !== 'image/png' &&
            mime !== 'image/jpeg' &&
            mime !== 'image/gif' &&
            mime !== 'image/webp' &&
            mime !== 'image/avif' &&
            mime !== 'image/bmp'
          ) {
            continue
          }
          const bytes = await imgEntry.async('uint8array')
          if (cancelled) return
          if (bytes.byteLength > MAX_IMAGE_BYTES || totalImageBytes + bytes.byteLength > MAX_CHAPTER_IMAGE_TOTAL_BYTES) {
            continue
          }
          totalImageBytes += bytes.byteLength
          const copy = new Uint8Array(bytes.byteLength)
          copy.set(bytes)
          const blobUrl = URL.createObjectURL(new Blob([copy], { type: mime }))
          chapterBlobs.push(blobUrl)
          imageUrls.set(resolved, blobUrl)
        }

        const sanitized = sanitizeEpubHtml(rawHtml, {
          chapterPath: spineItem.path,
          resolveImageUrl: zipPath => imageUrls.get(zipPath) ?? imageUrls.get(zipPath.normalize('NFC')),
        })
        if (cancelled) {
          for (const url of chapterBlobs) URL.revokeObjectURL(url)
          return
        }

        // Swap blob URL sets only after the new chapter is ready, revoking old chapter URLs.
        revokeActiveBlobUrls()
        for (const url of chapterBlobs) activeBlobUrlsRef.current.add(url)
        setChapterHtml(sanitized)
        setChapterLoading(false)
        chapterReadyRef.current = true
      } catch (err) {
        for (const url of chapterBlobs) URL.revokeObjectURL(url)
        if (cancelled) return
        setChapterLoading(false)
        setChapterHtml(`<p>${escapeHtmlText(err instanceof Error ? err.message : t('reader2.epubChapterRenderFailed'))}</p>`)
      }
    }

    void run()

    return () => {
      cancelled = true
    }
  }, [loaded, chapterIndex, revokeActiveBlobUrls])

  // Restore scroll ratio or jump to pending anchor fragment after chapter HTML commits.
  useEffect(() => {
    const viewport = viewportRef.current
    if (viewport === null || chapterLoading || chapterHtml === '') return
    const raf = window.requestAnimationFrame(() => {
      const pendingFrag = pendingFragmentRef.current
      if (pendingFrag !== null) {
        pendingFragmentRef.current = null
        const target = articleRef.current?.querySelector<HTMLElement>(`#${ANCHOR_ID_PREFIX}${sanitizeAnchorId(pendingFrag)}`)
        if (target !== null && target !== undefined) {
          target.scrollIntoView({ block: 'start', behavior: 'auto' })
          return
        }
      }
      if (restoreScrollRatioRef.current !== null) {
        const ratio = restoreScrollRatioRef.current
        restoreScrollRatioRef.current = null
        const maxScroll = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
        viewport.scrollTop = Math.round(maxScroll * ratio)
        setScrollRatio(ratio)
      } else {
        viewport.scrollTop = 0
        setScrollRatio(0)
      }
    })
    return () => window.cancelAnimationFrame(raf)
  }, [chapterHtml, chapterLoading])

  // Persist reading position, font size, width preference, and scroll ratio.
  useEffect(() => {
    if (loaded === null || !chapterReadyRef.current) return
    writeJson(storageKey, {
      chapterIndex,
      fontSize,
      scrollRatio,
      wide,
    } satisfies SavedEpubState)
  }, [storageKey, loaded, chapterIndex, fontSize, scrollRatio, wide])

  const totalChapters = loaded?.book.spine.length ?? 0
  const activeSpine = loaded?.book.spine[chapterIndex]

  const currentChapterLabel = useMemo(() => {
    void locale
    if (loaded === null || activeSpine === undefined) return ''
    const match = loaded.toc.find(item => item.path === activeSpine.path)
    return match?.label ?? t('reader2.chapterN', { n: chapterIndex + 1 })
  }, [loaded, activeSpine, chapterIndex, locale])

  const overallProgress = useMemo(() => {
    if (totalChapters === 0) return 0
    return Math.max(0, Math.min(100, Math.round(((chapterIndex + scrollRatio) / totalChapters) * 100)))
  }, [totalChapters, chapterIndex, scrollRatio])

  const goToChapter = useCallback(
    (index: number, fragment?: string) => {
      if (loaded === null || totalChapters === 0) return
      const clamped = Math.max(0, Math.min(totalChapters - 1, index))
      pendingFragmentRef.current = fragment ?? null
      restoreScrollRatioRef.current = null
      if (clamped === chapterIndex && fragment !== undefined) {
        const target = articleRef.current?.querySelector<HTMLElement>(`#${ANCHOR_ID_PREFIX}${sanitizeAnchorId(fragment)}`)
        if (target !== null && target !== undefined) {
          target.scrollIntoView({ block: 'start', behavior: 'smooth' })
          pendingFragmentRef.current = null
        }
        return
      }
      setChapterIndex(clamped)
    },
    [loaded, totalChapters, chapterIndex],
  )

  const handleArticleClick = (event: ReactMouseEvent<HTMLElement>) => {
    const target = event.target as HTMLElement | null
    const link = target?.closest<HTMLAnchorElement>('a[data-epub-href], a[data-epub-blocked]')
    if (link === null || link === undefined) return
    event.preventDefault()
    if (link.hasAttribute('data-epub-blocked')) {
      showFeedback(t('reader2.epubBlockedLinkFeedback'))
      return
    }
    const rawTarget = link.getAttribute('data-epub-href')
    if (rawTarget === null || loaded === null) return
    if (rawTarget.startsWith('#')) {
      const frag = rawTarget.slice(1)
      const anchor = articleRef.current?.querySelector<HTMLElement>(`#${ANCHOR_ID_PREFIX}${sanitizeAnchorId(frag)}`)
      if (anchor !== null && anchor !== undefined) anchor.scrollIntoView({ block: 'start', behavior: 'smooth' })
      return
    }
    const { pathPart, fragment } = splitHrefAndFragment(rawTarget)
    const idx = loaded.book.spine.findIndex(item => item.path === pathPart || item.path.normalize('NFC') === pathPart.normalize('NFC'))
    if (idx !== -1) {
      goToChapter(idx, fragment)
    } else {
      showFeedback(t('reader2.epubChapterMissingFeedback'))
    }
  }

  const handleViewportScroll = () => {
    const viewport = viewportRef.current
    if (viewport === null) return
    if (scrollRafRef.current !== null) return
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null
      const maxScroll = viewport.scrollHeight - viewport.clientHeight
      const ratio = maxScroll <= 0 ? 1 : Math.max(0, Math.min(1, viewport.scrollTop / maxScroll))
      setScrollRatio(ratio)
    })
  }

  const handleExcerpt = async (): Promise<void> => {
    if (activeSpine === undefined) return
    let selected = ''
    const sel = typeof window === 'undefined' ? null : window.getSelection()
    if (sel !== null && !sel.isCollapsed && articleRef.current !== null && sel.anchorNode !== null) {
      if (articleRef.current.contains(sel.anchorNode)) {
        selected = sel.toString()
      }
    }
    const markdown = formatEpubExcerpt(path, activeSpine.path, currentChapterLabel || t('reader2.chapterN', { n: chapterIndex + 1 }), selected, materialId)
    if (onExcerpt !== undefined) {
      const inserted = onExcerpt(markdown)
      if (inserted !== false) {
        showFeedback(selected.trim() === '' ? t('reader2.insertedChapterAnchor') : t('reader2.excerptedToNote'))
      }
      return
    }
    try {
      await navigator.clipboard.writeText(markdown)
      showFeedback(selected.trim() === '' ? t('reader2.copiedChapterAnchor') : t('reader2.copiedExcerptMarkdown'))
    } catch {
      showFeedback(t('reader2.copyFailed'))
    }
  }

  useEffect(() => {
    if (!searchOpen || loaded === null) return
    const q = searchQuery.trim().toLowerCase()
    if (q === '') {
      setSearchMatches([])
      return
    }
    let cancelled = false
    setSearching(true)
    const timer = window.setTimeout(() => {
      void (async () => {
        const found: { chapterIndex: number; label: string; excerpt: string }[] = []
        for (let i = 0; i < loaded.book.spine.length && found.length < 60; i += 1) {
          if (cancelled) return
          const spineItem = loaded.book.spine[i]!
          const entry = loaded.zip.file(spineItem.path)
          if (!entry) continue
          const html = await entry.async('string').catch(() => '')
          const plain = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
          const idx = plain.toLowerCase().indexOf(q)
          if (idx < 0) continue
          const start = Math.max(0, idx - 30)
          const end = Math.min(plain.length, idx + q.length + 50)
          const tocHit = loaded.toc.find(t => t.path === spineItem.path)
          found.push({
            chapterIndex: i,
            label: tocHit?.label ?? t('reader2.chapterN', { n: i + 1 }),
            excerpt: `${start > 0 ? '…' : ''}${plain.slice(start, end)}${end < plain.length ? '…' : ''}`,
          })
        }
        if (!cancelled) {
          setSearchMatches(found)
          setSearching(false)
        }
      })()
    }, 180)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [loaded, searchOpen, searchQuery])

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null
    const inInput = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.tagName === 'SELECT' || target?.isContentEditable === true
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault()
      setTocOpen(false)
      setAnnotationsOpen(false)
      setSearchOpen(true)
      return
    }
    if ((event.ctrlKey || event.metaKey) && (event.key === '=' || event.key === '+')) {
      event.preventDefault()
      setFontSize(s => clampFontSize(s + 1))
      return
    }
    if ((event.ctrlKey || event.metaKey) && event.key === '-') {
      event.preventDefault()
      setFontSize(s => clampFontSize(s - 1))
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
      goToChapter(chapterIndex - 1)
    } else if (event.key === 'ArrowRight' || event.key === 'PageDown') {
      event.preventDefault()
      goToChapter(chapterIndex + 1)
    }
  }

  return (
    <div
      ref={rootRef}
      className={styles['reader']}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      data-testid="epub-reader"
      aria-label={t('reader2.epubReaderAria', { title: loaded?.book.title ?? basename(path) })}
    >
      <div className={styles['toolbar']} role="toolbar" aria-label={t('reader2.epubToolbarAria')}>
        <div className={styles['group']}>
          <button
            type="button"
            className={cx(styles['toolBtn'], tocOpen && styles['toolBtnActive'])}
            onClick={() => {
              const next = !tocOpen
              setTocOpen(next)
              if (next) {
                setAnnotationsOpen(false)
                setSearchOpen(false)
              }
            }}
            disabled={loading || loaded === null}
            title={t('reader2.epubTocTitle')}
            aria-label={t('reader2.epubTocToggleAria')}
            aria-pressed={tocOpen}
          >
            <Icon name="outline" size="sm" />
            <span>{t('reader2.toc')}</span>
          </button>
          <span className={styles['divider']} aria-hidden />
          <button
            type="button"
            className={styles['toolBtn']}
            onClick={() => goToChapter(chapterIndex - 1)}
            disabled={totalChapters === 0 || chapterIndex <= 0}
            title={t('reader2.prevChapter')}
            aria-label={t('reader2.prevChapter')}
          >
            <Icon name="chevron-left" size="sm" />
          </button>
          <span className={styles['metaText']}>
            {totalChapters > 0 ? `${chapterIndex + 1} / ${totalChapters}` : '–'}
          </span>
          <button
            type="button"
            className={styles['toolBtn']}
            onClick={() => goToChapter(chapterIndex + 1)}
            disabled={totalChapters === 0 || chapterIndex >= totalChapters - 1}
            title={t('reader2.nextChapter')}
            aria-label={t('reader2.nextChapter')}
          >
            <Icon name="chevron-right" size="sm" />
          </button>
          {currentChapterLabel !== '' && (
            <span className={styles['chapterTitleMeta']} title={currentChapterLabel}>
              {currentChapterLabel}
            </span>
          )}
        </div>

        <span className={styles['spacer']} />

        <div className={styles['group']}>
          <button
            type="button"
            className={cx(styles['toolBtn'], annotationsOpen && styles['toolBtnActive'])}
            onClick={() => {
              const next = !annotationsOpen
              setAnnotationsOpen(next)
              if (next) {
                setTocOpen(false)
                setSearchOpen(false)
              }
            }}
            title={t('reader2.annotationsBtnTitle')}
            data-testid="epub-annotations-btn"
          >
            <Icon name="highlight" size="xs" />
            <span>{t('reader2.annotations')}{annotations.length > 0 ? ` (${annotations.length})` : ''}</span>
          </button>
          <button
            type="button"
            className={cx(styles['toolBtn'], searchOpen && styles['toolBtnActive'])}
            onClick={() => {
              const next = !searchOpen
              setSearchOpen(next)
              if (next) {
                setTocOpen(false)
                setAnnotationsOpen(false)
              }
            }}
            title={t('reader2.epubSearchTitle')}
            aria-label={t('reader2.epubSearchAria')}
            aria-pressed={searchOpen}
            data-testid="epub-search-toggle"
          >
            <Icon name="search" size="sm" />
          </button>
          <button
            type="button"
            className={styles['toolBtn']}
            onClick={() => setFontSize(s => clampFontSize(s - 1))}
            disabled={fontSize <= MIN_FONT_SIZE}
            title={t('reader2.fontSmaller')}
            aria-label={t('reader2.fontSmaller')}
          >
            A-
          </button>
          <span className={styles['metaText']}>{fontSize}px</span>
          <button
            type="button"
            className={styles['toolBtn']}
            onClick={() => setFontSize(s => clampFontSize(s + 1))}
            disabled={fontSize >= MAX_FONT_SIZE}
            title={t('reader2.fontLarger')}
            aria-label={t('reader2.fontLarger')}
          >
            A+
          </button>
          <button
            type="button"
            className={cx(styles['toolBtn'], wide && styles['toolBtnActive'])}
            onClick={() => setWide(w => !w)}
            title={wide ? t('reader2.switchToNarrow') : t('reader2.switchToWide')}
            aria-label={t('reader2.toggleWidthAria')}
            aria-pressed={wide}
          >
            <Icon name="width" size="sm" />
            <span>{wide ? t('reader2.wideMode') : t('reader2.narrowMode')}</span>
          </button>
          <span className={styles['divider']} aria-hidden />
          <span className={styles['metaText']} title={t('reader2.readingProgress')}>
            {overallProgress}%
          </span>
          <button
            type="button"
            className={styles['toolBtn']}
            onClick={() => void handleExcerpt()}
            disabled={activeSpine === undefined}
            title={t('reader2.epubExcerptBtnTitle')}
            data-testid="epub-excerpt-btn"
          >
            <Icon name="quote" size="xs" />
            <span>{t('reader2.epubExcerptBtn')}</span>
          </button>
          {excerptFeedback !== null && (
            <span className={styles['excerptFeedback']} role="status">
              {excerptFeedback}
            </span>
          )}
        </div>

        <div className={styles['progressBar']} aria-hidden>
          <div className={styles['progressBarFill']} style={{ width: `${overallProgress}%` }} />
        </div>
      </div>

      <div className={styles['body']}>
        {annotationsOpen && (
          <aside className={styles['tocDrawer']} aria-label={t('reader2.epubAnnotationsAria')} data-testid="epub-annotations-drawer">
            <div className={styles['tocHeader']}>
              <span>{t('reader2.annotationsHeader', { n: annotations.length })}</span>
              {annotations.length > 0 && onExcerpt !== undefined && (
                <button
                  type="button"
                  className={styles['toolBtn']}
                  onClick={() => {
                    const md = annotations
                      .map(a => formatEpubExcerpt(path, a.section ?? '', a.section ?? t('reader2.chapterFallback'), a.quote, materialId))
                      .join('\n')
                    onExcerpt(md)
                    showFeedback(t('reader2.exportedAnnotations', { n: annotations.length }))
                  }}
                >
                  {t('reader2.exportToNote')}
                </button>
              )}
              <Button size="sm" variant="ghost" onClick={() => setAnnotationsOpen(false)}>{t('common.close')}</Button>
            </div>
            <div className={styles['tocList']}>
              {annotations.length === 0 ? (
                <p className={styles['metaText']}>{t('reader2.annotationsEmpty')}</p>
              ) : (
                annotations.map(ann => (
                  <div key={ann.id} className={styles['tocItem']}>
                    <button
                      type="button"
                      className={styles['toolBtn']}
                      onClick={() => {
                        if (ann.section && loaded) {
                          const idx = loaded.book.spine.findIndex(s => s.path === ann.section)
                          if (idx >= 0) goToChapter(idx)
                        }
                      }}
                    >
                      {ann.quote.slice(0, 60)}
                    </button>
                    {appCtx?.workspaceStamp && (
                      <button
                        type="button"
                        className={styles['toolBtn']}
                        aria-label={t('reader2.deleteAnnotationAria')}
                        onClick={() => {
                          void appCtx.client.request('annotations/remove', { ...appCtx.workspaceStamp!, path, id: ann.id }).then(() => {
                            setAnnotations(prev => prev.filter(a => a.id !== ann.id))
                          }).catch(() => undefined)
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
        {searchOpen && (
          <aside className={styles['tocDrawer']} aria-label={t('reader2.epubSearchAria')} data-testid="epub-search-panel">
            <div className={styles['searchBar']}>
              <SearchInput
                size="sm"
                autoFocus
                ariaLabel={t('reader2.epubSearchAria')}
                placeholder={t('reader2.epubSearchPlaceholder')}
                value={searchQuery}
                onChange={setSearchQuery}
              />
              <Button size="sm" variant="ghost" onClick={() => setSearchOpen(false)}>{t('common.close')}</Button>
            </div>
            {searching && <p className={cx(styles['metaText'], styles['searchStatus'])}>{t('reader2.searching')}</p>}
            {!searching && searchQuery.trim() !== '' && searchMatches.length === 0 && (
              <p className={cx(styles['metaText'], styles['searchStatus'])}>{t('reader2.noMatches')}</p>
            )}
            <div className={styles['tocList']}>
              {searchMatches.map((m, idx) => (
                <button
                  key={`${m.chapterIndex}:${idx}`}
                  type="button"
                  className={styles['tocItem']}
                  onClick={() => goToChapter(m.chapterIndex)}
                >
                  <strong>{m.label}</strong>
                  <div className={styles['metaText']}>{m.excerpt}</div>
                </button>
              ))}
            </div>
          </aside>
        )}
        {tocOpen && (
          <aside className={styles['tocDrawer']} aria-label={t('reader2.epubTocDrawerAria')}>
            <div className={styles['tocHeader']}>
              <span>{loaded?.book.title ?? t('reader2.toc')}</span>
              <button type="button" className={styles['toolBtn']} onClick={() => setTocOpen(false)} aria-label={t('reader2.closeTocAria')}>
                <Icon name="close" size="xs" />
              </button>
            </div>
            <div className={styles['tocList']}>
              {loaded === null || loaded.toc.length === 0 ? (
                <p className={styles['tocEmpty']}>{t('reader2.epubTocEmpty')}</p>
              ) : (
                loaded.toc.map(item => {
                  const isActive = activeSpine?.path === item.path
                  return (
                    <button
                      key={item.key}
                      type="button"
                      className={cx(styles['tocItem'], isActive && styles['tocItemActive'])}
                      style={{ paddingLeft: `${8 + item.depth * 14}px` }}
                      title={item.label}
                      onClick={() => {
                        const idx = loaded.book.spine.findIndex(
                          sp => sp.path === item.path || sp.path.normalize('NFC') === item.path.normalize('NFC'),
                        )
                        if (idx !== -1) goToChapter(idx, item.fragment)
                        if (rootRef.current !== null && rootRef.current.clientWidth < 560) {
                          setTocOpen(false)
                        }
                      }}
                    >
                      {item.label}
                    </button>
                  )
                })
              )}
            </div>
          </aside>
        )}

        {loading ? (
          <div className={styles['stateBox']} role="status">
            <Icon name="loader" size="lg" className="wb-spin" />
            <p className={styles['stateTitle']}>{t('reader2.epubParsing', { name: basename(path) })}</p>
          </div>
        ) : error !== null ? (
          <div className={styles['stateBox']} role="alert">
            <Icon name="file-warn" size="lg" className={styles['errorIcon']} />
            <p className={styles['stateTitle']}>{t('reader2.epubOpenFailed')}</p>
            <p className={styles['stateDetail']}>{error}</p>
            <Button
              size="sm"
              variant="secondary"
              icon={<Icon name="refresh" size="xs" />}
              onClick={() => setReloadSeq(seq => seq + 1)}
            >
              {t('common.retry')}
            </Button>
          </div>
        ) : loaded === null || totalChapters === 0 ? (
          <div className={styles['stateBox']}>
            <p className={styles['stateTitle']}>{t('reader2.epubEmptyTitle')}</p>
            <p className={styles['stateDetail']}>{t('reader2.epubEmptyDetail')}</p>
          </div>
        ) : (
          <div ref={viewportRef} className={styles['viewport']} onScroll={handleViewportScroll}>
            {chapterLoading ? (
              <div className={styles['stateBox']} role="status">
                <Icon name="loader" size="lg" className="wb-spin" />
              </div>
            ) : (
              <>
                <article
                  ref={articleRef}
                  className={cx(styles['article'], wide && styles['articleWide'])}
                  style={{ ['--epub-font-size' as string]: `${fontSize}px` }}
                  onClick={handleArticleClick}
                  // Sanitized strictly via DOMPurify in browser (no scripts, iframes, forms, on*, JS URIs, or external resources).
                  dangerouslySetInnerHTML={{ __html: chapterHtml }}
                />
                <footer className={cx(styles['chapterFooter'], wide && styles['chapterFooterWide'])}>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<Icon name="chevron-left" size="xs" />}
                    disabled={chapterIndex <= 0}
                    onClick={() => goToChapter(chapterIndex - 1)}
                  >
                    {t('reader2.prevChapter')}
                  </Button>
                  <span className={styles['metaText']}>
                    {chapterIndex + 1} / {totalChapters}
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={chapterIndex >= totalChapters - 1}
                    onClick={() => goToChapter(chapterIndex + 1)}
                  >
                    {t('reader2.nextChapter')}
                    <Icon name="chevron-right" size="xs" />
                  </Button>
                </footer>
              </>
            )}
          </div>
        )}
      </div>
      <BookSelectionToolbar
        containerRef={rootRef}
        kind="epub"
        path={path}
        cfi={activeSpine?.path}
        onHighlight={
          appCtx?.workspaceStamp
            ? selectedText => {
                if (activeSpine === undefined) return
                void appCtx.client
                  .request('annotations/add', {
                    ...appCtx.workspaceStamp!,
                    path,
                    kind: 'epub',
                    section: activeSpine.path,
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
              }
            : undefined
        }
        onExcerpt={selectedText => {
          if (activeSpine === undefined) return
          const markdown = formatEpubExcerpt(path, activeSpine.path, currentChapterLabel || t('reader2.chapterN', { n: chapterIndex + 1 }), selectedText, materialId)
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
