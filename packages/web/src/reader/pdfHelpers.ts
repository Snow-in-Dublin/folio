import { GlobalWorkerOptions, RenderingCancelledException } from 'pdfjs-dist'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { t } from '../i18n/index.ts'
import { basename } from '../lib/files.ts'

export const MIN_ZOOM = 0.5
export const MAX_ZOOM = 3
export const ZOOM_STEP = 0.15
export const RENDER_WINDOW_RADIUS = 3
export const DEFAULT_PAGE_SIZE = { width: 595, height: 842 }

let workerConfigured = false
export function ensurePdfWorkerConfigured(): void {
  if (workerConfigured) return
  GlobalWorkerOptions.workerSrc = pdfWorkerUrl
  workerConfigured = true
}

export function workspaceFileUrl(relativePath: string): string {
  return `/api/workspace-file?path=${encodeURIComponent(relativePath)}`
}

export function readerStorageKey(relativePath: string, workspaceId?: string): string {
  return workspaceId ? `folio:reader:${workspaceId}:${relativePath}` : `folio:reader:${relativePath}`
}

export interface SavedPdfState {
  page: number
  zoom: number
  fitWidth: boolean
  scrollRatio?: number
}

export function clampPage(page: number, totalPages: number): number {
  if (!Number.isFinite(page) || totalPages <= 0) return 1
  return Math.max(1, Math.min(totalPages, Math.round(page)))
}

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(zoom * 100) / 100))
}

export function parseSavedPdfState(raw: unknown): SavedPdfState {
  if (typeof raw !== 'object' || raw === null) {
    return { page: 1, zoom: 1, fitWidth: true }
  }
  const record = raw as Record<string, unknown>
  const page = typeof record['page'] === 'number' && Number.isFinite(record['page']) ? Math.max(1, Math.round(record['page'])) : 1
  const zoom = typeof record['zoom'] === 'number' ? clampZoom(record['zoom']) : 1
  const fitWidth = typeof record['fitWidth'] === 'boolean' ? record['fitWidth'] : true
  const rawRatio = record['scrollRatio']
  if (typeof rawRatio === 'number' && Number.isFinite(rawRatio)) {
    return { page, zoom, fitWidth, scrollRatio: Math.max(0, Math.min(1, rawRatio)) }
  }
  return { page, zoom, fitWidth }
}

export function formatPdfAnchorLink(relativePath: string, page: number, materialId?: string): string {
  const safePage = Math.max(1, Math.round(page))
  const href = materialId !== undefined && materialId !== ''
    ? `folio://m/${materialId}?page=${safePage}`
    : `folio://file?path=${encodeURIComponent(relativePath)}#page=${safePage}`
  return `[${t('reader2.pageN', { page: safePage })}](${href})`
}

export function formatPdfExcerpt(relativePath: string, page: number, selectedText: string, materialId?: string): string {
  const link = formatPdfAnchorLink(relativePath, page, materialId)
  const trimmed = selectedText.trim()
  if (trimmed === '') return `${link}\n`
  const quoted = trimmed
    .split(/\r?\n/)
    .map(line => `> ${line}`)
    .join('\n')
  return `${quoted}\n> — ${basename(relativePath)} ${link}\n`
}

export interface PdfOutlineEntry {
  key: string
  title: string
  page: number | null
  depth: number
}

export interface PdfSearchMatch {
  page: number
  start: number
  end: number
}

export interface PdfPageMetrics {
  width: number
  height: number
}

export interface CachedPageText {
  text: string
  offsets: Array<{ start: number; end: number }>
}

export type LoadErrorKind = 'password' | 'corrupt' | 'network' | 'generic'

export interface LoadErrorState {
  kind: LoadErrorKind
  message: string
  wrongPassword?: boolean
}

export function isAbortLikeError(error: unknown): boolean {
  if (error instanceof RenderingCancelledException) return true
  if (typeof error === 'object' && error !== null && 'name' in error) {
    const name = String((error as { name: unknown }).name)
    return name === 'AbortException' || name === 'RenderingCancelledException'
  }
  return false
}

