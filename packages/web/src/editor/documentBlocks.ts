import type {
  PluginAnchorResolveOptions,
  PluginDocumentAnchor,
  PluginDocumentBlock,
  PluginDocumentRect,
  PluginSourceRange,
} from '@folio/plugin-sdk/web'
import { findInlineMathInRange } from './math.ts'

const CONTEXT_WINDOW = 48

export function normalizeDocText(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

function makeBlock(
  text: string,
  blockType: string,
  from: number,
  to: number,
  headingPath?: readonly string[],
): PluginDocumentBlock {
  const safeFrom = Math.max(0, Math.min(text.length, from))
  const safeTo = Math.max(safeFrom, Math.min(text.length, to))
  return {
    blockType,
    from: safeFrom,
    to: safeTo,
    exact: text.slice(safeFrom, safeTo),
    prefix: text.slice(Math.max(0, safeFrom - CONTEXT_WINDOW), safeFrom),
    suffix: text.slice(safeTo, Math.min(text.length, safeTo + CONTEXT_WINDOW)),
    ...(headingPath && headingPath.length > 0 ? { headingPath: [...headingPath] } : {}),
  }
}

interface LineInfo {
  readonly index: number
  readonly from: number
  readonly to: number
  readonly text: string
}

function splitLinesWithOffsets(text: string): LineInfo[] {
  const lines: LineInfo[] = []
  let pos = 0
  let index = 0
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos)
    if (nl < 0) {
      lines.push({ index, from: pos, to: text.length, text: text.slice(pos) })
      break
    }
    lines.push({ index, from: pos, to: nl, text: text.slice(pos, nl) })
    pos = nl + 1
    index += 1
  }
  return lines
}

function isStandaloneImageLine(trimmed: string): boolean {
  return /^!\[[^\]]*\]\((?:<[^>\n]+>|[^)\s]+)(?:\s+["'][^"\n]*["'])?\)$/.test(trimmed)
}

function isHrLine(trimmed: string): boolean {
  return /^([-*_])(?:\s*\1){2,}$/.test(trimmed)
}

function isTableSeparatorLine(trimmed: string): boolean {
  return /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/.test(trimmed)
}

function isListItemStart(line: string): boolean {
  return /^\s*(?:[-*+]|\d+[.)])\s+/.test(line)
}

