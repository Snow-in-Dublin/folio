/**
 * Obsidian-style live preview for CodeMirror 6: the document stays Markdown source, but
 * markers (`#`, `**`, `[](...)`, `>`, list bullets, `==`) are hidden on every line the
 * selection does not touch, `folio://` links become anchor chips, GFM task markers become
 * clickable checkboxes, GFM tables render as block widgets off the cursor line, and safe
 * workspace/staging images preview inline.
 *
 * `buildLivePreview` and `buildTableBlocks` are pure functions of an `EditorState` (and
 * its syntax tree), so the decision logic is unit-tested without a DOM; `livePreview()`
 * wires both into a view.
 */
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { syntaxTree } from '@codemirror/language'
import { Facet, StateEffect, StateField } from '@codemirror/state'
import type { EditorState, Extension, Range } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, WidgetType } from '@codemirror/view'
import type { DecorationSet, ViewUpdate } from '@codemirror/view'
import type { SyntaxNodeRef, Tree } from '@lezer/common'
import type { PluginEditorImageWidgetSpec } from '@folio/plugin-sdk/web'
import { parseAnchor } from '@folio/shared'
import type { Anchor } from '@folio/shared'
import { t } from '../i18n/index.ts'
import { anchorChipLabel, anchorChipTitle, anchorIcon } from '../lib/anchors.ts'
import type { AnchorIconName } from '../lib/anchors.ts'
import { dirname } from '../lib/files.ts'
import { collectFolioThemeVars, findWidgetBlocksInDoc, getCachedWidgetHeight, setCachedWidgetHeight } from '../widget/widgetBlock.ts'
import { findInlineMathInRange, findMultilineMathBlocks, renderMathToDOM } from './math.ts'
import type { TextRange } from './math.ts'
import {
  downloadMermaidSvg,
  findMermaidBlocksInDoc,
  getCachedMermaidSvg,
  getMermaidThemeSpec,
  mermaidDownloadFilename,
  mountMermaidSvg,
  renderMermaid,
  subscribeMermaidTheme,
} from './mermaid.ts'
import { openMermaidLightbox } from './mermaidLightbox.ts'

/** Called when an anchor chip is clicked (or Mod-Enter is pressed inside an anchor link). */
export type AnchorOpener = (anchor: Anchor, label: string) => void

export const anchorOpener = Facet.define<AnchorOpener, AnchorOpener>({
  combine: openers => openers[0] ?? (() => undefined),
})

/** Called when a rendered math widget is clicked to open the quick LaTeX editor. */
export type MathOpener = (pos: number, latex: string, display: boolean) => void

export const mathOpener = Facet.define<MathOpener | undefined, MathOpener | undefined>({
  combine: openers => openers[0],
})

export const setEditorFocused = StateEffect.define<boolean>()

const editorFocusedField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const eff of tr.effects) {
      if (eff.is(setEditorFocused)) return eff.value
    }
    return value
  },
})
/** Active document's workspace-relative path (used to resolve relative inline image paths). */
export const docPathFacet = Facet.define<string | undefined, string | undefined>({
  combine: values => values[0],
})

export interface BoundPluginImageWidget {
  readonly key: string
  readonly spec: PluginEditorImageWidgetSpec
}

/** Optional custom inline image widgets contributed by trusted plugins (`editor:extend`). */
export const pluginImageWidgetsFacet = Facet.define<
  readonly BoundPluginImageWidget[],
  readonly BoundPluginImageWidget[]
>({
  combine: values => values.flat(),
})

/** GitHub-flavored Markdown (tables, task lists, strikethrough, autolinks). */
export const markdownSupport = (): Extension => markdown({ base: markdownLanguage })

// ───────────────────────── pure helpers ─────────────────────────

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'])
const SAFE_SAME_ORIGIN_PREFIXES = ['/api/notes/staging/', '/media/', '/api/workspace-file?']

/**
 * Resolves a Markdown image destination to a safe same-origin preview URL.
 * Rejects external remote URLs (no implicit tracking requests), dangerous schemes,
 * path traversal outside the workspace root, and `.folio` internals.
 */
export function resolveSafeImageUrl(rawUrl: string, docPath?: string): string | null {
  let trimmed = rawUrl.trim()
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) trimmed = trimmed.slice(1, -1).trim()
  if (trimmed === '' || trimmed.includes('\0') || trimmed.includes('\\')) return null
  if (trimmed.startsWith('//')) return null
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null

  if (trimmed.startsWith('/')) {
    if (SAFE_SAME_ORIGIN_PREFIXES.some(prefix => trimmed.startsWith(prefix))) return trimmed
    return null
  }

  // Strip optional query/hash before checking workspace file path.
  const queryIdx = trimmed.search(/[?#]/)
  const cleanRel = queryIdx >= 0 ? trimmed.slice(0, queryIdx) : trimmed
  let decoded: string
  try {
    decoded = decodeURIComponent(cleanRel)
  } catch {
    return null
  }
  if (decoded === '' || decoded.includes('\0') || decoded.includes('\\') || decoded.startsWith('/')) return null

  const baseSegments = docPath ? dirname(docPath).split('/').filter(Boolean) : []
  const resolved: string[] = [...baseSegments]
  for (const seg of decoded.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (resolved.length === 0) return null
      resolved.pop()
      continue
    }
    resolved.push(seg)
  }
  if (resolved.length === 0) return null
  const first = resolved[0]?.toLowerCase()
  if (first === '.folio') return null
  const fullRel = resolved.join('/')
  const dot = fullRel.lastIndexOf('.')
  const ext = dot >= 0 ? fullRel.slice(dot).toLowerCase() : ''
  if (!IMAGE_EXTENSIONS.has(ext)) return null
  return `/api/workspace-file?path=${encodeURIComponent(fullRel)}`
}

/** Computes a Markdown relative path from `notePath` to workspace-relative `targetRelPath`. */
export function relativePathFromNote(notePath: string, targetRelPath: string): string {
  const fromDir = dirname(notePath).split('/').filter(Boolean)
  const toParts = targetRelPath.split('/').filter(Boolean)
  let common = 0
  while (common < fromDir.length && common < toParts.length && fromDir[common] === toParts[common]) {
    common += 1
  }
  const ups = Array.from({ length: fromDir.length - common }, () => '..')
  return [...ups, ...toParts.slice(common)].join('/')
}

function overlapsExcluded(from: number, to: number, excluded: readonly TextRange[]): boolean {
  for (const range of excluded) {
    if (range.from >= to) break
    if (range.to > from && range.from < to) return true
  }
  return false
}

/** Finds single-line `==highlight==` spans outside excluded code/link/math ranges. */
export function findHighlightsInRange(lineText: string, lineFrom: number, excluded: readonly TextRange[] = []): TextRange[] {
  const results: TextRange[] = []
  let i = 0
  while (i < lineText.length - 3) {
    if (lineText[i] === '\\' && lineText[i + 1] === '=') {
      i += lineText[i + 2] === '=' ? 3 : 2
      continue
    }
    if (lineText[i] === '=' && lineText[i + 1] === '=' && lineText[i + 2] !== '=') {
      const absStart = lineFrom + i
      if (overlapsExcluded(absStart, absStart + 2, excluded)) {
        i += 2
        continue
      }
      let j = i + 2
      let found = -1
      while (j < lineText.length - 1) {
        if (lineText[j] === '\\' && lineText[j + 1] === '=') {
          j += lineText[j + 2] === '=' ? 3 : 2
          continue
        }
        if (lineText[j] === '=' && lineText[j + 1] === '=') {
          found = j
          break
        }
        j += 1
      }
      if (found > i + 2) {
        const inner = lineText.slice(i + 2, found)
        const absEnd = lineFrom + found + 2
        if (inner.trim().length > 0 && !overlapsExcluded(absStart, absEnd, excluded)) {
          results.push({ from: absStart, to: absEnd })
          i = found + 2
          continue
        }
      }
    }
    i += 1
  }
  return results
}

export type TableAlignment = 'left' | 'center' | 'right' | 'none'

export interface ParsedTable {
  headers: string[]
  alignments: TableAlignment[]
  rows: string[][]
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1)
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i += 1
      continue
    }
    if (ch === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  cells.push(current.trim())
  return cells
}

const TABLE_SEP_RE = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/

