import type { EditorView, ViewUpdate } from '@codemirror/view'
import type {
  PluginAnchorResolveOptions,
  PluginDocumentAnchor,
  PluginDocumentBlock,
  PluginDocumentChange,
  PluginDocumentHit,
  PluginDocumentRect,
  PluginEditorAnchorService,
  PluginResolvedAnchor,
  PluginSourceRange,
} from '@folio/plugin-sdk/web'
import {
  indexMarkdownBlocks,
  measureTightElementRects,
  normalizeDocText,
  resolveAnchorInBlocks,
  toDocRect,
} from './documentBlocks.ts'
import { externalChange } from './extensions.ts'

export function viewUpdateToDocumentChange(docPath: string, update: ViewUpdate): PluginDocumentChange {
  const changes: Array<{ fromA: number; toA: number; fromB: number; toB: number }> = []
  update.changes.iterChanges((fromA, toA, fromB, toB) => {
    changes.push({ fromA, toA, fromB, toB })
  })
  const isExternal = update.transactions.some(tr => tr.annotation(externalChange) === true)
  const isUndo = update.transactions.some(tr => tr.isUserEvent('undo'))
  const isRedo = update.transactions.some(tr => tr.isUserEvent('redo'))
  const doc = update.state.doc
  return {
    docPath,
    isExternal,
    isUndo,
    isRedo,
    mapPos: (pos, assoc) => update.changes.mapPos(Math.max(0, Math.min(update.startState.doc.length, pos)), assoc),
    changes,
    docLength: doc.length,
    getSlice: (from, to) => {
      const a = Math.max(0, Math.min(doc.length, from))
      const b = Math.max(a, Math.min(doc.length, to))
      return doc.sliceString(a, b)
    },
  }
}

function unionRects(rects: readonly PluginDocumentRect[]): PluginDocumentRect | null {
  if (rects.length === 0) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const r of rects) {
    if (r.x < minX) minX = r.x
    if (r.y < minY) minY = r.y
    if (r.x + r.width > maxX) maxX = r.x + r.width
    if (r.y + r.height > maxY) maxY = r.y + r.height
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null
  return {
    x: minX,
    y: minY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  }
}

function getLineDom(view: EditorView, pos: number): HTMLElement | null {
  try {
    const safePos = Math.max(0, Math.min(view.state.doc.length, pos))
    const domPos = view.domAtPos(safePos)
    let node: Node | null = domPos.node
    if (node.nodeType === 3) node = node.parentElement
    if (node instanceof Element) {
      const line = node.closest('.cm-line')
      if (line instanceof HTMLElement) return line
    }
  } catch {
    // CodeMirror may throw if pos is outside rendered DOM
  }
  return null
}