function isFenceOpen(line: string): { marker: string; len: number } | null {
  const m = /^\s*(`{3,}|~{3,})/.exec(line)
  if (!m?.[1]) return null
  return { marker: m[1][0]!, len: m[1].length }
}

function isFenceClose(line: string, fence: { marker: string; len: number }): boolean {
  const trimmed = line.trim()
  if (trimmed.length < fence.len) return false
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== fence.marker) return false
  }
  return true
}

/**
 * Deterministic, fast Markdown block indexer shared between Edit (CodeMirror) and Preview (ReactMarkdown).
 * Uses canonical `\n`-normalized UTF-16 character offsets so source anchors match across both views
 * even with frontmatter, Chinese text, and emoji surrogate pairs.
 */
export function indexMarkdownBlocks(rawText: string): PluginDocumentBlock[] {
  const text = normalizeDocText(rawText)
  if (text.length === 0) return []
  const lines = splitLinesWithOffsets(text)
  const blocks: PluginDocumentBlock[] = []
  const headingStack: Array<{ level: number; text: string }> = []
  const currentHeadingPath = (): readonly string[] => headingStack.map(h => h.text)
  let i = 0

  // 1. YAML frontmatter at top of document
  if (lines[0]?.text === '---') {
    for (let j = 1; j < lines.length; j++) {
      if (lines[j]!.text === '---') {
        blocks.push(makeBlock(text, 'frontmatter', lines[0]!.from, lines[j]!.to))
        i = j + 1
        break
      }
    }
  }

  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.text.trim()
    if (trimmed === '') {
      i += 1
      continue
    }

    // 2. Fenced code block (``` or ~~~)
    const fence = isFenceOpen(line.text)
    if (fence !== null) {
      let j = i + 1
      while (j < lines.length && !isFenceClose(lines[j]!.text, fence)) j += 1
      const endLine = j < lines.length ? lines[j]! : lines[lines.length - 1]!
      blocks.push(makeBlock(text, 'code-block', line.from, endLine.to, currentHeadingPath()))
      i = j < lines.length ? j + 1 : lines.length
      continue
    }

    // 3. Multiline fenced display math block (`$$` ... `$$`)
    if (trimmed === '$$') {
      let closeIdx = -1
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j]!.text.trim() === '$$') {
          closeIdx = j
          break
        }
      }
      if (closeIdx > i + 1) {
        blocks.push(makeBlock(text, 'math-block', line.from, lines[closeIdx]!.to, currentHeadingPath()))
        i = closeIdx + 1
        continue
      }
    }

    // 4. Single-line display math (`$$...$$`)
    if (trimmed.startsWith('$$') && trimmed.endsWith('$$') && trimmed.length > 4) {
      const spans = findInlineMathInRange(line.text, line.from)
      if (spans.length === 1 && spans[0]!.display && spans[0]!.from === line.from + line.text.indexOf('$$')) {
        blocks.push(makeBlock(text, 'math-block', spans[0]!.from, spans[0]!.to, currentHeadingPath()))
        i += 1
        continue
      }
    }

    // 5. ATX heading (`# ...`)
    const headingMatch = /^\s*(#{1,6})(?:\s|$)/.exec(line.text)
    if (headingMatch !== null) {
      const level = headingMatch[1]!.length
      while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) {
        headingStack.pop()
      }
      const parentPath = currentHeadingPath()
      blocks.push(makeBlock(text, 'heading', line.from, line.to, parentPath))
      headingStack.push({ level, text: trimmed })
      i += 1
      continue
    }

    // 6. Horizontal rule
    if (isHrLine(trimmed)) {
      blocks.push(makeBlock(text, 'hr', line.from, line.to, currentHeadingPath()))
      i += 1
      continue
    }

    // 7. Standalone image line (`![alt](url)`)
    if (isStandaloneImageLine(trimmed)) {
      blocks.push(makeBlock(text, 'image', line.from, line.to, currentHeadingPath()))
      i += 1
      continue
    }

    // 8. GFM pipe table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!.text.trim())) {
      let j = i + 2
      while (j < lines.length && lines[j]!.text.trim() !== '' && lines[j]!.text.includes('|')) j += 1
      blocks.push(makeBlock(text, 'table', line.from, lines[j - 1]!.to, currentHeadingPath()))
      i = j
      continue
    }

    // 9. Blockquote (including callout)
    if (/^\s*>/.test(line.text)) {
      let j = i + 1
      while (j < lines.length && /^\s*>/.test(lines[j]!.text)) j += 1
      blocks.push(makeBlock(text, 'blockquote', line.from, lines[j - 1]!.to, currentHeadingPath()))
      i = j
      continue
    }

    // 10. List item (each item tracked individually so nested list items map cleanly)
    if (isListItemStart(line.text)) {
      const baseIndent = /^\s*/.exec(line.text)?.[0].length ?? 0
      let j = i + 1
      while (j < lines.length) {
        const nextLine = lines[j]!
        const nextTrim = nextLine.text.trim()
        if (nextTrim === '') break
        if (isListItemStart(nextLine.text)) break
        if (/^\s*(?:#{1,6}\s|>|```|~~~)/.test(nextLine.text)) break
        const nextIndent = /^\s*/.exec(nextLine.text)?.[0].length ?? 0
        if (nextIndent <= baseIndent) break
        j += 1
      }
      blocks.push(makeBlock(text, 'list-item', line.from, lines[j - 1]!.to, currentHeadingPath()))
      i = j
      continue
    }

    // 11. Paragraph (contiguous non-blank prose lines, also surfacing any embedded `$$...$$` display math)
    let j = i + 1
    while (j < lines.length) {
      const next = lines[j]!
      const nextTrim = next.text.trim()
      if (
        nextTrim === ''
        || nextTrim === '$$'
        || isFenceOpen(next.text) !== null
        || /^\s*#{1,6}(?:\s|$)/.test(next.text)
        || isHrLine(nextTrim)
        || isStandaloneImageLine(nextTrim)
        || /^\s*>/.test(next.text)
        || isListItemStart(next.text)
        || (nextTrim.startsWith('$$') && nextTrim.endsWith('$$') && nextTrim.length > 4)
        || (nextTrim.includes('|') && j + 1 < lines.length && isTableSeparatorLine(lines[j + 1]!.text.trim()))
      ) {
        break
      }
      j += 1
    }
    const paraFrom = line.from
    const paraTo = lines[j - 1]!.to
    const hp = currentHeadingPath()
    blocks.push(makeBlock(text, 'paragraph', paraFrom, paraTo, hp))
    for (let k = i; k < j; k++) {
      const spans = findInlineMathInRange(lines[k]!.text, lines[k]!.from)
      for (const sp of spans) {
        if (sp.display) blocks.push(makeBlock(text, 'math-block', sp.from, sp.to, hp))
      }
    }
    i = j
  }

  return blocks
}

