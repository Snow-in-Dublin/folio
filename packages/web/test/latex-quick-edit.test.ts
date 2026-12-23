import { EditorSelection, EditorState } from '@codemirror/state'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { MarkdownText } from '../src/agent/MarkdownText.tsx'
import {
  LATEX_COMMANDS,
  LATEX_SNIPPETS,
  detectLatexCommandTrigger,
  filterLatexCommands,
  formatMathMarkdown,
} from '../src/editor/latexQuickEdit.ts'
import { findMathAtPosition, renderMathResult, renderMathToHtml } from '../src/editor/math.ts'
import { filterSlashCommands } from '../src/editor/slash.ts'

describe('KaTeX math rendering and span lookup', () => {
  it('renders inline and display formulas via KaTeX and falls back gracefully on invalid syntax', () => {
    const ok = renderMathResult('\\sum_{i=1}^{n} x_i^2', true)
    expect(ok.error).toBeNull()
    expect(ok.html).toContain('katex-display')

    const html = renderMathToHtml('E = mc^2', false)
    expect(html).toContain('role="math"')
    expect(html).toContain('katex')

    const broken = renderMathResult('\\begin{cases} x', true)
    expect(broken.error).not.toBeNull()
    expect(broken.html.length).toBeGreaterThan(0)
  })

  it('locates inline, display, multiline, and empty math spans at the caret position', () => {
    const doc = EditorState.create({ doc: 'Before $a + b$ and\n$$\n\\alpha + \\beta\n$$\nAfter' }).doc
    const inline = findMathAtPosition(doc, 10)
    expect(inline).toMatchObject({ latex: 'a + b', display: false, multiline: false })

    const block = findMathAtPosition(doc, doc.line(3).from + 2)
    expect(block).toMatchObject({ latex: '\\alpha + \\beta', display: true, multiline: true })

    expect(findMathAtPosition(doc, 2)).toBeNull()

    const emptyInline = EditorState.create({ doc: 'x $$ y' }).doc
    expect(findMathAtPosition(emptyInline, 3)).toMatchObject({ latex: '', display: false })
  })
})

describe('LaTeX quick-edit helpers and command completion', () => {
  it('detects backslash command triggers only inside math spans', () => {
    const inside = EditorState.create({
      doc: 'Formula $\\fr$',
      selection: EditorSelection.cursor(12),
    })
    expect(detectLatexCommandTrigger(inside)).toEqual({ from: 9, to: 12, query: 'fr' })

    const multiline = EditorState.create({
      doc: '$$\n\\al\n$$',
      selection: EditorSelection.cursor(6),
    })
    expect(detectLatexCommandTrigger(multiline)).toEqual({ from: 3, to: 6, query: 'al' })

    const outside = EditorState.create({
      doc: 'Plain text \\frac',
      selection: EditorSelection.cursor(16),
    })
    expect(detectLatexCommandTrigger(outside)).toBeNull()

    const newlineBreak = EditorState.create({
      doc: '$$\na \\\\\n$$',
      selection: EditorSelection.cursor(7),
    })
    expect(detectLatexCommandTrigger(newlineBreak)).toBeNull()
  })

  it('filters LaTeX commands with prefix matches ranked first', () => {
    const matches = filterLatexCommands('fr')
    expect(matches[0]?.cmd).toBe('frac')

    const greek = filterLatexCommands('alp')
    expect(greek[0]?.cmd).toBe('alpha')
  })

  it('formats inline and display math Markdown cleanly', () => {
    expect(formatMathMarkdown('a + b', false)).toBe('$a + b$')
    expect(formatMathMarkdown('a +\nb', false)).toBe('$a + b$')
    expect(formatMathMarkdown('\\frac{1}{2}', true)).toBe('$$\n\\frac{1}{2}\n$$')
    expect(formatMathMarkdown('   ', true)).toBe('')
  })

  it('validates every built-in snippet renders cleanly with KaTeX and has a valid caret offset', () => {
    for (const snippet of LATEX_SNIPPETS) {
      expect(snippet.cursorOffset).toBeGreaterThanOrEqual(0)
      expect(snippet.cursorOffset).toBeLessThanOrEqual(snippet.insert.length)
      expect(renderMathResult(snippet.previewLatex, false).error, snippet.id).toBeNull()
    }
    for (const cmd of LATEX_COMMANDS) {
      expect(cmd.cursorOffset).toBeGreaterThanOrEqual(0)
      expect(cmd.cursorOffset).toBeLessThanOrEqual(cmd.insert.length)
    }
    expect(filterSlashCommands('公式').map(item => item.id)).toEqual(
      expect.arrayContaining(['math', 'math-inline']),
    )
  })
})

describe('Agent chat MarkdownText math rendering', () => {
  it('marks inline and display LaTeX while leaving currency and code untouched', () => {
    const html = renderToStaticMarkup(
      MarkdownText({
        text: 'Price is $10, energy is $E = mc^2$, code `$x$` and block:\n\n$$\\frac{a}{b}$$',
        onOpenAnchor: () => undefined,
      }),
    )
    expect(html).toContain('Price is $10')
    expect(html).toContain('<code>$x$</code>')
    // KaTeX fills these elements in the browser; e2e/math.spec.ts checks the layout.
    expect(html).toContain('<span class="cm-math cm-math-inline" role="math" aria-label="E = mc^2"')
    expect(html).toContain('<span class="cm-math cm-math-display" role="math" aria-label="\\frac{a}{b}"')
    expect(html.match(/role="math"/g)).toHaveLength(2)
  })
})