function measureCodeMirrorBlock(
  view: EditorView,
  block: PluginDocumentBlock,
): { readonly rect: PluginDocumentRect; readonly contentRect: PluginDocumentRect; readonly sourceMode?: boolean } | null {
  const doc = view.state.doc
  if (block.from > doc.length) return null
  const clampedFrom = Math.max(0, Math.min(doc.length, block.from))
  const clampedEnd = Math.max(clampedFrom, Math.min(doc.length, Math.max(block.from, block.to - 1)))
  const startLine = doc.lineAt(clampedFrom)
  const endLine = doc.lineAt(clampedEnd)

  // Check if block lies completely outside CodeMirror's rendered viewport
  if (endLine.to < view.viewport.from || startLine.from > view.viewport.to) {
    return null
  }

  const lineEls: HTMLElement[] = []
  const seenLines = new Set<HTMLElement>()
  const firstVisible = doc.lineAt(Math.max(startLine.from, view.viewport.from)).number
  const lastVisible = doc.lineAt(Math.min(endLine.to, view.viewport.to)).number
  for (let n = firstVisible; n <= lastVisible; n++) {
    const el = getLineDom(view, doc.line(n).from)
    if (el !== null && !seenLines.has(el)) {
      seenLines.add(el)
      lineEls.push(el)
    }
  }

  if (block.blockType === 'math-block') {
    // Prefer tight KaTeX glyph rect over the full-width display wrapper
    const mathCandidates: Element[] = []
    for (const lineEl of lineEls) {
      for (const m of lineEl.querySelectorAll('.cm-math-display, .cm-math')) {
        mathCandidates.push(m)
      }
    }
    if (mathCandidates.length > 0) {
      let chosen = mathCandidates
      if (mathCandidates.length > 1 && startLine.number === endLine.number) {
        let best: Element | null = null
        let bestDist = Infinity
        for (const m of mathCandidates) {
          try {
            const p = view.posAtDOM(m)
            const d = Math.abs(p - clampedFrom)
            if (d < bestDist) {
              bestDist = d
              best = m
            }
          } catch {
            // ignore
          }
        }
        if (best !== null) chosen = [best]
      }
      const outerList: PluginDocumentRect[] = []
      const contentList: PluginDocumentRect[] = []
      for (const el of chosen) {
        const measured = measureTightElementRects(el, 'math-block')
        if (measured !== null) {
          outerList.push(measured.rect)
          contentList.push(measured.contentRect)
        }
      }
      const uOuter = unionRects(outerList)
      const uContent = unionRects(contentList)
      if (uOuter !== null && uContent !== null) {
        return { rect: uOuter, contentRect: uContent, sourceMode: false }
      }
    }
    // Caret is temporarily editing raw `$$...$$` source: preserve calm position via line/coords rect
    const lineRects = lineEls
      .map(el => el.getBoundingClientRect())
      .filter(r => r.width > 0 || r.height > 0)
      .map(toDocRect)
    const uLines = unionRects(lineRects)
    if (uLines !== null) {
      const cFrom = view.coordsAtPos(clampedFrom)
      const cTo = view.coordsAtPos(Math.min(doc.length, block.to))
      if (cFrom !== null && cTo !== null && Math.abs(cFrom.top - cTo.top) < 8 && cTo.right > cFrom.left) {
        const textRect: PluginDocumentRect = {
          x: cFrom.left,
          y: Math.min(cFrom.top, cTo.top),
          width: Math.max(12, cTo.right - cFrom.left),
          height: Math.max(12, Math.max(cFrom.bottom, cTo.bottom) - Math.min(cFrom.top, cTo.top)),
        }
        return { rect: uLines, contentRect: textRect, sourceMode: true }
      }
      return { rect: uLines, contentRect: uLines, sourceMode: true }
    }
    return null
  }

  if (block.blockType === 'image') {
    for (const lineEl of lineEls) {
      const media = lineEl.querySelector('.folio-hw-block, img, .cm-lp-image-wrap, .cm-lp-plugin-image-wrap')
      if (media !== null) {
        const measured = measureTightElementRects(media, 'image')
        if (measured !== null) return measured
      }
    }
  }

  if (block.blockType === 'table') {
    for (const lineEl of lineEls) {
      const tbl = lineEl.querySelector('.cm-lp-table-wrap, table')
      if (tbl !== null) {
        const measured = measureTightElementRects(tbl, 'table')
        if (measured !== null) return measured
      }
    }
  }

  const lineRects = lineEls
    .map(el => el.getBoundingClientRect())
    .filter(r => r.width > 0 || r.height > 0)
    .map(toDocRect)
  const uLines = unionRects(lineRects)
  if (uLines === null) return null

  // For multi-line blocks that extend partially beyond viewport, refine vertical span via lineBlockAt
  if (firstVisible > startLine.number || lastVisible < endLine.number) {
    try {
      const topBlock = view.lineBlockAt(startLine.from)
      const botBlock = view.lineBlockAt(endLine.from)
      const docTop = view.documentTop
      const fullTop = docTop + topBlock.top
      const fullBot = docTop + botBlock.bottom
      const refined: PluginDocumentRect = {
        x: uLines.x,
        y: fullTop,
        width: uLines.width,
        height: Math.max(1, fullBot - fullTop),
      }
      return { rect: refined, contentRect: refined }
    } catch {
      // fall back to visible lines union
    }
  }

  return { rect: uLines, contentRect: uLines }
}