// ───────────────────────── Anchor matching & disambiguation ─────────────────────────

function normalizeMathExact(exact: string): string {
  const trimmed = exact.trim()
  if (trimmed.startsWith('$$') && trimmed.endsWith('$$') && trimmed.length >= 4) {
    return trimmed.slice(2, -2).trim().replace(/\s+/g, ' ')
  }
  return trimmed.replace(/\s+/g, ' ')
}

function commonSuffixRatio(a: string, b: string): number {
  const sa = a.trimEnd()
  const sb = b.trimEnd()
  if (sa.length === 0 && sb.length === 0) return 1
  if (sa.length === 0 || sb.length === 0) return 0
  const maxLen = Math.min(sa.length, sb.length)
  let matched = 0
  while (matched < maxLen && sa[sa.length - 1 - matched] === sb[sb.length - 1 - matched]) {
    matched += 1
  }
  return matched / Math.max(1, Math.min(24, maxLen))
}

function commonPrefixRatio(a: string, b: string): number {
  const sa = a.trimStart()
  const sb = b.trimStart()
  if (sa.length === 0 && sb.length === 0) return 1
  if (sa.length === 0 || sb.length === 0) return 0
  const maxLen = Math.min(sa.length, sb.length)
  let matched = 0
  while (matched < maxLen && sa[matched] === sb[matched]) {
    matched += 1
  }
  return matched / Math.max(1, Math.min(24, maxLen))
}

function contextScore(block: PluginDocumentBlock, source: PluginDocumentAnchor['source']): {
  prefixSim: number
  suffixSim: number
  total: number
} {
  const prefixSim = Math.min(1, commonSuffixRatio(block.prefix, source.prefix))
  const suffixSim = Math.min(1, commonPrefixRatio(block.suffix, source.suffix))
  return { prefixSim, suffixSim, total: prefixSim + suffixSim }
}

function blockMatchesExact(block: PluginDocumentBlock, anchor: PluginDocumentAnchor): boolean {
  if (block.blockType !== anchor.blockType) return false
  if (block.exact === anchor.source.exact) return true
  if (anchor.blockType === 'math-block') {
    return normalizeMathExact(block.exact) === normalizeMathExact(anchor.source.exact)
  }
  return false
}

export type BlockMatchResult =
  | { readonly status: 'matched'; readonly block: PluginDocumentBlock }
  | { readonly status: 'ambiguous'; readonly candidates: readonly PluginDocumentBlock[] }
  | { readonly status: 'deleted' }

/**
 * 3-tier anchor resolution across live edits, external changes, duplicates, and deletions:
 * 1. Exact range match (using `liveRange` during active session or persisted `source.from..to`)
 * 2. Exact content match with prefix/suffix context disambiguation (never steals an unrelated duplicate)
 * 3. Slight prose edit fallback via live range or strong prefix+suffix sandwich
 */
function sameHeadingPath(a?: readonly string[], b?: readonly string[]): boolean {
  const la = a ?? []
  const lb = b ?? []
  if (la.length !== lb.length) return false
  for (let i = 0; i < la.length; i++) {
    if (la[i] !== lb[i]) return false
  }
  return true
}

