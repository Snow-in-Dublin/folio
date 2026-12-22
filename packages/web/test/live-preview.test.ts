import { ensureSyntaxTree } from '@codemirror/language'
import { EditorSelection, EditorState } from '@codemirror/state'
import { describe, expect, it, vi } from 'vitest'
import { anchorOpener, buildLivePreview, describeDecorations, markdownSupport } from '../src/editor/livePreview.ts'
import type { DecorationInfo } from '../src/editor/livePreview.ts'
import { findInlineMathInRange, renderMathResult } from '../src/editor/math.ts'
import { anchorChipTitle } from '../src/lib/anchors.ts'

/** Decorations for `doc` with the caret at `cursor` (default: the end of the last line). */
function preview(doc: string, cursor = doc.length, extra: Parameters<typeof EditorState.create>[0] = {}): { infos: DecorationInfo[]; state: EditorState } {
  const state = EditorState.create({ doc, selection: EditorSelection.cursor(cursor), extensions: [markdownSupport()], ...extra })
  const tree = ensureSyntaxTree(state, state.doc.length, 5000)
  if (tree === null) throw new Error('syntax tree not ready')
  return { infos: describeDecorations(buildLivePreview(state, [{ from: 0, to: state.doc.length }], tree)), state }
}

const hidden = (infos: DecorationInfo[], doc: string): string[] => infos.filter(i => i.kind === 'hide').map(i => doc.slice(i.from, i.to))
const classes = (infos: DecorationInfo[], kind: 'mark' | 'line'): string[] => infos.filter(i => i.kind === kind).map(i => i.className ?? '')

describe('headings', () => {
  const doc = '# Title\n\ntext'

  it('hides the # marker (and its space) off the cursor line and styles the line', () => {
    const { infos } = preview(doc)
    expect(hidden(infos, doc)).toEqual(['# '])
    expect(classes(infos, 'line')).toContain('cm-lp-h cm-lp-h1')
  })

  it('shows the marker, dimmed, on the cursor line', () => {
    const { infos } = preview(doc, 3)
    expect(hidden(infos, doc)).toEqual([])
    expect(infos.some(i => i.kind === 'mark' && i.className === 'cm-lp-marker' && doc.slice(i.from, i.to) === '#')).toBe(true)
    expect(classes(infos, 'line')).toContain('cm-lp-h cm-lp-h1') // the heading keeps its size
  })

  it('distinguishes heading levels', () => {
    const text = '## Two\n\n### Three\n\nend'
    expect(classes(preview(text).infos, 'line')).toEqual(expect.arrayContaining(['cm-lp-h cm-lp-h2', 'cm-lp-h cm-lp-h3']))
  })
})

describe('editor without focus', () => {
  it('shows no source at all, not even on the caret line', () => {
    const doc = '# Title\n\n**bold** [12:30](folio://m/demo?t=750)'
    const state = EditorState.create({ doc, selection: EditorSelection.cursor(3), extensions: [markdownSupport()] })
    const tree = ensureSyntaxTree(state, doc.length, 5000)
    if (tree === null) throw new Error('syntax tree not ready')
    const infos = describeDecorations(buildLivePreview(state, [{ from: 0, to: doc.length }], tree, false))
    expect(hidden(infos, doc)).toEqual(['# ', '**', '**'])
    expect(infos.filter(i => i.kind === 'chip')).toHaveLength(1)
    expect(infos.some(i => i.className === 'cm-lp-marker')).toBe(false)
  })
})

describe('emphasis and inline code', () => {
  it('hides ** and * pairs and styles the text', () => {
    const doc = 'a **bold** and *italic* b\n\nend'
    const { infos } = preview(doc)
    expect(hidden(infos, doc)).toEqual(['**', '**', '*', '*'])
    expect(classes(infos, 'mark')).toEqual(expect.arrayContaining(['cm-lp-strong', 'cm-lp-em']))
  })

  it('keeps the markers visible while the cursor is on that line', () => {
    const doc = 'a **bold** b\n\nend'
    const { infos } = preview(doc, 4)
    expect(hidden(infos, doc)).toEqual([])
    expect(infos.filter(i => i.className === 'cm-lp-marker')).toHaveLength(2)
  })

  it('hides backticks of inline code and strikethrough marks', () => {
    const doc = 'use `code` and ~~gone~~\n\nend'
    const { infos } = preview(doc)
    expect(hidden(infos, doc)).toEqual(['`', '`', '~~', '~~'])
    expect(classes(infos, 'mark')).toEqual(expect.arrayContaining(['cm-lp-code', 'cm-lp-strike']))
  })

  it('treats a selection that spans lines as the cursor on all of them', () => {
    const doc = '# One\n\n**two**\n\nend'
    const { infos } = preview(doc, 0, { selection: EditorSelection.range(0, doc.indexOf('two') + 3) })
    expect(hidden(infos, doc)).toEqual([])
  })
})