export async function resolveOutlineDestToPage(
  pdf: PDFDocumentProxy,
  dest: string | unknown[] | null | undefined,
): Promise<number | null> {
  if (dest == null) return null
  try {
    const resolved = typeof dest === 'string' ? await pdf.getDestination(dest) : dest
    if (!Array.isArray(resolved) || resolved.length === 0) return null
    const target = resolved[0]
    if (typeof target === 'number' && Number.isInteger(target)) {
      return clampPage(target + 1, pdf.numPages)
    }
    if (typeof target === 'object' && target !== null && 'num' in target && 'gen' in target) {
      const idx = await pdf.getPageIndex(target as { num: number; gen: number })
      return clampPage(idx + 1, pdf.numPages)
    }
  } catch {
    return null
  }
  return null
}

export async function extractOutlineEntries(pdf: PDFDocumentProxy): Promise<PdfOutlineEntry[]> {
  let rawOutline: Awaited<ReturnType<PDFDocumentProxy['getOutline']>>
  try {
    rawOutline = await pdf.getOutline()
  } catch {
    return []
  }
  if (!Array.isArray(rawOutline) || rawOutline.length === 0) return []
  const entries: PdfOutlineEntry[] = []
  let seq = 0
  const walk = async (items: typeof rawOutline, depth: number): Promise<void> => {
    for (const item of items) {
      if (seq >= 2000) return
      const key = `toc-${seq++}`
      const title = item.title?.trim() || t('reader2.untitledChapter')
      // Ignore external URLs in outline items; only resolve internal document destinations.
      const page = item.dest !== null ? await resolveOutlineDestToPage(pdf, item.dest) : null
      entries.push({ key, title, page, depth: Math.min(depth, 5) })
      if (Array.isArray(item.items) && item.items.length > 0) {
        await walk(item.items, depth + 1)
      }
    }
  }
  await walk(rawOutline, 0)
  return entries
}

export function applySearchHighlightsToTextLayer(
  container: HTMLDivElement,
  pageNumber: number,
  searchQuery: string,
  matches: ReadonlyArray<PdfSearchMatch>,
  activeMatchIndex: number,
): void {
  const divs = container.querySelectorAll('span')
  for (const div of divs) {
    div.classList.remove('wb-pdf-match', 'wb-pdf-match-active')
  }
  const query = searchQuery.trim().toLowerCase()
  if (query === '' || matches.length === 0) return

  let activeOrdinalOnPage = -1
  let pageMatchCount = 0
  for (let i = 0; i < matches.length; i++) {
    if (matches[i]!.page === pageNumber) {
      if (i === activeMatchIndex) activeOrdinalOnPage = pageMatchCount
      pageMatchCount += 1
    }
  }
  if (pageMatchCount === 0) return

  // Build offsets directly from the rendered DOM spans so skipped empty/EOL textContent items cannot shift highlights.
  const textSpans = Array.from(container.querySelectorAll(':scope > span, :scope > .markedContent span:not(.markedContent)'))
  const domOffsets: Array<{ span: Element; start: number; end: number }> = []
  let domText = ''
  for (const span of textSpans) {
    const raw = span.textContent ?? ''
    if (raw === '') continue
    const start = domText.length
    domText += raw
    domOffsets.push({ span, start, end: domText.length })
    domText += ' '
  }

  const haystack = domText.toLowerCase()
  const domMatches: Array<{ start: number; end: number }> = []
  let from = 0
  while (from <= haystack.length - query.length) {
    const idx = haystack.indexOf(query, from)
    if (idx === -1) break
    domMatches.push({ start: idx, end: idx + query.length })
    from = idx + Math.max(1, query.length)
  }

  for (const entry of domOffsets) {
    let matched = false
    let active = false
    for (let m = 0; m < domMatches.length; m++) {
      const dm = domMatches[m]!
      if (dm.start < entry.end && dm.end > entry.start) {
        matched = true
        if (m === activeOrdinalOnPage) {
          active = true
          break
        }
      }
    }
    if (matched) entry.span.classList.add('wb-pdf-match')
    if (active) entry.span.classList.add('wb-pdf-match-active')
  }
}