function originalSectionStillExists(
  sourceHeadingPath: readonly string[] | undefined,
  blocks: readonly PluginDocumentBlock[],
): boolean {
  if (!sourceHeadingPath || sourceHeadingPath.length === 0) return false
  const leafHeading = sourceHeadingPath[sourceHeadingPath.length - 1]
  return blocks.some(b => b.blockType === 'heading' && b.exact.trim() === leafHeading)
}

function isRangeExcluded(block: PluginDocumentBlock, excluded: readonly PluginSourceRange[]): boolean {
  return excluded.some(ex => block.from === ex.from && block.to === ex.to)
}

/**
 * Unified anchor resolution shared by live rendering, post-save synchronization, and fresh reopen.
 *
 * Explicit deletion semantics (no threshold hacks):
 * - Once deleted in-session (`options.deletedInSession`), pre-existing untouched siblings (`excludedRanges`)
 *   can NEVER be claimed; auto-recovery requires transaction-proven restoration at the deleted site (`restoredRange`).
 * - Once saved as `orphaned: true`, reopen keeps the orphan state unless a genuinely non-excluded candidate
 *   appears at the original site (or via transaction restoration), never stealing pre-existing template siblings.
 * - Even on external deletion without `orphaned`, cross-section hijacking is rejected when the original
 *   section heading still exists in the document while the remaining block lives under a different heading.
 */