describe('links', () => {
  it('hides brackets and the URL of an ordinary link, leaving the label styled', () => {
    const doc = 'see [docs](https://example.com/x) now\n\nend'
    const { infos } = preview(doc)
    expect(hidden(infos, doc)).toEqual(['[', ']', '(', 'https://example.com/x', ')'])
    const label = infos.find(i => i.className === 'cm-lp-link')
    expect(label && doc.slice(label.from, label.to)).toBe('docs')
    expect(infos.some(i => i.kind === 'chip')).toBe(false)
  })

  it('shows the whole link source on the cursor line', () => {
    const doc = 'see [docs](https://example.com/x) now'
    const { infos } = preview(doc, 6)
    expect(hidden(infos, doc)).toEqual([])
    expect(infos.filter(i => i.className === 'cm-lp-marker').length).toBeGreaterThanOrEqual(5)
  })

  it('leaves reference-style links alone', () => {
    const doc = 'a [text][ref] b\n\n[ref]: https://example.com\n\nend'
    expect(hidden(preview(doc).infos, doc)).toEqual([])
  })
})

describe('anchor chips', () => {
  const doc = 'Start [12:30](folio://m/demo?t=750) then [第 42 页](folio://m/demo-book?page=42).\n\nend'

  it('replaces folio:// links with chips carrying the parsed anchor and the label', () => {
    const { infos } = preview(doc)
    const chips = infos.filter(i => i.kind === 'chip')
    expect(chips.map(c => [doc.slice(c.from, c.to), c.label, c.anchor])).toEqual([
      ['[12:30](folio://m/demo?t=750)', '12:30', { kind: 'time', materialId: 'demo', t: 750 }],
      ['[第 42 页](folio://m/demo-book?page=42)', '第 42 页', { kind: 'page', materialId: 'demo-book', page: 42 }],
    ])
    // A chip replaces the whole link: no separate bracket or URL decorations inside it.
    expect(hidden(infos, doc)).toEqual([])
  })

  it('shows the raw link, label highlighted, when the cursor is on the line', () => {
    const { infos } = preview(doc, 3)
    expect(infos.some(i => i.kind === 'chip')).toBe(false)
    const label = infos.filter(i => i.className === 'cm-lp-link').map(i => doc.slice(i.from, i.to))
    expect(label).toEqual(['12:30', '第 42 页'])
  })

  it('keeps the range and range end of time anchors', () => {
    const text = '[1:00-2:00](folio://m/demo?t=60&end=120)\n\nend'
    const chip = preview(text).infos.find(i => i.kind === 'chip')
    expect(chip?.anchor).toEqual({ kind: 'time', materialId: 'demo', t: 60, end: 120 })
  })

  it('treats malformed or foreign folio:// links as ordinary links', () => {
    const text = 'a [x](folio://m/demo?t=abc) b [y](folio://other/demo?t=1) c [z](folio://m/demo) d\n\nend'
    const { infos } = preview(text)
    expect(infos.some(i => i.kind === 'chip')).toBe(false)
    expect(hidden(infos, text)).toContain('folio://m/demo?t=abc')
  })

  it('does not turn anchors inside code into chips', () => {
    const text = '`[a](folio://m/demo?t=1)`\n\n```\n[b](folio://m/demo?t=2)\n```\n\nend'
    expect(preview(text).infos.some(i => i.kind === 'chip')).toBe(false)
  })

  it('passes the opener from the facet to the chips', () => {
    const open = vi.fn()
    const { infos, state } = preview(doc, doc.length, { extensions: [markdownSupport(), anchorOpener.of(open)] })
    expect(state.facet(anchorOpener)).toBe(open)
    expect(infos.filter(i => i.kind === 'chip')).toHaveLength(2)
  })
})

describe('blocks', () => {
  it('styles quote lines and hides the > marker off the cursor line', () => {
    const doc = '> quoted\n> more\n\nend'
    const { infos } = preview(doc)
    expect(classes(infos, 'line').filter(c => c === 'cm-lp-quote')).toHaveLength(2)
    expect(hidden(infos, doc)).toEqual(['> ', '> '])
  })

  it('draws bullets for - and * lists, but not for numbered lists', () => {
    const doc = '- one\n* two\n1. three\n\nend'
    const { infos } = preview(doc)
    // The bullet also covers the space after the marker.
    expect(infos.filter(i => i.kind === 'bullet').map(i => doc.slice(i.from, i.to))).toEqual(['- ', '* '])
  })

  it('shows the list marker as written on the cursor line', () => {
    const doc = '- one\n\nend'
    const { infos } = preview(doc, 2)
    expect(infos.some(i => i.kind === 'bullet')).toBe(false)
  })

  it('marks fenced code lines and leaves their content undecorated', () => {
    const doc = '```ts\n**not bold**\n```\n\nend'
    const { infos } = preview(doc)
    expect(classes(infos, 'line').filter(c => c === 'cm-lp-codeblock')).toHaveLength(3)
    expect(classes(infos, 'mark')).not.toContain('cm-lp-strong')
    expect(hidden(infos, doc)).toEqual([])
  })
})