/** Parses a GFM Markdown table into headers, alignments, and body rows. */
export function parseMarkdownTable(raw: string): ParsedTable | null {
  const lines = raw.split(/\r?\n/).filter((line, idx, arr) => !(idx === arr.length - 1 && line === ''))
  if (lines.length < 2) return null
  const headerLine = lines[0]!
  const sepLine = lines[1]!
  if (!TABLE_SEP_RE.test(sepLine)) return null
  const headers = splitTableRow(headerLine)
  const sepCells = splitTableRow(sepLine)
  if (headers.length === 0 || sepCells.length !== headers.length) return null
  const alignments: TableAlignment[] = sepCells.map(cell => {
    const t = cell.trim()
    const left = t.startsWith(':')
    const right = t.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    if (left) return 'left'
    return 'none'
  })
  const rows: string[][] = []
  for (let i = 2; i < lines.length; i += 1) {
    const rawCells = splitTableRow(lines[i]!)
    const normalized = Array.from({ length: headers.length }, (_, idx) => rawCells[idx] ?? '')
    rows.push(normalized)
  }
  return { headers, alignments, rows }
}

// ───────────────────────── widgets ─────────────────────────

const SVG_NS = 'http://www.w3.org/2000/svg'
/** Lucide `play` and `book-open` paths (ISC), drawn at 10px. */
const ICON_PATHS: Record<AnchorIconName, string[]> = {
  play: ['M6 3 20 12 6 21Z'],
  book: [
    'M12 7v14',
    'M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z',
  ],
}

function iconElement(name: AnchorIconName): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '10')
  svg.setAttribute('height', '10')
  svg.setAttribute('fill', name === 'play' ? 'currentColor' : 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  for (const d of ICON_PATHS[name]) {
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    svg.append(path)
  }
  return svg
}

/** `[12:30](folio://m/<id>?t=750)` drawn as a clickable chip. */
export class AnchorChipWidget extends WidgetType {
  readonly anchor: Anchor
  readonly uri: string
  readonly label: string
  readonly open: AnchorOpener

  constructor(anchor: Anchor, uri: string, label: string, open: AnchorOpener) {
    super()
    this.anchor = anchor
    this.uri = uri
    this.label = label
    this.open = open
  }

  override eq(other: AnchorChipWidget): boolean {
    return other.uri === this.uri && other.label === this.label
  }

  override toDOM(view: EditorView): HTMLElement {
    const title = anchorChipTitle(this.anchor)
    const jumpable = this.anchor.kind === 'time'
    const chip = document.createElement('span')
    chip.className = 'cm-anchor-chip'
    chip.title = jumpable ? t('ed2.lp.anchorEditTitle', { title }) : title
    chip.dataset['anchorKind'] = this.anchor.kind
    chip.dataset['jumpable'] = String(this.anchor.kind === 'time')
    chip.dataset['materialId'] = this.anchor.materialId
    if (this.anchor.kind === 'time') {
      chip.dataset['anchorStart'] = String(this.anchor.t)
      if (this.anchor.end !== undefined) chip.dataset['anchorEnd'] = String(this.anchor.end)
    } else if (this.anchor.kind === 'page') {
      chip.dataset['anchorPage'] = String(this.anchor.page)
    }
    chip.dataset['anchorLabel'] = anchorChipLabel(this.anchor, this.label)
    const jumpBtn = document.createElement('span')
    jumpBtn.className = 'cm-anchor-jump'
    if (jumpable) {
      jumpBtn.setAttribute('role', 'button')
      jumpBtn.setAttribute('tabindex', '0')
      jumpBtn.setAttribute('aria-label', title)
      jumpBtn.addEventListener('mousedown', event => event.preventDefault())
      jumpBtn.addEventListener('click', event => {
        event.preventDefault()
        event.stopPropagation()
        this.open(this.anchor, this.label)
      })
      jumpBtn.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          event.stopPropagation()
          this.open(this.anchor, this.label)
        }
      })
    }
    jumpBtn.append(iconElement(anchorIcon(this.anchor)))
    const text = document.createElement('span')
    text.textContent = anchorChipLabel(this.anchor, this.label)
    text.addEventListener('click', event => {
      // Allow drag-selecting the timestamp text without hijacking focus.
      const sel = window.getSelection()
      if (sel !== null && !sel.isCollapsed) return
      event.preventDefault()
      event.stopPropagation()
      if (event.altKey || !jumpable) {
        try {
          const pos = view.posAtDOM(chip)
          view.dispatch({ selection: { anchor: pos } })
          view.focus()
        } catch {
          // Fallback if widget is being torn down during click.
        }
        return
      }
      this.open(this.anchor, this.label)
    })
    chip.append(jumpBtn, text)
    return chip
  }

  override ignoreEvent(): boolean {
    return true
  }
}

class BulletWidget extends WidgetType {
  override eq(): boolean {
    return true
  }

  override toDOM(): HTMLElement {
    const bullet = document.createElement('span')
    bullet.className = 'cm-lp-bullet'
    bullet.textContent = '•'
    bullet.setAttribute('aria-hidden', 'true')
    return bullet
  }
}

export class TaskCheckboxWidget extends WidgetType {
  readonly checked: boolean

  constructor(checked: boolean) {
    super()
    this.checked = checked
  }

  override eq(other: TaskCheckboxWidget): boolean {
    return other.checked === this.checked
  }

  override toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('span')
    wrap.className = 'cm-lp-checkbox-wrap'
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.className = 'cm-lp-checkbox'
    input.checked = this.checked
    input.setAttribute('aria-label', this.checked ? t('ed2.lp.taskDoneAria') : t('ed2.lp.taskTodoAria'))
    input.addEventListener('mousedown', event => {
      event.preventDefault()
      event.stopPropagation()
    })
    input.addEventListener('click', event => {
      event.stopPropagation()
    })
    input.addEventListener('change', () => {
      try {
        const pos = view.posAtDOM(wrap)
        const slice = view.state.sliceDoc(pos, pos + 3)
        if (/^\[[ xX]\]$/.test(slice)) {
          view.dispatch({
            changes: { from: pos, to: pos + 3, insert: input.checked ? '[x]' : '[ ]' },
          })
          return
        }
      } catch {
        // Widget detached during update.
      }
    })
    wrap.append(input)
    return wrap
  }

  override ignoreEvent(): boolean {
    return true
  }
}

