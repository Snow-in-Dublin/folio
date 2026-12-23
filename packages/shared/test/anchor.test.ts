import { describe, expect, it } from 'vitest'
import {
  anchorLabel,
  formatAnchor,
  formatAnchorLink,
  formatTimestamp,
  parseAnchor,
  parseTimestamp,
  partitionChunkAnchors,
  scanMarkdownCitations,
} from '../src/index.ts'
import type { Anchor } from '../src/index.ts'

describe('timestamps', () => {
  it('formats mm:ss below one hour and h:mm:ss from one hour', () => {
    expect(formatTimestamp(0)).toBe('0:00')
    expect(formatTimestamp(5)).toBe('0:05')
    expect(formatTimestamp(750)).toBe('12:30')
    expect(formatTimestamp(3599)).toBe('59:59')
    expect(formatTimestamp(3600)).toBe('1:00:00')
    expect(formatTimestamp(3725)).toBe('1:02:05')
    expect(formatTimestamp(36000 + 61)).toBe('10:01:01')
  })

  it('drops fractions, clamps negatives, rejects non-finite input', () => {
    expect(formatTimestamp(59.99)).toBe('0:59')
    expect(formatTimestamp(-4)).toBe('0:00')
    expect(formatTimestamp(Number.NaN)).toBe('--:--')
    expect(formatTimestamp(Infinity)).toBe('--:--')
    expect(formatTimestamp(-Infinity)).toBe('--:--')
  })

  it('parses what it formats', () => {
    for (const s of [0, 5, 59, 60, 750, 3599, 3600, 3725, 86399]) expect(parseTimestamp(formatTimestamp(s))).toBe(s)
    expect(parseTimestamp('12:30.5')).toBe(750.5)
    expect(parseTimestamp(' 1:02:05 ')).toBe(3725)
  })

  it('rejects malformed timestamps', () => {
    for (const bad of ['', '12', '12:3', '12:60', '1:60:00', 'a:bc', '-1:00', '1:2:3:4', '12:30s']) {
      expect(parseTimestamp(bad)).toBeUndefined()
    }
    // minutes may exceed 59 only without an hour part ("90:00" = 90 minutes)
    expect(parseTimestamp('90:00')).toBe(5400)
  })
})