/**
 * Generic document anchor service backed by a live CodeMirror 6 `EditorView`.
 * Caches parsed blocks by immutable `view.state.doc` reference so pointer events never re-parse.
 */
export function createCodeMirrorAnchorService(options: {
  readonly getView: () => EditorView | null
  readonly subscribeLayoutChange: (listener: () => void) => () => void
  readonly subscribeDocumentChange: (listener: (change: PluginDocumentChange) => void) => () => void
}): PluginEditorAnchorService {
  let cachedDoc: unknown = null
  let cachedText = ''
  let cachedBlocks: readonly PluginDocumentBlock[] = []

  const getCached = (): { view: EditorView | null; text: string; blocks: readonly PluginDocumentBlock[] } => {
    const view = options.getView()
    if (view === null) return { view: null, text: '', blocks: [] }
    if (view.state.doc !== cachedDoc) {
      cachedDoc = view.state.doc
      cachedText = view.state.doc.toString()
      cachedBlocks = indexMarkdownBlocks(cachedText)
    }
    return { view, text: cachedText, blocks: cachedBlocks }
  }

  const getBlocks = (): readonly PluginDocumentBlock[] => getCached().blocks

  const getVisibleBlocks = (): readonly PluginDocumentHit[] => {
    const { view, blocks } = getCached()
    if (view === null) return []
    const vpFrom = view.viewport.from
    const vpTo = view.viewport.to
    const hits: PluginDocumentHit[] = []
    for (const block of blocks) {
      if (block.blockType === 'frontmatter') continue
      if (block.to < vpFrom || block.from > vpTo) continue
      const measured = measureCodeMirrorBlock(view, block)
      if (measured !== null) {
        hits.push({ block, rect: measured.rect, contentRect: measured.contentRect })
      }
    }
    return hits
  }

  const hitTest = (point: { readonly x: number; readonly y: number }): PluginDocumentHit | null => {
    const visible = getVisibleBlocks()
    // Prefer specific inline/embedded blocks (math-block, image) over enclosing paragraph
    let best: PluginDocumentHit | null = null
    for (const hit of visible) {
      const r = hit.contentRect
      if (point.x >= r.x && point.x <= r.x + r.width && point.y >= r.y && point.y <= r.y + r.height) {
        if (best === null || hit.block.blockType === 'math-block' || hit.block.blockType === 'image') {
          best = hit
        }
      }
    }
    return best
  }

  const getBlockAt = (position: number): PluginDocumentBlock | null => {
    const blocks = getBlocks()
    let best: PluginDocumentBlock | null = null
    for (const block of blocks) {
      if (position >= block.from && position <= block.to) {
        if (best === null || block.to - block.from < best.to - best.from) {
          best = block
        }
      }
    }
    return best
  }

  const capture = (range: PluginSourceRange, preferredBlockType?: string): PluginDocumentAnchor | null => {
    const blocks = getBlocks()
    const match = blocks.find(
      b =>
        b.from === range.from
        && b.to === range.to
        && (preferredBlockType === undefined || b.blockType === preferredBlockType),
    ) ?? blocks.find(
      b =>
        b.from <= range.from
        && b.to >= range.to
        && (preferredBlockType === undefined || b.blockType === preferredBlockType),
    ) ?? getBlockAt(range.from)
    if (match === null || match === undefined) return null
    return {
      blockType: match.blockType,
      source: {
        from: match.from,
        to: match.to,
        exact: match.exact,
        prefix: match.prefix,
        suffix: match.suffix,
        ...(match.headingPath && match.headingPath.length > 0 ? { headingPath: match.headingPath } : {}),
      },
    }
  }

  const resolve = (
    anchor: PluginDocumentAnchor,
    resolveOpts?: PluginAnchorResolveOptions,
  ): PluginResolvedAnchor => {
    const { view, text, blocks } = getCached()
    if (view === null) return { status: 'deleted' }
    const matched = resolveAnchorInBlocks(anchor, blocks, text, resolveOpts)
    if (matched.status === 'deleted') return { status: 'deleted' }
    if (matched.status === 'ambiguous') return { status: 'ambiguous', candidates: matched.candidates }
    const measured = measureCodeMirrorBlock(view, matched.block)
    if (measured === null) return { status: 'not_rendered', block: matched.block }
    return {
      status: 'resolved',
      block: matched.block,
      rect: measured.rect,
      contentRect: measured.contentRect,
      ...(measured.sourceMode === undefined ? {} : { sourceMode: measured.sourceMode }),
    }
  }

  const getRects = (range: PluginSourceRange): readonly PluginDocumentRect[] => {
    const { view } = getCached()
    if (view === null) return []
    const doc = view.state.doc
    const from = Math.max(0, Math.min(doc.length, range.from))
    const to = Math.max(from, Math.min(doc.length, range.to))
    if (to < view.viewport.from || from > view.viewport.to) return []
    const startLine = doc.lineAt(Math.max(from, view.viewport.from)).number
    const endLine = doc.lineAt(Math.min(Math.max(from, to - 1), view.viewport.to)).number
    const rects: PluginDocumentRect[] = []
    for (let n = startLine; n <= endLine; n++) {
      const line = doc.line(n)
      const segFrom = Math.max(from, line.from)
      const segTo = Math.min(to, line.to)
      const a = view.coordsAtPos(segFrom)
      const b = view.coordsAtPos(segTo)
      if (a !== null && b !== null) {
        const left = Math.min(a.left, b.left)
        const right = Math.max(a.right, b.right)
        const top = Math.min(a.top, b.top)
        const bottom = Math.max(a.bottom, b.bottom)
        rects.push({ x: left, y: top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) })
      }
    }
    return rects
  }

  return {
    getBlocks,
    getVisibleBlocks,
    hitTest,
    capture,
    resolve,
    getRects,
    getBlockAt,
    onLayoutChange: options.subscribeLayoutChange,
    onDocumentChange: options.subscribeDocumentChange,
  }
}