function safeTableLinkHref(rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (trimmed === '' || trimmed.includes('\0')) return null
  if (/^(?:https?:|mailto:|#)/i.test(trimmed)) return trimmed
  return null
}

/**
 * Safely renders inline Markdown (`$math$`, `**bold**`, `*italic*`, `` `code` ``,
 * `~~strike~~`, `==highlight==`, safe links, and `folio://` anchor chips) inside a DOM
 * parent using pure DOM APIs — never `innerHTML`.
 */
export function appendInlineMarkdown(
  doc: Document,
  parent: Node,
  text: string,
  open: AnchorOpener,
  view?: EditorView,
): void {
  const tokenRe =
    /`([^`\n]+)`|\$([^$\n]+)\$|\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|~~([^~\n]+)~~|==([^=\n]+)==|\*([^*\n]+)\*/g
  let last = 0
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > last) parent.appendChild(doc.createTextNode(text.slice(last, match.index)))
    const [, code, math, linkLabel, linkUrl, bold, strike, mark, italic] = match
    if (code !== undefined) {
      const el = doc.createElement('code')
      el.className = 'cm-lp-code'
      el.textContent = code
      parent.appendChild(el)
    } else if (math !== undefined && math.trim().length > 0 && !/^\d/.test(math) && !/\s$/.test(math)) {
      parent.appendChild(renderMathToDOM(doc, math.trim(), false))
    } else if (linkLabel !== undefined && linkUrl !== undefined) {
      const anchor = parseAnchor(linkUrl)
      if (anchor !== undefined && view !== undefined) {
        parent.appendChild(new AnchorChipWidget(anchor, linkUrl, linkLabel, open).toDOM(view))
      } else {
        const href = safeTableLinkHref(linkUrl)
        if (href !== null) {
          const a = doc.createElement('a')
          a.className = 'cm-lp-link'
          a.href = href
          a.target = '_blank'
          a.rel = 'noopener noreferrer'
          a.textContent = linkLabel
          a.addEventListener('mousedown', e => e.stopPropagation())
          a.addEventListener('click', e => e.stopPropagation())
          parent.appendChild(a)
        } else {
          parent.appendChild(doc.createTextNode(linkLabel))
        }
      }
    } else if (bold !== undefined) {
      const strong = doc.createElement('strong')
      strong.className = 'cm-lp-strong'
      strong.textContent = bold
      parent.appendChild(strong)
    } else if (strike !== undefined) {
      const del = doc.createElement('del')
      del.className = 'cm-lp-strike'
      del.textContent = strike
      parent.appendChild(del)
    } else if (mark !== undefined) {
      const el = doc.createElement('mark')
      el.className = 'cm-lp-highlight'
      el.textContent = mark
      parent.appendChild(el)
    } else if (italic !== undefined) {
      const em = doc.createElement('em')
      em.className = 'cm-lp-em'
      em.textContent = italic
      parent.appendChild(em)
    } else {
      parent.appendChild(doc.createTextNode(match[0]))
    }
    last = match.index + match[0].length
  }
  if (last < text.length) parent.appendChild(doc.createTextNode(text.slice(last)))
}

export class TableWidget extends WidgetType {
  readonly raw: string
  readonly table: ParsedTable

  constructor(raw: string, table: ParsedTable) {
    super()
    this.raw = raw
    this.table = table
  }

  override eq(other: TableWidget): boolean {
    return other.raw === this.raw
  }

  override toDOM(view: EditorView): HTMLElement {
    const open = view.state.facet(anchorOpener)
    const wrap = document.createElement('div')
    wrap.className = 'cm-lp-table-wrap'
    wrap.title = t('ed2.lp.tableEditTitle')
    const tableEl = document.createElement('table')
    tableEl.className = 'cm-lp-table'
    const thead = document.createElement('thead')
    const headRow = document.createElement('tr')
    this.table.headers.forEach((cell, idx) => {
      const th = document.createElement('th')
      appendInlineMarkdown(document, th, cell, open, view)
      const align = this.table.alignments[idx]
      if (align && align !== 'none') th.style.textAlign = align
      headRow.append(th)
    })
    thead.append(headRow)
    const tbody = document.createElement('tbody')
    for (const row of this.table.rows) {
      const tr = document.createElement('tr')
      row.forEach((cell, idx) => {
        const td = document.createElement('td')
        appendInlineMarkdown(document, td, cell, open, view)
        const align = this.table.alignments[idx]
        if (align && align !== 'none') td.style.textAlign = align
        tr.append(td)
      })
      tbody.append(tr)
    }
    tableEl.append(thead, tbody)
    wrap.append(tableEl)
    wrap.addEventListener('mousedown', event => {
      if ((event.target as HTMLElement | null)?.closest('.cm-anchor-chip, a') !== null) return
      event.preventDefault()
      try {
        const pos = view.posAtDOM(wrap)
        view.dispatch({ selection: { anchor: pos } })
        view.focus()
      } catch {
        // ignore if widget detached
      }
    })
    return wrap
  }

  override ignoreEvent(): boolean {
    return true
  }
}

export class ImageWidget extends WidgetType {
  readonly alt: string
  readonly src: string
  readonly rawUrl: string

  constructor(alt: string, src: string, rawUrl: string) {
    super()
    this.alt = alt
    this.src = src
    this.rawUrl = rawUrl
  }

  override eq(other: ImageWidget): boolean {
    return other.src === this.src && other.alt === this.alt && other.rawUrl === this.rawUrl
  }

  override toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('span')
    wrap.className = 'cm-lp-image-wrap'
    wrap.title = t('ed2.lp.imageEditTitle', { label: this.alt || this.rawUrl })
    const img = document.createElement('img')
    img.className = 'cm-lp-image'
    img.src = this.src
    img.alt = this.alt
    img.loading = 'lazy'
    img.addEventListener('error', () => {
      const fallback = document.createElement('span')
      fallback.className = 'cm-lp-image-fallback'
      fallback.textContent = t('ed2.lp.imageFailed', { label: this.alt || this.rawUrl })
      wrap.replaceChildren(fallback)
    }, { once: true })
    wrap.append(img)
    wrap.addEventListener('mousedown', event => {
      event.preventDefault()
      try {
        const pos = view.posAtDOM(wrap)
        view.dispatch({ selection: { anchor: pos } })
        view.focus()
      } catch {
        // ignore detached widget
      }
    })
    return wrap
  }

  override ignoreEvent(): boolean {
    return true
  }
}

export class PluginImageWidget extends WidgetType {
  readonly widgetKey: string
  readonly spec: PluginEditorImageWidgetSpec
  readonly alt: string
  readonly src: string
  readonly rawUrl: string
  readonly docPath: string | undefined

  constructor(
    widgetKey: string,
    spec: PluginEditorImageWidgetSpec,
    alt: string,
    src: string,
    rawUrl: string,
    docPath: string | undefined,
  ) {
    super()
    this.widgetKey = widgetKey
    this.spec = spec
    this.alt = alt
    this.src = src
    this.rawUrl = rawUrl
    this.docPath = docPath
  }

  override eq(other: PluginImageWidget): boolean {
    return (
      other.widgetKey === this.widgetKey
      && other.spec === this.spec
      && other.src === this.src
      && other.alt === this.alt
      && other.rawUrl === this.rawUrl
      && other.docPath === this.docPath
    )
  }

  override toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'cm-lp-plugin-image-wrap'
    const openSource = () => {
      try {
        const pos = view.posAtDOM(wrap)
        view.dispatch({ selection: { anchor: pos } })
        view.focus()
      } catch {
        // ignore detached widget
      }
    }
    try {
      const cleanup = this.spec.mount(wrap, {
        alt: this.alt,
        rawUrl: this.rawUrl,
        safeUrl: this.src,
        ...(this.docPath === undefined ? {} : { docPath: this.docPath }),
        openSource,
      })
      if (typeof cleanup === 'function') {
        ;(wrap as unknown as { __cleanup?: () => void }).__cleanup = cleanup
      }
    } catch (error) {
      console.warn('[folio:plugin]', this.widgetKey, 'editorImageWidget mount failed:', error instanceof Error ? error.message : String(error))
      const fallback = document.createElement('span')
      fallback.className = 'cm-lp-image-fallback'
      fallback.textContent = t('ed2.lp.imageFailed', { label: this.alt || this.rawUrl })
      wrap.replaceChildren(fallback)
    }
    return wrap
  }

  override destroy(dom: HTMLElement): void {
    const cleanup = (dom as unknown as { __cleanup?: () => void }).__cleanup
    try {
      cleanup?.()
    } catch (error) {
      console.warn('[folio:plugin]', this.widgetKey, 'editorImageWidget cleanup failed:', error instanceof Error ? error.message : String(error))
    }
  }

  override ignoreEvent(): boolean {
    return true
  }
}

export class MathWidget extends WidgetType {
  readonly latex: string
  readonly display: boolean

  constructor(latex: string, display: boolean) {
    super()
    this.latex = latex
    this.display = display
  }

  override eq(other: MathWidget): boolean {
    return other.latex === this.latex && other.display === this.display
  }

  override toDOM(view?: EditorView): HTMLElement {
    const dom = renderMathToDOM(document, this.latex, this.display)
    if (view !== undefined) {
      dom.addEventListener('mousedown', event => {
        event.preventDefault()
        const pos = view.posAtDOM(dom)
        const openMath = view.state.facet(mathOpener)
        if (!event.altKey && openMath !== undefined) {
          // The host closes the formula editor on any mousedown outside it, including this one.
          event.stopPropagation()
          openMath(pos, this.latex, this.display)
          return
        }
        view.dispatch({ selection: { anchor: pos } })
        view.focus()
      })
    }
    return dom
  }

  override ignoreEvent(): boolean {
    return true
  }
}

// ───────────────────────── decorations ─────────────────────────

const HIDE = Decoration.replace({})
const MARKER = Decoration.mark({ class: 'cm-lp-marker' })
const STRONG = Decoration.mark({ class: 'cm-lp-strong' })
const EM = Decoration.mark({ class: 'cm-lp-em' })
const STRIKE = Decoration.mark({ class: 'cm-lp-strike' })
const HIGHLIGHT = Decoration.mark({ class: 'cm-lp-highlight' })
const CODE = Decoration.mark({ class: 'cm-lp-code' })
const LINK = Decoration.mark({ class: 'cm-lp-link' })
const BULLET = Decoration.replace({ widget: new BulletWidget() })
const BLANK = Decoration.line({ class: 'cm-lp-blank' })
const lineClass = (name: string): Decoration => Decoration.line({ class: name })

/** Numbers of the lines the selection touches: these show their Markdown source. */
export function activeLineNumbers(state: EditorState): Set<number> {
  const lines = new Set<number>()
  for (const range of state.selection.ranges) {
    const first = state.doc.lineAt(range.from).number
    const last = state.doc.lineAt(range.to).number
    for (let n = first; n <= last; n++) lines.add(n)
  }
  return lines
}

export interface PreviewRange {
  from: number
  to: number
}

/**
 * Block-level table replacements. Must be supplied from a `StateField` (never a `ViewPlugin`)
 * because CodeMirror forbids multi-line replacing decorations in ViewPlugins.
 */
export function buildTableBlocks(
  state: EditorState,
  tree: Tree = syntaxTree(state),
  revealSource = true,
): DecorationSet {
  const doc = state.doc
  const active = revealSource ? activeLineNumbers(state) : new Set<number>()
  const out: Range<Decoration>[] = []
  const lineActive = (from: number, to: number): boolean => {
    const first = doc.lineAt(from).number
    const last = doc.lineAt(to).number
    for (let n = first; n <= last; n++) if (active.has(n)) return true
    return false
  }
  tree.iterate({
    enter: node => {
      if (node.name !== 'Table') return
      if (lineActive(node.from, node.to)) return false
      const raw = doc.sliceString(node.from, node.to)
      const parsed = parseMarkdownTable(raw)
      if (parsed === null) return false
      out.push(Decoration.replace({ widget: new TableWidget(raw, parsed), block: true }).range(node.from, node.to))
      return false
    },
  })
  return Decoration.set(out, true)
}

/**
 * Decorations for the given document ranges. `tree` defaults to the state's syntax tree
 * (possibly partial while the parser is still working on a long document). With
 * `revealSource: false` (an editor without focus) no line shows its source: a note that was
 * just opened reads cleanly, and the caret line turns into source when you click into it.
 */
export function buildLivePreview(
  state: EditorState,
  ranges: readonly PreviewRange[],
  tree: Tree = syntaxTree(state),
  revealSource = true,
): DecorationSet {
  const doc = state.doc
  const active = revealSource ? activeLineNumbers(state) : new Set<number>()
  const open = state.facet(anchorOpener)
  const docPath = state.facet(docPathFacet)
  const pluginImageWidgets = state.facet(pluginImageWidgetsFacet)
  const out: Range<Decoration>[] = []
  const excluded: TextRange[] = []
  const seen = new Set<string>()

  // A node that straddles two visible ranges is visited twice; each decoration goes in once.
  const add = (decoration: Decoration, from: number, to: number): void => {
    const spec = decoration.spec as { class?: string; widget?: unknown }
    const key = `${from}:${to}:${spec.class ?? (spec.widget === undefined ? 'hide' : 'widget')}`
    if (seen.has(key)) return
    seen.add(key)
    out.push(decoration.range(from, to))
  }
  const sameLine = (from: number, to: number): boolean => doc.lineAt(from).number === doc.lineAt(to).number
  const lineActive = (from: number, to = from): boolean => {
    const first = doc.lineAt(from).number
    const last = doc.lineAt(to).number
    for (let n = first; n <= last; n++) if (active.has(n)) return true
    return false
  }
  const addLines = (from: number, to: number, className: string): void => {
    const deco = lineClass(className)
    for (let n = doc.lineAt(from).number; n <= doc.lineAt(to).number; n++) add(deco, doc.line(n).from, doc.line(n).from)
  }
  /** Markers show dimmed on active lines and disappear elsewhere. `eatSpace` hides one following space too. */
  const marker = (from: number, to: number, eatSpace = false): void => {
    if (lineActive(from, to)) return add(MARKER, from, to)
    const end = eatSpace && doc.sliceString(to, to + 1) === ' ' ? to + 1 : to
    if (sameLine(from, end)) add(HIDE, from, end)
  }

  const link = (node: SyntaxNodeRef): boolean => {
    const marks: PreviewRange[] = []
    let url: PreviewRange | undefined
    let title: PreviewRange | undefined
    const cursor = node.node.cursor()
    if (cursor.firstChild()) {
      do {
        if (cursor.name === 'LinkMark') marks.push({ from: cursor.from, to: cursor.to })
        else if (cursor.name === 'URL') url = { from: cursor.from, to: cursor.to }
        else if (cursor.name === 'LinkTitle') title = { from: cursor.from, to: cursor.to }
      } while (cursor.nextSibling())
    }
    // Only inline links `[text](url)` (marks: `[`, `]`, `(`, `)`); reference links stay as written.
    const [open1, close1] = marks
    if (marks.length !== 4 || url === undefined || open1 === undefined || close1 === undefined) return true
    const showSource = lineActive(node.from, node.to)
    const anchor = parseAnchor(doc.sliceString(url.from, url.to))
    if (anchor !== undefined && !showSource && sameLine(node.from, node.to)) {
      const label = doc.sliceString(open1.to, close1.from).replace(/\\(.)/g, '$1')
      add(Decoration.replace({ widget: new AnchorChipWidget(anchor, doc.sliceString(url.from, url.to), label, open) }), node.from, node.to)
      return false
    }
    if (close1.from > open1.to) add(LINK, open1.to, close1.from)
    for (const mark of marks) marker(mark.from, mark.to)
    marker(url.from, url.to)
    if (title !== undefined) marker(title.from, title.to)
    return false
  }

  const image = (node: SyntaxNodeRef): boolean => {
    const marks: PreviewRange[] = []
    let url: PreviewRange | undefined
    let title: PreviewRange | undefined
    const cursor = node.node.cursor()
    if (cursor.firstChild()) {
      do {
        if (cursor.name === 'LinkMark') marks.push({ from: cursor.from, to: cursor.to })
        else if (cursor.name === 'URL') url = { from: cursor.from, to: cursor.to }
        else if (cursor.name === 'LinkTitle') title = { from: cursor.from, to: cursor.to }
      } while (cursor.nextSibling())
    }
    const [open1, close1] = marks
    if (marks.length !== 4 || url === undefined || open1 === undefined || close1 === undefined) return true
    const rawUrl = doc.sliceString(url.from, url.to)
    const alt = doc.sliceString(open1.to, close1.from).replace(/\\(.)/g, '$1')
    const safeUrl = resolveSafeImageUrl(rawUrl, docPath)
    if (safeUrl !== null && !lineActive(node.from, node.to) && sameLine(node.from, node.to)) {
      const custom = pluginImageWidgets.find(item => {
        try {
          return item.spec.match({
            alt,
            rawUrl,
            safeUrl,
            ...(docPath === undefined ? {} : { docPath }),
          })
        } catch (error) {
          console.warn('[folio:plugin]', item.key, 'editorImageWidget match failed:', error instanceof Error ? error.message : String(error))
          return false
        }
      })
      if (custom !== undefined) {
        add(
          Decoration.replace({
            widget: new PluginImageWidget(custom.key, custom.spec, alt, safeUrl, rawUrl, docPath),
          }),
          node.from,
          node.to,
        )
        return false
      }
      add(Decoration.replace({ widget: new ImageWidget(alt, safeUrl, rawUrl) }), node.from, node.to)
      return false
    }
    // External/unsafe URLs stay raw/dimmed (no automatic remote fetch).
    if (close1.from > open1.to) add(MARKER, open1.to, close1.from)
    for (const mark of marks) add(MARKER, mark.from, mark.to)
    add(MARKER, url.from, url.to)
    if (title !== undefined) add(MARKER, title.from, title.to)
    return false
  }

  const firstDocText = doc.sliceString(0, Math.min(doc.length, 4096))
  const fmMatch = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(firstDocText)
  const fmEnd = fmMatch ? fmMatch[0].length : 0
  if (fmEnd > 0) {
    addLines(0, Math.max(0, fmEnd - 1), 'cm-lp-frontmatter')
    excluded.push({ from: 0, to: fmEnd })
  }

  for (const { from, to } of ranges) {
    tree.iterate({
      from,
      to,
      enter: node => {
        if (fmEnd > 0 && node.to <= fmEnd) return false
        switch (node.name) {
          case 'ATXHeading1':
          case 'ATXHeading2':
          case 'ATXHeading3':
          case 'ATXHeading4':
          case 'ATXHeading5':
          case 'ATXHeading6':
            addLines(node.from, node.from, `cm-lp-h cm-lp-h${node.name.slice(-1)}`)
            return
          case 'SetextHeading1':
          case 'SetextHeading2':
            addLines(node.from, node.to, `cm-lp-h cm-lp-h${node.name.slice(-1)}`)
            return
          case 'HeaderMark':
            // The `===` underline of a Setext heading is left alone; `# ` is a marker.
            if (node.node.parent?.name.startsWith('ATX') === true) marker(node.from, node.to, true)
            else add(MARKER, node.from, node.to)
            return
          case 'StrongEmphasis':
            add(STRONG, node.from, node.to)
            return
          case 'Emphasis':
            add(EM, node.from, node.to)
            return
          case 'Strikethrough':
            add(STRIKE, node.from, node.to)
            return
          case 'EmphasisMark':
          case 'StrikethroughMark':
            marker(node.from, node.to)
            return
          case 'InlineCode':
            excluded.push({ from: node.from, to: node.to })
            add(CODE, node.from, node.to)
            return
          case 'CodeMark':
            if (node.node.parent?.name === 'InlineCode') marker(node.from, node.to)
            return
          case 'Link':
            excluded.push({ from: node.from, to: node.to })
            return link(node)
          case 'Image':
            excluded.push({ from: node.from, to: node.to })
            return image(node)
          case 'Blockquote': {
            const firstLine = doc.lineAt(node.from)
            const lastLine = doc.lineAt(node.to)
            const calloutMatch = /^>\s*\[!(note|info|tip|hint|warning|warn|caution|question|help|faq)\]/i.exec(firstLine.text)
            const calloutCls = calloutMatch
              ? (() => {
                  const k = calloutMatch[1]!.toLowerCase()
                  if (k === 'tip' || k === 'hint') return 'cm-lp-callout-tip'
                  if (k === 'warning' || k === 'warn' || k === 'caution') return 'cm-lp-callout-warn'
                  if (k === 'question' || k === 'help' || k === 'faq') return 'cm-lp-callout-help'
                  return 'cm-lp-callout-note'
                })()
              : undefined
            addLines(node.from, node.to, calloutCls ? `cm-lp-quote ${calloutCls}` : 'cm-lp-quote')
            add(lineClass('cm-lp-quote-first'), firstLine.from, firstLine.from)
            add(lineClass('cm-lp-quote-last'), lastLine.from, lastLine.from)
            return
          }
          case 'QuoteMark':
            marker(node.from, node.to, true)
            return
          case 'TaskMarker': {
            const text = doc.sliceString(node.from, node.to)
            const checked = /^\[[xX]\]$/.test(text)
            if (!lineActive(node.from)) {
              add(Decoration.replace({ widget: new TaskCheckboxWidget(checked) }), node.from, node.to)
              if (checked) {
                const line = doc.lineAt(node.from)
                const contentFrom = Math.min(line.to, node.to + (doc.sliceString(node.to, node.to + 1) === ' ' ? 1 : 0))
                if (contentFrom < line.to) add(lineClass('cm-lp-task-done'), line.from, line.from)
              }
            } else {
              add(MARKER, node.from, node.to)
            }
            return
          }
          case 'ListMark': {
            const parent = node.node.parent
            const isTaskItem = parent?.name === 'ListItem' && parent.getChild('Task') !== null
            if (isTaskItem && !lineActive(node.from)) {
              const end = doc.sliceString(node.to, node.to + 1) === ' ' ? node.to + 1 : node.to
              if (sameLine(node.from, end)) add(HIDE, node.from, end)
            } else if (parent?.parent?.name === 'BulletList' && !lineActive(node.from)) {
              // The bullet takes the space after the marker with it: its own width sets the gap to the text.
              add(BULLET, node.from, doc.sliceString(node.to, node.to + 1) === ' ' ? node.to + 1 : node.to)
            } else {
              add(MARKER, node.from, node.to)
            }
            return
          }
          case 'Table':
            excluded.push({ from: node.from, to: node.to })
            if (lineActive(node.from, node.to)) {
              addLines(node.from, node.to, 'cm-lp-table-src')
              return
            }
            // Inactive tables are replaced by `tableBlockField`; skip inner decorations.
            return false
          case 'FencedCode':
            excluded.push({ from: node.from, to: node.to })
            addLines(node.from, node.to, 'cm-lp-codeblock')
            addLines(node.from, node.from, 'cm-lp-codefence cm-lp-codeblock-open')
            addLines(node.to, node.to, 'cm-lp-codefence cm-lp-codeblock-close')
            return false
          case 'CodeBlock':
            excluded.push({ from: node.from, to: node.to })
            addLines(node.from, node.to, 'cm-lp-codeblock')
            return false
          case 'HTMLBlock':
            excluded.push({ from: node.from, to: node.to })
            return false
          case 'HorizontalRule':
            addLines(node.from, node.from, lineActive(node.from) ? 'cm-lp-hr' : 'cm-lp-hr-rendered')
            return
        }
        return
      },
    })
  }
  // Scan full syntax tree for block exclusions so off-screen fenced code blocks
  // containing `$$` never corrupt multiline math parsing for later prose.
  const fullBlockExcluded: TextRange[] = []
  tree.iterate({
    enter: node => {
      if (node.name === 'FencedCode' || node.name === 'CodeBlock' || node.name === 'HTMLBlock' || node.name === 'Table') {
        fullBlockExcluded.push({ from: node.from, to: node.to })
        return false
      }
      return
    },
  })
  fullBlockExcluded.sort((a, b) => a.from - b.from)
  excluded.sort((a, b) => a.from - b.from)
  const multilineBlocks = findMultilineMathBlocks(doc, fullBlockExcluded)
  const blockRanges: TextRange[] = multilineBlocks.map(b => ({ from: b.openFrom, to: b.closeTo }))
  for (const block of multilineBlocks) {
    const insideActive = lineActive(block.openFrom, block.closeTo)
    for (let n = block.fromLine; n <= block.toLine; n++) {
      add(lineClass('cm-lp-mathblock'), doc.line(n).from, doc.line(n).from)
      if (insideActive) add(lineClass('cm-lp-mathblock-active'), doc.line(n).from, doc.line(n).from)
    }
    add(lineClass(insideActive ? 'cm-lp-mathblock-open-active' : 'cm-lp-mathblock-open'), block.openFrom, block.openFrom)
    add(lineClass(insideActive ? 'cm-lp-mathblock-close-active' : 'cm-lp-mathblock-close'), block.closeFrom, block.closeFrom)
    if (block.openTo > block.openFrom) add(insideActive ? MARKER : Decoration.mark({ class: 'cm-lp-mathfence-hidden' }), block.openFrom, block.openTo)
    if (block.closeTo > block.closeFrom) add(insideActive ? MARKER : Decoration.mark({ class: 'cm-lp-mathfence-hidden' }), block.closeFrom, block.closeTo)
    if (!insideActive) {
      for (let n = block.fromLine + 1; n < block.toLine; n++) {
        const line = doc.line(n)
        const trimmed = line.text.trim()
        if (trimmed.length > 0) {
          add(Decoration.replace({ widget: new MathWidget(trimmed, true) }), line.from, line.to)
        }
      }
    }
  }
  const inlineExcluded = [...excluded, ...blockRanges].sort((a, b) => a.from - b.from)
  const mathRanges: TextRange[] = []
  for (const { from, to } of ranges) {
    const last = doc.lineAt(Math.min(to, doc.length)).number
    for (let n = doc.lineAt(from).number; n <= last; n++) {
      const line = doc.line(n)
      if (line.length === 0) continue
      const spans = findInlineMathInRange(line.text, line.from, inlineExcluded)
      for (const span of spans) {
        mathRanges.push({ from: span.from, to: span.to })
        const delim = span.display ? 2 : 1
        if (lineActive(span.from, span.to)) {
          add(MARKER, span.from, span.from + delim)
          add(MARKER, span.to - delim, span.to)
        } else {
          add(Decoration.replace({ widget: new MathWidget(span.latex, span.display) }), span.from, span.to)
        }
      }
    }
  }
  // Highlights `==text==` outside code blocks, inline code, links, images, tables, and math.
  const highlightExcluded = [...inlineExcluded, ...mathRanges].sort((a, b) => a.from - b.from)
  for (const { from, to } of ranges) {
    const last = doc.lineAt(Math.min(to, doc.length)).number
    for (let n = doc.lineAt(from).number; n <= last; n++) {
      const line = doc.line(n)
      if (line.length < 5) continue
      const spans = findHighlightsInRange(line.text, line.from, highlightExcluded)
      for (const span of spans) {
        if (lineActive(span.from, span.to)) {
          add(MARKER, span.from, span.from + 2)
          add(HIGHLIGHT, span.from + 2, span.to - 2)
          add(MARKER, span.to - 2, span.to)
        } else {
          add(HIDE, span.from, span.from + 2)
          add(HIGHLIGHT, span.from + 2, span.to - 2)
          add(HIDE, span.to - 2, span.to)
        }
      }
    }
  }
  // Blank lines separate blocks; the design spaces blocks by 12px, so they are drawn short.
  // The caret line is no exception, so that typing on a blank line does not shift the page twice.
  for (const { from, to } of ranges) {
    const last = doc.lineAt(Math.min(to, doc.length)).number
    for (let n = doc.lineAt(from).number; n <= last; n++) {
      const line = doc.line(n)
      if (line.length === 0) add(BLANK, line.from, line.from)
    }
  }
  return Decoration.set(out, true)
}

