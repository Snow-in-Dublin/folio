import katex from 'katex'

export interface MathSpan {
  from: number
  to: number
  latex: string
  display: boolean
}

export interface MathBlockSpan {
  fromLine: number
  toLine: number
  openFrom: number
  openTo: number
  closeFrom: number
  closeTo: number
}

export interface ActiveMathSpan {
  from: number
  to: number
  contentFrom: number
  contentTo: number
  latex: string
  display: boolean
  multiline: boolean
}

export interface TextRange {
  from: number
  to: number
}

export interface MathRenderResult {
  html: string
  error: string | null
}

function isEscaped(text: string, index: number): boolean {
  let slashes = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) slashes++
  return slashes % 2 === 1
}

function overlapsExcluded(from: number, to: number, excluded: readonly TextRange[]): boolean {
  for (const r of excluded) {
    if (r.to <= from) continue
    if (r.from >= to) return false
    return true
  }
  return false
}

/**
 * Finds single-line `$...$` and `$$...$$` spans in `text` (offset by `baseOffset`),
 * avoiding escaped dollars, currency patterns like `$10` / `$10-$20`, and excluded code ranges.
 */
export function findInlineMathInRange(
  text: string,
  baseOffset: number,
  excluded: readonly TextRange[] = [],
): MathSpan[] {
  const out: MathSpan[] = []
  let i = 0
  while (i < text.length) {
    if (text[i] !== '$' || isEscaped(text, i)) {
      i++
      continue
    }
    if (text[i + 1] === '$') {
      const close = findClosingDoubleDollar(text, i + 2)
      if (close !== -1) {
        const latex = text.slice(i + 2, close).trim()
        const absFrom = baseOffset + i
        const absTo = baseOffset + close + 2
        if (latex.length > 0 && !overlapsExcluded(absFrom, absTo, excluded)) {
          out.push({ from: absFrom, to: absTo, latex, display: true })
          i = close + 2
          continue
        }
      }
      i += 2
      continue
    }
    const next = text[i + 1]
    if (next === undefined || next === '\n' || next === ' ' || next === '\t') {
      i++
      continue
    }
    const close = findClosingSingleDollar(text, i + 1)
    if (close !== -1) {
      const latex = text.slice(i + 1, close)
      const absFrom = baseOffset + i
      const absTo = baseOffset + close + 1
      if (latex.trim().length > 0 && !overlapsExcluded(absFrom, absTo, excluded)) {
        out.push({ from: absFrom, to: absTo, latex, display: false })
        i = close + 1
        continue
      }
    }
    i++
  }
  return out
}

function findClosingDoubleDollar(text: string, start: number): number {
  for (let i = start; i + 1 < text.length; i++) {
    if (text[i] === '\n') return -1
    if (text[i] === '$' && text[i + 1] === '$' && !isEscaped(text, i)) return i
  }
  return -1
}

function findClosingSingleDollar(text: string, start: number): number {
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\n') return -1
    if (ch === '$' && !isEscaped(text, i)) {
      const prev = text[i - 1]
      const after = text[i + 1]
      if (prev === ' ' || prev === '\t') return -1
      if (after === '$' || (after !== undefined && /\d/.test(after))) return -1
      return i
    }
  }
  return -1
}

export interface MathLineSource {
  readonly lines: number
  line(n: number): { readonly from: number; readonly to: number; readonly text: string }
  lineAt?(pos: number): { readonly number: number; readonly from: number; readonly to: number; readonly text: string }
}

/** Finds multi-line fenced `$$ ... $$` blocks outside excluded code ranges. */
export function findMultilineMathBlocks(doc: MathLineSource, excluded: readonly TextRange[] = []): MathBlockSpan[] {
  const blocks: MathBlockSpan[] = []
  let openLine: { n: number; from: number; to: number } | null = null
  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n)
    if (overlapsExcluded(line.from, line.to + 1, excluded)) continue
    if (line.text.trim() === '$$') {
      if (openLine === null) {
        openLine = { n, from: line.from, to: line.to }
      } else {
        if (n > openLine.n + 1) {
          blocks.push({
            fromLine: openLine.n,
            toLine: n,
            openFrom: openLine.from,
            openTo: openLine.to,
            closeFrom: line.from,
            closeTo: line.to,
          })
        }
        openLine = null
      }
    }
  }
  return blocks
}

