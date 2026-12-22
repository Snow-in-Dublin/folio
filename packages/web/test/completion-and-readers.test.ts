import { EditorState } from '@codemirror/state'
import { enabledFeatures } from '@folio/protocol'
import { describe, expect, it } from 'vitest'
import {
  createCompletionExtension,
  currentGhostText,
  ghostTextField,
  setGhostText,
} from '../src/editor/completion.ts'
import { BookReaderRegistry } from '../src/reader/registry.ts'
import type { BookReaderProps } from '../src/reader/registry.ts'

describe('Tab completion integration gate', () => {
  it('stays completely inactive ([]) when backend lacks `complete` capability or is stopped', () => {
    const stopped = createCompletionExtension({
      features: enabledFeatures(null, 'stopped'),
      fetchSuggestion: async () => 'should never run',
    })
    expect(stopped).toEqual([])

    const noComplete = createCompletionExtension({
      features: enabledFeatures({ _meta: { folio: { version: 'v0', complete: false } } }),
      fetchSuggestion: async () => 'should never run',
    })
    expect(noComplete).toEqual([])
  })

  it('activates ghost-text extension when `complete` capability is advertised and clears on doc edit', () => {
    const ready = createCompletionExtension({
      features: enabledFeatures({ _meta: { folio: { version: 'v0', complete: true } } }),
      fetchSuggestion: async () => ' 特征向量',
    })
    expect(Array.isArray(ready) && ready.length > 0).toBe(true)

    let state = EditorState.create({ doc: '线性代数', extensions: [ghostTextField] })
    expect(currentGhostText(state)).toBeNull()

    state = state.update({ effects: setGhostText.of({ pos: 4, text: '核心定理' }) }).state
    expect(currentGhostText(state)).toEqual({ pos: 4, text: '核心定理' })

    // Any subsequent document edit or cursor move dismisses the active ghost suggestion.
    state = state.update({ changes: { from: 4, insert: '！' } }).state
    expect(currentGhostText(state)).toBeNull()
  })
})

describe('Book reading pipeline independent readiness gate', () => {
  const DummyReader = (_props: BookReaderProps) => null

  it('blocks PDF and EPUB until both their reader engine and page anchor pipeline are ready', () => {
    const registry = new BookReaderRegistry()
    expect(registry.readiness()).toMatchObject({
      ready: false,
      pdfReady: false,
      epubReady: false,
      pageAnchorsReady: false,
    })
    expect(registry.resolve('pdf')).toBeUndefined()
    expect(registry.resolve('epub')).toBeUndefined()

    // Registering pdf.js WITHOUT page anchors still keeps PDF gated.
    const removeIncompletePdf = registry.register({
      kind: 'pdf',
      engine: 'pdf.js',
      pageAnchorsReady: false,
      Component: DummyReader,
    })
    expect(registry.resolve('pdf')).toBeUndefined()
    expect(registry.readiness().pdfReady).toBe(false)
    removeIncompletePdf()

    // Registering pdf.js WITH page anchors unlocks PDF independently while EPUB stays gated.
    const removePdf = registry.register({
      kind: 'pdf',
      engine: 'pdf.js',
      pageAnchorsReady: true,
      Component: DummyReader,
    })
    expect(registry.resolve('pdf')?.engine).toBe('pdf.js')
    expect(registry.resolve('epub')).toBeUndefined()
    expect(registry.readiness({ ocrAvailable: true })).toMatchObject({
      ready: false,
      pdfReady: true,
      epubReady: false,
      ocrReady: true,
    })

    // Registering foliate-js WITH page anchors completes M5 readiness.
    const removeEpub = registry.register({
      kind: 'epub',
      engine: 'foliate-js',
      pageAnchorsReady: true,
      Component: DummyReader,
    })
    expect(registry.resolve('epub')?.engine).toBe('foliate-js')
    expect(registry.readiness().ready).toBe(true)

    removePdf()
    removeEpub()
    expect(registry.readiness().ready).toBe(false)
  })
})