// ───────────────────────── introspection (tests, debugging) ─────────────────────────

class WidgetBlockWidget extends WidgetType {
  readonly html: string
  readonly title: string | undefined
  readonly height: number | undefined
  readonly openFrom: number

  constructor(html: string, title: string | undefined, height: number | undefined, openFrom: number) {
    super()
    this.html = html
    this.title = title
    this.height = height
    this.openFrom = openFrom
  }

  override eq(other: WidgetBlockWidget): boolean {
    return other.html === this.html && other.title === this.title && other.height === this.height
  }

  override toDOM(view?: EditorView): HTMLElement {
    const card = document.createElement('div')
    card.className = 'cm-lp-widget-card'
    card.setAttribute('data-testid', 'folio-widget-cm')

    const header = document.createElement('div')
    header.className = 'cm-lp-widget-head'
    const label = document.createElement('span')
    label.className = 'cm-lp-widget-title'
    label.textContent = this.title ?? t('ed2.lp.widgetDefaultTitle')
    const srcBtn = document.createElement('button')
    srcBtn.type = 'button'
    srcBtn.className = 'cm-lp-widget-btn'
    srcBtn.textContent = t('ed2.lp.widgetSource')
    srcBtn.addEventListener('mousedown', ev => {
      ev.preventDefault()
      ev.stopPropagation()
      if (view !== undefined) {
        let pos: number
        try {
          pos = view.posAtDOM(card)
        } catch {
          pos = Math.min(this.openFrom, view.state.doc.length)
        }
        view.dispatch({
          selection: { anchor: Math.min(pos, view.state.doc.length) },
          effects: setEditorFocused.of(true),
        })
        view.focus()
      }
    })
    header.append(label, srcBtn)

    const iframe = document.createElement('iframe')
    iframe.className = 'cm-lp-widget-frame'
    iframe.title = this.title ?? 'Folio interactive widget'
    iframe.src = '/sandbox/widget'
    iframe.setAttribute('sandbox', 'allow-scripts')
    iframe.style.height = `${this.height ?? getCachedWidgetHeight(this.html) ?? 240}px`

    const widgetId = `cm-${Math.random().toString(36).slice(2, 10)}`
    const html = this.html
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframe.contentWindow) return
      const data = event.data as Record<string, unknown> | null
      if (!data || data['channel'] !== 'folio-widget') return
      if (data['type'] === 'ready') {
        const { theme, vars } = collectFolioThemeVars()
        iframe.contentWindow?.postMessage(
          { channel: 'folio-widget', type: 'render', widgetId, html, theme, themeVars: vars },
          '*',
        )
        return
      }
      if (data['widgetId'] === widgetId && data['type'] === 'resize' && typeof data['height'] === 'number' && Number.isFinite(data['height'])) {
        if (iframe.offsetWidth === 0) return
        const clamped = Math.max(96, Math.min(680, Math.ceil(data['height'])))
        setCachedWidgetHeight(html, clamped)
        iframe.style.height = `${clamped}px`
      }
    }
    window.addEventListener('message', onMessage)
    ;(card as unknown as { __cleanup?: () => void }).__cleanup = () => window.removeEventListener('message', onMessage)

    card.append(header, iframe)
    return card
  }

  override destroy(dom: HTMLElement): void {
    const cleanup = (dom as unknown as { __cleanup?: () => void }).__cleanup
    cleanup?.()
  }

  override ignoreEvent(): boolean {
    return true
  }
}