// ───────────────────────── Preview (ReactMarkdown) Anchor Service ─────────────────────────

interface PreviewTaggedEl {
  readonly el: Element
  readonly from: number
  readonly to: number
  readonly isMath: boolean
  readonly isImage: boolean
}

interface PreviewTaggedIndex {
  readonly list: readonly PreviewTaggedEl[]
  readonly exactByRange: ReadonlyMap<string, readonly PreviewTaggedEl[]>
}

function collectPreviewTaggedIndex(paperEl: HTMLElement): PreviewTaggedIndex {
  const nodes = paperEl.querySelectorAll('[data-folio-src-from][data-folio-src-to]')
  const list: PreviewTaggedEl[] = []
  const exactByRange = new Map<string, PreviewTaggedEl[]>()
  for (const el of nodes) {
    const from = Number(el.getAttribute('data-folio-src-from'))
    const to = Number(el.getAttribute('data-folio-src-to'))
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue
    const item: PreviewTaggedEl = {
      el,
      from,
      to,
      isMath: el.getAttribute('role') === 'math' || el.hasAttribute('data-math') || el.classList.contains('cm-math'),
      isImage: el.tagName === 'IMG',
    }
    list.push(item)
    const key = `${from}:${to}`
    const bucket = exactByRange.get(key)
    if (bucket !== undefined) bucket.push(item)
    else exactByRange.set(key, [item])
  }
  return { list, exactByRange }
}