/** Finds the math span (multiline `$$`, single-line `$$...$$`, or inline `$...$`) containing `pos`. */
export function findMathAtPosition(
  doc: MathLineSource,
  pos: number,
  excluded: readonly TextRange[] = [],
): ActiveMathSpan | null {
  const blocks = findMultilineMathBlocks(doc, excluded)
  for (const block of blocks) {
    if (pos >= block.openFrom && pos <= block.closeTo) {
      const innerLines: string[] = []
      for (let n = block.fromLine + 1; n < block.toLine; n++) {
        innerLines.push(doc.line(n).text)
      }
      const firstInner = doc.line(block.fromLine + 1)
      const lastInner = doc.line(block.toLine - 1)
      return {
        from: block.openFrom,
        to: block.closeTo,
        contentFrom: firstInner.from,
        contentTo: lastInner.to,
        latex: innerLines.join('\n').trim(),
        display: true,
        multiline: true,
      }
    }
  }

  let line: { readonly from: number; readonly to: number; readonly text: string } | null = null
  if (doc.lineAt !== undefined) {
    line = doc.lineAt(pos)
  } else {
    for (let n = 1; n <= doc.lines; n++) {
      const candidate = doc.line(n)
      if (pos >= candidate.from && pos <= candidate.to) {
        line = candidate
        break
      }
    }
  }
  if (line === null) return null

  const spans = findInlineMathInRange(line.text, line.from, excluded)
  for (const span of spans) {
    if (pos >= span.from && pos <= span.to) {
      const delim = span.display ? 2 : 1
      return {
        from: span.from,
        to: span.to,
        contentFrom: span.from + delim,
        contentTo: span.to - delim,
        latex: span.latex,
        display: span.display,
        multiline: false,
      }
    }
  }

  // Also detect an empty inline `$|$` or `$$|$$` pair right around the caret so command completion works immediately.
  const rel = pos - line.from
  const text = line.text
  if (rel >= 2 && text.slice(rel - 2, rel) === '$$' && text.slice(rel, rel + 2) === '$$') {
    return {
      from: pos - 2,
      to: pos + 2,
      contentFrom: pos,
      contentTo: pos,
      latex: '',
      display: true,
      multiline: false,
    }
  }
  if (rel >= 1 && text[rel - 1] === '$' && text[rel] === '$' && !isEscaped(text, rel - 1)) {
    return {
      from: pos - 1,
      to: pos + 1,
      contentFrom: pos,
      contentTo: pos,
      latex: '',
      display: false,
      multiline: false,
    }
  }

  return null
}

// ───────────────────────── offline KaTeX renderer ─────────────────────────

function escapeMathHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/**
 * Renders LaTeX synchronously with KaTeX. Never throws: syntax errors return
 * KaTeX's error-highlighted HTML plus a clean `error` message for inline UI hints.
 */
export function renderMathResult(latex: string, display: boolean): MathRenderResult {
  const source = latex.trim()
  if (source.length === 0) return { html: '', error: null }
  try {
    const html = katex.renderToString(source, {
      displayMode: display,
      throwOnError: true,
      strict: 'ignore',
      trust: false,
      output: 'htmlAndMathml',
    })
    return { html, error: null }
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err)
    const cleanMsg = rawMsg.replace(/^KaTeX parse error:\s*/i, '').trim()
    try {
      const html = katex.renderToString(source, {
        displayMode: display,
        throwOnError: false,
        strict: 'ignore',
        trust: false,
        output: 'htmlAndMathml',
      })
      return { html, error: cleanMsg || 'Invalid LaTeX syntax' }
    } catch {
      return {
        html: `<code class="cm-math-fallback">${escapeMathHtml(source)}</code>`,
        error: cleanMsg || 'Invalid LaTeX syntax',
      }
    }
  }
}

/** Standalone HTML for exported files. On the page use `renderMathInto`: the app's CSP drops these inline styles. */
export function renderMathToHtml(latex: string, display: boolean): string {
  const cls = mathClassName(display)
  const escaped = escapeMathHtml(latex)
  const { html } = renderMathResult(latex, display)
  return `<span class="${cls}" role="math" aria-label="${escaped}" title="${escaped}">${html}</span>`
}

/** The part of KaTeX's virtual tree used below. */
interface KatexNode {
  attributes?: Record<string, string>
  children?: KatexNode[]
  toNode(): Node
}

/**
 * KaTeX sets most styles through `el.style`, but gives stretchy SVG parts (arrows, tall
 * brackets) a `style` attribute, which the page CSP blocks. Move those to `el.style` too.
 */
function liftStyleAttributes(node: KatexNode): void {
  const css = node.attributes?.['style']
  if (css !== undefined) {
    const { style: _style, ...rest } = node.attributes!
    const toNode = node.toNode.bind(node)
    node.attributes = rest
    node.toNode = () => {
      const el = toNode() as HTMLElement | SVGElement
      if ('style' in el && el.style !== undefined) {
        el.style.cssText = el.style.cssText ? `${el.style.cssText};${css}` : css
      }
      return el
    }
  }
  for (const child of node.children ?? []) liftStyleAttributes(child)
}