const MERMAID_ICON_PATHS: Record<'diagram' | 'copy' | 'check' | 'download' | 'expand' | 'code' | 'warn', string[]> = {
  diagram: [
    'M3 3h6v6H3z',
    'M15 15h6v6h-6z',
    'M7 9v4a2 2 0 0 0 2 2h6',
  ],
  copy: [
    'M8 8m0 2a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2z',
    'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2',
  ],
  check: ['M20 6 9 17l-5-5'],
  download: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M7 10l5 5 5-5', 'M12 15V3'],
  expand: ['M15 3h6v6', 'M9 21H3v-6', 'M21 3l-7 7', 'M3 21l7-7'],
  code: ['M16 18l6-6-6-6', 'M8 6l-6 6 6 6'],
  warn: ['M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z', 'M12 9v4', 'M12 17h.01'],
}

function mermaidIconElement(name: keyof typeof MERMAID_ICON_PATHS): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '12')
  svg.setAttribute('height', '12')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.75')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  for (const d of MERMAID_ICON_PATHS[name]) {
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    svg.append(path)
  }
  return svg
}

class MermaidBlockWidget extends WidgetType {
  readonly code: string
  readonly title: string | undefined
  readonly openFrom: number

  constructor(code: string, title: string | undefined, openFrom: number) {
    super()
    this.code = code
    this.title = title
    this.openFrom = openFrom
  }

