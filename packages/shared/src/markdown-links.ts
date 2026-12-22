import { parseAnchor } from './anchor.ts'
import type { Anchor } from './anchor.ts'

/**
 * AST-aware Markdown link scanner for Folio citation indexing (N3 / T10).
 *
 * Strictly ignores:
 *  - Fenced code blocks (` ``` ` / `~~~`)
 *  - Indented code blocks (4 spaces / tab after blank line)
 *  - Inline code spans (single or multi-backtick)
 *  - HTML comments (`<!-- ... -->`)
 *  - Backslash-escaped brackets (`\[...](...)`)
 *
 * Recognizes:
 *  - Inline links `[label](folio://m/...)` and `[label](../notes/foo.md#Heading)`
 *  - Reference-style links `[label][ref]` / `[label][]` / `[label]` matched against `[ref]: url`
 *  - Duplicate occurrences at exact UTF-16 half-open `[from, to)` offsets and 1-based line numbers
 */

export interface ScannedMarkdownLink {
  readonly kind: 'anchor' | 'relative_doc'
  readonly label: string
  readonly url: string
  readonly raw: string
  readonly from: number
  readonly to: number
  readonly line: number
  readonly heading?: string
  readonly anchor?: Anchor
  readonly relTarget?: string
  readonly docFragment?: string
}

interface MaskRange {
  from: number
  to: number
}

function lineStartsOf(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

function lineOfOffset(starts: readonly number[], offset: number): number {
  let lo = 0
  let hi = starts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if ((starts[mid] ?? 0) <= offset) lo = mid + 1
    else hi = mid - 1
  }
  return hi + 1
}

function buildMaskedText(text: string): { masked: string; definitions: Map<string, string>; defRanges: MaskRange[] } {
  const chars = text.split('')
  const maskSlice = (from: number, to: number): void => {
    for (let i = Math.max(0, from); i < Math.min(text.length, to); i++) {
      if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' '
    }
  }

  // 1. Mask fenced code blocks and indented code blocks line by line.
  let offset = 0
  let activeFence: { char: string; len: number } | null = null
  let prevBlank = true
  const lines = text.split(/(?<=\n)/)
  const definitions = new Map<string, string>()
  const defRanges: MaskRange[] = []

  for (const rawLine of lines) {
    const lineStart = offset
    const lineEnd = offset + rawLine.length
    offset = lineEnd
    const stripped = rawLine.replace(/\r?\n$/, '')

    if (activeFence !== null) {
      maskSlice(lineStart, lineEnd)
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(stripped)
      if (closeMatch && closeMatch[1]![0] === activeFence.char && closeMatch[1]!.length >= activeFence.len) {
        activeFence = null
      }
      prevBlank = false
      continue
    }

    const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(stripped)
    if (openMatch) {
      activeFence = { char: openMatch[1]![0]!, len: openMatch[1]!.length }
      maskSlice(lineStart, lineEnd)
      prevBlank = false
      continue
    }

    if (stripped.trim() === '') {
      prevBlank = true
      continue
    }

    if (prevBlank && /^(?: {4}|\t)/.test(stripped)) {
      maskSlice(lineStart, lineEnd)
      // Stay in indented code mode across consecutive indented lines
      prevBlank = true
      continue
    }

    // Collect reference-style link definitions `[ref]: url` outside code blocks.
    const defMatch = /^ {0,3}\[([^\]]+)\]:[ \t]*(?:<([^>]+)>|(\S+))(?:[ \t]+["'(].*["')])?[ \t]*$/.exec(stripped)
    if (defMatch) {
      const key = defMatch[1]!.trim().toLowerCase().replace(/\s+/g, ' ')
      const target = (defMatch[2] ?? defMatch[3] ?? '').trim()
      if (key !== '' && target !== '' && !definitions.has(key)) {
        definitions.set(key, target)
      }
      defRanges.push({ from: lineStart, to: lineEnd })
      maskSlice(lineStart, lineEnd)
      prevBlank = false
      continue
    }

    prevBlank = false
  }

  // 2. Mask inline code spans (supporting N-backtick delimiters) before HTML comments
  //    so literal `<!--` inside inline code does not mask subsequent links.
  let idx = 0
  while (idx < chars.length) {
    if (chars[idx] === '`') {
      let tickLen = 0
      while (idx + tickLen < chars.length && chars[idx + tickLen] === '`') tickLen++
      let search = idx + tickLen
      let closed = -1
      while (search < chars.length) {
        if (chars[search] === '`') {
          let run = 0
          while (search + run < chars.length && chars[search + run] === '`') run++
          if (run === tickLen) {
            closed = search + run
            break
          }
          search += run
        } else {
          search++
        }
      }
      if (closed !== -1) {
        maskSlice(idx, closed)
        idx = closed
        continue
      }
      idx += tickLen
    } else {
      idx++
    }
  }

  // 3. Mask HTML comments `<!-- ... -->` outside code blocks and inline code spans.
  idx = 0
  while (idx < chars.length) {
    if (chars[idx] === '<' && chars[idx + 1] === '!' && chars[idx + 2] === '-' && chars[idx + 3] === '-') {
      const end = text.indexOf('-->', idx + 4)
      const stop = end === -1 ? text.length : end + 3
      maskSlice(idx, stop)
      idx = stop
    } else {
      idx++
    }
  }

  return { masked: chars.join(''), definitions, defRanges }
}

function isEscaped(text: string, pos: number): boolean {
  let backslashes = 0
  for (let i = pos - 1; i >= 0 && text.charCodeAt(i) === 92; i--) backslashes++
  return backslashes % 2 === 1
}

function classifyUrl(rawUrl: string): { kind: 'anchor'; anchor: Anchor } | { kind: 'relative_doc'; relTarget: string; docFragment?: string } | undefined {
  const url = rawUrl.trim()
  if (url === '') return undefined
  const anchor = parseAnchor(url)
  if (anchor !== undefined) return { kind: 'anchor', anchor }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) || url.startsWith('//') || url.startsWith('#')) return undefined
  const hashIdx = url.indexOf('#')
  const rawPath = hashIdx === -1 ? url : url.slice(0, hashIdx)
  const rawFrag = hashIdx === -1 ? undefined : url.slice(hashIdx + 1)
  if (!/\.(?:md|markdown)$/i.test(rawPath)) return undefined
  let decodedPath = rawPath
  try {
    decodedPath = decodeURIComponent(rawPath)
  } catch {
    // keep raw path if percent-encoding is malformed
  }
  let decodedFrag: string | undefined
  if (rawFrag !== undefined && rawFrag !== '') {
    try {
      decodedFrag = decodeURIComponent(rawFrag)
    } catch {
      decodedFrag = rawFrag
    }
  }
  return {
    kind: 'relative_doc',
    relTarget: decodedPath,
    ...(decodedFrag === undefined ? {} : { docFragment: decodedFrag }),
  }
}

