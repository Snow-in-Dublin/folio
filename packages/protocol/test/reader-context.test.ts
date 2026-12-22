import { describe, expect, it } from 'vitest'
import {
  READER_CONTEXT_URI,
  buildReaderContextBlock,
  isHiddenBlock,
  isReaderContextBlock,
  parseReaderContextBlock,
  renderReaderContextText,
  stripHiddenBlocks,
} from '../src/index.ts'

describe('reader context block', () => {
  const ctx = {
    file: 'lectures/linear-algebra-4.mp4',
    kind: 'video' as const,
    materialId: 'm1',
    title: 'Linear algebra, lecture 4',
    position: { t: 750 },
    selection: 'rank-nullity\ntheorem',
  }

  it('has the shape fixed by architecture §3.2', () => {
    const block = buildReaderContextBlock(ctx)
    expect(block.type).toBe('resource')
    expect(block.resource.uri).toBe('folio://context/reader')
    expect(block.resource.uri).toBe(READER_CONTEXT_URI)
    expect(block.annotations).toEqual({ audience: ['assistant'] })
    expect(block._meta.folio.hidden).toBe(true)
  })

  it('renders deterministic text for the model', () => {
    expect(renderReaderContextText(ctx)).toBe(
      [
        'Reader context (what the user currently has open):',
        '- Open: Linear algebra, lecture 4 (video)',
        '- File: lectures/linear-algebra-4.mp4',
        '- Material id: m1',
        '- Position: 12:30',
        '- Selection:',
        '  > rank-nullity',
        '  > theorem',
      ].join('\n'),
    )
  })

  it('mentions the video the user left, when present', () => {
    const text = renderReaderContextText({
      kind: 'note',
      file: 'notes/a.md',
      title: 'a.md',
      lastVideo: { materialId: 'lec', title: 'Lecture 4', t: 3725 },
    })
    expect(text).toContain('- Recent video: Lecture 4 1:02:05')
    expect(renderReaderContextText({ lastVideo: { materialId: 'lec', t: 65 } })).toContain('- Recent video: lec 1:05')
    expect(renderReaderContextText({})).not.toContain('Recent video')
  })

  it('renders hour clocks, pages and cfi', () => {
    expect(renderReaderContextText({ position: { t: 3725 } })).toContain('Position: 1:02:05')
    expect(renderReaderContextText({ kind: 'pdf', file: 'b.pdf', position: { page: 42 } })).toContain('page 42')
    expect(renderReaderContextText({ position: { cfi: 'epubcfi(/6/4!/4/2)' } })).toContain('epubcfi(/6/4!/4/2)')
  })

  it('parses back what it built', () => {
    expect(parseReaderContextBlock(buildReaderContextBlock(ctx))).toEqual(ctx)
  })

  it('parse returns undefined for other blocks and {} when structured data is gone', () => {
    expect(parseReaderContextBlock({ type: 'text', text: 'hi' })).toBeUndefined()
    expect(parseReaderContextBlock({ type: 'resource', resource: { uri: 'file:///x', text: '' } })).toBeUndefined()
    expect(parseReaderContextBlock({ type: 'resource', resource: { uri: READER_CONTEXT_URI, text: 'x' } })).toEqual({})
    expect(parseReaderContextBlock(null)).toBeUndefined()
  })

  it('rejects an invalid context when building', () => {
    expect(() => buildReaderContextBlock({ position: { page: 0 } })).toThrow()
  })

  it('is recognized and hidden', () => {
    const block = buildReaderContextBlock(ctx)
    expect(isReaderContextBlock(block)).toBe(true)
    expect(isHiddenBlock(block)).toBe(true)
    expect(isReaderContextBlock({ type: 'text', text: '' })).toBe(false)
  })

  it('hides blocks marked on the resource as well, and nothing else', () => {
    expect(isHiddenBlock({ type: 'resource', resource: { uri: 'x', _meta: { folio: { hidden: true } } } })).toBe(true)
    expect(isHiddenBlock({ type: 'text', text: 'hi', _meta: { folio: { hidden: false } } })).toBe(false)
    expect(isHiddenBlock({ type: 'text', text: 'hi' })).toBe(false)
    expect(isHiddenBlock(undefined)).toBe(false)
  })

  it('stripHiddenBlocks leaves the visible prompt', () => {
    const text = { type: 'text' as const, text: 'What is the rank?' }
    expect(stripHiddenBlocks([text, buildReaderContextBlock(ctx)])).toEqual([text])
  })
})