  override eq(other: MermaidBlockWidget): boolean {
    return other.code === this.code && other.title === this.title
  }

  override toDOM(view?: EditorView): HTMLElement {
    const card = document.createElement('div')
    card.className = 'cm-lp-mermaid-card'
    card.setAttribute('data-testid', 'mermaid-cm')

    let currentSvg: string | null = null
    let destroyed = false
    let renderGen = 0
    let copyTimer: number | null = null

    const header = document.createElement('div')
    header.className = 'cm-lp-mermaid-head'

    const titleGroup = document.createElement('div')
    titleGroup.className = 'cm-lp-mermaid-title-group'
    titleGroup.append(mermaidIconElement('diagram'))
    const label = document.createElement('span')
    label.className = 'cm-lp-mermaid-title'
    label.textContent = this.title ?? t('mermaid.defaultTitle')
    titleGroup.append(label)

    const actions = document.createElement('div')
    actions.className = 'cm-lp-mermaid-actions'

    const copyBtn = document.createElement('button')
    copyBtn.type = 'button'
    copyBtn.className = 'cm-lp-mermaid-icon-btn'
    copyBtn.title = t('mermaid.copySource')
    copyBtn.setAttribute('aria-label', t('mermaid.copySource'))
    copyBtn.append(mermaidIconElement('copy'))
    copyBtn.addEventListener('mousedown', ev => {
      ev.preventDefault()
      ev.stopPropagation()
    })
    copyBtn.addEventListener('click', ev => {
      ev.preventDefault()
      ev.stopPropagation()
      void navigator.clipboard?.writeText(this.code).then(() => {
        if (destroyed) return
        copyBtn.replaceChildren(mermaidIconElement('check'))
        copyBtn.title = t('mermaid.copied')
        copyBtn.setAttribute('aria-label', t('mermaid.copied'))
        if (copyTimer !== null) window.clearTimeout(copyTimer)
        copyTimer = window.setTimeout(() => {
          copyTimer = null
          if (destroyed) return
          copyBtn.replaceChildren(mermaidIconElement('copy'))
          copyBtn.title = t('mermaid.copySource')
          copyBtn.setAttribute('aria-label', t('mermaid.copySource'))
        }, 1400)
      }).catch(() => undefined)
    })

    const downloadBtn = document.createElement('button')
    downloadBtn.type = 'button'
    downloadBtn.className = 'cm-lp-mermaid-icon-btn'
    downloadBtn.title = t('mermaid.downloadSvg')
    downloadBtn.setAttribute('aria-label', t('mermaid.downloadSvg'))
    downloadBtn.disabled = true
    downloadBtn.append(mermaidIconElement('download'))
    downloadBtn.addEventListener('mousedown', ev => {
      ev.preventDefault()
      ev.stopPropagation()
    })
    downloadBtn.addEventListener('click', ev => {
      ev.preventDefault()
      ev.stopPropagation()
      if (currentSvg !== null) {
        downloadMermaidSvg(currentSvg, mermaidDownloadFilename(this.title))
      }
    })

    const expandBtn = document.createElement('button')
    expandBtn.type = 'button'
    expandBtn.className = 'cm-lp-mermaid-icon-btn'
    expandBtn.title = t('mermaid.expand')
    expandBtn.setAttribute('aria-label', t('mermaid.expand'))
    expandBtn.disabled = true
    expandBtn.append(mermaidIconElement('expand'))
    expandBtn.addEventListener('mousedown', ev => {
      ev.preventDefault()
      ev.stopPropagation()
    })
    expandBtn.addEventListener('click', ev => {
      ev.preventDefault()
      ev.stopPropagation()
      if (currentSvg !== null) {
        openMermaidLightbox({ code: this.code, title: this.title })
      }
    })

    const srcBtn = document.createElement('button')
    srcBtn.type = 'button'
    srcBtn.className = 'cm-lp-mermaid-btn'
    srcBtn.title = t('mermaid.editInDoc')
    srcBtn.setAttribute('aria-label', t('mermaid.editInDoc'))
    srcBtn.append(mermaidIconElement('code'))
    const srcText = document.createElement('span')
    srcText.textContent = t('ed2.lp.mermaidSource')
    srcBtn.append(srcText)
    srcBtn.addEventListener('mousedown', ev => {
      ev.preventDefault()
      ev.stopPropagation()
      if (view !== undefined) {
        let pos: number
        try {
          pos = view.posAtDOM(card)
        } catch {
          pos = Math.min(this.openFrom, view.state.doc.length)
        }
        view.dispatch({
          selection: { anchor: Math.min(pos, view.state.doc.length) },
          effects: setEditorFocused.of(true),
        })
        view.focus()
      }
    })

    actions.append(copyBtn, downloadBtn, expandBtn, srcBtn)
    header.append(titleGroup, actions)

    const body = document.createElement('div')
    body.className = 'cm-lp-mermaid-body'

    const setButtonsReady = (ready: boolean): void => {
      downloadBtn.disabled = !ready
      expandBtn.disabled = !ready
    }

    const showSvg = (svg: string): void => {
      currentSvg = svg
      setButtonsReady(true)
      card.dataset['state'] = 'ready'
      delete body.dataset['flush']
      const stage = document.createElement('div')
      stage.className = 'cm-lp-mermaid-stage'
      stage.setAttribute('data-testid', 'mermaid-svg')
      stage.addEventListener('dblclick', ev => {
        ev.preventDefault()
        ev.stopPropagation()
        if (currentSvg !== null) {
          openMermaidLightbox({ code: this.code, title: this.title })
        }
      })
      mountMermaidSvg(stage, svg, { fitWidth: true })
      body.replaceChildren(stage)
    }

    const showError = (errMsg: string): void => {
      currentSvg = null
      setButtonsReady(false)
      card.dataset['state'] = 'error'
      body.dataset['flush'] = 'true'
      const box = document.createElement('div')
      box.className = 'cm-lp-mermaid-error'
      box.setAttribute('role', 'alert')
      box.setAttribute('data-testid', 'mermaid-error')
      const banner = document.createElement('div')
      banner.className = 'cm-lp-mermaid-error-banner'
      banner.append(mermaidIconElement('warn'))
      const textWrap = document.createElement('div')
      textWrap.className = 'cm-lp-mermaid-error-text'
      const titleEl = document.createElement('span')
      titleEl.className = 'cm-lp-mermaid-error-title'
      titleEl.textContent = t('mermaid.errorTitle')
      textWrap.append(titleEl)
      if (errMsg !== '') {
        const detailEl = document.createElement('span')
        detailEl.className = 'cm-lp-mermaid-error-detail'
        detailEl.textContent = errMsg
        textWrap.append(detailEl)
      }
      banner.append(textWrap)
      const pre = document.createElement('pre')
      pre.className = 'cm-lp-mermaid-source'
      const codeEl = document.createElement('code')
      codeEl.textContent = this.code
      pre.append(codeEl)
      box.append(banner, pre)
      body.replaceChildren(box)
    }

    const runRender = (): void => {
      const trimmed = this.code.trim()
      if (trimmed === '') {
        currentSvg = null
        setButtonsReady(false)
        card.dataset['state'] = 'empty'
        delete body.dataset['flush']
        const emptyEl = document.createElement('span')
        emptyEl.className = 'cm-lp-mermaid-status'
        emptyEl.textContent = t('mermaid.empty')
        body.replaceChildren(emptyEl)
        return
      }
      const spec = getMermaidThemeSpec()
      const cached = getCachedMermaidSvg(trimmed, spec.key)
      if (cached !== undefined) {
        showSvg(cached)
        return
      }
      const gen = ++renderGen
      if (currentSvg === null) {
        card.dataset['state'] = 'loading'
        delete body.dataset['flush']
        const loadingEl = document.createElement('span')
        loadingEl.className = 'cm-lp-mermaid-status'
        loadingEl.setAttribute('role', 'status')
        loadingEl.textContent = t('mermaid.rendering')
        body.replaceChildren(loadingEl)
      }
      void renderMermaid(trimmed, spec).then(outcome => {
        if (destroyed || gen !== renderGen) return
        if (outcome.ok) showSvg(outcome.svg)
        else showError(outcome.error)
      })
    }

    runRender()
    const unsubTheme = subscribeMermaidTheme(() => {
      if (!destroyed) runRender()
    })
    ;(card as unknown as { __cleanup?: () => void }).__cleanup = () => {
      destroyed = true
      unsubTheme()
      if (copyTimer !== null) window.clearTimeout(copyTimer)
    }

    card.append(header, body)
    return card
  }