export function resolveAnchorInBlocks(
  anchor: PluginDocumentAnchor,
  blocks: readonly PluginDocumentBlock[],
  normalizedText: string,
  options?: PluginAnchorResolveOptions,
): BlockMatchResult {
  const src = anchor.source
  const live = options?.liveRange ?? null
  const hasSessionState = options?.deletedInSession !== undefined
  const inSessionDeleted = options?.deletedInSession === true
  const persistedOrphan = !hasSessionState && anchor.orphaned === true
  const isDeletedOrOrphaned = inSessionDeleted || persistedOrphan
  const restoredRange = options?.restoredRange ?? null
  const excludedRanges = options?.excludedRanges ?? anchor.orphanMeta?.excludedRanges ?? []
  const hasRichPrefix = src.prefix.trim().length >= 4
  const hasRichSuffix = src.suffix.trim().length >= 4
  const hasRichBothSides = hasRichPrefix && hasRichSuffix

  // 0. Explicit deletion / persisted orphan path (UNIFIED across runtime, save, and reopen)
  if (isDeletedOrOrphaned) {
    // 0a. Transaction-proven restoration at the tracked deleted site (e.g. Ctrl+Z Undo or re-typing in place)
    if (restoredRange !== null && restoredRange.from < restoredRange.to) {
      const restored = blocks.find(
        b => b.blockType === anchor.blockType && b.from === restoredRange.from && b.to === restoredRange.to,
      )
      if (restored && blockMatchesExact(restored, anchor) && !isRangeExcluded(restored, excludedRanges)) {
        return { status: 'matched', block: restored }
      }
    }

    // 0b. Active in-session deletion without transaction restoration: NEVER steal any other duplicate!
    if (inSessionDeleted) {
      return { status: 'deleted' }
    }

    // 0c. Fresh reopen of a persisted `orphaned: true` anchor (no live session yet):
    // Only auto-reattach if an external change (e.g. git checkout) genuinely restored a NON-excluded block
    // at the original site with matching section & context.
    const allExact = blocks.filter(b => blockMatchesExact(b, anchor))
    const nonExcluded = allExact.filter(b => !isRangeExcluded(b, excludedRanges))
    if (nonExcluded.length === 0) return { status: 'deleted' }

    const meta = anchor.orphanMeta
    if (meta !== undefined) {
      if (allExact.length <= meta.remainingCount) return { status: 'deleted' }
      const atDeletedSite = nonExcluded.filter(b => {
        if (src.headingPath && src.headingPath.length > 0 && !sameHeadingPath(b.headingPath, src.headingPath)) {
          return false
        }
        const cs = contextScore(b, src)
        const prefixOk = !hasRichPrefix || cs.prefixSim >= 0.55
        const suffixOk = !hasRichSuffix || cs.suffixSim >= 0.55
        return prefixOk && suffixOk && Math.abs(b.from - meta.deletedFrom) <= 4
      })
      if (atDeletedSite.length === 1) {
        return { status: 'matched', block: atDeletedSite[0]! }
      }
      return { status: 'deleted' }
    }

    // Backward-compatible fallback for older v2 `orphaned: true` files without `orphanMeta`
    const strictRestored = nonExcluded.filter(b => {
      if (src.headingPath && src.headingPath.length > 0 && !sameHeadingPath(b.headingPath, src.headingPath)) {
        return false
      }
      const cs = contextScore(b, src)
      return (
        b.from === src.from
        && b.to === src.to
        && (!hasRichPrefix || cs.prefixSim >= 0.6)
        && (!hasRichSuffix || cs.suffixSim >= 0.6)
      )
    })
    if (strictRestored.length === 1) {
      return { status: 'matched', block: strictRestored[0]! }
    }
    return { status: 'deleted' }
  }

  // 1. Exact offset check (active, non-deleted anchor):
  // - Live session mapped range (`live`) is authoritative (tracked via `changes.mapPos`).
  // - Persisted `src.from..src.to` only short-circuits if BOTH surrounding contexts (and section heading if recorded)
  //   are still intact, preventing a newly inserted identical formula at the old offset from stealing the anchor.
  if (live !== null && live.from >= 0 && live.to <= normalizedText.length && live.from < live.to) {
    const directLive = blocks.find(b => b.blockType === anchor.blockType && b.from === live.from && b.to === live.to)
    if (directLive && blockMatchesExact(directLive, anchor)) {
      return { status: 'matched', block: directLive }
    }
  }
  if (src.from >= 0 && src.to <= normalizedText.length && src.from < src.to) {
    const directSaved = blocks.find(b => b.blockType === anchor.blockType && b.from === src.from && b.to === src.to)
    if (directSaved && blockMatchesExact(directSaved, anchor)) {
      const cs = contextScore(directSaved, src)
      const prefixOk = !hasRichPrefix || cs.prefixSim >= 0.6
      const suffixOk = !hasRichSuffix || cs.suffixSim >= 0.6
      const headingOk =
        !src.headingPath
        || src.headingPath.length === 0
        || sameHeadingPath(directSaved.headingPath, src.headingPath)
        || !originalSectionStillExists(src.headingPath, blocks)
      if (prefixOk && suffixOk && headingOk) {
        return { status: 'matched', block: directSaved }
      }
    }
  }

  // 2. Find all exact-content candidates of the same blockType
  const exactCandidates = blocks.filter(b => blockMatchesExact(b, anchor))

  if (exactCandidates.length === 1) {
    const only = exactCandidates[0]!
    const cs = contextScore(only, src)
    if (live !== null && only.from === live.from && only.to === live.to) {
      return { status: 'matched', block: only }
    }
    // Cross-section guard (even on external same-template deletion):
    // If original heading (e.g. `# 例题一`) still exists while sole remaining block lives under a different heading (`# 例题二`), refuse hijacking!
    if (
      src.headingPath
      && src.headingPath.length > 0
      && !sameHeadingPath(only.headingPath, src.headingPath)
      && originalSectionStillExists(src.headingPath, blocks)
    ) {
      return { status: 'deleted' }
    }
    // Defense-in-depth when saved anchor had rich context on BOTH sides and NEITHER side matches the remaining block
    if (hasRichBothSides && Math.max(cs.prefixSim, cs.suffixSim) < 0.25) {
      return { status: 'deleted' }
    }
    return { status: 'matched', block: only }
  }

  if (exactCandidates.length >= 2) {
    const scored = exactCandidates
      .map(block => {
        const cs = contextScore(block, src)
        const atLive = live !== null && block.from === live.from && block.to === live.to
        const headingBonus =
          src.headingPath && src.headingPath.length > 0 && sameHeadingPath(block.headingPath, src.headingPath)
            ? 0.4
            : 0
        const dist = Math.abs(block.from - (live !== null ? live.from : src.from))
        return { block, ...cs, score: cs.total + headingBonus, atLive, dist }
      })
      .sort((a, b) => {
        if (a.atLive !== b.atLive) return a.atLive ? -1 : 1
        if (Math.abs(b.score - a.score) > 0.05) return b.score - a.score
        return a.dist - b.dist
      })

    const top = scored[0]!
    const second = scored[1]!

    if (top.atLive && top.total >= 0.35) {
      return { status: 'matched', block: top.block }
    }
    if (top.score >= 0.55 && top.score - second.score >= 0.22) {
      return { status: 'matched', block: top.block }
    }
    if (hasRichBothSides && top.total < 0.25) {
      return { status: 'deleted' }
    }
    return { status: 'ambiguous', candidates: scored.map(s => s.block) }
  }

  // 3. No exact content match: allow edited prose blocks (`heading`, `paragraph`, `list-item`, `blockquote`, `code-block`)
  if (anchor.blockType !== 'math-block' && anchor.blockType !== 'image') {
    if (live !== null && live.from < live.to) {
      const overlapping = blocks.find(
        b => b.blockType === anchor.blockType && b.from <= live.from && b.to >= live.to,
      ) ?? blocks.find(
        b => b.blockType === anchor.blockType && Math.min(b.to, live.to) > Math.max(b.from, live.from),
      )
      if (overlapping) {
        return { status: 'matched', block: overlapping }
      }
    }
    // Sandwich match when prose was edited externally but surrounding prefix+suffix are intact
    const hasBothCtx = src.prefix.trim().length >= 6 && src.suffix.trim().length >= 6
    if (hasBothCtx) {
      const sandwiched = blocks.filter(b => {
        if (b.blockType !== anchor.blockType) return false
        const cs = contextScore(b, src)
        return cs.prefixSim >= 0.7 && cs.suffixSim >= 0.7
      })
      if (sandwiched.length === 1) {
        return { status: 'matched', block: sandwiched[0]! }
      }
    }
  }

  return { status: 'deleted' }
}

