import { formatTimestamp } from './time.ts'

/**
 * Anchors point at a position in a material (architecture §7). They are plain
 * Markdown links, so any editor shows them as ordinary links:
 *
 *   [12:30](folio://m/<materialId>?t=750)
 *   [第 42 页](folio://m/<materialId>?page=42)
 *   [3.2 节](folio://m/<materialId>?cfi=<epubcfi>)
 *   [片段](folio://m/<materialId>?t=750&end=790)
 */
export type Anchor =
  | { kind: 'time'; materialId: string; /** seconds */ t: number; /** seconds */ end?: number }
  | { kind: 'page'; materialId: string; page: number; /** last page of a range */ end?: number }
  | { kind: 'cfi'; materialId: string; cfi: string; /** end CFI of a range */ end?: string }

export const ANCHOR_SCHEME = 'folio:'
export const ANCHOR_HOST = 'm'
export const ANCHOR_PREFIX = 'folio://m/'

/**
 * Material ids name directories under `.folio/materials/`, so they must be path-safe.
 * Lowercase only: on a case-insensitive volume `LEC4` and `lec4` are the same directory.
 */
export const MATERIAL_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** Windows device names, with or without an extension (`CON`, `con.txt`, `COM1`). */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.[^.]+)?$/i

export function isWindowsReservedName(name: string): boolean {
  return WINDOWS_RESERVED.test(name)
}

export function isValidMaterialId(id: string): boolean {
  return MATERIAL_ID_PATTERN.test(id) && !isWindowsReservedName(id)
}

const NUMBER = /^\d+(?:\.\d+)?$/
const INTEGER = /^[1-9]\d*$/

/** A finite, safe number of seconds. `Infinity` and 400-digit values are not anchors. */
function secondsOf(text: string): number | undefined {
  if (!NUMBER.test(text) || text.length > 16) return undefined
  const value = Number(text)
  if (!Number.isFinite(value) || !Number.isSafeInteger(Math.trunc(value))) return undefined
  return value
}

/** `encodeURIComponent` plus the characters it leaves alone but Markdown links dislike. */
function encodeValue(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

function formatSeconds(value: number): string {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`invalid anchor time: ${value}`)
  // Trim float noise but keep sub-second precision.
  return String(Math.round(value * 1000) / 1000)
}

/** `folio://m/<id>?t=750&end=790`. Throws on an invalid anchor. */
export function formatAnchor(anchor: Anchor): string {
  if (!isValidMaterialId(anchor.materialId)) throw new RangeError(`invalid material id: ${anchor.materialId}`)
  const base = `${ANCHOR_PREFIX}${anchor.materialId}`
  switch (anchor.kind) {
    case 'time': {
      if (anchor.end !== undefined && (!Number.isFinite(anchor.end) || anchor.end < anchor.t)) {
        throw new RangeError(`invalid end time: ${anchor.end}`)
      }
      const end = anchor.end === undefined ? '' : `&end=${formatSeconds(anchor.end)}`
      return `${base}?t=${formatSeconds(anchor.t)}${end}`
    }
    case 'page': {
      if (!Number.isInteger(anchor.page) || anchor.page < 1) throw new RangeError(`invalid page: ${anchor.page}`)
      if (anchor.end !== undefined && (!Number.isInteger(anchor.end) || anchor.end < anchor.page)) {
        throw new RangeError(`invalid end page: ${anchor.end}`)
      }
      return `${base}?page=${anchor.page}${anchor.end === undefined ? '' : `&end=${anchor.end}`}`
    }
    case 'cfi': {
      if (anchor.cfi.length === 0) throw new RangeError('empty cfi')
      return `${base}?cfi=${encodeValue(anchor.cfi)}${anchor.end === undefined ? '' : `&end=${encodeValue(anchor.end)}`}`
    }
  }
}

/**
 * Parses a `folio://m/<id>?...` URI. Returns `undefined` for anything that is not
 * a well-formed anchor: wrong scheme or host, bad id, no or several positions,
 * non-numeric values, or an end before the start.
 */