  override destroy(dom: HTMLElement): void {
    const cleanup = (dom as unknown as { __cleanup?: () => void }).__cleanup
    cleanup?.()
  }

  override ignoreEvent(): boolean {
    return true
  }
}

interface WidgetBlockFieldState {
  readonly decorations: DecorationSet
  readonly revealed: readonly PreviewRange[]
}

function selectionTouchesBlock(state: EditorState, fromLine: number, toLine: number, collapsedOnly: boolean): boolean {
  for (const range of state.selection.ranges) {
    if (collapsedOnly && !range.empty) continue
    const first = state.doc.lineAt(range.from).number
    const last = state.doc.lineAt(range.to).number
    if (first <= toLine && last >= fromLine) return true
  }
  return false
}

function computeWidgetBlockState(
  state: EditorState,
  focused: boolean,
  prevRevealed: readonly PreviewRange[],
): WidgetBlockFieldState {
  const blocks = findWidgetBlocksInDoc(state.doc)
  const out: Range<Decoration>[] = []
  const revealed: PreviewRange[] = []
  for (const block of blocks) {
    const wasRevealed = prevRevealed.some(r => r.from < block.closeTo && r.to > block.openFrom)
    const shouldReveal = wasRevealed
      ? selectionTouchesBlock(state, block.fromLine, block.toLine, false)
      : focused && selectionTouchesBlock(state, block.fromLine, block.toLine, true)
    if (shouldReveal) {
      revealed.push({ from: block.openFrom, to: block.closeTo })
      continue
    }
    out.push(
      Decoration.replace({
        widget: new WidgetBlockWidget(block.html, block.title, block.height, block.openFrom),
        block: true,
      }).range(block.openFrom, block.closeTo),
    )
  }
  return { decorations: Decoration.set(out, true), revealed }
}

