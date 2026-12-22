import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { buildReaderContextBlock } from '@folio/protocol'
import { Composer } from '../src/agent/Composer.tsx'
import { readerContextFullText, readerContextSummary } from '../src/agent/readerSummary.ts'
import { currentReaderContext, readAttachReader, readerContextFor, writeAttachReader } from '../src/agent/useChat.ts'
import type { KeyValueStore } from '../src/lib/storage.ts'
import { testMedia } from './media-fixture.ts'
import type { MaterialRow } from '../src/state/materials.ts'

describe('attach reader preference', () => {
  it('stays on unless the store says false', () => {
    const values = new Map<string, string>()
    const store: KeyValueStore = {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
    }
    const original = globalThis.window
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: store } })
    try {
      expect(readAttachReader()).toBe(true)
      writeAttachReader(false)
      expect(readAttachReader()).toBe(false)
      writeAttachReader(true)
      expect(readAttachReader()).toBe(true)
    } finally {
      if (original === undefined) Reflect.deleteProperty(globalThis, 'window')
      else Object.defineProperty(globalThis, 'window', { configurable: true, value: original })
    }
  })
})

describe('reader summary follows playback and the selection', () => {
  const row = (id: string, path: string): MaterialRow => ({
    id,
    kind: 'video',
    path,
    title: path,
    addedAt: '2026-01-01T00:00:00.000Z',
    fingerprint: 'sha256:abc',
    stale: false,
  })

  it('updates the summary when the playhead moves, floored to a second', () => {
    const media = testMedia()
    media.setMaterials([row('lec', '课/a.mp4')])
    media.remember({ path: '课/a.mp4', materialId: 'lec', t: 12.2 })
    const first = currentReaderContext('课/a.mp4', media.read())
    expect(first && readerContextSummary(first)).toBe('00:12 · a.mp4')
    media.remember({ path: '课/a.mp4', materialId: 'lec', t: 12.9 })
    expect(readerContextSummary(currentReaderContext('课/a.mp4', media.read())!)).toBe('00:12 · a.mp4')
    media.remember({ path: '课/a.mp4', materialId: 'lec', t: 90 })
    const next = currentReaderContext('课/a.mp4', media.read())
    expect(next && readerContextSummary(next)).toBe('01:30 · a.mp4')
  })

  it('updates when a same-length selection replaces the previous one', () => {
    const before = readerContextFor('笔记/第4讲.md', '甲乙丙')
    const after = readerContextFor('笔记/第4讲.md', '丁戊己')
    expect(before).toBeDefined()
    expect(after).toBeDefined()
    if (before === undefined || after === undefined) return
    expect(before.selection).not.toBe(after.selection)
    expect(readerContextSummary(before)).toBe('第4讲.md · 选中 3 字')
    expect(readerContextSummary(after)).toBe('第4讲.md · 选中 3 字')
    expect(readerContextFullText(before)).not.toBe(readerContextFullText(after))
    expect(readerContextFullText(after)).toContain('丁戊己')
  })

  it('shows the same reading-position text the prompt would send', () => {
    const media = testMedia()
    media.setMaterials([row('lec', '课/a.mp4')])
    media.remember({ path: '课/a.mp4', materialId: 'lec', t: 90.4 })
    const reader = currentReaderContext('课/a.mp4', media.read())
    expect(reader).toBeDefined()
    const shown = readerContextFullText(reader!)
    const block = buildReaderContextBlock(reader!)
    expect(block.resource.text).toBe(shown)
    const html = renderToStaticMarkup(
      createElement(Composer, {
        ready: true,
        running: false,
        footerLabel: undefined,
        attachReader: true,
        readerSummary: readerContextSummary(reader!),
        readerDetail: shown,
        onToggleReader: () => undefined,
        onSend: () => undefined,
        onCancel: () => undefined,
      }),
    )
    expect(html).toContain('data-testid="reader-summary"')
    expect(html).toContain('a.mp4')
    expect(html).toContain('01:30')
    expect(html).toContain(`title="${shown.replaceAll('"', '&quot;')}"`)
  })
})