// ───────────────────────── Tight DOM bounding-box helpers ─────────────────────────

export function toDocRect(r: { left: number; top: number; width: number; height: number }): PluginDocumentRect {
  return {
    x: r.left,
    y: r.top,
    width: Math.max(1, r.width),
    height: Math.max(1, r.height),
  }
}

/**
 * Measures the visible tight content rect of a rendered KaTeX formula (independent of full-width `.katex-display` box),
 * image (`<img>`), or general block element.
 */
export function measureTightElementRects(
  el: Element,
  blockType: string,
): { readonly rect: PluginDocumentRect; readonly contentRect: PluginDocumentRect } | null {
  const outer = el.getBoundingClientRect()
  if (outer.width <= 0 && outer.height <= 0) return null
  const outerRect = toDocRect(outer)

  if (blockType === 'math-block') {
    const katexHtml = el.matches('.katex-html') ? el : el.querySelector('.katex-html')
    if (katexHtml !== null && typeof document !== 'undefined') {
      try {
        const range = document.createRange()
        range.selectNodeContents(katexHtml)
        const rr = range.getBoundingClientRect()
        if (rr.width > 1 && rr.height > 1) {
          return { rect: outerRect, contentRect: toDocRect(rr) }
        }
      } catch {
        // fall through to element bounds
      }
    }
    const katexEl = el.matches('.katex') ? el : el.querySelector('.katex')
    if (katexEl !== null) {
      const kr = katexEl.getBoundingClientRect()
      if (kr.width > 1 && kr.height > 1) {
        return { rect: outerRect, contentRect: toDocRect(kr) }
      }
    }
    return { rect: outerRect, contentRect: outerRect }
  }

  if (blockType === 'image') {
    const img = el.matches('img, .folio-hw-block') ? el : el.querySelector('img, .folio-hw-block')
    if (img !== null) {
      const ir = img.getBoundingClientRect()
      if (ir.width > 1 && ir.height > 1) {
        return { rect: outerRect, contentRect: toDocRect(ir) }
      }
    }
  }

  return { rect: outerRect, contentRect: outerRect }
}