describe('blank lines', () => {
  it('marks empty lines (and only those) as short separators, caret line included', () => {
    const doc = '# A\n\ntext\n\n\nend'
    const blanks = (cursor: number): number[] =>
      preview(doc, cursor)
        .infos.filter(i => i.kind === 'line' && i.className === 'cm-lp-blank')
        .map(i => i.from)
    expect(blanks(doc.length)).toEqual([4, 10, 11])
    expect(blanks(4)).toEqual([4, 10, 11]) // the caret on a blank line does not change its height
  })
})

describe('ranges', () => {
  it('only decorates the requested ranges, and does not duplicate nodes that straddle two of them', () => {
    const doc = '# A\n\n**b**\n\n# C'
    const state = EditorState.create({ doc, selection: EditorSelection.cursor(doc.length), extensions: [markdownSupport()] })
    const tree = ensureSyntaxTree(state, doc.length, 5000)
    if (tree === null) throw new Error('syntax tree not ready')
    const first = describeDecorations(buildLivePreview(state, [{ from: 0, to: 3 }], tree))
    expect(hidden(first, doc)).toEqual(['# '])
    const overlapping = describeDecorations(buildLivePreview(state, [{ from: 0, to: 8 }, { from: 4, to: 12 }], tree))
    expect(hidden(overlapping, doc)).toEqual(['# ', '**', '**'])
  })
})

describe('math preview and anchor hints', () => {
  it('renders inline and display math off the cursor line and keeps raw LaTeX on the active line', () => {
    const doc = 'Energy $E = mc^2$ and $$\\frac{a}{b}$$\n\nend'
    const inactive = preview(doc, doc.length).infos
    const math = inactive.filter(i => i.kind === 'math')
    expect(math).toHaveLength(2)
    expect(math[0]).toMatchObject({ latex: 'E = mc^2', display: false })
    expect(math[1]).toMatchObject({ latex: '\\frac{a}{b}', display: true })

    const active = preview(doc, 10).infos
    expect(active.filter(i => i.kind === 'math')).toHaveLength(0)
    expect(active.filter(i => i.className === 'cm-lp-marker').length).toBeGreaterThanOrEqual(4)
  })

  it('handles multiline $$ ... $$ blocks and reveals source when the caret enters the block', () => {
    const doc = '$$\n\\alpha + \\beta = \\gamma\n$$\n\nend'
    const { infos } = preview(doc, doc.length)
    expect(infos.some(i => i.kind === 'math' && i.display === true && i.latex === '\\alpha + \\beta = \\gamma')).toBe(true)
    expect(classes(infos, 'line').filter(c => c === 'cm-lp-mathblock')).toHaveLength(3)

    const inside = preview(doc, 5).infos
    expect(inside.some(i => i.kind === 'math')).toBe(false)
    expect(inside.filter(i => i.className === 'cm-lp-marker')).toHaveLength(2)
  })

  it('ignores currency values, escaped dollars, and code blocks when scanning math', () => {
    expect(findInlineMathInRange('Price is $10 and $20 or \\$x\\$', 0)).toEqual([])
    const doc = '`$a + b$`\n\n```\n$$\nc = d\n$$\n```\n\nend'
    expect(preview(doc, doc.length).infos.some(i => i.kind === 'math')).toBe(false)
  })

  it('renders fractions, roots, matrices, and Greek symbols offline with KaTeX', () => {
    const valid = renderMathResult('\\frac{\\alpha^2}{\\sqrt{x_1}}', false)
    expect(valid.error).toBeNull()
    expect(valid.html).toContain('katex')
    expect(valid.html).toContain('α')

    const matrix = renderMathResult('\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}', true)
    expect(matrix.error).toBeNull()
    expect(matrix.html).toContain('katex-display')

    const invalid = renderMathResult('\\frac{a}{', false)
    expect(invalid.error).not.toBeNull()
    expect(invalid.html.length).toBeGreaterThan(0)
  })

  it('distinguishes video time anchors from book page/cfi anchors in tooltip text', () => {
    expect(anchorChipTitle({ kind: 'time', materialId: 'm1', t: 75 })).toContain('点击跳转播放器')
    expect(anchorChipTitle({ kind: 'page', materialId: 'm2', page: 12 })).toContain('阅读器')
    expect(anchorChipTitle({ kind: 'cfi', materialId: 'm3', cfi: 'epubcfi(/6/2)' })).toContain('阅读器')
  })
})