function matchPreviewElement(
  index: PreviewTaggedIndex,
  block: PluginDocumentBlock,
): Element | null {
  const wantMath = block.blockType === 'math-block'
  const wantImg = block.blockType === 'image'

  // 1. O(1) exact range match with type preference
  let exactAny: Element | null = null
  const exactBucket = index.exactByRange.get(`${block.from}:${block.to}`)
  if (exactBucket !== undefined) {
    for (const item of exactBucket) {
      if ((wantMath && item.isMath) || (wantImg && item.isImage)) return item.el
      if (!wantMath && !wantImg && !item.isMath && !item.isImage) return item.el
      if (exactAny === null) exactAny = item.el
    }
  }
  if (exactAny !== null) {
    if (wantMath) {
      const inner = exactAny.querySelector('[role="math"], .cm-math, .katex-html')
      if (inner !== null) return inner
    }
    if (wantImg) {
      const inner = exactAny.querySelector('img')
      if (inner !== null) return inner
    }
    return exactAny
  }

  // 2. Closest overlapping element (handles slight whitespace/fence offset differences in remark)
  let best: PreviewTaggedEl | null = null
  let bestScore = Infinity
  for (const item of index.list) {
    const overlap = Math.min(item.to, block.to) - Math.max(item.from, block.from)
    if (overlap <= 0) continue
    if (wantMath && !item.isMath && item.el.querySelector('[role="math"], .cm-math') === null) continue
    if (wantImg && !item.isImage && item.el.querySelector('img') === null) continue
    const typePenalty =
      (wantMath && item.isMath) || (wantImg && item.isImage) || (!wantMath && !wantImg && !item.isMath && !item.isImage)
        ? 0
        : 1000
    const dist = Math.abs(item.from - block.from) + Math.abs(item.to - block.to) + typePenalty
    if (dist < bestScore) {
      bestScore = dist
      best = item
    }
  }
  if (best === null) return null
  if (wantMath && !best.isMath) {
    return best.el.querySelector('[role="math"], .cm-math') ?? best.el
  }
  if (wantImg && !best.isImage) {
    return best.el.querySelector('img') ?? best.el
  }
  return best.el
}

/**
 * Generic document anchor service backed by rendered `MarkdownPreview` DOM with source offset tags.
 * Caches parsed blocks and DOM tag index until document text or layout changes so frame renders & erasing
 * never repeat `querySelectorAll` per group.
 */