/**
 * Renders a formula into `el`, replacing its children. KaTeX positions glyphs with inline
 * styles; the page CSP ignores `style` attributes parsed from HTML but not styles set
 * through the DOM, so this must not go through `innerHTML`.
 */
export function renderMathInto(el: HTMLElement, latex: string, display: boolean): void {
  const source = latex.trim()
  const options = { displayMode: display, strict: 'ignore', trust: false, output: 'htmlAndMathml' } as const
  if (source.length === 0 || typeof document === 'undefined') {
    el.textContent = source
    return
  }
  try {
    const { __renderToDomTree } = katex as unknown as { __renderToDomTree(latex: string, options: object): KatexNode }
    const tree = __renderToDomTree(source, { ...options, throwOnError: false })
    liftStyleAttributes(tree)
    el.replaceChildren(tree.toNode())
  } catch {
    const fallback = document.createElement('code')
    fallback.className = 'cm-math-fallback'
    fallback.textContent = source
    el.replaceChildren(fallback)
  }
}

export function mathClassName(display: boolean): string {
  return display ? 'cm-math cm-math-display' : 'cm-math cm-math-inline'
}

export function renderMathToDOM(doc: Document, latex: string, display: boolean): HTMLElement {
  const el = doc.createElement('span')
  el.className = mathClassName(display)
  el.setAttribute('role', 'math')
  el.setAttribute('aria-label', latex)
  el.title = latex
  renderMathInto(el, latex, display)
  return el
}

interface RemarkMdNode {
  type: string
  value?: string
  children?: RemarkMdNode[]
  data?: Record<string, unknown>
  position?: {
    start?: { offset?: number }
    end?: { offset?: number }
  }
}

/**
 * Shared remark plugin for ReactMarkdown (Markdown preview + Agent chat).
 * Converts block `$$...$$` and inline `$...$` spans into `<span data-math="..." data-display="0|1">`.
 */
export function remarkMath() {
  const walk = (node: RemarkMdNode): void => {
    if (!node.children || node.type === 'code' || node.type === 'inlineCode') return
    const next: RemarkMdNode[] = []
    for (const child of node.children) {
      if (child.type === 'text' && typeof child.value === 'string' && child.value.includes('$')) {
        const value = child.value
        const baseOffset = typeof child.position?.start?.offset === 'number' ? child.position.start.offset : undefined
        // Handle multiline $$...$$ first, then single-line inline/display math via findInlineMathInRange.
        const blockRe = /\$\$([\s\S]+?)\$\$/g
        const hits: Array<{ from: number; to: number; latex: string; display: boolean }> = []
        const excluded: TextRange[] = []
        let match: RegExpExecArray | null
        while ((match = blockRe.exec(value)) !== null) {
          if (isEscaped(value, match.index)) continue
          const latex = (match[1] ?? '').trim()
          if (latex.length === 0) continue
          const from = match.index
          const to = from + match[0].length
          hits.push({ from, to, latex, display: true })
          excluded.push({ from, to })
        }
        const inlineHits = findInlineMathInRange(value, 0, excluded)
        for (const span of inlineHits) {
          hits.push(span)
        }
        if (hits.length === 0) {
          next.push(child)
          continue
        }
        hits.sort((a, b) => a.from - b.from)
        let last = 0
        for (const hit of hits) {
          if (hit.from < last) continue
          if (hit.from > last) {
            next.push({
              type: 'text',
              value: value.slice(last, hit.from),
              ...(baseOffset === undefined ? {} : { position: { start: { offset: baseOffset + last }, end: { offset: baseOffset + hit.from } } }),
            })
          }
          next.push({
            type: 'strong',
            data: { hName: 'span', hProperties: { 'data-math': hit.latex, 'data-display': hit.display ? '1' : '0' } },
            ...(baseOffset === undefined ? {} : { position: { start: { offset: baseOffset + hit.from }, end: { offset: baseOffset + hit.to } } }),
            children: [{ type: 'text', value: hit.latex }],
          })
          last = hit.to
        }
        if (last < value.length) {
          next.push({
            type: 'text',
            value: value.slice(last),
            ...(baseOffset === undefined ? {} : { position: { start: { offset: baseOffset + last }, end: { offset: baseOffset + value.length } } }),
          })
        }
      } else {
        walk(child)
        next.push(child)
      }
    }
    node.children = next
  }
  return (tree: RemarkMdNode) => walk(tree)
}