describe('anchor format/parse', () => {
  const cases: [Anchor, string][] = [
    [{ kind: 'time', materialId: 'lec4', t: 750 }, 'folio://m/lec4?t=750'],
    [{ kind: 'time', materialId: 'lec4', t: 750, end: 790 }, 'folio://m/lec4?t=750&end=790'],
    [{ kind: 'time', materialId: 'lec4', t: 12.5 }, 'folio://m/lec4?t=12.5'],
    [{ kind: 'page', materialId: 'book_1', page: 42 }, 'folio://m/book_1?page=42'],
    [{ kind: 'page', materialId: 'book_1', page: 42, end: 45 }, 'folio://m/book_1?page=42&end=45'],
    [{ kind: 'cfi', materialId: 'epub-9', cfi: 'epubcfi(/6/4!/4/2)' }, 'folio://m/epub-9?cfi=epubcfi%28%2F6%2F4%21%2F4%2F2%29'],
  ]

  it.each(cases)('round-trips %j', (anchor, uri) => {
    expect(formatAnchor(anchor)).toBe(uri)
    expect(parseAnchor(uri)).toEqual(anchor)
  })

  it('keeps parentheses out of the URI so Markdown links stay intact', () => {
    const link = formatAnchorLink({ kind: 'cfi', materialId: 'e1', cfi: 'epubcfi(/6/4[ch1]!/4/2:10)' }, '3.2 节')
    expect(link).not.toMatch(/\(wb:[^)]*\(/)
    const found = scanMarkdownCitations(link)
    expect(found).toHaveLength(1)
    expect(found[0]?.anchor).toEqual({ kind: 'cfi', materialId: 'e1', cfi: 'epubcfi(/6/4[ch1]!/4/2:10)' })
  })

  it('round-trips a cfi range and unusual characters', () => {
    const a: Anchor = { kind: 'cfi', materialId: 'e1', cfi: 'epubcfi(/6/4!/4/2,/1:0,/1:5)', end: 'epubcfi(/6/4!/4/8)' }
    expect(parseAnchor(formatAnchor(a))).toEqual(a)
    const odd: Anchor = { kind: 'cfi', materialId: 'e1', cfi: 'a b+c&d=e#f%g' }
    expect(parseAnchor(formatAnchor(odd))).toEqual(odd)
  })

  it.each([
    'http://m/x?t=1',
    'folio://x/lec4?t=1',
    'folio://m/?t=1',
    'folio://m/lec4',
    'folio://m/lec4?',
    'folio://m/lec4?t=',
    'folio://m/lec4?t=abc',
    'folio://m/lec4?t=-1',
    'folio://m/lec4?t=1&page=2',
    'folio://m/lec4?page=0',
    'folio://m/lec4?page=1.5',
    'folio://m/lec4?t=10&end=5',
    `folio://m/lec4?t=${'9'.repeat(400)}`,
    'folio://m/lec4?t=9007199254740993',
    'folio://m/lec4?t=1e2',
    'folio://m/lec4?t=1&end=9007199254740993',
    'folio://m/lec4?page=5&end=3',
    'folio://m/lec4?cfi=',
    'folio://m/lec4/extra?t=1',
    'folio://m/..%2Fx?t=1',
    'folio://m/lec4?t=1#frag',
    'folio://context/reader',
    'not a uri',
    '',
  ])('rejects %j', uri => {
    expect(parseAnchor(uri)).toBeUndefined()
  })

  it('refuses to format invalid anchors', () => {
    expect(() => formatAnchor({ kind: 'time', materialId: 'a/b', t: 1 })).toThrow(RangeError)
    expect(() => formatAnchor({ kind: 'time', materialId: '../x', t: 1 })).toThrow(RangeError)
    expect(() => formatAnchor({ kind: 'time', materialId: 'ok', t: -1 })).toThrow(RangeError)
    expect(() => formatAnchor({ kind: 'page', materialId: 'ok', page: 0 })).toThrow(RangeError)
    expect(() => formatAnchor({ kind: 'page', materialId: 'ok', page: 5, end: 4 })).toThrow(RangeError)
    expect(() => formatAnchor({ kind: 'cfi', materialId: 'ok', cfi: '' })).toThrow(RangeError)
  })
})

describe('partitionChunkAnchors', () => {
  it('keeps an in-range time anchor and drops prefix ids, pages and wild times', () => {
    const output = {
      keyPoints: [
        { text: '对', anchor: 'folio://m/clip?t=12' },
        { text: '前缀', anchor: 'folio://m/clip2?t=12' },
        { text: '页码', anchor: 'folio://m/clip?page=3' },
        { text: '越界', anchor: 'folio://m/clip?t=100000' },
        { text: '坏', anchor: 'not an anchor' },
      ],
      onScreenText: [],
      terms: [],
    }
    const result = partitionChunkAnchors(output, 'clip', { start: 10, end: 20 })
    expect(result.output.keyPoints.map(point => point.text)).toEqual(['对'])
    expect(result.dropped.map(item => item.reason).join(' ')).toContain('不一致')
    expect(result.dropped.map(item => item.reason).join(' ')).toContain('page')
    const padded = partitionChunkAnchors({ keyPoints: [{ text: '空格', anchor: 'folio://m/clip?t=0100' }, { text: 'x'.repeat(600), anchor: 'folio://m/clip?t=12' }, { text: '尾', anchor: 'folio://m/clip?t=12 ' }], onScreenText: [], terms: [] }, 'clip', { start: 10, end: 20 })
    expect(padded.output.keyPoints).toHaveLength(0)
    expect(padded.dropped.every(item => item.reason.length <= 200 && item.anchor.length <= 81)).toBe(true)
  })
})

describe('anchor links', () => {
  it('labels with the position by default', () => {
    expect(anchorLabel({ kind: 'time', materialId: 'a', t: 750 })).toBe('12:30')
    expect(anchorLabel({ kind: 'time', materialId: 'a', t: 750, end: 3725 })).toBe('12:30-1:02:05')
    expect(anchorLabel({ kind: 'page', materialId: 'a', page: 42 })).toBe('第 42 页')
    expect(anchorLabel({ kind: 'page', materialId: 'a', page: 42, end: 45 })).toBe('第 42-45 页')
    expect(formatAnchorLink({ kind: 'time', materialId: 'lec4', t: 750 })).toBe('[12:30](folio://m/lec4?t=750)')
    expect(formatAnchorLink({ kind: 'time', materialId: 'lec4', t: 750, end: 790 }, '片段')).toBe('[片段](folio://m/lec4?t=750&end=790)')
  })

  it('escapes brackets in labels', () => {
    const link = formatAnchorLink({ kind: 'page', materialId: 'b', page: 3 }, 'see [3]')
    expect(link).toBe('[see \\[3\\]](folio://m/b?page=3)')
    expect(scanMarkdownCitations(link)).toMatchObject([{ kind: 'anchor', raw: link, anchor: { kind: 'page', materialId: 'b', page: 3 } }])
  })

  it('finds anchors in Markdown and skips malformed ones and ordinary links', () => {
    const text = [
      '讲到 [12:30](folio://m/lec4?t=750) 时提到了秩。',
      '见 [第 42 页](folio://m/book1?page=42) 和 [bad](folio://m/book1?page=0)。',
      '[web](https://example.com) 和 [ctx](folio://context/reader)',
    ].join('\n')
    const links = scanMarkdownCitations(text)
    expect(links.map(l => l.anchor)).toEqual([{ kind: 'time', materialId: 'lec4', t: 750 }, { kind: 'page', materialId: 'book1', page: 42 }])
    const first = links[0]!
    expect(text.slice(first.from, first.to)).toBe('[12:30](folio://m/lec4?t=750)')
    expect(first.line).toBe(1)
  })
})