function findHeadingForLine(text: string, lineStarts: readonly number[], targetLine: number): string | undefined {
  let lastHeading: string | undefined
  let inFence: { char: string; len: number } | null = null
  for (let i = 0; i < lineStarts.length && i + 1 <= targetLine; i++) {
    const start = lineStarts[i] ?? 0
    const end = i + 1 < lineStarts.length ? (lineStarts[i + 1]! - 1) : text.length
    const line = text.slice(start, end).replace(/\r$/, '')
    if (inFence !== null) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (close && close[1]![0] === inFence.char && close[1]!.length >= inFence.len) inFence = null
      continue
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (open) {
      inFence = { char: open[1]![0]!, len: open[1]!.length }
      continue
    }
    const h = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*$/.exec(line)
    if (h) lastHeading = h[2]!.trim()
  }
  return lastHeading
}

/** Scans real Markdown citations (Folio `folio://m/` anchors and relative `.md`/`.markdown` links). */
export function scanMarkdownCitations(text: string): ScannedMarkdownLink[] {
  const { masked, definitions } = buildMaskedText(text)
  const lineStarts = lineStartsOf(text)
  const results: ScannedMarkdownLink[] = []

  let i = 0
  while (i < masked.length) {
    if (masked[i] !== '[' || isEscaped(masked, i)) {
      i++
      continue
    }
    // Skip image embeds `![alt](url)` so only real citations are indexed as links.
    if (i > 0 && masked[i - 1] === '!' && !isEscaped(masked, i - 1)) {
      i++
      continue
    }
    let close = i + 1
    let depth = 1
    while (close < masked.length && depth > 0) {
      if (masked[close] === '[' && !isEscaped(masked, close)) depth++
      else if (masked[close] === ']' && !isEscaped(masked, close)) depth--
      if (depth > 0) close++
    }
    if (depth !== 0) {
      i++
      continue
    }
    const label = text.slice(i + 1, close)
    const after = close + 1

    // Inline link: `[label](url "optional title")`
    if (masked[after] === '(') {
      let p = after + 1
      let parenDepth = 1
      while (p < masked.length && parenDepth > 0) {
        if (masked[p] === '(' && !isEscaped(masked, p)) parenDepth++
        else if (masked[p] === ')' && !isEscaped(masked, p)) parenDepth--
        if (parenDepth > 0) p++
      }
      if (parenDepth === 0) {
        const inner = text.slice(after + 1, p).trim()
        const urlToken = inner.startsWith('<')
          ? inner.slice(1, inner.indexOf('>') === -1 ? inner.length : inner.indexOf('>'))
          : (inner.split(/\s+/)[0] ?? '')
        const classified = classifyUrl(urlToken)
        if (classified !== undefined) {
          const line = lineOfOffset(lineStarts, i)
          const heading = findHeadingForLine(text, lineStarts, line)
          results.push({
            kind: classified.kind,
            label,
            url: urlToken,
            raw: text.slice(i, p + 1),
            from: i,
            to: p + 1,
            line,
            ...(heading === undefined ? {} : { heading }),
            ...(classified.kind === 'anchor'
              ? { anchor: classified.anchor }
              : { relTarget: classified.relTarget, ...(classified.docFragment === undefined ? {} : { docFragment: classified.docFragment }) }),
          })
        }
        i = p + 1
        continue
      }
    }

    // Reference-style link: `[label][ref]` or collapsed `[label][]`
    if (masked[after] === '[') {
      const refEnd = masked.indexOf(']', after + 1)
      if (refEnd !== -1 && !isEscaped(masked, refEnd)) {
        const rawRef = text.slice(after + 1, refEnd).trim()
        const key = (rawRef === '' ? label : rawRef).trim().toLowerCase().replace(/\s+/g, ' ')
        const target = definitions.get(key)
        if (target !== undefined) {
          const classified = classifyUrl(target)
          if (classified !== undefined) {
            const line = lineOfOffset(lineStarts, i)
            const heading = findHeadingForLine(text, lineStarts, line)
            results.push({
              kind: classified.kind,
              label,
              url: target,
              raw: text.slice(i, refEnd + 1),
              from: i,
              to: refEnd + 1,
              line,
              ...(heading === undefined ? {} : { heading }),
              ...(classified.kind === 'anchor'
                ? { anchor: classified.anchor }
                : { relTarget: classified.relTarget, ...(classified.docFragment === undefined ? {} : { docFragment: classified.docFragment }) }),
            })
          }
          i = refEnd + 1
          continue
        }
      }
    }

    // Shortcut reference link: `[label]`
    const shortcutKey = label.trim().toLowerCase().replace(/\s+/g, ' ')
    const shortcutTarget = definitions.get(shortcutKey)
    if (shortcutTarget !== undefined) {
      const classified = classifyUrl(shortcutTarget)
      if (classified !== undefined) {
        const line = lineOfOffset(lineStarts, i)
        const heading = findHeadingForLine(text, lineStarts, line)
        results.push({
          kind: classified.kind,
          label,
          url: shortcutTarget,
          raw: text.slice(i, close + 1),
          from: i,
          to: close + 1,
          line,
          ...(heading === undefined ? {} : { heading }),
          ...(classified.kind === 'anchor'
            ? { anchor: classified.anchor }
            : { relTarget: classified.relTarget, ...(classified.docFragment === undefined ? {} : { docFragment: classified.docFragment }) }),
        })
        i = close + 1
        continue
      }
    }

    i++
  }

  return results
}

