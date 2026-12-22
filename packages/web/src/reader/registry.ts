import type { ComponentType } from 'react'
import { evaluateM5BookPipelineGate } from '@folio/protocol'
import type { M5BookPipelineGate } from '@folio/protocol'
import type { Anchor } from '@folio/shared'

export type BookKind = 'pdf' | 'epub'
export type BookEngine = 'pdf.js' | 'foliate-js' | 'jszip-dompurify'

export interface BookReaderProps {
  readonly path: string
  readonly kind: BookKind
  readonly workspaceId?: string | undefined
  readonly materialId?: string | undefined
  readonly onOpenAnchor: (anchor: Anchor, label?: string) => void
  readonly initialPage?: number | undefined
  readonly initialSection?: string | undefined
  readonly onPositionChange?: (pos: { page?: number; cfi?: string }) => void
  readonly onExcerpt?: (markdown: string) => boolean | void
  readonly onAskAgent?: (quote: string) => void
}

function isEpubEngineReady(adapter: BookReaderAdapter | undefined): boolean {
  return adapter !== undefined && (adapter.engine === 'foliate-js' || adapter.engine === 'jszip-dompurify')
}

/**
 * Pluggable book reader adapter contract (`pdf.js` / EPUB + page anchors).
 * Adapters remain inactive until both the reader engine AND page anchor resolution are ready.
 */
export interface BookReaderAdapter {
  readonly kind: BookKind
  readonly engine: BookEngine
  readonly pageAnchorsReady: boolean
  readonly Component: ComponentType<BookReaderProps>
}

export class BookReaderRegistry {
  readonly #adapters = new Map<BookKind, BookReaderAdapter>()

  register(adapter: BookReaderAdapter): () => void {
    this.#adapters.set(adapter.kind, adapter)
    return () => {
      if (this.#adapters.get(adapter.kind) === adapter) this.#adapters.delete(adapter.kind)
    }
  }

  get(kind: BookKind): BookReaderAdapter | undefined {
    return this.#adapters.get(kind)
  }

  /** Evaluates the independent M5 book-reading integration gate across PDF, EPUB, and page anchors. */
  readiness(options: { ocrAvailable?: boolean } = {}): M5BookPipelineGate {
    const pdf = this.#adapters.get('pdf')
    const epub = this.#adapters.get('epub')
    const pageAnchorsReady =
      (pdf !== undefined && pdf.pageAnchorsReady) || (epub !== undefined && epub.pageAnchorsReady)
    return evaluateM5BookPipelineGate({
      pdfEngineReady: pdf !== undefined && pdf.engine === 'pdf.js',
      epubEngineReady: isEpubEngineReady(epub),
      pageAnchorsReady,
      ...(options.ocrAvailable === undefined ? {} : { ocrAvailable: options.ocrAvailable }),
    })
  }

  /**
   * Resolves a ready book reader adapter for `kind`.
   * Returns `undefined` when either the engine adapter or page-anchor readiness gate is not met.
   */
  resolve(kind: BookKind): BookReaderAdapter | undefined {
    const adapter = this.#adapters.get(kind)
    if (adapter === undefined) return undefined
    const gate = evaluateM5BookPipelineGate({
      pdfEngineReady: kind === 'pdf' && adapter.engine === 'pdf.js',
      epubEngineReady: kind === 'epub' && isEpubEngineReady(adapter),
      pageAnchorsReady: adapter.pageAnchorsReady,
    })
    return (kind === 'pdf' ? gate.pdfReady : gate.epubReady) ? adapter : undefined
  }
}

/** Default singleton registry; M5 mounts `pdf.js` and EPUB adapters here once ready. */
export const defaultBookReaderRegistry = new BookReaderRegistry()