export function parseAnchor(uri: string): Anchor | undefined {
  if (!uri.startsWith(ANCHOR_PREFIX)) return undefined
  let url: URL
  try {
    url = new URL(uri)
  } catch {
    return undefined
  }
  if (url.protocol !== ANCHOR_SCHEME || url.hostname !== ANCHOR_HOST || url.hash !== '') return undefined
  const segments = url.pathname.split('/').filter(s => s.length > 0)
  if (segments.length !== 1) return undefined
  let materialId: string
  try {
    materialId = decodeURIComponent(segments[0] ?? '')
  } catch {
    return undefined
  }
  if (!isValidMaterialId(materialId)) return undefined

  const params = url.searchParams
  const t = params.get('t')
  const page = params.get('page')
  const cfi = params.get('cfi')
  const end = params.get('end')
  if ([t, page, cfi].filter(v => v !== null).length !== 1) return undefined

  if (t !== null) {
    const start = secondsOf(t)
    if (start === undefined) return undefined
    if (end === null) return { kind: 'time', materialId, t: start }
    const stop = secondsOf(end)
    if (stop === undefined || stop < start) return undefined
    return { kind: 'time', materialId, t: start, end: stop }
  }
  if (page !== null) {
    if (!INTEGER.test(page)) return undefined
    if (end === null) return { kind: 'page', materialId, page: Number(page) }
    if (!INTEGER.test(end) || Number(end) < Number(page)) return undefined
    return { kind: 'page', materialId, page: Number(page), end: Number(end) }
  }
  if (cfi === null || cfi.length === 0) return undefined
  return end === null ? { kind: 'cfi', materialId, cfi } : { kind: 'cfi', materialId, cfi, end }
}

export interface AnchorLabels {
  time(start: number, end?: number): string
  page(page: number, end?: number): string
  cfi(): string
}

/** Chinese labels, matching the examples in the architecture doc. */
export const ZH_ANCHOR_LABELS: AnchorLabels = {
  time: (start, end) => (end === undefined ? formatTimestamp(start) : `${formatTimestamp(start)}-${formatTimestamp(end)}`),
  page: (page, end) => (end === undefined ? `第 ${page} 页` : `第 ${page}-${end} 页`),
  cfi: () => '位置',
}

export function anchorLabel(anchor: Anchor, labels: AnchorLabels = ZH_ANCHOR_LABELS): string {
  switch (anchor.kind) {
    case 'time':
      return labels.time(anchor.t, anchor.end)
    case 'page':
      return labels.page(anchor.page, anchor.end)
    case 'cfi':
      return labels.cfi()
  }
}

/** Escapes the characters that would end a Markdown link label early. */
function escapeLabel(label: string): string {
  return label.replace(/[\\[\]]/g, c => `\\${c}`)
}

/** `[12:30](folio://m/<id>?t=750)`. The label defaults to the position (`12:30`, `第 42 页`). */
export function formatAnchorLink(anchor: Anchor, label?: string): string {
  return `[${escapeLabel(label ?? anchorLabel(anchor))}](${formatAnchor(anchor)})`
}

export interface AnchorLink {
  /** Offset of `[` in the text. */
  start: number
  /** Offset just after `)`. */
  end: number
  label: string
  uri: string
  anchor: Anchor
}

const ANCHOR_LINK = /\[((?:\\.|[^\]\\])*)\]\((folio:\/\/m\/[^)\s]+)\)/g

/** Finds `[label](folio://m/...)` links in Markdown. Malformed anchors are skipped. */
export function findAnchorLinks(markdown: string): AnchorLink[] {
  const found: AnchorLink[] = []
  for (const match of markdown.matchAll(ANCHOR_LINK)) {
    const uri = match[2] ?? ''
    const anchor = parseAnchor(uri)
    if (anchor === undefined) continue
    found.push({
      start: match.index,
      end: match.index + match[0].length,
      label: (match[1] ?? '').replace(/\\(.)/g, '$1'),
      uri,
      anchor,
    })
  }
  return found
}