/** Extracts Markdown image references `![alt](path)` outside code blocks for attachment reachability checks. */
export function scanMarkdownImages(text: string): { alt: string; url: string; from: number; to: number }[] {
  const { masked } = buildMaskedText(text)
  const out: { alt: string; url: string; from: number; to: number }[] = []
  let i = 0
  while (i < masked.length - 1) {
    if (masked[i] === '!' && masked[i + 1] === '[' && !isEscaped(masked, i)) {
      const close = masked.indexOf(']', i + 2)
      if (close !== -1 && masked[close + 1] === '(') {
        const end = masked.indexOf(')', close + 2)
        if (end !== -1) {
          const url = text.slice(close + 2, end).trim().split(/\s+/)[0] ?? ''
          out.push({ alt: text.slice(i + 2, close), url, from: i, to: end + 1 })
          i = end + 1
          continue
        }
      }
    }
    i++
  }
  return out
}

/** Checks whether a time anchor or interval overlaps a query point or half-open interval `[fromSec, toSec)`. */
export function anchorMatchesTimeQuery(
  anchor: Anchor,
  query: { tSec?: number; fromSec?: number; toSec?: number },
): boolean {
  if (anchor.kind !== 'time') return false
  const aStart = anchor.t
  const aEnd = anchor.end
  if (query.tSec !== undefined) {
    const q = query.tSec
    if (aEnd === undefined) return Math.abs(aStart - q) <= 0.001
    // Left-closed, right-open interval: `[start, end)`
    return q >= aStart && q < aEnd
  }
  if (query.fromSec !== undefined && query.toSec !== undefined) {
    const qStart = query.fromSec
    const qEnd = query.toSec
    if (aEnd === undefined) return aStart >= qStart && aStart < qEnd
    return aStart < qEnd && aEnd > qStart
  }
  return true
}