export function createPreviewAnchorService(options: {
  readonly getText: () => string
  readonly getPaperEl: () => HTMLElement | null
  readonly subscribeLayoutChange: (listener: () => void) => () => void
}): PluginEditorAnchorService {
  let cachedRaw: string | null = null
  let cachedNorm = ''
  let cachedBlocks: readonly PluginDocumentBlock[] = []
  let cachedTaggedPaper: HTMLElement | null = null
  let cachedTaggedIndex: PreviewTaggedIndex | null = null

  const invalidateTaggedIndex = (): void => {
    cachedTaggedIndex = null
  }

  const getCached = (): { text: string; blocks: readonly PluginDocumentBlock[]; paperEl: HTMLElement | null } => {
    const raw = options.getText()
    if (raw !== cachedRaw) {
      cachedRaw = raw
      cachedNorm = normalizeDocText(raw)
      cachedBlocks = indexMarkdownBlocks(cachedNorm)
      cachedTaggedIndex = null
    }
    return { text: cachedNorm, blocks: cachedBlocks, paperEl: options.getPaperEl() }
  }

  const getTaggedIndex = (paperEl: HTMLElement): PreviewTaggedIndex => {
    if (
      cachedTaggedIndex !== null
      && cachedTaggedPaper === paperEl
      && (cachedTaggedIndex.list.length === 0 || cachedTaggedIndex.list[0]!.el.isConnected)
    ) {
      return cachedTaggedIndex
    }
    cachedTaggedPaper = paperEl
    cachedTaggedIndex = collectPreviewTaggedIndex(paperEl)
    return cachedTaggedIndex
  }

  const getBlocks = (): readonly PluginDocumentBlock[] => getCached().blocks

  const getVisibleBlocks = (): readonly PluginDocumentHit[] => {
    const { blocks, paperEl } = getCached()
    if (paperEl === null) return []
    const tagged = getTaggedIndex(paperEl)
    const viewportH = typeof window !== 'undefined' ? window.innerHeight : 1200
    const hits: PluginDocumentHit[] = []
    for (const block of blocks) {
      if (block.blockType === 'frontmatter') continue
      const el = matchPreviewElement(tagged, block)
      if (el === null) continue
      // Skip elements far outside the visible viewport before creating KaTeX Range measurements
      const quickRect = el.getBoundingClientRect()
      if ((quickRect.width <= 0 && quickRect.height <= 0) || quickRect.bottom < -160 || quickRect.top > viewportH + 160) {
        continue
      }
      const measured = measureTightElementRects(el, block.blockType)
      if (measured !== null) {
        hits.push({ block, rect: measured.rect, contentRect: measured.contentRect })
      }
    }
    return hits
  }

  const hitTest = (point: { readonly x: number; readonly y: number }): PluginDocumentHit | null => {
    const visible = getVisibleBlocks()
    let best: PluginDocumentHit | null = null
    for (const hit of visible) {
      const r = hit.contentRect
      if (point.x >= r.x && point.x <= r.x + r.width && point.y >= r.y && point.y <= r.y + r.height) {
        if (best === null || hit.block.blockType === 'math-block' || hit.block.blockType === 'image') {
          best = hit
        }
      }
    }
    return best
  }

  const getBlockAt = (position: number): PluginDocumentBlock | null => {
    const blocks = getBlocks()
    let best: PluginDocumentBlock | null = null
    for (const block of blocks) {
      if (position >= block.from && position <= block.to) {
        if (best === null || block.to - block.from < best.to - best.from) {
          best = block
        }
      }
    }
    return best
  }

  const capture = (range: PluginSourceRange, preferredBlockType?: string): PluginDocumentAnchor | null => {
    const blocks = getBlocks()
    const match = blocks.find(
      b =>
        b.from === range.from
        && b.to === range.to
        && (preferredBlockType === undefined || b.blockType === preferredBlockType),
    ) ?? blocks.find(
      b =>
        b.from <= range.from
        && b.to >= range.to
        && (preferredBlockType === undefined || b.blockType === preferredBlockType),
    ) ?? getBlockAt(range.from)
    if (match === null || match === undefined) return null
    return {
      blockType: match.blockType,
      source: {
        from: match.from,
        to: match.to,
        exact: match.exact,
        prefix: match.prefix,
        suffix: match.suffix,
        ...(match.headingPath && match.headingPath.length > 0 ? { headingPath: match.headingPath } : {}),
      },
    }
  }

  const resolve = (
    anchor: PluginDocumentAnchor,
    resolveOpts?: PluginAnchorResolveOptions,
  ): PluginResolvedAnchor => {
    const { text, blocks, paperEl } = getCached()
    if (paperEl === null) return { status: 'deleted' }
    const matched = resolveAnchorInBlocks(anchor, blocks, text, resolveOpts)
    if (matched.status === 'deleted') return { status: 'deleted' }
    if (matched.status === 'ambiguous') return { status: 'ambiguous', candidates: matched.candidates }
    const tagged = getTaggedIndex(paperEl)
    const el = matchPreviewElement(tagged, matched.block)
    if (el === null) return { status: 'not_rendered', block: matched.block }
    const measured = measureTightElementRects(el, matched.block.blockType)
    if (measured === null) return { status: 'not_rendered', block: matched.block }
    return {
      status: 'resolved',
      block: matched.block,
      rect: measured.rect,
      contentRect: measured.contentRect,
    }
  }

  const getRects = (range: PluginSourceRange): readonly PluginDocumentRect[] => {
    const { blocks, paperEl } = getCached()
    if (paperEl === null) return []
    const tagged = getTaggedIndex(paperEl)
    const block = blocks.find(b => b.from <= range.from && b.to >= range.to) ?? getBlockAt(range.from)
    if (block === null) return []
    const el = matchPreviewElement(tagged, block)
    if (el === null) return []
    const measured = measureTightElementRects(el, block.blockType)
    return measured === null ? [] : [measured.contentRect]
  }

  return {
    getBlocks,
    getVisibleBlocks,
    hitTest,
    capture,
    resolve,
    getRects,
    getBlockAt,
    onLayoutChange: listener =>
      options.subscribeLayoutChange(() => {
        invalidateTaggedIndex()
        listener()
      }),
    onDocumentChange: () => () => undefined,
  }
}