function computeMermaidBlockState(
  state: EditorState,
  focused: boolean,
  prevRevealed: readonly PreviewRange[],
): WidgetBlockFieldState {
  const blocks = findMermaidBlocksInDoc(state.doc)
  const out: Range<Decoration>[] = []
  const revealed: PreviewRange[] = []
  for (const block of blocks) {
    const wasRevealed = prevRevealed.some(r => r.from < block.closeTo && r.to > block.openFrom)
    const shouldReveal = wasRevealed
      ? selectionTouchesBlock(state, block.fromLine, block.toLine, false)
      : focused && selectionTouchesBlock(state, block.fromLine, block.toLine, true)
    if (shouldReveal) {
      revealed.push({ from: block.openFrom, to: block.closeTo })
      continue
    }
    out.push(
      Decoration.replace({
        widget: new MermaidBlockWidget(block.code, block.title, block.openFrom),
        block: true,
      }).range(block.openFrom, block.closeTo),
    )
  }
  return { decorations: Decoration.set(out, true), revealed }
}

export function buildWidgetBlocks(
  state: EditorState,
  focused = true,
  prevRevealed: readonly PreviewRange[] = [],
): DecorationSet {
  return computeWidgetBlockState(state, focused, prevRevealed).decorations
}

export function buildMermaidBlocks(
  state: EditorState,
  focused = true,
  prevRevealed: readonly PreviewRange[] = [],
): DecorationSet {
  return computeMermaidBlockState(state, focused, prevRevealed).decorations
}

export type DecorationKind = 'hide' | 'chip' | 'bullet' | 'checkbox' | 'table' | 'image' | 'math' | 'widget' | 'mermaid' | 'mark' | 'line'

export interface DecorationInfo {
  kind: DecorationKind
  from: number
  to: number
  /** CSS class for `mark` and `line`. */
  className?: string
  anchor?: Anchor
  label?: string
  latex?: string
  display?: boolean
  checked?: boolean
  alt?: string
  url?: string
}

/** Flat description of a decoration set, in document order. */
export function describeDecorations(set: DecorationSet): DecorationInfo[] {
  const infos: DecorationInfo[] = []
  for (const cursor = set.iter(); cursor.value !== null; cursor.next()) {
    const { value, from, to } = cursor
    const spec = value.spec as { class?: string; widget?: unknown }
    const widget = spec.widget
    if (widget instanceof AnchorChipWidget) infos.push({ kind: 'chip', from, to, anchor: widget.anchor, label: widget.label })
    else if (widget instanceof BulletWidget) infos.push({ kind: 'bullet', from, to })
    else if (widget instanceof TaskCheckboxWidget) infos.push({ kind: 'checkbox', from, to, checked: widget.checked })
    else if (widget instanceof TableWidget) infos.push({ kind: 'table', from, to })
    else if (widget instanceof ImageWidget) infos.push({ kind: 'image', from, to, alt: widget.alt, url: widget.src })
    else if (widget instanceof PluginImageWidget) infos.push({ kind: 'image', from, to, alt: widget.alt, url: widget.src })
    else if (widget instanceof MathWidget) infos.push({ kind: 'math', from, to, latex: widget.latex, display: widget.display })
    else if (widget instanceof WidgetBlockWidget) infos.push({ kind: 'widget', from, to, label: widget.title })
    else if (widget instanceof MermaidBlockWidget) infos.push({ kind: 'mermaid', from, to, label: widget.title })
    else if (from === to) infos.push({ kind: 'line', from, to, className: spec.class ?? '' })
    else if (spec.class !== undefined) infos.push({ kind: 'mark', from, to, className: spec.class })
    else infos.push({ kind: 'hide', from, to })
  }
  return infos
}

// ───────────────────────── view wiring ─────────────────────────

const tableBlockField = StateField.define<DecorationSet>({
  create(state) {
    return buildTableBlocks(state, syntaxTree(state), state.field(editorFocusedField, false) ?? false)
  },
  update(value, tr) {
    const focusChanged = tr.effects.some(e => e.is(setEditorFocused))
    if (tr.docChanged || tr.selection !== undefined || focusChanged || syntaxTree(tr.startState) !== syntaxTree(tr.state)) {
      return buildTableBlocks(tr.state, syntaxTree(tr.state), tr.state.field(editorFocusedField, false) ?? false)
    }
    return value
  },
  provide: field => EditorView.decorations.from(field),
})

const widgetBlockField = StateField.define<WidgetBlockFieldState>({
  create(state) {
    return computeWidgetBlockState(state, state.field(editorFocusedField, false) ?? false, [])
  },
  update(value, tr) {
    const focusChanged = tr.effects.some(e => e.is(setEditorFocused))
    if (tr.docChanged || tr.selection !== undefined || focusChanged) {
      if (!tr.docChanged && value.decorations.size === 0 && value.revealed.length === 0) return value
      const mappedRevealed = tr.docChanged
        ? value.revealed
            .map(r => ({
              from: tr.changes.mapPos(r.from, 1),
              to: tr.changes.mapPos(r.to, -1),
            }))
            .filter(r => r.from < r.to)
        : value.revealed
      return computeWidgetBlockState(tr.state, tr.state.field(editorFocusedField, false) ?? false, mappedRevealed)
    }
    return value
  },
  provide: field => EditorView.decorations.from(field, value => value.decorations),
})

const mermaidBlockField = StateField.define<WidgetBlockFieldState>({
  create(state) {
    return computeMermaidBlockState(state, state.field(editorFocusedField, false) ?? false, [])
  },
  update(value, tr) {
    const focusChanged = tr.effects.some(e => e.is(setEditorFocused))
    if (tr.docChanged || tr.selection !== undefined || focusChanged) {
      if (!tr.docChanged && value.decorations.size === 0 && value.revealed.length === 0) return value
      const mappedRevealed = tr.docChanged
        ? value.revealed
            .map(r => ({
              from: tr.changes.mapPos(r.from, 1),
              to: tr.changes.mapPos(r.to, -1),
            }))
            .filter(r => r.from < r.to)
        : value.revealed
      return computeMermaidBlockState(tr.state, tr.state.field(editorFocusedField, false) ?? false, mappedRevealed)
    }
    return value
  },
  provide: field => EditorView.decorations.from(field, value => value.decorations),
})

const livePreviewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet

    constructor(view: EditorView) {
      this.decorations = buildLivePreview(view.state, view.visibleRanges, syntaxTree(view.state), view.hasFocus)
    }

    update(update: ViewUpdate): void {
      if (update.focusChanged) {
        const focused = update.view.hasFocus
        queueMicrotask(() => {
          if (update.view.dom.isConnected) {
            update.view.dispatch({ effects: setEditorFocused.of(focused) })
          }
        })
      }
      if (
        update.docChanged ||
        update.selectionSet ||
        update.viewportChanged ||
        update.focusChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state) ||
        update.startState.facet(pluginImageWidgetsFacet) !== update.state.facet(pluginImageWidgetsFacet)
      ) {
        this.decorations = buildLivePreview(update.state, update.view.visibleRanges, syntaxTree(update.state), update.view.hasFocus)
      }
    }
  },
  { decorations: plugin => plugin.decorations },
)

/** Opens the anchor link the cursor is in (keyboard route to the chips, which are hidden on the cursor line). */
export function openAnchorAtCursor(view: EditorView): boolean {
  const { state } = view
  const head = state.selection.main.head
  for (let node: SyntaxNodeRef['node'] | null = syntaxTree(state).resolveInner(head, 0); node !== null; node = node.parent) {
    if (node.name !== 'Link') continue
    const urlNode = node.getChild('URL')
    if (urlNode === null) return false
    const anchor = parseAnchor(state.sliceDoc(urlNode.from, urlNode.to))
    if (anchor === undefined) return false
    const marks = node.getChildren('LinkMark')
    const first = marks[0]
    const second = marks[1]
    const label = first !== undefined && second !== undefined ? state.sliceDoc(first.to, second.from) : ''
    state.facet(anchorOpener)(anchor, label)
    return true
  }
  return false
}

export function livePreview(): Extension {
  return [editorFocusedField, tableBlockField, widgetBlockField, mermaidBlockField, livePreviewPlugin]
}
