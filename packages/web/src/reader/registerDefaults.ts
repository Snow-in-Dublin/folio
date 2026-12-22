import { Suspense, createElement, lazy } from 'react'
import { defaultBookReaderRegistry } from './registry.ts'
import type { BookReaderProps, BookReaderRegistry } from './registry.ts'

const LazyPdfReader = lazy(() =>
  import('./PdfReader.tsx').then(m => ({ default: m.PdfReader })),
)

const LazyEpubReader = lazy(() =>
  import('./EpubReader.tsx').then(m => ({ default: m.EpubReader })),
)

function PdfReaderWrapper(props: BookReaderProps) {
  return createElement(Suspense, { fallback: null }, createElement(LazyPdfReader, props))
}

function EpubReaderWrapper(props: BookReaderProps) {
  return createElement(Suspense, { fallback: null }, createElement(LazyEpubReader, props))
}

/** Registers the offline local PDF (`pdf.js`) and sanitized EPUB (`jszip-dompurify`) readers. */
export function registerDefaultBookReaders(registry: BookReaderRegistry = defaultBookReaderRegistry): () => void {
  const disposePdf = registry.register({
    kind: 'pdf',
    engine: 'pdf.js',
    pageAnchorsReady: true,
    Component: PdfReaderWrapper,
  })
  const disposeEpub = registry.register({
    kind: 'epub',
    engine: 'jszip-dompurify',
    pageAnchorsReady: true,
    Component: EpubReaderWrapper,
  })
  return () => {
    disposePdf()
    disposeEpub()
  }
}
